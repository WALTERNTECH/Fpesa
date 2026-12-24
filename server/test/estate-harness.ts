/**
 * The real-estate gateway on this machine, for the end-to-end test.
 *
 *   node_modules/.bin/tsx test/estate-harness.ts        (port 5391)
 *
 * Runs the real EstateGateway and its real routes, with two things swapped:
 * the ledger lives in memory (mirroring fpesa_estate_reserve_payout and
 * fpesa_estate_totals exactly), and Safaricom is a stand-in. Nothing here
 * touches the database or moves money. /__test/* steers the stand-in and plays
 * Safaricom's side: a paybill payment arriving, a payout result, a timeout.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import {
  EstateError, EstateGateway, MpesaUnclear,
  type EstateMpesa, type EstateStore, type GatewaySettings, type LedgerRow, type Totals,
} from '../src/services/estate-gateway.js';
import { gatewayRouter } from '../src/routes/gateway.routes.js';
import { UtilityTopup, type TopupRow, type TopupStore } from '../src/services/utility-topup.js';

const PORT = Number(process.env.PORT ?? 5391);
const BASE = 'http://localhost:' + PORT;

// ------------------------------------------------------------ memory ledger
let settings: GatewaySettings = {
  key_hash: null, key_hint: null, key_created_at: null, hook_token: randomUUID().replace(/-/g, ''),
  enabled: false, confirm_url: null, validate_url: null, connected_at: null, c2b_registered_at: null, c2b_result: null,
};
const rows: LedgerRow[] = [];
const trading = new Set(['D3FA9B0C12E', 'DA12F3B9C01']); // the second one looks like a pay code on purpose

function totals(): Totals {
  const sum = (f: (r: LedgerRow) => boolean) => rows.filter(f).reduce((s, r) => s + r.amount, 0);
  const withCharge = (f: (r: LedgerRow) => boolean) => rows.filter(f).reduce((s, r) => s + r.amount + (r.charge ?? 0), 0);
  const inn = (st: string[]) => (r: LedgerRow) => r.direction === 'in' && st.includes(r.status);
  const out = (st: string[]) => (r: LedgerRow) => r.direction === 'out' && st.includes(r.status);
  return {
    received: sum(inn(['claimed'])), relaying: sum(inn(['relaying'])), paidOut: sum(out(['sent'])),
    inFlight: withCharge(out(['reserved', 'pending', 'unknown'])),
    charges: rows.filter(out(['sent'])).reduce((s, r) => s + (r.charge ?? 0), 0),
    available: sum(inn(['claimed', 'relaying'])) - withCharge(out(['reserved', 'pending', 'sent', 'unknown'])),
    unclaimed: sum(inn(['not_ours'])),
  };
}
const now = () => new Date().toISOString();
const store: EstateStore = {
  async settings() { return { ...settings }; },
  async saveSettings(p) { settings = { ...settings, ...p }; },
  async isTradingReference(ref) { return /^[DWF][0-9A-F]{10}$/.test(ref) && trading.has(ref); },
  async isTradingReceipt(r) { return r === 'TRADERECPT1'; },
  async byReceipt(x) { return rows.find((r) => r.receipt === x) ?? null; },
  async byCheckout(x) { return rows.find((r) => r.checkout_request_id === x) ?? null; },
  async byConversation(ids) { return rows.find((r) => ids.includes(r.originator_id ?? '-') || ids.includes(r.conversation_id ?? '-')) ?? null; },
  async byId(id) { return rows.find((r) => r.id === id) ?? null; },
  async byKey(k) { return rows.find((r) => r.idempotency_key === k) ?? null; },
  async insert(p) {
    const twin = (p.receipt && rows.find((r) => r.receipt === p.receipt)) || (p.checkout_request_id && rows.find((r) => r.checkout_request_id === p.checkout_request_id));
    if (twin) return { row: twin, created: false };
    const row = {
      id: randomUUID(), receipt: null, checkout_request_id: null, idempotency_key: null, conversation_id: null, originator_id: null,
      bill_ref: null, msisdn: null, paybill: null, account: null, remarks: null, return_url: null, timeout_url: null, payload: null,
      relay_attempts: 0, relay_error: null, relayed_at: null, note: null, created_at: now(), updated_at: now(), ...p,
    } as LedgerRow;
    rows.push(row);
    return { row, created: true };
  },
  async update(id, p) { const r = rows.find((x) => x.id === id); if (r) Object.assign(r, p, { updated_at: now() }); },
  async reservePayout(p) {
    const twin = rows.find((r) => r.idempotency_key === p.key);
    if (twin) return { row: twin, created: false };
    if (p.amount + p.charge > totals().available) throw new EstateError('FUNDS_SHORT', 'Not enough rent money has come in through FPESA Markets to cover this payout', 409);
    return store.insert({ direction: 'out', kind: 'payout', status: 'reserved', amount: p.amount, charge: p.charge, idempotency_key: p.key, paybill: p.paybill, account: p.account, remarks: p.remarks, return_url: p.resultUrl, timeout_url: p.timeoutUrl });
  },
  async totals() { return totals(); },
  async dueRelays(limit) { return rows.filter((r) => !r.relayed_at && r.payload && r.relay_attempts < 30 && r.status !== 'verifying' && r.status !== 'rejected').slice(0, limit); },
  async lastNotice() { return [...rows].reverse().find((r) => r.direction === 'in' && r.kind === 'paybill' && r.payload && !(r.payload.body as Record<string, unknown>)?.RecoveredBy)?.created_at ?? null; },
  async recent(limit) { return rows.slice(-limit).reverse(); },
};

// ------------------------------------------------------- stand-in Safaricom
const mode = { collect: true, payout: true, b2b: 'ok' as 'ok' | 'refuse' | 'hang' | 'zero', move: 'refuse' as 'ok' | 'refuse' };
const sent: Record<'stk' | 'b2b' | 'tx' | 'moves', Record<string, unknown>[]> = { stk: [], b2b: [], tx: [], moves: [] };
let n = 0;
// Unique per start, as Safaricom's are: a restarted stand-in must not reuse ids a test schema already holds
const boot = Date.now().toString(36).slice(-5).toUpperCase();
const mpesa: EstateMpesa = {
  status: () => ({ shortcode: '4416792', environment: 'sandbox', collect: mode.collect, payout: mode.payout }),
  async stkPush(p) {
    const id = 'ws_CO_GW' + boot + ++n;
    sent.stk.push({ ...p, CheckoutRequestID: id });
    return { MerchantRequestID: 'MR' + n, CheckoutRequestID: id, ResponseCode: '0', ResponseDescription: 'Success. Request accepted for processing', CustomerMessage: 'Success' };
  },
  async stkQuery(id) { return { ResponseCode: '0', CheckoutRequestID: id, ResultCode: '1032', ResultDesc: 'Request cancelled by user' }; },
  async b2b(p) {
    if (mode.b2b === 'hang') throw new MpesaUnclear('timed out');
    if (mode.b2b === 'refuse') throw new Error('Daraja /mpesa/b2b/v1/paymentrequest -> 400 Invalid Initiator');
    if (mode.b2b === 'zero') return { ResponseCode: '1', ResponseDescription: 'Duplicate OriginatorConversationID' };
    const c = 'AG_GW_' + boot + '_' + ++n;
    sent.b2b.push({ ...p, ConversationID: c, OriginatorConversationID: 'OC_GW_' + boot + '_' + n });
    return { ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.', ConversationID: c, OriginatorConversationID: 'OC_GW_' + boot + '_' + n };
  },
  async b2c(p) {
    if (mode.b2b === 'hang') throw new MpesaUnclear('timed out');
    if (mode.b2b === 'refuse') throw new Error('Daraja /mpesa/b2c/v3/paymentrequest -> 400 Invalid Initiator');
    const c = p.reference + '-' + boot + (++n).toString(16).padStart(8, '0');
    sent.b2b.push({ ...p, channel: 'mpesa', ConversationID: c, OriginatorConversationID: c });
    return { ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.', ConversationID: c, OriginatorConversationID: c };
  },
  async registerC2B() { return { ok: true, already: false, message: 'registered', raw: '{"ResponseCode":"0","ResponseDescription":"Success"}' }; },
  async pullRegister() { return { ResponseRefID: 'PULL1', ResponseStatus: '1000', ShortCode: '4416792', ResponseDescription: 'ShortCode registered successfully' }; },
  async pullQuery() { return { ResponseRefID: 'Q' + ++n, ResponseCode: '1000', ResponseMessage: 'Success', Response: [pullQueue.splice(0)] }; },
  async balance() { return { ResponseCode: '0', ConversationID: 'AG_BAL_' + boot + '_' + ++n, OriginatorConversationID: 'OC_BAL_' + boot + '_' + n }; },
  async transactionStatus(p) {
    const c = 'AG_TX_' + boot + '_' + ++n;
    sent.tx.push({ ...p, ConversationID: c, OriginatorConversationID: 'OC_TX_' + boot + '_' + n });
    return { ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.', ConversationID: c, OriginatorConversationID: 'OC_TX_' + boot + '_' + n };
  },
};

const pullQueue: Array<Record<string, unknown>> = [];
// MarketSync can be made unreachable, to prove nothing is lost while it is down
let marketsyncDown = false;
const relayFetch: typeof fetch = (url, init) => marketsyncDown ? Promise.reject(new Error('connect ECONNREFUSED')) : fetch(url, init);

const gateway = new EstateGateway(store, mpesa, { publicBase: () => BASE, noticeBase: () => BASE, allowInsecureUrls: true, fetchImpl: relayFetch, relayTimeoutMs: 15_000 });

// ------------------------------------------- Working -> Utility, in memory
let topupOn = true;
const topups: TopupRow[] = [];
export const topupStore: TopupStore = {
  async on() { return topupOn; },
  async setOn(on) { topupOn = on; },
  async start(p) {
    if (topups.some((r) => r.kind === p.kind && r.ref === p.ref)) return null;
    const row: TopupRow = { id: randomUUID(), ...p, status: 'asked', conversation_id: null, originator_id: null, note: null, created_at: now(), updated_at: now() };
    topups.push(row);
    return { ...row };
  },
  async find(kind, ref) { return topups.find((r) => r.kind === kind && r.ref === ref) ?? null; },
  async byConversation(ids) { return topups.find((r) => ids.includes(r.conversation_id ?? '-') || ids.includes(r.originator_id ?? '-')) ?? null; },
  async patch(id, p) { const r = topups.find((x) => x.id === id); if (r) Object.assign(r, p, { updated_at: now() }); },
  async advance(id, from, to, note) {
    const r = topups.find((x) => x.id === id);
    if (!r || r.status !== from) return false;
    Object.assign(r, { status: to, updated_at: now(), ...(note ? { note } : {}) });
    return true;
  },
  async open() { return topups.filter((r) => ['asked', 'moved', 'sending'].includes(r.status)).map((r) => ({ ...r })); },
  async recent(limit) { return topups.slice(-limit).reverse(); },
};
const topup = new UtilityTopup(
  topupStore,
  async ({ amount }) => {
    if (mode.move === 'refuse') return { ResponseCode: '1', ResponseDescription: 'The initiator is not allowed to initiate this request' };
    const c = 'AG_MV_' + boot + '_' + ++n;
    sent.moves.push({ amount, ConversationID: c, OriginatorConversationID: 'OC_MV_' + boot + '_' + n });
    return { ResponseCode: '0', ConversationID: c, OriginatorConversationID: 'OC_MV_' + boot + '_' + n };
  },
  {
    estate: { resend: (id) => gateway.resendPhonePayout(id), giveUp: (_id, result) => gateway.applyRefusal(result) },
    trader: { resend: async () => undefined, giveUp: async () => undefined },
  }
);
gateway.useTopup(topup);

// ---------------------------------------------------------------- the app
const app = express();
app.use(express.json({ limit: '64kb' }));
app.use('/api/gateway', gatewayRouter(() => gateway));

const self = (path: string, body: unknown) => fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
app.post('/__test/setup', async (_req, res) => {
  const { key } = await gateway.newKey();
  await gateway.setEnabled(true);
  res.json({ key, url: BASE + '/api/gateway/estate', hookToken: settings.hook_token });
});
app.post('/__test/enable', async (req, res) => { await gateway.setEnabled(req.body?.on === true); res.json({ ok: true }); });
app.post('/__test/mode', (req, res) => { Object.assign(mode, req.body ?? {}); res.json(mode); });
app.post('/__test/marketsync-down', (req, res) => { marketsyncDown = req.body?.down === true; res.json({ marketsyncDown }); });
// Safaricom's side
app.post('/__test/paybill', async (req, res) => res.json(await self('/api/gateway/paybill/' + settings.hook_token + '/confirm', req.body)));
app.post('/__test/validate', async (req, res) => res.json(await self('/api/gateway/paybill/' + settings.hook_token + '/validate', req.body)));
app.post('/__test/payout-result', async (req, res) => {
  const b = req.body?.conv ? sent.b2b.find((x) => x.ConversationID === req.body.conv || x.OriginatorConversationID === req.body.conv) : sent.b2b[Number(req.body?.i ?? sent.b2b.length - 1)];
  if (!b) { res.status(404).json({}); return; }
  const path = req.body?.timeout ? '/payout/timeout' : '/payout/result';
  res.json(await self('/api/gateway/estate/hook/' + settings.hook_token + path, {
    Result: { ResultType: 0, ResultCode: req.body?.code ?? 0, ResultDesc: req.body?.desc ?? 'The service request is processed successfully.', OriginatorConversationID: b.OriginatorConversationID, ConversationID: b.ConversationID, TransactionID: 'TX' + String(b.ConversationID).slice(-6),
      ...(req.body?.charge !== undefined ? { ResultParameters: { ResultParameter: [{ Key: 'Amount', Value: b.amount }, { Key: 'DebitPartyCharges', Value: 'Business Pay Bill Charge|KES|' + req.body.charge + '.00' }] } } : {}) },
  }));
});
app.post('/__test/stk-result', async (req, res) => {
  const s = sent.stk[Number(req.body?.i ?? sent.stk.length - 1)];
  if (!s) { res.status(404).json({}); return; }
  const ok = String(req.body?.code ?? 0) === '0';
  res.json(await self('/api/gateway/estate/hook/' + settings.hook_token + '/stk', {
    Body: { stkCallback: { MerchantRequestID: 'MR', CheckoutRequestID: s.CheckoutRequestID, ResultCode: Number(req.body?.code ?? 0), ResultDesc: ok ? 'The service request is processed successfully.' : 'Request cancelled by user',
      ...(ok ? { CallbackMetadata: { Item: [{ Name: 'Amount', Value: s.amount }, { Name: 'MpesaReceiptNumber', Value: req.body?.receipt ?? 'STK' + n }, { Name: 'PhoneNumber', Value: s.phone }] } } : {}) } },
  }));
});
// Safaricom's answer to a receipt check: { amount, status, credit, code }
app.post('/__test/receipt-result', async (req, res) => {
  const t = sent.tx[Number(req.body?.i ?? sent.tx.length - 1)];
  if (!t) { res.status(404).json({}); return; }
  const b = req.body ?? {};
  const params = [
    { Key: 'ReceiptNo', Value: t.receipt }, { Key: 'TransactionStatus', Value: b.status ?? 'Completed' },
    { Key: 'Amount', Value: b.amount ?? 10 }, { Key: 'CreditPartyName', Value: b.credit ?? '4416792 - FPESA MARKETSYNC' },
    { Key: 'DebitPartyName', Value: b.debit ?? '254700000071 - JANE TENANT' }, { Key: 'InitiatedTime', Value: '20261219124501' },
  ];
  res.json(await self('/api/gateway/estate/hook/' + settings.hook_token + (b.timeout ? '/receipt/timeout' : '/receipt/result'), {
    Result: { ResultType: 0, ResultCode: b.code ?? 0, ResultDesc: b.code ? 'The transaction could not be found' : 'The service request is processed successfully.', OriginatorConversationID: t.OriginatorConversationID, ConversationID: t.ConversationID, ResultParameters: { ResultParameter: params } },
  }));
});
// Safaricom's balance answer: { working, utility }
app.post('/__test/pull-register', async (_req, res) => res.json(await gateway.registerPull('0712345678')));
app.post('/__test/pull-add', (req, res) => { pullQueue.push(req.body); res.json({ queued: pullQueue.length }); });
app.post('/__test/pull-run', async (_req, res) => res.json(await gateway.pullOnce()));
app.post('/__test/topup-sweep', async (req, res) => {
  // { age }: pretend everything open last moved this many ms ago
  if (req.body?.age) for (const t of topups) t.updated_at = new Date(Date.now() - Number(req.body.age)).toISOString();
  res.json(await topup.sweep());
});
app.post('/__test/move-result', async (req, res) => {
  const m = sent.moves[sent.moves.length - 1];
  if (!m) { res.status(404).json({}); return; }
  res.json(await self('/api/gateway/estate/hook/' + settings.hook_token + '/move/result', {
    Result: { ResultType: 0, ResultCode: req.body?.code ?? 0, ResultDesc: req.body?.code ? 'Refused' : 'The service request is processed successfully.', OriginatorConversationID: m.OriginatorConversationID, ConversationID: m.ConversationID },
  }));
});
app.post('/__test/balance-result', async (req, res) => {
  const conv = settings.balance?.conv ?? '';
  const w = Number(req.body?.working ?? 0), u = Number(req.body?.utility ?? 0);
  res.json(await self('/api/gateway/estate/hook/' + settings.hook_token + '/balance/result', {
    Result: { ResultType: 0, ResultCode: 0, ResultDesc: 'The service request is processed successfully.', OriginatorConversationID: conv, ConversationID: conv,
      ResultParameters: { ResultParameter: [{ Key: 'AccountBalance', Value: 'Working Account|KES|' + w.toFixed(2) + '|' + w.toFixed(2) + '|0.00|0.00&Utility Account|KES|' + u.toFixed(2) + '|' + u.toFixed(2) + '|0.00|0.00&Charges Paid Account|KES|0.00|0.00|0.00|0.00' }] } },
  }));
});
app.post('/__test/retry', async (_req, res) => res.json(await gateway.retryRelays(40, true)));
app.get('/__test/state', async (_req, res) => res.json({ totals: totals(), rows, sent, topups, settings: { ...settings, key_hash: settings.key_hash ? 'set' : null } }));

app.listen(PORT, () => console.log('estate gateway harness on ' + BASE));
