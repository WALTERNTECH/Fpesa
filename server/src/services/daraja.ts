import { constants, createPublicKey, publicEncrypt, randomBytes, X509Certificate } from 'node:crypto';
import { env } from '../env.js';
import { paymentConfig } from './payment-config.js';
import {
  PaymentError,
  type ProviderStatus,
  type ProviderTxn,
  type TxKind,
  type WebhookHint,
} from './payment-types.js';

/**
 * Safaricom Daraja — M-Pesa, direct, no reseller in between.
 *
 * This replaces the Palpluss integration. Going direct changes three things
 * that matter and are easy to be surprised by:
 *
 *   1. **Money lands in your own paybill.** There is no provider wallet holding
 *      it and no provider fee pot to keep topped up — the two-wallet confusion
 *      that broke five payouts under the old integration cannot happen here.
 *   2. **There is no balance endpoint worth polling.** Daraja's account balance
 *      API answers asynchronously, to a callback, so the operator float goes
 *      back to being the figure set in the console. That is a real loss of
 *      automation and the console says so rather than showing a stale number.
 *   3. **Payout results arrive once, by callback, and cannot be re-read.**
 *      Collections can be queried at any time; payouts cannot. What that means
 *      for safety is in the webhook notes below, and it is the reason a payout
 *      with no result is never silently refunded.
 *
 * Credentials come from the operations console, not the environment — see
 * payment-config.ts — so a shortcode can be connected or corrected without a
 * deploy, which is the whole reason this file reads them per call rather than
 * capturing them at import.
 */

const HOST = {
  sandbox: 'https://sandbox.safaricom.co.ke',
  production: 'https://api.safaricom.co.ke',
} as const;

function base(): string {
  return HOST[paymentConfig.get().environment];
}

/**
 * Daraja timestamps are East Africa Time, and the one used to build the
 * password must be the same one sent in the body — a mismatch is rejected as a
 * bad password, which reads like wrong credentials rather than a clock
 * problem. Built from the UTC parts with the offset applied, so it does not
 * depend on the host's timezone: a container in UTC and a laptop in Nairobi
 * must produce the same string.
 */
function timestamp(at = Date.now()): string {
  const d = new Date(at + 3 * 60 * 60 * 1000);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return (
    p(d.getUTCFullYear(), 4) + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) +
    p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds())
  );
}

/** base64(shortcode + passkey + timestamp), as the STK endpoints expect. */
function stkPassword(ts: string): string {
  const c = paymentConfig.get();
  return Buffer.from(c.shortcode + c.passkey + ts).toString('base64');
}

/**
 * 254-normalised. Traders type 07…, +254…, 2547… and 7…; Safaricom accepts
 * exactly one of those, and rejecting the others at the edge of the API would
 * surface as a failed payment rather than a correctable mistake.
 */
export function msisdn(raw: string): string {
  const digits = String(raw).replace(/\D/g, '');
  if (digits.startsWith('254')) return digits;
  if (digits.startsWith('0')) return '254' + digits.slice(1);
  if (digits.length === 9) return '254' + digits;
  return digits;
}

// -------------------------------------------------------------- access token
let token: { value: string; expiresAt: number; forKey: string } | null = null;

/**
 * OAuth token, cached until shortly before it expires.
 *
 * Keyed by the consumer key so that changing credentials in the console takes
 * effect on the next call rather than up to an hour later — the token for the
 * old key is simply not reused.
 */
async function accessToken(force = false): Promise<string> {
  const c = paymentConfig.get();
  if (!c.consumerKey || !c.consumerSecret) {
    throw new PaymentError(
      'PAYMENTS_UNCONFIGURED',
      'Mobile money is not configured yet. Please contact support.',
      503,
      'No consumer key or secret saved. Set them in the console under Payments.'
    );
  }
  if (!force && token && token.forKey === c.consumerKey && token.expiresAt > Date.now()) {
    return token.value;
  }

  const auth = Buffer.from(c.consumerKey + ':' + c.consumerSecret).toString('base64');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  let res: Response;
  try {
    res = await fetch(base() + '/oauth/v1/generate?grant_type=client_credentials', {
      headers: { Authorization: 'Basic ' + auth, Accept: 'application/json' },
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const aborted = err instanceof Error && err.name === 'AbortError';
    throw new PaymentError(
      aborted ? 'PAYMENTS_TIMEOUT' : 'PAYMENTS_UNREACHABLE',
      'Could not reach M-Pesa right now. Please try again in a moment.',
      502,
      'Daraja OAuth ' + (aborted ? 'timed out' : 'was unreachable') + ' at ' + base()
    );
  }
  clearTimeout(timer);

  const text = await res.text();
  if (!res.ok) {
    throw new PaymentError(
      'PAYMENTS_UNAUTHORISED',
      'Mobile money is temporarily unavailable. Nothing has been taken.',
      502,
      'Daraja rejected the consumer key/secret (' + res.status + '). ' +
        'Check they are the ' + c.environment + ' pair for this app: ' + text.slice(0, 200)
    );
  }

  let parsed: { access_token?: string; expires_in?: string | number };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new PaymentError(
      'PAYMENTS_UNAUTHORISED',
      'Mobile money is temporarily unavailable.',
      502,
      'Daraja OAuth returned something that is not JSON: ' + text.slice(0, 200)
    );
  }
  if (!parsed.access_token) {
    throw new PaymentError(
      'PAYMENTS_UNAUTHORISED',
      'Mobile money is temporarily unavailable.',
      502,
      'Daraja OAuth returned no access_token: ' + text.slice(0, 200)
    );
  }

  const ttl = Number(parsed.expires_in ?? 3599);
  token = {
    value: parsed.access_token,
    // A minute of margin: a token that expires mid-request costs a deposit.
    expiresAt: Date.now() + Math.max(ttl - 60, 30) * 1000,
    forKey: c.consumerKey,
  };
  return token.value;
}

/** Drops the cached token. Used when credentials change. */
export function resetToken(): void {
  token = null;
}

// ----------------------------------------------------------------- requests
type Json = Record<string, unknown>;

async function post<T extends Json>(path: string, body: Json, retried = false): Promise<T> {
  const bearer = await accessToken();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25_000);
  let res: Response;
  try {
    res = await fetch(base() + path, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        Authorization: 'Bearer ' + bearer,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    clearTimeout(timer);
    const aborted = err instanceof Error && err.name === 'AbortError';
    throw new PaymentError(
      aborted ? 'PAYMENTS_TIMEOUT' : 'PAYMENTS_UNREACHABLE',
      'Could not reach M-Pesa right now. Please try again in a moment.',
      502,
      'Daraja ' + path + ' ' + (aborted ? 'timed out' : 'was unreachable')
    );
  }
  clearTimeout(timer);

  const text = await res.text();
  let parsed: T | null = null;
  try {
    parsed = text ? (JSON.parse(text) as T) : null;
  } catch {
    parsed = null;
  }

  // A token can be invalidated server-side before it expires. One retry with a
  // fresh token, then give up — a loop here would hammer OAuth on every request
  // during a real outage.
  if (res.status === 401 && !retried) {
    resetToken();
    return post<T>(path, body, true);
  }

  if (!res.ok) {
    const e = (parsed ?? {}) as { errorCode?: string; errorMessage?: string; ResponseDescription?: string };
    const detail =
      'Daraja ' + path + ' -> ' + res.status + ' ' +
      (e.errorCode ? e.errorCode + ' ' : '') +
      (e.errorMessage ?? e.ResponseDescription ?? text.slice(0, 300));
    console.error('[daraja] ' + detail);
    throw new PaymentError('PAYMENTS_REJECTED', traderMessage(e.errorCode, e.errorMessage), 502, detail);
  }

  return (parsed ?? ({} as T));
}

/**
 * What to put on the trader's screen.
 *
 * Daraja's error text is written for whoever holds the API account — "The
 * initiator information is invalid" means nothing to a customer and reads like
 * their own details were wrong. Only the handful of codes that genuinely
 * describe something the trader can fix are passed through.
 */
function traderMessage(code: string | undefined, message: string | undefined): string {
  const c = String(code ?? '');
  if (c === '400.002.02' || /invalid.*(msisdn|phone)/i.test(message ?? '')) {
    return 'That phone number was not accepted. Check it and try again.';
  }
  if (c.startsWith('400.002')) {
    return 'That request was not accepted. Check the amount and the phone number.';
  }
  return 'Mobile money is temporarily unavailable. Nothing has been taken from your balance.';
}

// --------------------------------------------------------------- mock mode
type MockHandler = (kind: TxKind, reference: string, status: ProviderStatus, receipt: string) => void;
let mockHandler: MockHandler | null = null;
export function setMockSettlementHandler(fn: MockHandler): void {
  mockHandler = fn;
}

function mockTxn(kind: TxKind, reference: string, amount: number): ProviderTxn {
  const id = 'mock_' + randomBytes(5).toString('hex');
  setTimeout(() => {
    mockHandler?.(kind, reference, 'SUCCESS', 'M' + randomBytes(4).toString('hex').toUpperCase());
  }, 6000);
  return {
    providerId: id,
    status: 'PENDING',
    amount,
    reference,
    receipt: null,
    resultCode: null,
    resultDesc: 'Mock request accepted',
  };
}

// ------------------------------------------------------------- collections
/**
 * STK push: the prompt on the customer's handset.
 *
 * `CallBackURL` is sent per request, which is what makes this configurable from
 * the console at all — there is nothing to register in Safaricom's portal for
 * collections, so saving a shortcode genuinely is the whole setup.
 */
export async function initiateStkPush(params: {
  phone: string;
  amount: number;
  reference: string;
  callbackUrl: string;
}): Promise<ProviderTxn> {
  if (env.paymentsMock) return mockTxn('DEPOSIT', params.reference, params.amount);

  const c = paymentConfig.get();
  const ts = timestamp();
  const phone = msisdn(params.phone);

  const res = await post<{
    MerchantRequestID?: string;
    CheckoutRequestID?: string;
    ResponseCode?: string;
    ResponseDescription?: string;
    CustomerMessage?: string;
  }>('/mpesa/stkpush/v1/processrequest', {
    BusinessShortCode: c.shortcode,
    Password: stkPassword(ts),
    Timestamp: ts,
    TransactionType: c.shortcodeType === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
    Amount: Math.round(params.amount),
    PartyA: phone,
    PartyB: c.shortcode,
    PhoneNumber: phone,
    CallBackURL: params.callbackUrl,
    // Twelve characters is Safaricom's cap, and an over-long value is rejected
    // there rather than here — which surfaces as a mysterious failed payment.
    AccountReference: params.reference.slice(0, 12),
    TransactionDesc: 'Fpesa deposit',
  });

  if (!res.CheckoutRequestID) {
    throw new PaymentError(
      'PAYMENTS_REJECTED',
      'M-Pesa did not accept that request. Please try again.',
      502,
      'STK push returned no CheckoutRequestID: ' + JSON.stringify(res).slice(0, 300)
    );
  }

  return {
    providerId: res.CheckoutRequestID,
    status: 'PENDING',
    amount: Math.round(params.amount),
    reference: params.reference,
    receipt: null,
    resultCode: res.ResponseCode ?? null,
    resultDesc: res.CustomerMessage ?? res.ResponseDescription ?? null,
  };
}

/**
 * Safaricom's result codes for a collection, as far as they are documented and
 * as far as they have actually been seen.
 *
 * Anything unrecognised stays PENDING rather than being guessed at: the sweep
 * will ask again, and a wrong guess here either credits a deposit that never
 * arrived or fails one that did.
 */
function stkResult(code: string): ProviderStatus {
  switch (String(code)) {
    case '0':
      return 'SUCCESS';
    case '1032': // cancelled on the handset
      return 'CANCELLED';
    case '1037': // no response from the handset
    case '1019': // transaction expired
      return 'EXPIRED';
    case '1': // insufficient balance
    case '2001': // wrong PIN
    case '1001': // another session in progress
    case '1025':
    case '9999':
      return 'FAILED';
    case '500.001.1001': // still being processed
      return 'PENDING';
    default:
      return 'PENDING';
  }
}

// ------------------------------------------------------------------ payouts
/**
 * The B2C security credential.
 *
 * Either the operator pasted the one Safaricom's portal generated, or they gave
 * the raw initiator password and the certificate, and it is computed here.
 * PKCS#1 v1.5 is what Safaricom specifies; OAEP produces a credential their
 * side cannot decrypt, which fails as "initiator information is invalid" and
 * sends people looking at the password.
 */
/**
 * Put a certificate back into the shape a parser will accept.
 *
 * A .cer file is PEM: a header line, base64 wrapped at 64 columns, a footer
 * line. Pasting one into a single-line input strips every newline, and the
 * result — header, body and footer run together — is not parseable, which
 * surfaces much later as a withdrawal failing rather than as a bad paste.
 *
 * Rebuilding it is unambiguous: there is exactly one base64 run between the
 * two markers, and re-wrapping it cannot change what it decodes to. Anything
 * that is already well formed passes through untouched.
 */
export function normalisePem(input: string): string {
  const text = input.trim();
  if (!text.includes('BEGIN CERTIFICATE')) return text;
  if (text.includes('\n') && /-----\s*$/m.test(text.split('\n')[0] ?? '')) return text;

  const body = text
    .replace(/-+BEGIN CERTIFICATE-+/g, '')
    .replace(/-+END CERTIFICATE-+/g, '')
    .replace(/[^A-Za-z0-9+/=]/g, '');
  if (!body) return text;

  const wrapped = body.match(/.{1,64}/g)?.join('\n') ?? body;
  return '-----BEGIN CERTIFICATE-----\n' + wrapped + '\n-----END CERTIFICATE-----\n';
}

function securityCredential(): string {
  const c = paymentConfig.get();
  if (c.securityCredential) return c.securityCredential;
  if (!c.initiatorPassword || !c.certificate) {
    throw new PaymentError(
      'PAYMENTS_UNCONFIGURED',
      'Withdrawals are temporarily unavailable. Nothing has been taken from your balance.',
      503,
      'No B2C security credential saved. Paste the one from the Daraja portal, or ' +
        'save the initiator password together with Safaricom‑s public certificate.'
    );
  }
  try {
    const cert = normalisePem(c.certificate);
    // X509Certificate.publicKey is already a public KeyObject. Passing it
    // through createPublicKey throws "Invalid key object type public,
    // expected private" — that overload derives a public key from a private
    // one — so the certificate route could never have produced a credential,
    // whatever was pasted. Only a bare public key needs converting.
    const key = cert.includes('BEGIN CERTIFICATE')
      ? new X509Certificate(cert).publicKey
      : createPublicKey(cert);
    return publicEncrypt(
      { key, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(c.initiatorPassword, 'utf8')
    ).toString('base64');
  } catch (err) {
    throw new PaymentError(
      'PAYMENTS_UNCONFIGURED',
      'Withdrawals are temporarily unavailable. Nothing has been taken from your balance.',
      503,
      'Could not use the stored certificate to build a security credential: ' +
        (err as Error).message
    );
  }
}

/**
 * The originator conversation id, and why it is built this way.
 *
 * A B2C result cannot be re-read from the API, so the callback is the only word
 * we will ever get — which makes the question "did this really come from
 * Safaricom" a question about money rather than hygiene. The id we send is
 * `<reference>-<32 hex>`: the reference lets the result be matched without a
 * lookup, and the random half is a value only we and Safaricom have ever seen.
 * A callback quoting it back is therefore evidence; one that does not is
 * ignored. See handleProviderCallback.
 *
 * It is generated here but handed out before the payout is sent, so the caller
 * can record it first. Generating it inside the request would leave a window —
 * request sent, id not yet written — in which a fast result would arrive
 * looking like a forgery and be ignored, stranding a payout that had in fact
 * gone through.
 */
export function newPayoutId(reference: string): string {
  return reference + '-' + randomBytes(16).toString('hex');
}

/**
 * Sends the payout request, and classifies the one failure that must never be
 * refunded.
 *
 * A non-2xx answer means Safaricom considered the request and declined it:
 * nothing is in flight, and handing the money back is right. A timeout or a
 * dropped connection means the request went out and we never heard — Safaricom
 * may be paying it right now. Refunding that is how a platform pays twice for
 * one withdrawal, so it is raised as its own code and the caller holds the
 * transaction instead of reversing it.
 */
async function sendPayout<T extends Json>(body: Json): Promise<T> {
  try {
    return await post<T>('/mpesa/b2c/v3/paymentrequest', body);
  } catch (err) {
    if (
      err instanceof PaymentError &&
      (err.code === 'PAYMENTS_TIMEOUT' || err.code === 'PAYMENTS_UNREACHABLE')
    ) {
      throw new PaymentError(
        'PAYOUT_INDETERMINATE',
        'Your withdrawal is being processed. We will confirm it shortly.',
        502,
        'The B2C request was sent and Safaricom did not answer, so whether the money ' +
          'left the paybill is unknown. The payout is being held rather than refunded. ' +
          'Check the M-Pesa statement and settle it in the console. Underlying: ' +
          (err.detail ?? err.message)
      );
    }
    throw err;
  }
}

export async function initiateB2CPayout(params: {
  phone: string;
  amount: number;
  reference: string;
  description: string;
  callbackUrl: string;
  name: string;
  /** Recorded by the caller before this is sent. See newPayoutId. */
  payoutId?: string;
}): Promise<ProviderTxn> {
  if (env.paymentsMock) return mockTxn('WITHDRAWAL', params.reference, params.amount);

  const c = paymentConfig.get();
  if (!c.initiatorName) {
    throw new PaymentError(
      'PAYMENTS_UNCONFIGURED',
      'Withdrawals are temporarily unavailable. Nothing has been taken from your balance.',
      503,
      'No B2C initiator name saved. Set it in the console under Payments.'
    );
  }

  const originator = params.payoutId || newPayoutId(params.reference);

  // Authenticate first, deliberately, before the payout request exists.
  //
  // post() would fetch a token itself, but then an OAuth hiccup and a timeout on
  // the payment request would arrive as the same error — and those two need
  // opposite handling. Nothing was sent in the first case, so the trader's money
  // must go straight back; something may have been sent in the second, so it
  // must not. Separating them here is what lets the caller tell them apart.
  await accessToken();

  const res = await sendPayout<{
    ConversationID?: string;
    OriginatorConversationID?: string;
    ResponseCode?: string;
    ResponseDescription?: string;
  }>({
    OriginatorConversationID: originator,
    InitiatorName: c.initiatorName,
    SecurityCredential: securityCredential(),
    // BusinessPayment, not PromotionPayment: this is a withdrawal of the
    // customer's own money, and the command id is what the recipient's SMS and
    // the operator's statement describe it as.
    CommandID: 'BusinessPayment',
    Amount: Math.round(params.amount),
    PartyA: c.shortcode,
    PartyB: msisdn(params.phone),
    Remarks: params.description.slice(0, 100),
    QueueTimeOutURL: params.callbackUrl,
    ResultURL: params.callbackUrl,
    Occasion: params.reference,
  });

  if (res.ResponseCode && String(res.ResponseCode) !== '0') {
    throw new PaymentError(
      'PAYMENTS_REJECTED',
      'Withdrawals are temporarily unavailable. Nothing has been taken from your balance.',
      502,
      'Daraja refused the payout: ' + res.ResponseCode + ' ' + (res.ResponseDescription ?? '')
    );
  }

  return {
    // The originator id, not Safaricom's ConversationID: it is the one that
    // carries the reference and the shared secret, and the one the result
    // quotes back.
    providerId: originator,
    status: 'PENDING',
    amount: Math.round(params.amount),
    reference: params.reference,
    receipt: null,
    resultCode: res.ResponseCode ?? null,
    resultDesc: res.ResponseDescription ?? null,
  };
}

// ------------------------------------------------------------ status reads
/**
 * Whether a kind can be read back from the API at all.
 *
 * Collections can: stkpushquery answers synchronously. Payouts cannot — the
 * only reliable channel is the result callback. Saying so explicitly is what
 * lets the wallet treat the two differently instead of assuming an unanswerable
 * query means failure.
 */
export function canVerify(kind: TxKind): boolean {
  return kind === 'DEPOSIT';
}

export async function getStatus(kind: TxKind, providerId: string): Promise<ProviderTxn | null> {
  if (env.paymentsMock) return null;
  if (kind !== 'DEPOSIT') return null;
  if (!providerId || providerId.startsWith('mock_')) return null;

  const ts = timestamp();
  try {
    const res = await post<{
      ResponseCode?: string;
      ResultCode?: string;
      ResultDesc?: string;
      MerchantRequestID?: string;
      CheckoutRequestID?: string;
    }>('/mpesa/stkpushquery/v1/query', {
      BusinessShortCode: paymentConfig.get().shortcode,
      Password: stkPassword(ts),
      Timestamp: ts,
      CheckoutRequestID: providerId,
    });

    if (res.ResultCode === undefined || res.ResultCode === null) return null;

    return {
      providerId,
      status: stkResult(String(res.ResultCode)),
      amount: 0,
      reference: '',
      // The query never returns the receipt — only the callback carries it — so
      // the caller keeps whatever the callback gave.
      receipt: null,
      resultCode: String(res.ResultCode),
      resultDesc: res.ResultDesc ?? null,
    };
  } catch (err) {
    // "Transaction is being processed" comes back as an error status while the
    // prompt is still on the handset, which is not a failure to report.
    const detail = err instanceof PaymentError ? err.detail ?? '' : (err as Error).message;
    if (/500\.001\.1001|being processed/i.test(detail)) return null;
    console.error('[daraja] status read failed:', detail.slice(0, 200));
    return null;
  }
}

/**
 * Daraja has no synchronous balance endpoint — the account balance API answers
 * to a callback — so the operator float is whatever the console says it is.
 * Returning null rather than guessing keeps that honest.
 */
export function walletBalance(): Promise<number | null> {
  return Promise.resolve(null);
}

// ---------------------------------------------------------------- webhooks
/** Pulls a named value out of an STK callback's metadata array. */
function metaItem(items: unknown, name: string): string | null {
  if (!Array.isArray(items)) return null;
  for (const raw of items) {
    const item = raw as { Name?: string; Value?: unknown };
    if (item && item.Name === name && item.Value !== undefined && item.Value !== null) {
      return String(item.Value);
    }
  }
  return null;
}

/** Pulls a named value out of a B2C result's parameter array. */
function resultParam(params: unknown, key: string): string | null {
  const container = params as { ResultParameter?: unknown } | undefined;
  const list = Array.isArray(container?.ResultParameter)
    ? container!.ResultParameter
    : container?.ResultParameter
      ? [container.ResultParameter]
      : [];
  for (const raw of list as unknown[]) {
    const item = raw as { Key?: string; Value?: unknown };
    if (item && item.Key === key && item.Value !== undefined && item.Value !== null) {
      return String(item.Value);
    }
  }
  return null;
}

/**
 * Reads a Daraja callback into a hint.
 *
 * Two completely different envelopes arrive on the same URL:
 *
 *   collections  { Body: { stkCallback: { CheckoutRequestID, ResultCode, … } } }
 *   payouts      { Result: { OriginatorConversationID, ResultCode, … } }
 *
 * The collection callback carries no account reference at all, so the reference
 * is recovered from the stored transaction by CheckoutRequestID. The payout
 * callback carries ours inside the originator id, which is also the thing that
 * proves the callback is genuine — see conversationId above.
 */
export function parseWebhook(body: Record<string, unknown>): WebhookHint | null {
  const stk = (body.Body as { stkCallback?: Record<string, unknown> } | undefined)?.stkCallback;
  if (stk && stk.CheckoutRequestID) {
    const code = String(stk.ResultCode ?? '');
    const meta = (stk.CallbackMetadata as { Item?: unknown } | undefined)?.Item;
    return {
      kind: 'DEPOSIT',
      // Recovered downstream from the provider id; the envelope has none.
      reference: '',
      providerId: String(stk.CheckoutRequestID),
      status: stkResult(code),
      receipt: metaItem(meta, 'MpesaReceiptNumber'),
      resultCode: code || null,
      resultDesc: (stk.ResultDesc as string | undefined) ?? null,
    };
  }

  const result = body.Result as Record<string, unknown> | undefined;
  if (result && result.OriginatorConversationID) {
    const originator = String(result.OriginatorConversationID);
    const code = String(result.ResultCode ?? '');
    return {
      kind: 'WITHDRAWAL',
      // `<reference>-<nonce>`; the reference is everything before the dash.
      reference: originator.split('-')[0] ?? '',
      providerId: originator,
      // A payout result is binary: 0 paid, anything else did not. Unlike a
      // collection there is no "still deciding" state to wait on, because the
      // handset is not involved.
      status: code === '0' ? 'SUCCESS' : 'FAILED',
      receipt:
        (result.TransactionID as string | undefined) ??
        resultParam(result.ResultParameters, 'TransactionReceipt'),
      resultCode: code || null,
      resultDesc: (result.ResultDesc as string | undefined) ?? null,
    };
  }

  return null;
}

/**
 * There is no body-level check to make: Daraja signs nothing and echoes no
 * shared secret. Saying so here, rather than inventing a check that looks like
 * one, keeps the real protection visible — the secret path token on the URL,
 * the mandatory re-read for collections, and the originator-id match for
 * payouts.
 */
export function challengeMatches(_body: Record<string, unknown>): boolean {
  return true;
}

// ------------------------------------------------------------ live check
export type ConnectionCheck = {
  ok: boolean;
  /** Each step, so a half-working configuration says which half. */
  steps: Array<{ name: string; ok: boolean; detail: string }>;
  summary: string;
};

/**
 * Proves the saved credentials actually work, without moving any money.
 *
 * Two things are genuinely verifiable this way:
 *
 *   - the consumer key and secret, by asking for a token. This is the whole of
 *     "is the connection up", and a wrong environment fails here too, because a
 *     sandbox key is not valid on the production host.
 *   - the shortcode and passkey together, by running a status query. The
 *     password in that request is built from both, so Daraja rejecting the
 *     password means one of them is wrong, while an error about the transaction
 *     itself means the pair was accepted — the transaction being asked about
 *     does not exist, which is the expected answer.
 *
 * What it cannot prove is that the paybill is yours and is live for this app.
 * Only a real prompt shows that, and the console offers one separately rather
 * than pretending this covers it.
 */
export async function checkConnection(): Promise<ConnectionCheck> {
  const c = paymentConfig.get();
  const steps: ConnectionCheck['steps'] = [];

  if (c.unreadable) {
    return {
      ok: false,
      steps: [{
        name: 'Stored credentials',
        ok: false,
        detail: 'They cannot be decrypted. CREDENTIALS_KEY or JWT_SECRET changed since ' +
          'they were saved — enter them again.',
      }],
      summary: 'The saved credentials cannot be read.',
    };
  }
  if (!c.consumerKey || !c.consumerSecret) {
    return {
      ok: false,
      steps: [{ name: 'Credentials', ok: false, detail: 'No consumer key and secret saved.' }],
      summary: 'Not configured yet.',
    };
  }

  resetToken();
  try {
    await accessToken(true);
    steps.push({
      name: 'Authentication',
      ok: true,
      detail: 'Daraja issued a token for the ' + c.environment + ' host.',
    });
  } catch (err) {
    steps.push({
      name: 'Authentication',
      ok: false,
      detail: err instanceof PaymentError && err.detail ? err.detail : (err as Error).message,
    });
    return { ok: false, steps, summary: 'The consumer key and secret were not accepted.' };
  }

  if (!c.shortcode || !c.passkey) {
    steps.push({
      name: 'Shortcode and passkey',
      ok: false,
      detail: 'Not saved yet, so deposits cannot be requested.',
    });
    return { ok: false, steps, summary: 'Authenticated, but the shortcode is incomplete.' };
  }

  const ts = timestamp();
  try {
    await post('/mpesa/stkpushquery/v1/query', {
      BusinessShortCode: c.shortcode,
      Password: stkPassword(ts),
      Timestamp: ts,
      // Deliberately a value that cannot exist. The answer we want is "no such
      // transaction", which is only reachable once the password was accepted.
      CheckoutRequestID: 'ws_CO_connection_check',
    });
    steps.push({
      name: 'Shortcode and passkey',
      ok: true,
      detail: 'Accepted by shortcode ' + c.shortcode + '.',
    });
  } catch (err) {
    const detail = err instanceof PaymentError && err.detail ? err.detail : (err as Error).message;
    // Wrong shortcode or passkey is reported as a bad password or a bad
    // shortcode; anything about the transaction means both were accepted.
    const credentialProblem = /invalid (password|businessshortcode)|400\.002\.02|wrong credentials/i.test(detail);
    steps.push({
      name: 'Shortcode and passkey',
      ok: !credentialProblem,
      detail: credentialProblem
        ? 'Rejected: ' + detail.slice(0, 220)
        : 'Accepted by shortcode ' + c.shortcode + '. ' +
          'Daraja answered about the test transaction, which is the expected reply.',
    });
    if (credentialProblem) {
      return { ok: false, steps, summary: 'The shortcode or the passkey is wrong.' };
    }
  }

  const payoutReady = Boolean(
    c.initiatorName && (c.securityCredential || (c.initiatorPassword && c.certificate))
  );
  steps.push({
    name: 'Payouts',
    ok: payoutReady,
    detail: payoutReady
      ? 'Initiator and security credential are saved. Whether Safaricom accepts them ' +
        'is only provable by a real payout.'
      : 'Not configured: withdrawals will be refused until the initiator name and the ' +
        'security credential are saved. Deposits are unaffected.',
  });

  return {
    ok: true,
    steps,
    summary: payoutReady
      ? 'Connected. Deposits and withdrawals are configured.'
      : 'Connected for deposits. Withdrawals still need the B2C initiator.',
  };
}

/**
 * A real prompt, for the operator's own number.
 *
 * The only complete proof that a paybill is live. It is a genuine collection of
 * a genuine amount into the operator's own shortcode, so it is never run
 * automatically and never as part of the check above — it happens when a person
 * presses the button, and the amount and destination are theirs.
 */
export async function sendTestPrompt(phone: string, amount: number, callbackUrl: string): Promise<{
  checkoutRequestId: string;
  customerMessage: string;
}> {
  const c = paymentConfig.get();
  const ts = timestamp();
  const to = msisdn(phone);

  const res = await post<{
    CheckoutRequestID?: string;
    CustomerMessage?: string;
    ResponseDescription?: string;
  }>('/mpesa/stkpush/v1/processrequest', {
    BusinessShortCode: c.shortcode,
    Password: stkPassword(ts),
    Timestamp: ts,
    TransactionType: c.shortcodeType === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
    Amount: Math.round(amount),
    PartyA: to,
    PartyB: c.shortcode,
    PhoneNumber: to,
    CallBackURL: callbackUrl,
    AccountReference: 'FPTEST',
    TransactionDesc: 'Fpesa connection test',
  });

  return {
    checkoutRequestId: res.CheckoutRequestID ?? '',
    customerMessage: res.CustomerMessage ?? res.ResponseDescription ?? 'Request accepted.',
  };
}

/**
 * The same authenticated plumbing, for the real-estate gateway
 * (estate-daraja.ts). Shared rather than copied, so one token cache and one
 * credential builder serve every call made with this shortcode.
 */
export const darajaInternals = { accessToken, post, timestamp, stkPassword, securityCredential, base };
