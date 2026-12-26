import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { UtilityTopup } from './utility-topup.js';

/**
 * The real-estate gateway: FPESA MarketSync's money through this paybill.
 *
 * ## Why it exists
 *
 * Safaricom gives a shortcode's C2B addresses to one system only, and the
 * Daraja app for this shortcode belongs to FPESA Markets. So FPESA MarketSync
 * (the rental platform) does not talk to Safaricom at all: it talks to this
 * gateway, and the gateway talks to Safaricom with FPESA Markets' credentials.
 *
 *   rent in    tenant pays the paybill -> Safaricom -> /api/gateway/paybill
 *              -> relayed to MarketSync, which says whether it is rent
 *   prompts    MarketSync asks for an STK prompt -> sent from this shortcode,
 *              Safaricom's answer relayed back
 *   money out  MarketSync asks for a bank payout (agent share, or the 0.5%
 *              fees) -> B2B from this shortcode, Safaricom's answer relayed back
 *
 * ## Why the books cannot mix
 *
 * Rent lives only in `estate_ledger`. It is never written to `transactions`,
 * so it can never appear in a trader's balance, in the book's cash, or in the
 * solvency guard's headroom. Payouts go the other way through
 * `fpesa_estate_reserve_payout`, which refuses any payout that rent already
 * received does not cover — trading money cannot leave through the estate
 * door either. A paybill payment carrying a trading reference is the
 * trading side's, and is never offered to MarketSync.
 *
 * ## Why it is written against interfaces
 *
 * The store and the Safaricom client are passed in. Production wires the
 * database and Daraja (estate-wiring.ts); the end-to-end test wires memory and
 * a stand-in Safaricom, so every path here can be exercised without moving a
 * shilling.
 */

export type LedgerStatus =
  | 'relaying' | 'claimed' | 'not_ours' | 'prompted' | 'declined' | 'merged'
  | 'reserved' | 'pending' | 'sent' | 'failed' | 'unknown'
  /** a receipt being confirmed with Safaricom before it counts / one Safaricom did not confirm */
  | 'verifying' | 'rejected';

export type RelayTarget = 'confirm' | 'stk' | 'result' | 'timeout';

export type LedgerRow = {
  id: string;
  direction: 'in' | 'out';
  kind: 'paybill' | 'stk' | 'payout';
  status: LedgerStatus;
  amount: number;
  /** Safaricom's charge on a payout: it leaves the paybill too */
  charge?: number;
  receipt: string | null;
  checkout_request_id: string | null;
  idempotency_key: string | null;
  conversation_id: string | null;
  originator_id: string | null;
  bill_ref: string | null;
  msisdn: string | null;
  paybill: string | null;
  account: string | null;
  remarks: string | null;
  return_url: string | null;
  timeout_url: string | null;
  payload: { target: RelayTarget; body: unknown } | null;
  relay_attempts: number;
  relay_error: string | null;
  relayed_at: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
};

export type GatewaySettings = {
  key_hash: string | null;
  key_hint: string | null;
  key_created_at: string | null;
  hook_token: string;
  enabled: boolean;
  confirm_url: string | null;
  validate_url: string | null;
  connected_at: string | null;
  c2b_registered_at: string | null;
  c2b_result: string | null;
  /** The paybill's own accounts as Safaricom last reported them */
  balance?: PaybillBalance | null;
  /** Safaricom's Pull Transactions API: the backup for paybill notices that never arrive */
  pull?: PullState | null;
};

/** How far back Pull may look: Safaricom keeps 48 hours, less an hour's margin. */
const PULL_WINDOW = 47 * 3600_000;
/** How often an unaccepted Pull registration is tried again. */
const PULL_RETRY = 15 * 60_000;
/** Pull labels that are money leaving the paybill or being undone: never rent. */
const NOT_INCOMING = /b2c|revers|charge|withdraw|settle|disburs|payout/i;
/** Unfamiliar labels checked with Safaricom per look; the rest wait for the next one. */
const PULL_CHECKS = 10;

export type PullState = {
  registeredAt?: string | null;
  nominated?: string | null;
  cursor?: string | null;
  lastAt?: string | null;
  lastResult?: string | null;
  found?: number;
};

export type PaybillBalance = {
  status: 'asked' | 'ok' | 'failed';
  at: string;
  conv?: string | null;
  message?: string;
  accounts?: Array<{ name: string; available: number }>;
};

export type Totals = {
  received: number; relaying: number; paidOut: number; inFlight: number; available: number; unclaimed: number;
  charges?: number;
};

export interface EstateStore {
  settings(): Promise<GatewaySettings>;
  saveSettings(patch: Partial<GatewaySettings>): Promise<void>;
  /** A reference the trading side issued (deposit, withdrawal, float top-up). */
  isTradingReference(ref: string): Promise<boolean>;
  /** A receipt the trading side already holds (a trader's deposit). */
  isTradingReceipt(receipt: string): Promise<boolean>;
  byReceipt(receipt: string): Promise<LedgerRow | null>;
  byCheckout(id: string): Promise<LedgerRow | null>;
  byConversation(ids: string[]): Promise<LedgerRow | null>;
  byKey(key: string): Promise<LedgerRow | null>;
  /** Inserts, or returns the row already holding the same receipt / checkout id. */
  insert(row: Partial<LedgerRow>): Promise<{ row: LedgerRow; created: boolean }>;
  update(id: string, patch: Partial<LedgerRow>): Promise<void>;
  /** Throws EstateError FUNDS_SHORT when rent on hand does not cover it. */
  reservePayout(p: {
    key: string; amount: number; paybill: string; account: string; remarks: string;
    resultUrl: string; timeoutUrl: string; charge: number;
  }): Promise<{ row: LedgerRow; created: boolean }>;
  totals(): Promise<Totals>;
  dueRelays(limit: number): Promise<LedgerRow[]>;
  recent(limit: number): Promise<LedgerRow[]>;
  /** When Safaricom last sent a paybill notice for rent by itself (recovered ones do not count). */
  lastNotice(): Promise<string | null>;
  byId(id: string): Promise<LedgerRow | null>;
}

/** What the Safaricom side must do. Errors carry `sure`: Safaricom definitely did not act. */
export interface EstateMpesa {
  status(): { shortcode: string; environment: string; collect: boolean; payout: boolean };
  stkPush(p: { phone: string; amount: number; account: string; description: string; callbackUrl: string }): Promise<Record<string, unknown>>;
  stkQuery(checkoutRequestId: string): Promise<Record<string, unknown>>;
  b2b(p: { amount: number; paybill: string; account: string; remarks: string; resultUrl: string; timeoutUrl: string }): Promise<Record<string, unknown>>;
  /** To an M-Pesa number (B2C). Answers like b2b: ResponseCode, ConversationID, OriginatorConversationID. */
  b2c(p: { amount: number; phone: string; remarks: string; resultUrl: string; reference: string }): Promise<Record<string, unknown>>;
  registerC2B(p: { confirmUrl: string; validateUrl: string }): Promise<{ ok: boolean; already: boolean; message: string; raw?: string }>;
  /** Pull Transactions: registered once, then asked for the paybill's payments in a time window. */
  pullRegister(p: { nominatedNumber: string; callbackUrl: string }): Promise<Record<string, unknown>>;
  pullQuery(p: { start: string; end: string; offset: number }): Promise<Record<string, unknown>>;
  /** Asks Safaricom for the paybill's account balances; the answer comes to resultUrl. */
  balance(p: { resultUrl: string; timeoutUrl: string }): Promise<Record<string, unknown>>;
  /** Asks Safaricom about one receipt; the answer comes to resultUrl. */
  transactionStatus(p: { receipt: string; resultUrl: string; timeoutUrl: string }): Promise<Record<string, unknown>>;
}

export class EstateError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

/** Thrown by an EstateMpesa when Safaricom may have acted (timeout, no answer). */
export class MpesaUnclear extends Error {}

/** One M-Pesa payout at most; larger sums are sent in parts by MarketSync. */
export const MAX_PAYOUT = 250_000;

/** "DebitPartyCharges": e.g. "Business Pay Bill Charge|KES|52.00" — the last figure is the charge. */
function chargeFrom(r: Record<string, unknown>): number | null {
  const c = r.ResultParameters as { ResultParameter?: unknown } | undefined;
  const v = c?.ResultParameter;
  const list = (Array.isArray(v) ? v : v ? [v] : []) as Array<{ Key?: string; Value?: unknown }>;
  const raw = list.find((x) => x?.Key === 'DebitPartyCharges')?.Value;
  if (raw === undefined || raw === null || raw === '') return null;
  const nums = String(raw).match(/\d+(?:\.\d+)?/g);
  if (!nums) return null;
  const n = Number(nums[nums.length - 1]);
  return Number.isFinite(n) && n >= 0 && n < 10_000 ? Math.round(n * 100) / 100 : null;
}

export type GatewayOptions = {
  /** The public address of the trading deployment, which Safaricom calls. */
  publicBase: () => string;
  /** Where paybill notices go, when it is not publicBase: the same deployment under a neutral name. */
  noticeBase?: () => string;
  /** Relays to MarketSync. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Only for the local test: lets http://localhost addresses through. */
  allowInsecureUrls?: boolean;
  relayTimeoutMs?: number;
};

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Account numbers are compared without spaces, dashes or case. */
const cleanRef = (s: unknown): string => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export class EstateGateway {
  private fetchImpl: typeof fetch;
  /** Moves money back to Utility when a phone payout is short (utility-topup.ts) */
  private topup: UtilityTopup | null = null;

  constructor(
    private store: EstateStore,
    private mpesa: EstateMpesa,
    private opts: GatewayOptions
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  useTopup(t: UtilityTopup): void {
    this.topup = t;
  }

  /** Console: the automatic Working -> Utility top-up, on or off. */
  async setUtilityTopup(on: boolean): Promise<void> {
    await this.topup?.setOn(on);
  }

  async onMoveAnswer(body: Record<string, unknown>, timedOut: boolean): Promise<void> {
    await this.topup?.onMoveAnswer(body, timedOut);
  }

  // ------------------------------------------------------------ addresses
  async hookUrls(): Promise<{ stk: string; result: string; timeout: string; confirm: string; validate: string; txResult: string; txTimeout: string; balResult: string; balTimeout: string; moveResult: string; moveTimeout: string; pull: string }> {
    const s = await this.store.settings();
    const base = this.opts.publicBase().replace(/\/+$/, '');
    // No "mpesa" or "safaricom" in any of these: Safaricom refuses to
    // register addresses that contain them.
    const estate = base + '/api/gateway/estate/hook/' + s.hook_token;
    const neutral = (this.opts.noticeBase?.() ?? '').replace(/\/+$/, '');
    const paybill = neutral ? neutral + '/api/gateway/in/' + s.hook_token : base + '/api/gateway/paybill/' + s.hook_token;
    return {
      stk: estate + '/stk',
      result: estate + '/payout/result',
      timeout: estate + '/payout/timeout',
      txResult: estate + '/receipt/result',
      txTimeout: estate + '/receipt/timeout',
      balResult: estate + '/balance/result',
      balTimeout: estate + '/balance/timeout',
      moveResult: estate + '/move/result',
      moveTimeout: estate + '/move/timeout',
      pull: estate + '/pull',
      confirm: paybill + '/confirm',
      validate: paybill + '/validate',
    };
  }

  async hookTokenMatches(token: string): Promise<boolean> {
    const s = await this.store.settings();
    const a = Buffer.from(String(token ?? ''));
    const b = Buffer.from(s.hook_token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private checkUrl(raw: unknown, label: string): string {
    const value = String(raw ?? '').trim();
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      throw new EstateError('BAD_URL', label + ' is not a web address');
    }
    const local = /^(localhost|127\.0\.0\.1)$/.test(u.hostname);
    if (u.protocol === 'https:' && !local) return value;
    if (this.opts.allowInsecureUrls && local) return value;
    throw new EstateError('BAD_URL', label + ' must be a public https address');
  }

  /** Answers go only to the system that connected: same host as its confirmation hook. */
  private async checkReturnUrl(raw: unknown, label: string): Promise<string> {
    const url = this.checkUrl(raw, label);
    const s = await this.store.settings();
    if (!s.confirm_url) throw new EstateError('NOT_CONNECTED', 'Connect first (POST /connect)', 409);
    if (new URL(url).host !== new URL(s.confirm_url).host) {
      throw new EstateError('BAD_URL', label + ' must be on the connected host ' + new URL(s.confirm_url).host);
    }
    return url;
  }

  // ---------------------------------------------------------- connect key
  /** Bearer key check for calls from MarketSync. */
  async authenticate(header: string | undefined): Promise<void> {
    const s = await this.store.settings();
    const key = String(header ?? '').replace(/^Bearer\s+/i, '').trim();
    if (!s.key_hash || !key) throw new EstateError('UNAUTHORISED', 'Connect key missing or wrong', 401);
    const a = Buffer.from(sha256(key));
    const b = Buffer.from(s.key_hash);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new EstateError('UNAUTHORISED', 'Connect key missing or wrong', 401);
    }
    if (!s.enabled) {
      throw new EstateError('GATEWAY_OFF', 'The FPESA Markets operator has not switched the real-estate gateway on', 403);
    }
  }

  /** Console: a new key, shown once. The old one stops working at once. */
  async newKey(): Promise<{ key: string; hint: string }> {
    const key = 'fpk_' + randomBytes(32).toString('base64url');
    const hint = key.slice(-4);
    await this.store.saveSettings({ key_hash: sha256(key), key_hint: hint, key_created_at: new Date().toISOString() });
    return { key, hint };
  }

  async setEnabled(on: boolean): Promise<void> {
    await this.store.saveSettings({ enabled: on });
  }

  // --------------------------------------------------------------- status
  async status(): Promise<Record<string, unknown>> {
    const s = await this.store.settings();
    const m = this.mpesa.status();
    return {
      shortcode: m.shortcode,
      environment: m.environment,
      prompts: m.collect,
      payouts: m.payout,
      enabled: s.enabled,
      connectedAt: s.connected_at,
      paybillRegisteredAt: s.c2b_registered_at,
      paybillResult: s.c2b_result,
      // Registered is not the same as arriving: Safaricom can hold our addresses and still call nobody
      lastNoticeAt: await this.store.lastNotice().catch(() => null),
      pull: { on: !!s.pull?.registeredAt, lastAt: s.pull?.lastAt ?? null, lastResult: s.pull?.lastResult ?? null },
      totals: await this.store.totals(),
      balance: s.balance ?? null,
    };
  }

  // ---------------------------------------------------------- paybill balance
  /**
   * The paybill's real accounts. It matters which: bank payouts (B2B) are paid
   * from the Working account, phone payouts (B2C) from the Utility account,
   * and paybill payments land in Utility — so a bank payout can be refused for
   * money while the rent sits one account over.
   */
  async requestBalance(): Promise<PaybillBalance> {
    const h = await this.hookUrls();
    let next: PaybillBalance;
    try {
      const res = await this.mpesa.balance({ resultUrl: h.balResult, timeoutUrl: h.balTimeout });
      next = String(res.ResponseCode ?? '0') === '0'
        ? { status: 'asked', at: new Date().toISOString(), conv: String(res.OriginatorConversationID ?? res.ConversationID ?? '') || null }
        : { status: 'failed', at: new Date().toISOString(), message: String(res.ResponseDescription ?? 'Safaricom refused').slice(0, 250) };
    } catch (err) {
      next = { status: 'failed', at: new Date().toISOString(), message: this.asRefusal(err).message.slice(0, 250) };
    }
    await this.store.saveSettings({ balance: next });
    return next;
  }

  // ------------------------------------------------ pulling missed payments
  /**
   * Safaricom does not always send paybill notices. The Pull Transactions API
   * lets the gateway ask instead: every minute, the payments of the last few
   * minutes, each handed to the same path as a notice (trading references
   * stay with trading; a receipt already here is not counted twice).
   */
  async registerPull(nominatedIn: unknown): Promise<PullState> {
    const nominated = String(nominatedIn ?? '').replace(/\D/g, '').replace(/^0(?=[17]\d{8}$)/, '254');
    if (!/^254[17]\d{8}$/.test(nominated)) throw new EstateError('BAD_PHONE', 'Enter the paybill\'s nominated M-Pesa number, e.g. 0712345678');
    const h = await this.hookUrls();
    const s = await this.store.settings();
    let next: PullState;
    try {
      const res = await this.mpesa.pullRegister({ nominatedNumber: nominated, callbackUrl: h.pull });
      // Safaricom says success as ResponseCode or ResponseStatus 0 / 1000, or in the description
      const codes = [res.ResponseCode, res.ResponseStatus].map((v) => String(v ?? ''));
      const ok = codes.includes('0') || codes.includes('1000') || /success/i.test(String(res.ResponseDescription ?? ''));
      next = { ...(s.pull ?? {}), nominated, lastAt: new Date().toISOString(),
        registeredAt: ok ? new Date().toISOString() : s.pull?.registeredAt ?? null,
        // Safaricom keeps 48 hours: the first look goes back as far as it can
        cursor: s.pull?.registeredAt && s.pull.cursor ? s.pull.cursor : new Date(Date.now() - PULL_WINDOW).toISOString(),
        lastResult: (ok ? 'Registered. ' : 'Not registered. ') + 'Safaricom replied: ' + JSON.stringify(res).slice(0, 220) };
    } catch (err) {
      next = { ...(s.pull ?? {}), nominated, lastAt: new Date().toISOString(), lastResult: 'Safaricom refused: ' + this.asRefusal(err).message.slice(0, 220) };
    }
    await this.store.saveSettings({ pull: next });
    return next;
  }

  /** From the sweep: the payments since the last look, as notices. */
  async pullOnce(): Promise<{ tried: number; found: number; checking?: number; skipped?: Record<string, number> }> {
    const s = await this.store.settings();
    const p = s.pull;
    if (!p?.registeredAt) {
      // Safaricom adds Pull to an app by hand. Keep asking, so it starts by itself the day they do.
      if (!p?.nominated || Date.now() - (Date.parse(p.lastAt ?? '') || 0) < PULL_RETRY) return { tried: 0, found: 0 };
      if (!(await this.registerPull(p.nominated)).registeredAt) return { tried: 0, found: 0 };
      return this.pullOnce();
    }
    const now = Date.now();
    // Overlap by 3 minutes so a payment on the edge is never missed (duplicates are ignored)
    const from = Math.max(Date.parse(p.cursor ?? '') - 180_000 || now - 3600_000, now - PULL_WINDOW);
    const eat = (ms: number) => {
      const d = new Date(ms + 3 * 3600_000);
      const z = (n: number) => String(n).padStart(2, '0');
      return d.getUTCFullYear() + '-' + z(d.getUTCMonth() + 1) + '-' + z(d.getUTCDate()) + ' ' + z(d.getUTCHours()) + ':' + z(d.getUTCMinutes()) + ':' + z(d.getUTCSeconds());
    };
    let found = 0, tried = 0, checking = 0, last = '', waiting = false;
    // Kinds not counted as rent are named, not dropped in silence
    const skipped: Record<string, number> = {};
    try {
      for (let offset = 0, page = 0; page < 5; page++) {
        const res = await this.mpesa.pullQuery({ start: eat(from), end: eat(now), offset });
        last = String(res.ResponseMessage ?? res.ResponseDescription ?? '');
        const raw = res.Response as unknown;
        const items = (Array.isArray(raw) ? raw.flat(2) : []) as Array<Record<string, unknown>>;
        if (!items.length) break;
        for (const it of items) {
          tried++;
          const type = String(it.transactiontype ?? it.transactionType ?? '');
          const amount = Math.round(Number(it.amount));
          if (!/c2b/i.test(type) || !(amount >= 1)) {
            // A payment from a bank app reaches the paybill from the bank's own business
            // number, so its label may differ. The label is not trusted either way: Safaricom
            // is asked about the receipt, and only money it says was paid INTO this paybill counts.
            const receipt = String(it.transactionId ?? '').trim().toUpperCase();
            if (amount >= 1 && receipt && !NOT_INCOMING.test(type)) {
              const known = await this.store.byReceipt(receipt);
              // Recorded, being checked, refused, or our own payout. Only a check Safaricom never answered is asked again.
              if (known && !(known.direction === 'in' && known.status === 'rejected' && /timed out|did not answer/i.test(known.note ?? ''))) continue;
              if (checking >= PULL_CHECKS) { waiting = true; continue; }
              const asked = await this.claim({
                receipt, account: String(it.billreference ?? it.billReference ?? '').trim() || '-', amount, strict: false,
                payerName: String(it.sender ?? ''), msisdn: String(it.msisdn ?? ''),
                transTime: String(it.trxDate ?? '').replace(/\D/g, '').slice(0, 14),
              }).then(() => true, () => false);
              if (asked) { checking++; continue; }
            }
            const kind = type.slice(0, 40) || 'no type';
            skipped[kind] = (skipped[kind] ?? 0) + 1;
            continue;
          }
          const before = await this.store.byReceipt(String(it.transactionId ?? '').toUpperCase());
          await this.onPaybillConfirm({
            TransactionType: 'Pay Bill', TransID: String(it.transactionId ?? ''), TransAmount: String(amount),
            BillRefNumber: String(it.billreference ?? it.billReference ?? ''), MSISDN: String(it.msisdn ?? ''),
            TransTime: String(it.trxDate ?? '').replace(/\D/g, '').slice(0, 14), BusinessShortCode: this.mpesa.status().shortcode,
            FirstName: String(it.sender ?? '').slice(0, 60), RecoveredBy: 'pull',
          });
          if (!before && (await this.store.byReceipt(String(it.transactionId ?? '').toUpperCase()))) found++;
        }
        if (items.length < 100) break;
        offset += items.length;
      }
      await this.store.saveSettings({ pull: { ...p, ...(waiting ? {} : { cursor: new Date(now).toISOString() }), lastAt: new Date(now).toISOString(), found: (p.found ?? 0) + found, lastResult: 'Checked ' + tried + ' payments' + (found ? ', ' + found + ' new' : '') + (checking ? ', ' + checking + ' being confirmed' : '')
        + (Object.keys(skipped).length ? ', skipped ' + Object.entries(skipped).slice(0, 4).map(([k, n]) => n + ' ' + k).join(', ') : '') + (last ? ' (' + last.slice(0, 80) + ')' : '') } });
    } catch (err) {
      await this.store.saveSettings({ pull: { ...p, lastAt: new Date(now).toISOString(), lastResult: 'Safaricom refused: ' + this.asRefusal(err).message.slice(0, 200) } });
    }
    return { tried, found, ...(checking ? { checking } : {}), ...(Object.keys(skipped).length ? { skipped } : {}) };
  }


  async onBalanceAnswer(body: Record<string, unknown>, timedOut: boolean): Promise<void> {
    const r = body?.Result as Record<string, unknown> | undefined;
    if (!r) return;
    const s = await this.store.settings();
    const ids = [r.OriginatorConversationID, r.ConversationID].map((v) => String(v ?? ''));
    if (s.balance?.conv && !ids.includes(s.balance.conv)) return; // an older question
    const at = new Date().toISOString();
    if (timedOut || String(r.ResultCode) !== '0') {
      await this.store.saveSettings({ balance: { status: 'failed', at, message: (timedOut ? 'Safaricom timed out — ask again' : 'Safaricom: ' + String(r.ResultDesc ?? 'refused')).slice(0, 250) } });
      return;
    }
    const c = r.ResultParameters as { ResultParameter?: unknown } | undefined;
    const v = c?.ResultParameter;
    const list = (Array.isArray(v) ? v : v ? [v] : []) as Array<{ Key?: string; Value?: unknown }>;
    const raw = String(list.find((x) => x?.Key === 'AccountBalance')?.Value ?? '');
    // "Working Account|KES|1000.00|1000.00|0.00|0.00&Utility Account|KES|…"
    const accounts = raw.split('&').map((part) => part.split('|')).filter((p) => p.length >= 3)
      .map((p) => ({ name: String(p[0]).trim(), available: Math.round(Number(p[2]) * 100) / 100 || 0 }));
    await this.store.saveSettings({ balance: { status: 'ok', at, accounts } });
  }

  /** MarketSync says where its paybill hooks are. Saved; anything waiting is sent. */
  async connect(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const confirm = this.checkUrl(body.confirmUrl, 'confirmUrl');
    const validate = body.validateUrl ? this.checkUrl(body.validateUrl, 'validateUrl') : null;
    await this.store.saveSettings({ confirm_url: confirm, validate_url: validate, connected_at: new Date().toISOString() });
    // Rent that arrived before MarketSync was connected was kept; send it now.
    await this.retryRelays(20).catch(() => undefined);
    return this.status();
  }

  // -------------------------------------------------------------- prompts
  async stk(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const amount = Math.round(Number(body.amount));
    const account = cleanRef(body.account).slice(0, 12);
    const phone = String(body.phone ?? '').trim();
    const returnUrl = await this.checkReturnUrl(body.returnUrl, 'returnUrl');
    if (!Number.isFinite(amount) || amount < 1) throw new EstateError('BAD_AMOUNT', 'Amount must be at least 1');
    if (!account) throw new EstateError('BAD_ACCOUNT', 'Account is required');
    if (!/\d{9,12}/.test(phone.replace(/\D/g, ''))) throw new EstateError('BAD_PHONE', 'Phone number is not valid');
    if (await this.store.isTradingReference(account)) {
      throw new EstateError('TRADING_REFERENCE', 'That account belongs to FPESA Markets trading');
    }
    if (!this.mpesa.status().collect) {
      throw new EstateError('PROMPTS_OFF', 'M-Pesa prompts are not set up on FPESA Markets yet', 503);
    }
    const hooks = await this.hookUrls();
    let res: Record<string, unknown>;
    try {
      res = await this.mpesa.stkPush({
        phone, amount, account, description: String(body.description ?? 'Rent').slice(0, 13), callbackUrl: hooks.stk,
      });
    } catch (err) {
      throw this.asRefusal(err);
    }
    const checkout = String(res.CheckoutRequestID ?? '');
    if (!checkout) throw new EstateError('REFUSED', String(res.ResponseDescription ?? 'Safaricom did not accept the prompt'), 400);
    await this.store.insert({
      direction: 'in', kind: 'stk', status: 'prompted', amount, checkout_request_id: checkout,
      bill_ref: account, msisdn: phone, return_url: returnUrl,
    });
    return res;
  }

  async stkQuery(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = String(body.checkoutRequestId ?? '');
    const row = id ? await this.store.byCheckout(id) : null;
    // Only prompts sent for MarketSync can be asked about through here.
    if (!row) throw new EstateError('NOT_FOUND', 'No such prompt', 404);
    try {
      return await this.mpesa.stkQuery(id);
    } catch (err) {
      throw this.asRefusal(err);
    }
  }

  // ------------------------------------------------------------ money out
  /**
   * A bank payout for MarketSync. Answers like Safaricom would: 200 with the
   * conversation ids when accepted; 4xx when it definitely did not go; 504
   * when Safaricom did not say — MarketSync then holds it for a person to
   * check, exactly as it does when it talks to Safaricom itself.
   */
  async payout(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const key = String(body.key ?? '').trim();
    const amount = Math.round(Number(body.amount));
    // To an M-Pesa number (B2C) instead of a bank paybill (B2B)
    const toPhone = body.channel === 'mpesa';
    const phone = String(body.phone ?? '').replace(/\D/g, '').replace(/^0(?=[17]\d{8}$)/, '254');
    if (toPhone && !/^254[17]\d{8}$/.test(phone)) throw new EstateError('BAD_PHONE', 'The M-Pesa number must look like 2547XXXXXXXX');
    const paybill = toPhone ? 'MPESA' : String(body.paybill ?? '').trim();
    const account = toPhone ? phone : String(body.account ?? '').trim().slice(0, 13);
    const remarks = String(body.remarks ?? 'Payout').slice(0, 100);
    // What Safaricom will charge on top, as MarketSync expects it: held back with the payout
    const charge = Math.max(0, Math.round(Number(body.charge ?? 0)) || 0);
    if (amount > MAX_PAYOUT) throw new EstateError('TOO_LARGE', 'One M-Pesa payout can be at most KES ' + MAX_PAYOUT.toLocaleString('en-KE') + '; send it in parts', 400);
    const resultUrl = await this.checkReturnUrl(body.resultUrl, 'resultUrl');
    const timeoutUrl = await this.checkReturnUrl(body.timeoutUrl, 'timeoutUrl');
    if (key.length < 8) throw new EstateError('BAD_KEY', 'Every payout needs its own key (8+ characters)');
    if (!toPhone && !/^\d{5,7}$/.test(paybill)) throw new EstateError('BAD_PAYBILL', 'The bank paybill must be 5 to 7 digits');
    if (!account) throw new EstateError('BAD_ACCOUNT', 'The bank account number is required');
    if (!this.mpesa.status().payout) {
      throw new EstateError('PAYOUTS_OFF', 'Payouts are not set up on FPESA Markets yet (initiator and security credential)', 409);
    }

    const { row, created } = await this.store.reservePayout({ key, amount, paybill, account, remarks, resultUrl, timeoutUrl, charge });
    if (!created) return this.replay(row);

    let res: Record<string, unknown>;
    try {
      const h = await this.hookUrls();
      res = toPhone
        ? await this.mpesa.b2c({ amount, phone, remarks, resultUrl: h.result, reference: 'E' + createHash('sha256').update(key).digest('hex').slice(0, 10).toUpperCase() })
        : await this.mpesa.b2b({ amount, paybill, account, remarks, resultUrl: h.result, timeoutUrl: h.timeout });
    } catch (err) {
      if (err instanceof MpesaUnclear) {
        await this.store.update(row.id, { status: 'unknown', note: String(err.message).slice(0, 300) });
        throw new EstateError('UNCLEAR', 'Safaricom did not answer; this payout is held until it is checked', 504);
      }
      const refusal = this.asRefusal(err);
      await this.store.update(row.id, { status: 'failed', note: refusal.message.slice(0, 300) });
      throw refusal;
    }
    if (String(res.ResponseCode ?? '') !== '0') {
      const why = String(res.ResponseDescription ?? 'Safaricom refused the payout');
      await this.store.update(row.id, { status: 'failed', note: why.slice(0, 300) });
      throw new EstateError('REFUSED', why, 400);
    }
    await this.store.update(row.id, {
      status: 'pending',
      conversation_id: String(res.ConversationID ?? '') || null,
      originator_id: String(res.OriginatorConversationID ?? '') || null,
    });
    return res;
  }

  /**
   * MarketSync lost the answer to a payout request (its function was cut off,
   * say): what really happened to it, by its key. "missing" means it never
   * reached the gateway, so nothing was sent.
   */
  async payoutStatus(body: Record<string, unknown>): Promise<{ status: LedgerStatus | 'missing'; note: string | null; receipt: string | null; conversationId: string | null; charge: number }> {
    const key = String(body.key ?? '').trim();
    if (key.length < 8) throw new EstateError('BAD_KEY', 'key is required');
    const row = await this.store.byKey(key);
    if (!row || row.direction !== 'out') return { status: 'missing', note: null, receipt: null, conversationId: null, charge: 0 };
    return { status: row.status, note: row.note ?? null, receipt: row.receipt, conversationId: row.conversation_id ?? row.originator_id, charge: Number(row.charge ?? 0) };
  }

  /** The same key again (a retry of a request whose answer was lost). */
  private replay(row: LedgerRow): Record<string, unknown> {
    if (row.status === 'pending' || row.status === 'sent') {
      return { ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.', ConversationID: row.conversation_id, OriginatorConversationID: row.originator_id };
    }
    if (row.status === 'failed') throw new EstateError('REFUSED', row.note ?? 'This payout was refused', 400);
    throw new EstateError('UNCLEAR', 'This payout is still being checked', 504);
  }

  /** MarketSync (or the console) checked the statement: it went, or it did not. */
  async resolvePayout(body: { ids?: unknown; id?: unknown; key?: unknown; outcome?: unknown; note?: unknown }): Promise<{ status: LedgerStatus }> {
    const outcome = body.outcome === 'sent' ? 'sent' : body.outcome === 'failed' ? 'failed' : null;
    if (!outcome) throw new EstateError('BAD_OUTCOME', 'outcome must be sent or failed');
    // By ledger id (console), or by MarketSync's ids: Safaricom's conversation
    // ids when it answered, else the payout's own key (an unanswered request has no ids).
    const ids = (Array.isArray(body.ids) ? body.ids : [body.ids]).filter(Boolean).map(String);
    const row = body.id
      ? await this.store.byId(String(body.id))
      : (ids.length ? await this.store.byConversation(ids) : null) ?? (body.key ? await this.store.byKey(String(body.key)) : null);
    if (!row || row.direction !== 'out') throw new EstateError('NOT_FOUND', 'No such payout', 404);
    if (row.status === 'sent' || (row.status === 'failed' && outcome === 'failed')) return { status: row.status };
    await this.store.update(row.id, { status: outcome, note: String(body.note ?? 'Settled by hand').slice(0, 300) });
    return { status: outcome };
  }

  private asRefusal(err: unknown): EstateError {
    if (err instanceof EstateError) return err;
    const e = err as { message?: string; detail?: string | null; status?: number };
    const text = String(e?.detail ?? e?.message ?? 'Safaricom refused the request');
    return new EstateError('REFUSED', text.slice(0, 300), 400);
  }

  // --------------------------------------------------- Safaricom's answers
  async onStkCallback(body: Record<string, unknown>): Promise<void> {
    const cb = (body?.Body as { stkCallback?: Record<string, unknown> } | undefined)?.stkCallback;
    if (!cb) return;
    const row = await this.store.byCheckout(String(cb.CheckoutRequestID ?? ''));
    if (!row) return; // a trading deposit; the wallet's own webhook has it
    const ok = String(cb.ResultCode) === '0';
    const items = ((cb.CallbackMetadata as { Item?: Array<{ Name?: string; Value?: unknown }> } | undefined)?.Item) ?? [];
    const item = (n: string) => items.find((i) => i?.Name === n)?.Value;
    const receipt = ok ? String(item('MpesaReceiptNumber') ?? '').toUpperCase() || null : null;
    let status: LedgerStatus = ok ? 'claimed' : 'declined';
    // The same money may already be here as a paybill confirmation: count it once.
    if (receipt) {
      const twin = await this.store.byReceipt(receipt);
      if (twin && twin.id !== row.id) status = 'merged';
    }
    await this.store.update(row.id, {
      status,
      receipt: status === 'merged' ? null : receipt,
      amount: ok ? Math.round(Number(item('Amount') ?? row.amount)) : row.amount,
      note: status === 'merged' ? 'Same payment as receipt ' + receipt : ok ? null : String(cb.ResultDesc ?? '').slice(0, 300),
      payload: { target: 'stk', body },
    });
    await this.relay(row.id);
  }

  async onPayoutAnswer(body: Record<string, unknown>, timedOut: boolean): Promise<void> {
    const r = body?.Result as Record<string, unknown> | undefined;
    if (!r) return;
    const row = await this.store.byConversation([r.OriginatorConversationID, r.ConversationID].map((v) => String(v ?? '')).filter(Boolean));
    if (!row || row.direction !== 'out') return;
    // A phone payout sent again has a new id of ours; the first try's result, repeated, is old news.
    const ours = String(r.OriginatorConversationID ?? '');
    if (row.paybill === 'MPESA' && ours && row.originator_id && ours !== row.originator_id) return;
    // Refused only because Utility is short: move the money there and send it again.
    if (!timedOut && String(r.ResultCode) === '1' && row.paybill === 'MPESA' && row.status === 'pending' && this.topup) {
      const taken = await this.topup.take('estate', row.id, row.amount, body).catch((e) => {
        console.error('[gateway] top-up failed:', e);
        return false;
      });
      if (taken) return;
    }
    await this.applyPayoutAnswer(row, r, body, timedOut);
  }

  /** The top-up did not work: the refusal stands. */
  async applyRefusal(result: unknown): Promise<void> {
    const body = (result ?? {}) as Record<string, unknown>;
    const r = body.Result as Record<string, unknown> | undefined;
    const row = r ? await this.store.byConversation([r.OriginatorConversationID, r.ConversationID].map((v) => String(v ?? '')).filter(Boolean)) : null;
    if (r && row && row.status === 'pending') await this.applyPayoutAnswer(row, r, body, false);
  }

  /** Utility has been topped up: the same payout once more, on the same ledger row. */
  async resendPhonePayout(id: string): Promise<void> {
    const row = await this.store.byId(id);
    if (!row || row.status !== 'pending' || row.paybill !== 'MPESA' || !row.account) return;
    // "Not known" before it leaves: if this is cut off, a person checks and nobody pays twice.
    await this.store.update(row.id, { status: 'unknown', note: 'Sending again after topping up Utility' });
    const h = await this.hookUrls();
    const key = row.idempotency_key ?? row.id;
    try {
      const res = await this.mpesa.b2c({
        amount: row.amount, phone: row.account, remarks: row.remarks ?? 'Payout', resultUrl: h.result,
        reference: 'E' + createHash('sha256').update(key + ':again').digest('hex').slice(0, 10).toUpperCase(),
      });
      if (String(res.ResponseCode ?? '') !== '0') throw new EstateError('REFUSED', String(res.ResponseDescription ?? 'Safaricom refused the payout'));
      // conversation_id stays the first one: it is the id MarketSync knows this payout by.
      await this.store.update(row.id, { status: 'pending', originator_id: String(res.OriginatorConversationID ?? '') || null, note: 'Sent again after topping up Utility' });
    } catch (err) {
      if (err instanceof MpesaUnclear) {
        await this.store.update(row.id, { note: ('Sent again, no answer: ' + err.message).slice(0, 300) });
        return;
      }
      const why = this.asRefusal(err).message;
      const body = { Result: { ResultType: 0, ResultCode: 1, ResultDesc: why, ConversationID: row.conversation_id, OriginatorConversationID: row.conversation_id } };
      await this.applyPayoutAnswer(row, body.Result, body, false);
    }
  }

  private async applyPayoutAnswer(row: LedgerRow, r: Record<string, unknown>, bodyIn: Record<string, unknown>, timedOut: boolean): Promise<void> {
    // MarketSync knows the payout by its first id, whichever try Safaricom is answering.
    const body = row.paybill === 'MPESA' && row.conversation_id && row.originator_id && row.originator_id !== row.conversation_id
      ? { ...bodyIn, Result: { ...r, ConversationID: row.conversation_id, OriginatorConversationID: row.conversation_id } }
      : bodyIn;
    const status: LedgerStatus = timedOut ? 'failed' : String(r.ResultCode) === '0' ? 'sent' : 'failed';
    // Safaricom repeats results; a payout that went stays gone.
    if (row.status !== 'sent') {
      // Safaricom's own charge, where its result reports it (bank payouts do)
      const charged = status === 'sent' ? chargeFrom(r) : null;
      await this.store.update(row.id, {
        status,
        note: timedOut ? 'Queue timed out at Safaricom' : String(r.ResultDesc ?? '').slice(0, 300),
        receipt: status === 'sent' ? (String(r.TransactionID ?? '') || null) : null,
        ...(charged !== null ? { charge: charged } : {}),
      });
    }
    await this.store.update(row.id, { payload: { target: timedOut ? 'timeout' : 'result', body } });
    await this.relay(row.id);
  }

  /** Safaricom asks before money moves (only if validation is on for the paybill). */
  async onPaybillValidate(body: Record<string, unknown>): Promise<{ ResultCode: string; ResultDesc: string }> {
    const accept = { ResultCode: '0', ResultDesc: 'Accepted' };
    try {
      const ref = cleanRef(body.BillRefNumber);
      if (!ref || (await this.store.isTradingReference(ref))) return accept;
      const s = await this.store.settings();
      if (!s.enabled || !s.validate_url) return accept;
      const data = await this.post(s.validate_url, body, 4000);
      if (data && typeof data === 'object' && 'ResultCode' in data) {
        const d = data as { ResultCode: unknown; ResultDesc?: unknown };
        return { ResultCode: String(d.ResultCode), ResultDesc: String(d.ResultDesc ?? '') };
      }
      return accept;
    } catch {
      // Never turn money away because MarketSync was slow.
      return accept;
    }
  }

  /** A paybill payment. Kept first, then offered to MarketSync. */
  async onPaybillConfirm(body: Record<string, unknown>): Promise<void> {
    const receipt = String(body.TransID ?? '').trim().toUpperCase();
    const amount = Math.round(Number(body.TransAmount));
    const ref = cleanRef(body.BillRefNumber);
    if (!receipt || !Number.isFinite(amount) || amount < 1) return;
    // Trading money (a deposit made by prompt also lands here): the trading side's own.
    if (ref && (await this.store.isTradingReference(ref))) return;
    const fields: Partial<LedgerRow> = {
      direction: 'in', kind: 'paybill', status: 'relaying', amount, receipt,
      bill_ref: String(body.BillRefNumber ?? '').slice(0, 60), msisdn: String(body.MSISDN ?? '').slice(0, 80),
      payload: { target: 'confirm', body },
    };
    const { row, created } = await this.store.insert(fields);
    if (!created) {
      // Safaricom's own notice for a receipt someone is recovering by hand: the
      // notice is the real thing, with the real account — it takes over.
      if (row.status === 'verifying' || row.status === 'rejected') {
        await this.store.update(row.id, { ...fields, note: 'Safaricom sent the notice', relay_attempts: 0, relay_error: null, relayed_at: null });
        await this.relay(row.id);
        return;
      }
      // Already counted under its prompt, or a repeat from Safaricom: nothing new.
      if (row.status !== 'relaying') return;
    }
    await this.relay(row.id);
  }

  // ------------------------------------------------- recovering a receipt
  /**
   * A payment Safaricom never told us about (the tenant has the SMS, or it is
   * on the statement). It is asked about by receipt with Safaricom's
   * Transaction Status API, and only what Safaricom confirms — completed, paid
   * INTO this paybill, its real amount — goes on the rent ledger and is passed
   * to MarketSync, exactly as the missing notice would have been.
   */
  async claim(body: Record<string, unknown>): Promise<{ status: LedgerStatus | 'already'; note?: string }> {
    const receipt = String(body.receipt ?? '').trim().toUpperCase();
    const account = String(body.account ?? '').trim().slice(0, 60);
    if (!/^[A-Z0-9]{8,12}$/.test(receipt)) throw new EstateError('BAD_RECEIPT', 'Enter the M-Pesa receipt, e.g. SLK7Q2M4XP');
    if (!account) throw new EstateError('BAD_ACCOUNT', 'Enter the account number the tenant paid with');
    if (await this.store.isTradingReceipt(receipt)) throw new EstateError('TRADING_RECEIPT', 'That receipt is a trading deposit on FPESA Markets, not rent', 409);
    if (await this.store.isTradingReference(cleanRef(account))) throw new EstateError('TRADING_REFERENCE', 'That account belongs to FPESA Markets trading', 409);
    if (!this.mpesa.status().payout) throw new EstateError('CHECK_OFF', 'Receipt checks need the payout initiator on FPESA Markets', 409);

    // Is it a real unit? MarketSync answers in a second; a mistyped account would
    // otherwise land the money in its Unmatched list.
    const st = await this.store.settings();
    if (body.strict !== false && st.enabled && st.validate_url) {
      const answer = await this.post(st.validate_url, { BillRefNumber: account, TransAmount: String(body.amount ?? ''), TransID: receipt, Strict: true }, 6000).catch(() => null);
      if (answer && typeof answer === 'object' && 'ResultCode' in answer && String((answer as { ResultCode: unknown }).ResultCode) !== '0') {
        throw new EstateError('BAD_ACCOUNT', String((answer as { ResultDesc?: unknown }).ResultDesc ?? 'That account is not a unit in MarketSync'), 400);
      }
    }

    const existing = await this.store.byReceipt(receipt);
    if (existing && existing.status !== 'rejected') {
      if (existing.status === 'relaying') await this.relay(existing.id);
      return existing.status === 'claimed' || existing.status === 'not_ours'
        ? { status: 'already', note: 'Safaricom already told FPESA Markets about this payment' }
        : { status: existing.status };
    }
    const amount = Math.max(0, Math.round(Number(body.amount ?? 0)) || 0);
    const notice = {
      TransactionType: 'Pay Bill', TransID: receipt, TransTime: String(body.transTime ?? ''), TransAmount: String(amount),
      BusinessShortCode: this.mpesa.status().shortcode, BillRefNumber: account, MSISDN: String(body.msisdn ?? ''),
      FirstName: String(body.payerName ?? '').slice(0, 60), RecoveredBy: 'receipt-check',
    };
    const fields: Partial<LedgerRow> = {
      direction: 'in', kind: 'paybill', status: 'verifying', amount, receipt, bill_ref: account,
      msisdn: notice.MSISDN.slice(0, 80) || null, payload: { target: 'confirm', body: notice },
      note: 'Checking with Safaricom', relay_attempts: 0, relay_error: null, relayed_at: null,
    };
    let rowId: string;
    if (existing) { await this.store.update(existing.id, fields); rowId = existing.id; }
    else rowId = (await this.store.insert(fields)).row.id;

    const h = await this.hookUrls();
    try {
      const res = await this.mpesa.transactionStatus({ receipt, resultUrl: h.txResult, timeoutUrl: h.txTimeout });
      if (String(res.ResponseCode ?? '0') !== '0') throw new Error(String(res.ResponseDescription ?? 'Safaricom refused the check'));
      await this.store.update(rowId, {
        conversation_id: String(res.ConversationID ?? '') || null,
        originator_id: String(res.OriginatorConversationID ?? '') || null,
      });
      return { status: 'verifying', note: 'Asked Safaricom; the answer takes a few seconds' };
    } catch (err) {
      const why = err instanceof MpesaUnclear ? 'Safaricom did not answer — try again in a minute' : this.asRefusal(err).message;
      await this.store.update(rowId, { status: 'rejected', note: why.slice(0, 300) });
      throw new EstateError('CHECK_FAILED', why, 400);
    }
  }

  /** How a receipt check ended, for the person who asked. */
  async claimStatus(receiptIn: unknown): Promise<{ status: LedgerStatus | 'unknown'; amount?: number; note?: string | null }> {
    const row = await this.store.byReceipt(String(receiptIn ?? '').trim().toUpperCase());
    if (!row || row.direction !== 'in') return { status: 'unknown' };
    return { status: row.status, amount: Number(row.amount), note: row.relay_error ?? row.note };
  }

  async onReceiptAnswer(body: Record<string, unknown>, timedOut: boolean): Promise<void> {
    const r = body?.Result as Record<string, unknown> | undefined;
    if (!r) return;
    const row = await this.store.byConversation([r.OriginatorConversationID, r.ConversationID].map((v) => String(v ?? '')).filter(Boolean));
    if (!row || row.direction !== 'in' || row.status !== 'verifying') return;
    if (timedOut || String(r.ResultCode) !== '0') {
      await this.store.update(row.id, { status: 'rejected', note: (timedOut ? 'Safaricom timed out — ask again' : 'Safaricom: ' + String(r.ResultDesc ?? 'not confirmed')).slice(0, 300) });
      return;
    }
    const list = (() => {
      const c = r.ResultParameters as { ResultParameter?: unknown } | undefined;
      const v = c?.ResultParameter;
      return (Array.isArray(v) ? v : v ? [v] : []) as Array<{ Key?: string; Value?: unknown }>;
    })();
    const get = (k: string) => String(list.find((x) => x?.Key === k)?.Value ?? '').trim();
    const shortcode = this.mpesa.status().shortcode;
    const amount = Math.round(Number(get('Amount')));
    const receipt = get('ReceiptNo').toUpperCase();
    const problem =
      receipt && receipt !== row.receipt ? 'Safaricom answered about a different receipt' :
      !/complete/i.test(get('TransactionStatus')) ? 'Safaricom says it is ' + (get('TransactionStatus') || 'not completed') :
      !shortcode || !get('CreditPartyName').startsWith(shortcode) ? 'That money was not paid into paybill ' + shortcode :
      !(amount >= 1) ? 'Safaricom gave no amount' : null;
    if (problem) {
      await this.store.update(row.id, { status: 'rejected', note: problem.slice(0, 300) });
      return;
    }
    // Safaricom's own figures replace whatever was typed
    const debit = get('DebitPartyName'); // "2547XXXXXXXX - JANE DOE", or a bank's own number: "247247 - EQUITY BANK"
    const phone = (debit.match(/^\s*(\d{9,12})/) ?? [])[1] ?? '';
    const name = debit.includes(' - ') ? debit.split(' - ').slice(1).join(' - ').trim() : '';
    const when = (get('InitiatedTime') || get('FinalisedTime')).replace(/\D/g, '').slice(0, 14);
    const prev = (row.payload?.body ?? {}) as Record<string, unknown>;
    const notice = {
      ...prev, TransAmount: String(amount),
      ...(phone && !prev.MSISDN ? { MSISDN: phone } : {}),
      ...(name && !prev.FirstName ? { FirstName: name } : {}),
      ...(when ? { TransTime: when } : {}),
    };
    await this.store.update(row.id, { status: 'relaying', amount, note: 'Confirmed by Safaricom', payload: { target: 'confirm', body: notice } });
    await this.relay(row.id);
  }

  // --------------------------------------------------------------- relays
  /** Passes Safaricom's message on to MarketSync. Failures are retried by the sweep. */
  async relay(id: string): Promise<void> {
    const row = await this.store.byId(id);
    if (!row?.payload) return;
    // A recovered receipt is passed on only once Safaricom has confirmed it.
    if (row.status === 'verifying' || row.status === 'rejected') return;
    const s = await this.store.settings();
    const url = row.payload.target === 'confirm'
      ? (s.enabled ? s.confirm_url : null)
      : row.payload.target === 'timeout' ? row.timeout_url : row.return_url;
    if (!url) {
      await this.store.update(row.id, { relay_error: s.enabled ? 'MarketSync is not connected yet' : 'The gateway is switched off' });
      return;
    }
    try {
      const data = await this.post(url, row.payload.body, this.opts.relayTimeoutMs ?? 12_000);
      const patch: Partial<LedgerRow> = { relayed_at: new Date().toISOString(), relay_error: null, relay_attempts: row.relay_attempts + 1 };
      if (row.payload.target === 'confirm') {
        // MarketSync answers { claimed: false } for an account that is not one of its own.
        const claimed = !(data && typeof data === 'object' && (data as { claimed?: unknown }).claimed === false);
        patch.status = claimed ? 'claimed' : 'not_ours';
      }
      await this.store.update(row.id, patch);
    } catch (err) {
      await this.store.update(row.id, { relay_error: String((err as Error).message).slice(0, 300), relay_attempts: row.relay_attempts + 1 });
    }
  }

  /** From the sweep: everything MarketSync has not heard yet, with a growing pause. */
  async retryRelays(limit = 40, force = false): Promise<{ tried: number }> {
    const due = await this.store.dueRelays(limit * 2);
    const now = Date.now();
    const ready = due.filter((r) => {
      const wait = Math.min(60_000 * 2 ** Math.max(0, r.relay_attempts - 1), 3_600_000);
      return force || now - Date.parse(r.updated_at) >= wait - 5_000 || r.relay_attempts === 0;
    }).slice(0, limit);
    for (const r of ready) await this.relay(r.id);
    return { tried: ready.length };
  }

  private async post(url: string, body: unknown, timeoutMs: number): Promise<unknown> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'FPESA-Markets-Gateway/1' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error('MarketSync answered ' + res.status);
      try { return text ? JSON.parse(text) : null; } catch { return null; }
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- console
  async registerPaybill(): Promise<{ ok: boolean; message: string; confirmUrl: string; validateUrl: string }> {
    const h = await this.hookUrls();
    // Registering an address that does not answer would send the paybill's money nowhere.
    if (!(await this.baseAnswers())) {
      throw new EstateError('BASE_UNREACHABLE', 'The trading site address ' + this.opts.publicBase() + ' does not answer, so nothing was registered. Check UPSTREAM_URL on the console deployment.', 409);
    }
    // The exact address Safaricom will call must take a notice before it is handed over.
    if (!(await this.noticeAnswers(h.validate))) {
      throw new EstateError('NOTICE_UNREACHABLE', 'The notice address does not answer, so nothing was registered: ' + h.validate, 409);
    }
    let result: { ok: boolean; already: boolean; message: string; raw?: string };
    try {
      result = await this.mpesa.registerC2B({ confirmUrl: h.confirm, validateUrl: h.validate });
    } catch (err) {
      result = { ok: false, already: false, message: String((err as Error).message ?? err).slice(0, 300) };
    }
    const raw = result.raw ? ' Safaricom replied: ' + result.raw.slice(0, 300) : '';
    const message = (result.ok
      ? 'Registered: paybill payments now reach FPESA Markets'
      : result.already
        ? 'Safaricom says this paybill already has payment addresses. If they are not the ones below, ask Safaricom (apisupport@safaricom.co.ke) to change them to these.'
        : 'Safaricom refused: ' + result.message) + raw;
    await this.store.saveSettings({
      c2b_result: message,
      ...(result.ok ? { c2b_registered_at: new Date().toISOString() } : {}),
    });
    return { ok: result.ok, message, confirmUrl: h.confirm, validateUrl: h.validate };
  }

  /** Asked the way Safaricom asks: a validation post, which records nothing. */
  private async noticeAnswers(url: string): Promise<boolean> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await this.fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: ctrl.signal, redirect: 'manual' });
      return res.status === 200 && (await res.json() as { ResultCode?: unknown }).ResultCode !== undefined;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Does the address Safaricom and MarketSync are given actually answer? */
  private async baseAnswers(): Promise<boolean> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await this.fetchImpl(this.opts.publicBase().replace(/\/+$/, '') + '/api/health', { signal: ctrl.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async view(): Promise<Record<string, unknown>> {
    const s = await this.store.settings();
    const h = await this.hookUrls();
    return {
      publicBase: this.opts.publicBase(),
      publicBaseOk: await this.baseAnswers(),
      enabled: s.enabled,
      key: s.key_hash ? { hint: s.key_hint, createdAt: s.key_created_at } : null,
      connectedAt: s.connected_at,
      marketsync: s.confirm_url ? new URL(s.confirm_url).host : null,
      paybill: { registeredAt: s.c2b_registered_at, result: s.c2b_result, confirmUrl: h.confirm, validateUrl: h.validate },
      gatewayUrl: this.opts.publicBase().replace(/\/+$/, '') + '/api/gateway/estate',
      balance: s.balance ?? null,
      utilityTopup: this.topup ? await this.topup.view() : null,
      pull: s.pull ?? null,
      totals: await this.store.totals(),
      recent: (await this.store.recent(60)).map((r) => ({
        id: r.id, direction: r.direction, kind: r.kind, status: r.status, amount: r.amount,
        receipt: r.receipt, account: r.direction === 'in' ? r.bill_ref : (r.paybill ? r.paybill + ' / ' + r.account : null),
        note: r.note ?? r.relay_error, createdAt: r.created_at,
      })),
    };
  }
}
