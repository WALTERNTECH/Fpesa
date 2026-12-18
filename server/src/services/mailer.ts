import nodemailer, { type Transporter } from 'nodemailer';
import { mailConfig } from './mail-config.js';
import { mailTemplates, fill, type TemplateKey } from './mail-templates.js';

/**
 * Outgoing mail.
 *
 * Two rules shape everything here.
 *
 * A send never decides whether the thing it is reporting succeeded. A
 * withdrawal that paid out has paid out whether or not the receipt arrives,
 * and a registration that worked must not be rolled back because a mailbox is
 * misconfigured. So every send is best-effort, bounded, and swallows its own
 * failure after recording it.
 *
 * And a send never runs longer than a request can wait. On a serverless
 * deploy the function is killed once the response is written, so mail cannot
 * be queued for later — it has to go now or not at all. The budget keeps that
 * from turning a slow mail server into a slow sign-up.
 */

/** Longest a send may hold a request open. */
const SEND_BUDGET_MS = 6_000;

let transport: Transporter | null = null;
let transportKey = '';

/** Rebuilt only when the settings actually change. */
function transporter(): Transporter | null {
  const c = mailConfig.get();
  if (!mailConfig.ready()) return null;

  const key = [c.host, c.port, c.secure, c.username, c.password].join('\u0000');
  if (transport && key === transportKey) return transport;

  transport = nodemailer.createTransport({
    host: c.host!,
    port: c.port,
    // Port 465 is implicit TLS; everything else starts plain and upgrades.
    secure: c.secure || c.port === 465,
    auth: { user: c.username!, pass: c.password! },
    connectionTimeout: SEND_BUDGET_MS,
    greetingTimeout: SEND_BUDGET_MS,
    socketTimeout: SEND_BUDGET_MS,
  });
  transportKey = key;
  return transport;
}

export type SendResult = { sent: boolean; reason?: string };

async function send(to: string, subject: string, text: string, html: string): Promise<SendResult> {
  const t = transporter();
  if (!t) {
    const gaps = mailConfig.missing();
    return {
      sent: false,
      reason: mailConfig.get().enabled
        ? 'Mail is not configured: ' + (gaps.join(', ') || 'unknown')
        : 'Mail is switched off.',
    };
  }

  const c = mailConfig.get();
  try {
    await Promise.race([
      t.sendMail({
        from: { name: c.fromName, address: c.fromEmail! },
        to,
        replyTo: c.replyTo || undefined,
        subject,
        text,
        html,
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Timed out after ' + SEND_BUDGET_MS + 'ms')), SEND_BUDGET_MS)
      ),
    ]);
    return { sent: true };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Unknown mail error';
    console.error('[mail] send failed:', reason);
    return { sent: false, reason };
  }
}

/**
 * The frame around every message.
 *
 * Rendered by the server, not by the template, so the brand line and the risk
 * warning survive any edit made in the console. An operator owns the wording;
 * a financial message still has to carry the warning.
 */
function wrap(heading: string, body: string, footnote?: string): string {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f7f9fc;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f9fc;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0a0d14;">
<tr><td style="padding:20px 24px;border-bottom:1px solid rgba(10,13,20,.08);font-weight:700;font-size:17px;letter-spacing:-.01em;">
<span style="color:#0b4fd8;">F</span>pesa
</td></tr>
<tr><td style="padding:24px;">
<h1 style="margin:0 0 12px;font-size:19px;line-height:1.3;">${escapeHtml(heading)}</h1>
${body}
</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid rgba(10,13,20,.08);font-size:12px;color:#5a6478;line-height:1.5;">
${footnote ?? 'You can lose the full amount you stake on a trade.'}
</td></tr>
</table></td></tr></table></body></html>`;
}

const P = 'margin:0 0 12px;font-size:14.5px;line-height:1.6;color:#263043;';

/** Blank-line-separated prose becomes paragraphs, escaped. */
function prose(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((para) => `<p style="${P}">${escapeHtml(para.trim()).replace(/\n/g, '<br />')}</p>`)
    .join('');
}

async function rendered(key: TemplateKey, values: Record<string, string>): Promise<{
  subject: string;
  heading: string;
  body: string;
}> {
  if (!mailTemplates.isLoaded()) await mailTemplates.load();
  const tpl = mailTemplates.get(key);
  return {
    subject: fill(tpl.subject, values),
    heading: fill(tpl.heading, values),
    body: fill(tpl.body, values),
  };
}

/** Sent once, when an account is opened. */
export async function sendWelcome(to: string, username: string): Promise<SendResult> {
  const r = await rendered('welcome', { username });
  return send(to, r.subject, r.heading + '\n\n' + r.body, wrap(r.heading, prose(r.body)));
}

/**
 * Sent when money has actually left for the trader's phone.
 *
 * The figures come from the transaction and are rendered here rather than
 * through the template, so an edit to the wording can never produce a receipt
 * that disagrees with the ledger.
 */
export async function sendWithdrawalPaid(
  to: string,
  opts: { amount: string; phone: string; receipt: string | null; reference: string }
): Promise<SendResult> {
  const r = await rendered('withdrawal_paid', {
    amount: opts.amount,
    phone: opts.phone,
    receipt: opts.receipt ?? opts.reference,
    reference: opts.reference,
  });

  const facts =
    `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:0 0 14px;border:1px solid rgba(10,13,20,.08);border-radius:12px;">
       <tr><td style="padding:10px 14px;font-size:13px;color:#5a6478;">Amount</td>
           <td style="padding:10px 14px;font-size:16px;font-weight:700;text-align:right;">${escapeHtml(opts.amount)}</td></tr>
       <tr><td style="padding:10px 14px;font-size:13px;color:#5a6478;border-top:1px solid rgba(10,13,20,.06);">Sent to</td>
           <td style="padding:10px 14px;font-size:14px;text-align:right;border-top:1px solid rgba(10,13,20,.06);">${escapeHtml(opts.phone)}</td></tr>
       <tr><td style="padding:10px 14px;font-size:13px;color:#5a6478;border-top:1px solid rgba(10,13,20,.06);">${opts.receipt ? 'M-Pesa receipt' : 'Reference'}</td>
           <td style="padding:10px 14px;font-size:14px;text-align:right;border-top:1px solid rgba(10,13,20,.06);font-family:ui-monospace,monospace;">${escapeHtml(opts.receipt ?? opts.reference)}</td></tr>
     </table>`;

  const text =
    r.heading + '\n\n' +
    'Amount: ' + opts.amount + '\n' +
    'Sent to: ' + opts.phone + '\n' +
    (opts.receipt ? 'M-Pesa receipt: ' + opts.receipt : 'Reference: ' + opts.reference) +
    '\n\n' + r.body;

  return send(
    to,
    r.subject,
    text,
    wrap(r.heading, facts + prose(r.body),
      'Keep this receipt. It is the record that ties this payout to your M-Pesa statement.')
  );
}

/** Proves the mailbox works, from the console, without involving a trader. */
export async function sendTest(to: string): Promise<SendResult> {
  const c = mailConfig.get();
  const text =
    'This is a test from the Fpesa console.\n\n' +
    'Sent via ' + c.host + ':' + c.port + ' as ' + c.username + '.\n' +
    'If you are reading this, sign-up and withdrawal mail will reach your traders.';
  const html = wrap(
    'Mail is working',
    prose(
      'This is a test from the Fpesa console.\n\n' +
      'Sent via ' + c.host + ':' + c.port + ' as ' + c.username + '.\n\n' +
      'If you are reading this, sign-up and withdrawal mail will reach your traders.'
    ),
    'Sent from the Fpesa admin console.'
  );
  return send(to, 'Fpesa mail test', text, html);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
