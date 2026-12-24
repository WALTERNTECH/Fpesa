import { db } from '../lib/db.js';
import { estateGateway } from './estate-wiring.js';
import { moveToUtility } from './estate-daraja.js';
import { UtilityTopup, type TopupRow, type TopupStore } from './utility-topup.js';

/** Production wiring: the utility_topups table, Daraja, and the two payout sides. */

function fail(what: string, error: { message?: string } | null): never {
  throw new Error('utility top-up ' + what + ': ' + (error?.message ?? 'failed'));
}

const row = (r: unknown): TopupRow | null => (r ? { ...(r as TopupRow), amount: Number((r as TopupRow).amount) } : null);
const now = (): string => new Date().toISOString();

const store: TopupStore = {
  async on() {
    const { data, error } = await db.from('estate_gateway').select('utility_topup').eq('id', 1).maybeSingle();
    if (error) fail('switch', error);
    return (data as { utility_topup?: boolean } | null)?.utility_topup !== false;
  },
  async setOn(on) {
    const { error } = await db.from('estate_gateway').update({ utility_topup: on, updated_at: now() }).eq('id', 1);
    if (error) fail('switch', error);
  },
  async start(p) {
    const { data, error } = await db.from('utility_topups').insert({ ...p, status: 'asked' }).select('*').single();
    if (error) {
      if ((error as { code?: string }).code === '23505') return null;
      fail('start', error);
    }
    return row(data);
  },
  async find(kind, ref) {
    const { data, error } = await db.from('utility_topups').select('*').eq('kind', kind).eq('ref', ref).maybeSingle();
    if (error) fail('find', error);
    return row(data);
  },
  async byConversation(ids) {
    const list = ids.map((v) => v.replace(/[^\w.-]/g, '')).filter(Boolean);
    if (!list.length) return null;
    const quoted = list.map((v) => '"' + v + '"').join(',');
    const { data, error } = await db.from('utility_topups').select('*')
      .or('originator_id.in.(' + quoted + '),conversation_id.in.(' + quoted + ')').limit(1);
    if (error) fail('by conversation', error);
    return row((data ?? [])[0]);
  },
  async patch(id, p) {
    const { error } = await db.from('utility_topups').update({ ...p, updated_at: now() }).eq('id', id);
    if (error) fail('update', error);
  },
  async advance(id, from, to, note) {
    const { data, error } = await db.from('utility_topups')
      .update({ status: to, updated_at: now(), ...(note ? { note } : {}) })
      .eq('id', id).eq('status', from).select('id');
    if (error) fail('advance', error);
    return (data ?? []).length === 1;
  },
  async open() {
    const { data, error } = await db.from('utility_topups').select('*').in('status', ['asked', 'moved', 'sending']).order('created_at').limit(50);
    if (error) fail('open', error);
    return (data ?? []).map((r) => row(r)!);
  },
  async recent(limit) {
    const { data, error } = await db.from('utility_topups').select('*').order('created_at', { ascending: false }).limit(limit);
    if (error) fail('recent', error);
    return (data ?? []).map((r) => row(r)!);
  },
};

export const utilityTopup: UtilityTopup = new UtilityTopup(
  store,
  async ({ amount }) => {
    const h = await estateGateway.hookUrls();
    return moveToUtility({ amount, resultUrl: h.moveResult, timeoutUrl: h.moveTimeout });
  },
  {
    estate: {
      resend: (ref) => estateGateway.resendPhonePayout(ref),
      giveUp: (_ref, result) => estateGateway.applyRefusal(result),
    },
    // Loaded when needed: wallet.ts itself uses this module.
    trader: {
      resend: async (ref) => (await import('./wallet.js')).resendWithdrawal(ref),
      giveUp: async (ref, result) => (await import('./wallet.js')).refuseWithdrawal(ref, result),
    },
  }
);

estateGateway.useTopup(utilityTopup);
