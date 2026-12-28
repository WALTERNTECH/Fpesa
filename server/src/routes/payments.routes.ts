import { Router } from 'express';
import { env } from '../env.js';
import { db, pgErrorCode } from '../lib/db.js';
import { seal } from '../lib/secrets.js';
import { paymentConfig } from '../services/payment-config.js';
import { callbackUrl, provider } from '../services/payments.js';
import { checkConnection, msisdn, resetToken, sendTestPrompt } from '../services/daraja.js';
import { notifyBalance, notifyPaymentsChanged } from './internal.routes.js';

/**
 * The M-Pesa connection, owned by whoever runs the desk.
 *
 * Mounted under /api/admin, behind the same admin gate as everything else in
 * the console.
 *
 * ## The rule this file follows
 *
 * **A secret that has been saved is never sent back out.** Not masked, not
 * truncated, not "for confirmation". The console shows whether each one is set
 * and when it last changed, and nothing more — so a stolen admin session can
 * turn payments off, which is recoverable, but cannot walk away with the
 * credentials, which is not. It is also why saving sends only the fields the
 * operator actually retyped: everything left blank is left alone.
 */
export const paymentsRouter = Router();

/** The audit trail, with names resolved. Values never appear in it. */
async function history(): Promise<Array<Record<string, unknown>>> {
  const { data } = await db
    .from('payment_config_log')
    .select('id, fields, provider, environment, shortcode, enabled, reason, admin_id, created_at')
    .order('created_at', { ascending: false })
    .limit(20);

  const rows = (data ?? []) as Array<Record<string, unknown>>;
  const ids = [...new Set(rows.map((r) => String(r.admin_id)))].filter((x) => x !== 'null');
  const { data: people } = ids.length
    ? await db.from('users').select('id, username').in('id', ids)
    : { data: [] as Array<{ id: string; username: string }> };
  const nameOf = new Map(
    ((people ?? []) as Array<{ id: string; username: string }>).map((p) => [p.id, p.username])
  );

  return rows.map((r) => ({
    id: r.id,
    fields: r.fields,
    provider: r.provider,
    environment: r.environment,
    shortcode: r.shortcode,
    enabled: r.enabled,
    reason: r.reason,
    admin: nameOf.get(String(r.admin_id)) ?? '—',
    createdAt: r.created_at,
  }));
}

/**
 * Payouts Safaricom has never answered about.
 *
 * These exist because a B2C result cannot be re-read, so the platform refuses
 * to refund one on a timer — see the note in wallet.ts. Showing them here is the
 * other half of that decision: money held with nobody looking at it would be
 * worse than a wrong refund, not better.
 */
async function awaitingResult(): Promise<Array<Record<string, unknown>>> {
  const { data } = await db
    .from('transactions')
    .select('id, user_id, reference, amount, payout_charge, phone, created_at, provider_txn_id, result_desc')
    .eq('kind', 'WITHDRAWAL')
    .eq('status', 'PENDING')
    .order('created_at', { ascending: true })
    .limit(100);

  // A payout is shown once it has been silent for fifteen minutes — or at once
  // if the request itself timed out, because that one is already known to need
  // a person. A payout in its first minutes is simply in progress and listing
  // it would only teach the operator to ignore this list.
  const cutoff = Date.now() - 15 * 60 * 1000;
  const rows = ((data ?? []) as Array<Record<string, unknown>>).filter((r) => {
    const indeterminate = /did not answer/i.test(String(r.result_desc ?? ''));
    return indeterminate || Date.parse(String(r.created_at)) < cutoff;
  });
  if (!rows.length) return [];

  const ids = [...new Set(rows.map((r) => String(r.user_id)))];
  const { data: people } = await db.from('users').select('id, username').in('id', ids);
  const nameOf = new Map(
    ((people ?? []) as Array<{ id: string; username: string }>).map((p) => [p.id, p.username])
  );

  return rows.map((r) => ({
    reference: r.reference,
    user: nameOf.get(String(r.user_id)) ?? '—',
    // What was sent, so it can be found on the M-Pesa statement
    amount: Number(r.amount) - Number(r.payout_charge ?? 0),
    phone: r.phone,
    createdAt: r.created_at,
    minutes: Math.round((Date.now() - Date.parse(String(r.created_at))) / 60000),
    /** Why it is here: a timeout on the request, or simple silence since. */
    indeterminate: /did not answer/i.test(String(r.result_desc ?? '')),
  }));
}

paymentsRouter.get('/', async (_req, res) => {
  const c = paymentConfig.get();
  const [log, stuck] = await Promise.all([history(), awaitingResult()]);

  res.json({
    provider: provider(),
    environment: c.environment,
    shortcode: c.shortcode,
    shortcodeType: c.shortcodeType,
    initiatorName: c.initiatorName,
    enabled: c.enabled,

    // Set or not set. Never the value.
    saved: {
      consumerKey: Boolean(c.consumerKey),
      consumerSecret: Boolean(c.consumerSecret),
      passkey: Boolean(c.passkey),
      securityCredential: Boolean(c.securityCredential),
      initiatorPassword: Boolean(c.initiatorPassword),
      certificate: Boolean(c.certificate),
    },

    deposits: paymentConfig.canCollect(),
    withdrawals: paymentConfig.canPayout(),
    missing: paymentConfig.missing(),
    missingForDeposits: paymentConfig.missingForDeposits(),
    missingForPayouts: paymentConfig.missingForPayouts(),
    blocker: paymentConfig.blocker(),
    /** True when the stored secrets will not decrypt — needs re-entering. */
    unreadable: c.unreadable,

    /**
     * Shown so it can be copied into Safaricom's portal where a flow needs it
     * registered. Collections do not: the address is sent on every request,
     * which is why connecting a shortcode here is the whole setup.
     */
    callbackUrl: callbackUrl(),
    callbackReady: Boolean(callbackUrl()),

    lastCheck: c.checkedAt
      ? { at: c.checkedAt, ok: c.checkOk, detail: c.checkDetail }
      : null,
    updatedAt: c.updatedAt,

    mock: env.paymentsMock,
    awaitingResult: stuck,
    history: log,
  });
});

/**
 * Saves a change.
 *
 * Blank means "leave it"; the string `clear` means "remove it". Those are
 * different operations and conflating them is how a secret gets wiped by
 * someone who only meant to change the shortcode.
 */
paymentsRouter.post('/', async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const reason = String(b.reason ?? '').trim();

  if (reason.length < 3) {
    res.status(400).json({
      error: 'REASON_REQUIRED',
      message: 'Give a reason — it is stored against the change.',
    });
    return;
  }

  /** '' → leave alone, 'clear' → remove, anything else → set. */
  const text = (key: string): string | null => {
    const raw = b[key];
    if (raw === undefined || raw === null) return null;
    const value = String(raw).trim();
    if (!value) return null;
    return value === 'clear' ? '' : value;
  };
  /** The same, but sealed before it leaves this process. */
  const secret = (key: string): string | null => {
    const value = text(key);
    if (value === null || value === '') return value;
    return seal(value);
  };

  const shortcode = text('shortcode');
  if (shortcode && shortcode !== '' && !/^\d{5,9}$/.test(shortcode)) {
    res.status(400).json({
      error: 'INVALID_SHORTCODE',
      message: 'A paybill or till number is 5 to 9 digits, with nothing else in it.',
    });
    return;
  }

  const environment = text('environment');
  if (environment && !['sandbox', 'production'].includes(environment)) {
    res.status(400).json({ error: 'INVALID_VALUE', message: 'Environment must be sandbox or production.' });
    return;
  }

  const shortcodeType = text('shortcodeType');
  if (shortcodeType && !['paybill', 'till'].includes(shortcodeType)) {
    res.status(400).json({ error: 'INVALID_VALUE', message: 'Type must be paybill or till.' });
    return;
  }

  const providerName = text('provider');
  if (providerName && !['daraja', 'intasend'].includes(providerName)) {
    res.status(400).json({ error: 'INVALID_VALUE', message: 'Provider must be daraja or intasend.' });
    return;
  }

  // Switching on is held to a stricter standard than saving: the credentials
  // have to be complete first. A shortcode that is live and incomplete fails
  // every deposit at Safaricom, where the error tells the trader nothing.
  const enabled = typeof b.enabled === 'boolean' ? b.enabled : null;
  if (enabled === true) {
    const after = {
      shortcode: shortcode ?? paymentConfig.get().shortcode,
      consumerKey: text('consumerKey') ?? (paymentConfig.get().consumerKey ? 'kept' : ''),
      consumerSecret: text('consumerSecret') ?? (paymentConfig.get().consumerSecret ? 'kept' : ''),
      passkey: text('passkey') ?? (paymentConfig.get().passkey ? 'kept' : ''),
    };
    const absent = Object.entries(after)
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (absent.length) {
      res.status(400).json({
        error: 'INCOMPLETE',
        message:
          'Enter the shortcode, consumer key, consumer secret and passkey before switching ' +
          'M-Pesa on. Still missing: ' + absent.join(', ') + '.',
      });
      return;
    }
  }

  const { error } = await db.rpc('fpesa_set_payment_credentials', {
    p_admin: req.user!.id,
    p_reason: reason,
    p_provider: providerName,
    p_environment: environment,
    p_shortcode: shortcode,
    p_shortcode_type: shortcodeType,
    p_consumer_key: secret('consumerKey'),
    p_consumer_secret: secret('consumerSecret'),
    p_passkey: secret('passkey'),
    p_initiator_name: text('initiatorName'),
    p_initiator_password: secret('initiatorPassword'),
    p_security_credential: secret('securityCredential'),
    p_certificate: text('certificate'),
    // Only sent when the operator asked to rotate it.
    p_webhook_token: b.rotateToken === true ? '' : null,
    p_enabled: enabled,
  });

  if (error) {
    if (pgErrorCode(error.message) === 'REASON_REQUIRED') {
      res.status(400).json({ error: 'REASON_REQUIRED', message: 'Give a reason.' });
      return;
    }
    console.error('[admin] payment credentials update failed:', error.message);
    res.status(500).json({ error: 'SAVE_FAILED', message: 'Could not save the configuration.' });
    return;
  }

  console.log(
    '[admin] ' + req.user!.username + ' changed the M-Pesa configuration: ' + reason
  );

  // This is the "picks it up automatically" part: both this service and the
  // trading service re-read before the response is sent, so the next deposit
  // uses the new shortcode rather than the old one.
  resetToken();
  await notifyPaymentsChanged();

  const c = paymentConfig.get();
  res.json({
    ok: true,
    deposits: paymentConfig.canCollect(),
    withdrawals: paymentConfig.canPayout(),
    missing: paymentConfig.missing(),
    missingForDeposits: paymentConfig.missingForDeposits(),
    missingForPayouts: paymentConfig.missingForPayouts(),
    blocker: paymentConfig.blocker(),
    enabled: c.enabled,
    callbackUrl: callbackUrl(),
  });
});

/**
 * Asks Safaricom whether the saved credentials work. Moves no money.
 *
 * Run on demand rather than on a timer: it is an authentication request against
 * a live payment account, and a platform that fired one every minute would be
 * doing something between rude and rate-limited.
 */
paymentsRouter.post('/test', async (_req, res) => {
  if (paymentConfig.get().provider !== 'daraja') {
    res.status(400).json({
      error: 'NOT_SUPPORTED',
      message: 'The connection check only covers the direct Safaricom integration.',
    });
    return;
  }

  try {
    const result = await checkConnection();
    await paymentConfig.recordCheck(result.ok, result.summary);
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'The check could not be run.';
    await paymentConfig.recordCheck(false, message);
    res.status(502).json({ ok: false, steps: [], summary: message });
  }
});

/**
 * A real STK prompt to a number the operator types, for an amount they choose.
 *
 * This is the only complete proof that a paybill is live and is theirs, and it
 * is a genuine collection of genuine money into their own shortcode — so it is
 * never part of the automatic check and never fires without someone pressing
 * the button. Capped at KSh 100 because nothing larger proves anything more,
 * and the cap is the difference between a test and an accident.
 *
 * The money arrives in the paybill and is credited to no trading account: the
 * reference belongs to no transaction, so settlement ignores it. The operator
 * is told that plainly rather than left to wonder where it went.
 */
paymentsRouter.post('/prompt', async (req, res) => {
  const b = req.body as { phone?: unknown; amount?: unknown };
  const phone = msisdn(String(b.phone ?? ''));
  const amount = Math.round(Number(b.amount));

  if (!/^2547\d{8}$|^2541\d{8}$/.test(phone)) {
    res.status(400).json({
      error: 'INVALID_PHONE',
      message: 'Enter a Safaricom number, for example 0712345678.',
    });
    return;
  }
  if (!Number.isFinite(amount) || amount < 1 || amount > 100) {
    res.status(400).json({
      error: 'INVALID_AMOUNT',
      message: 'Use an amount between KSh 1 and KSh 100 for a test.',
    });
    return;
  }
  if (!paymentConfig.canCollect()) {
    res.status(400).json({
      error: 'INCOMPLETE',
      message: 'Save and switch on the shortcode first. Missing: ' +
        (paymentConfig.missing().join(', ') || 'it is switched off'),
    });
    return;
  }

  const url = callbackUrl();
  if (!url) {
    res.status(400).json({
      error: 'CALLBACK_UNCONFIGURED',
      message: 'PUBLIC_URL is not set on the trading service, so there is no address ' +
        'for Safaricom to answer on.',
    });
    return;
  }

  try {
    const out = await sendTestPrompt(phone, amount, url);
    console.log(
      '[admin] ' + req.user!.username + ' sent a KSh ' + amount + ' test prompt to ' + phone
    );
    res.json({
      ok: true,
      checkoutRequestId: out.checkoutRequestId,
      message: out.customerMessage,
      note:
        'The prompt is on that handset now. Paying it puts KSh ' + amount + ' in the ' +
        'paybill and credits no trading account — it belongs to no deposit, so the ' +
        'platform ignores the result.',
    });
  } catch (err) {
    const e = err as { message?: string; detail?: string | null };
    console.error('[admin] test prompt failed:', e.detail ?? e.message);
    res.status(502).json({
      error: 'PROMPT_FAILED',
      message: e.detail ?? e.message ?? 'Safaricom did not accept the request.',
    });
  }
});

/**
 * Settles a payout Safaricom never answered about, on the operator's word.
 *
 * The platform will not do this on a timer, for the reason set out in wallet.ts:
 * there is no way to ask whether a B2C payment went out, so guessing either way
 * risks paying twice or stranding a trader's money. A person looking at the
 * M-Pesa statement does know, and this is how they say so. The receipt is asked
 * for on a payment so the record points at the statement line it came from.
 */
paymentsRouter.post('/payouts/:reference/resolve', async (req, res) => {
  const reference = String(req.params.reference ?? '').trim();
  const b = req.body as { outcome?: unknown; receipt?: unknown; reason?: unknown };
  const outcome = String(b.outcome ?? '');
  const receipt = String(b.receipt ?? '').trim() || null;
  const reason = String(b.reason ?? '').trim();

  if (!['paid', 'failed'].includes(outcome)) {
    res.status(400).json({ error: 'INVALID_VALUE', message: 'Outcome must be paid or failed.' });
    return;
  }
  if (reason.length < 3) {
    res.status(400).json({
      error: 'REASON_REQUIRED',
      message: 'Say what the M-Pesa statement showed — it is stored against the settlement.',
    });
    return;
  }
  if (outcome === 'paid' && !receipt) {
    res.status(400).json({
      error: 'RECEIPT_REQUIRED',
      message: 'Enter the M-Pesa receipt from the statement, so the record points at it.',
    });
    return;
  }

  const { data: row } = await db
    .from('transactions')
    .select('id, kind, status, user_id')
    .eq('reference', reference)
    .maybeSingle();
  const tx = row as { kind?: string; status?: string; user_id?: string } | null;

  if (!tx) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'No transaction with that reference.' });
    return;
  }
  if (tx.kind !== 'WITHDRAWAL') {
    res.status(400).json({
      error: 'NOT_A_PAYOUT',
      message: 'Only a payout is resolved this way. A deposit can be read back from Safaricom.',
    });
    return;
  }
  if (tx.status !== 'PENDING') {
    res.status(409).json({
      error: 'ALREADY_SETTLED',
      message: 'That payout is already ' + String(tx.status).toLowerCase() + '.',
    });
    return;
  }

  const { data, error } = await db.rpc('fpesa_settle_withdrawal', {
    p_reference: reference,
    p_status: outcome === 'paid' ? 'SUCCESS' : 'FAILED',
    p_receipt: receipt,
    p_result_code: 'MANUAL',
    p_result_desc:
      'Settled in the console by ' + req.user!.username + ' against the M-Pesa statement: ' + reason,
  });

  if (error) {
    console.error('[admin] payout resolve failed:', error.message);
    res.status(500).json({ error: 'RESOLVE_FAILED', message: 'Could not settle that payout.' });
    return;
  }

  // A refund has to reach the trader's screen. They have been looking at a
  // held balance for however long this took, and the console runs in a
  // different process from their socket.
  const balance = Number((data as { balance?: string | number } | null)?.balance);
  if (tx.user_id && Number.isFinite(balance)) {
    const { data: u } = await db
      .from('users')
      .select('demo_balance')
      .eq('id', tx.user_id)
      .maybeSingle();
    await notifyBalance(
      tx.user_id,
      Number((u as { demo_balance?: string | number } | null)?.demo_balance ?? 0),
      balance
    );
  }

  console.log(
    '[admin] ' + req.user!.username + ' settled payout ' + reference + ' as ' + outcome +
    ': ' + reason
  );
  res.json({ ok: true, outcome });
});
