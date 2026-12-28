/**
 * Trader withdrawals when Utility is short, end to end through the real wallet
 * code. The database is this file's memory (a tiny PostgREST behind fetch) and
 * Safaricom is a stand-in, so nothing real is touched.
 *
 *   node_modules/.bin/tsx test/withdrawal-topup.ts
 */
process.env.SUPABASE_URL = 'http://db.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.JWT_SECRET ??= 'test-only-secret-that-is-long-enough-000000';
process.env.PAYMENTS_MOCK = 'false';
process.env.PUBLIC_URL = 'https://trader.test';
process.env.APP_MODE = 'trader';

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = { transactions: [], utility_topups: [], estate_gateway: [{ id: 1, hook_token: 'tok', utility_topup: true }], users: [] };
const settled: Array<{ ref: string; status: string }> = [];
const payouts: Row[] = [];
const moves: Row[] = [];
let moveMode: 'ok' | 'refuse' = 'ok';
let b2cMode: 'ok' | 'refuse' | 'hang' = 'ok';
let n = 0;

const json = (b: unknown, status = 200): Response => new Response(b === null ? null : JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (u.hostname.endsWith('safaricom.co.ke')) {
    if (u.pathname.includes('oauth')) return json({ access_token: 't', expires_in: '3599' });
    if (u.pathname.includes('/b2b/')) {
      if (moveMode === 'refuse') return json({ errorCode: '500.001', errorMessage: 'The initiator is not allowed' }, 400);
      moves.push(body);
      return json({ ResponseCode: '0', ConversationID: 'MV' + ++n, OriginatorConversationID: 'MVO' + n });
    }
    if (u.pathname.includes('/b2c/')) {
      if (b2cMode === 'hang') throw new TypeError('fetch failed');
      if (b2cMode === 'refuse') return json({ errorMessage: 'Invalid Initiator' }, 400);
      payouts.push(body);
      return json({ ResponseCode: '0', ConversationID: 'AG' + ++n, OriginatorConversationID: body.OriginatorConversationID });
    }
  }
  if (u.hostname !== 'db.test') throw new Error('unexpected call to ' + u.host);
  const name = u.pathname.split('/').pop()!;
  if (u.pathname.includes('/rpc/')) {
    if (name === 'fpesa_reserve_withdrawal') {
      const row = { id: 'tx' + ++n, user_id: body.p_user, kind: 'WITHDRAWAL', amount: body.p_amount, status: 'PENDING', phone: body.p_phone, reference: body.p_reference, provider_txn_id: null, payout_charge: 0, created_at: new Date().toISOString() };
      tables.transactions.push(row);
      return json({ transaction: row, balance: 0 });
    }
    if (name !== 'fpesa_settle_withdrawal') throw new Error('unexpected rpc ' + name);
    const t = tables.transactions.find((r) => r.reference === body.p_reference)!;
    t.status = body.p_status;
    settled.push({ ref: body.p_reference, status: body.p_status });
    return json({ balance: 0 });
  }
  const list = tables[name];
  if (!list) return json([]);
  const single = String(new Headers(init?.headers).get('accept')).includes('vnd.pgrst.object');
  const match = (r: Row): boolean => [...u.searchParams].every(([k, v]) => {
    if (['select', 'order', 'limit', 'columns'].includes(k)) return true;
    if (k === 'or') return [...v.matchAll(/(\w+)\.in\.\(([^)]*)\)/g)].some((m) => m[2]!.split(',').map((x) => x.replace(/"/g, '')).includes(String(r[m[1]!])));
    if (v.startsWith('eq.')) return String(r[k]) === v.slice(3);
    if (v.startsWith('in.(')) return v.slice(4, -1).split(',').includes(String(r[k]));
    throw new Error('filter not handled: ' + k + '=' + v);
  });
  if (method === 'POST') {
    if (name === 'utility_topups' && list.some((r) => r.kind === body.kind && r.ref === body.ref)) return json({ code: '23505', message: 'duplicate' }, 409);
    const row = { id: 'id' + ++n, conversation_id: null, originator_id: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...body };
    list.push(row);
    return json(single ? row : [row], 201);
  }
  const hits = list.filter(match);
  if (method === 'PATCH') { hits.forEach((r) => Object.assign(r, body)); return json(hits.map((r) => ({ ...r }))); }
  if (single) return hits[0] ? json(hits[0]) : json({ code: 'PGRST116', details: 'The result contains 0 rows', message: 'no rows' }, 406);
  return json(hits);
}) as typeof fetch;

const { handleProviderCallback, startWithdrawal } = await import('../src/services/wallet.js');
const { splitPayout, MPESA_PAYOUT_BANDS } = await import('../src/services/payout-charge.js');
const { utilityTopup } = await import('../src/services/utility-topup-wiring.js');
const { paymentConfig } = await import('../src/services/payment-config.js');
Object.assign((paymentConfig as unknown as { current: Row }).current, {
  provider: 'daraja', environment: 'sandbox', shortcode: '4416792', consumerKey: 'k', consumerSecret: 's', passkey: 'p',
  initiatorName: 'api', securityCredential: 'cred', webhookToken: 'hook', enabled: true,
});

let passed = 0, failed = 0;
const check = (ok: boolean, what: string, got?: unknown): void => {
  if (ok) { passed++; console.log('ok   ' + what); } else { failed++; console.log('FAIL ' + what + '  → ' + JSON.stringify(got)); }
};
const withdraw = (ref: string, amount = 500): Row => {
  const t = { id: 'tx' + ref, user_id: 'u1', kind: 'WITHDRAWAL', amount, status: 'PENDING', phone: '254700000001', reference: ref, provider_txn_id: ref + '-first', created_at: new Date().toISOString() };
  tables.transactions.push(t);
  return t;
};
const result = (ref: string, id: string, code: string) => handleProviderCallback({
  kind: 'WITHDRAWAL', reference: ref, providerId: id, status: code === '0' ? 'SUCCESS' : 'FAILED', receipt: code === '0' ? 'RCPT' + ref : null,
  resultCode: code, resultDesc: code === '0' ? 'ok' : 'The balance is insufficient for the transaction',
});
const moveAnswer = (code: number) => utilityTopup.onMoveAnswer({ Result: { ResultCode: code, ResultDesc: code ? 'insufficient' : 'ok', ConversationID: 'MV' + lastMove(), OriginatorConversationID: 'MVO' + lastMove() } }, false);
const lastMove = (): string => String(tables.utility_topups[tables.utility_topups.length - 1]!.conversation_id).slice(2);

// 1. Short, moved, sent again, paid
const a = withdraw('W0000000001');
await result('W0000000001', 'W0000000001-first', '1');
check(a.status === 'PENDING' && moves.length === 1 && moves[0]!.Amount === 550 && moves[0]!.CommandID === 'BusinessTransferFromMMFToUtility', 'short withdrawal: kept open, its amount plus the fee asked for from Working', [a.status, moves[0]]);
await result('W0000000001', 'W0000000001-first', '1');
check(a.status === 'PENDING' && moves.length === 1, 'the same refusal repeated changes nothing');
await moveAnswer(0);
check(payouts.length === 1 && payouts[0]!.Amount === 500 && payouts[0]!.PartyB === '254700000001' && a.provider_txn_id === payouts[0]!.OriginatorConversationID, 'moved: the withdrawal is sent again under a new id', payouts);
await moveAnswer(0);
check(payouts.length === 1, 'a repeated transfer answer sends nothing more');
await result('W0000000001', 'W0000000001-first', '1');
check(a.status === 'PENDING', 'a late repeat of the first refusal does not refund', a.status);
await result('W0000000001', String(a.provider_txn_id), '0');
check(a.status === 'SUCCESS' && settled.length === 1, 'paid: settled once', settled);

// 2. Sent again and still short: refunded, no loop
const b = withdraw('W0000000002');
await result('W0000000002', 'W0000000002-first', '1');
await moveAnswer(0);
await result('W0000000002', String(b.provider_txn_id), '1');
check(b.status === 'FAILED' && moves.length === 2, 'still short after the top-up: refunded, not looped', [b.status, moves.length]);

// 3. Safaricom refuses the transfer (role not given yet): exactly as before
moveMode = 'refuse';
const c = withdraw('W0000000003');
await result('W0000000003', 'W0000000003-first', '1');
check(c.status === 'FAILED', 'transfer not allowed: refunded at once', c.status);
moveMode = 'ok';

// 4. Working is empty too
const d = withdraw('W0000000004');
await result('W0000000004', 'W0000000004-first', '1');
const before = payouts.length;
await moveAnswer(1);
check(d.status === 'FAILED' && payouts.length === before, 'Working empty as well: refunded, nothing sent', d.status);

// 5. The second send gets no answer: never refunded
const e = withdraw('W0000000005');
await result('W0000000005', 'W0000000005-first', '1');
b2cMode = 'hang';
await moveAnswer(0);
check(e.status === 'PENDING', 'second send unanswered: held for a person, not refunded', e.status);
b2cMode = 'ok';

// 6. An operator settles it during the move
const f = withdraw('W0000000006');
await result('W0000000006', 'W0000000006-first', '1');
f.status = 'FAILED';
const sentBefore = payouts.length;
await moveAnswer(0);
check(payouts.length === sentBefore, 'settled by hand meanwhile: not sent again');

// 7. Any other failure is untouched
const g = withdraw('W0000000007');
const movesBefore = moves.length;
await result('W0000000007', 'W0000000007-first', '2040');
check(g.status === 'FAILED' && moves.length === movesBefore, 'other refusals fail straight away');

// 8. No answer to the transfer: refunded by the sweep
const h = withdraw('W0000000008');
await result('W0000000008', 'W0000000008-first', '1');
tables.utility_topups[tables.utility_topups.length - 1]!.updated_at = new Date(Date.now() - 11 * 60_000).toISOString();
await utilityTopup.sweep();
check(h.status === 'FAILED', 'transfer never answered: refunded after ten minutes', h.status);
const late = payouts.length;
await moveAnswer(0);
check(payouts.length === late, 'and a late answer to it sends nothing');

// 9. Switched off
await utilityTopup.setOn(false);
const i = withdraw('W0000000009');
await result('W0000000009', 'W0000000009-first', '1');
check(i.status === 'FAILED', 'switched off: fails as before');

// 10. Safaricom's charge comes out of the withdrawal (27 Dec: KSh 130 refused with 131 in Utility)
await utilityTopup.setOn(true);
const trader = { id: 'u1', phone: '254700000001', username: 'tester' };
const from = payouts.length;
const j = await startWithdrawal(trader, 130);
const jr = tables.transactions.find((t) => t.reference === j.reference)!;
check(payouts.length === from + 1 && payouts[from]!.Amount === 125 && jr.amount === 130 && jr.payout_charge === 5 && j.charge === 5, 'KSh 130: 125 sent, 5 kept for Safaricom, 130 off the balance', [payouts[from], jr]);
check(jr.provider_txn_id === payouts[from]!.OriginatorConversationID, 'the id its result will quote is stored with it');
await result(j.reference, String(jr.provider_txn_id), '1');
await moveAnswer(0);
check(payouts.length === from + 2 && payouts[from + 1]!.Amount === 125, 'sent again after a top-up: the same 125, not 130', payouts[from + 1]);
await result(j.reference, String(jr.provider_txn_id), '0');
check(jr.status === 'SUCCESS', 'and settled', jr.status);

// 11. Every whole amount: it and the charge on what is sent fit, and no shilling is lost for nothing
const fee = (sent: number): number => (MPESA_PAYOUT_BANDS.find((b) => sent <= b.upTo) ?? MPESA_PAYOUT_BANDS[MPESA_PAYOUT_BANDS.length - 1]!).charge;
let wrong = '';
for (let g = 1; g <= 260_000 && !wrong; g++) {
  const { net, charge } = splitPayout(g);
  if (net + charge !== g || net < 1 || net + fee(net) > g || charge > 13) wrong = 'at ' + g + ': ' + net + '+' + charge;
  // One shilling more must not fit
  if (net + 1 + fee(net + 1) <= g) wrong = 'too little at ' + g;
}
check(!wrong, 'the split is right for every amount up to 260,000', wrong);

console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
