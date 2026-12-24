import { db } from '../lib/db.js';
import { EstateError, type EstateStore, type GatewaySettings, type LedgerRow, type Totals } from './estate-gateway.js';

/**
 * The real-estate ledger in Postgres (tables estate_gateway / estate_ledger,
 * functions fpesa_estate_totals / fpesa_estate_reserve_payout). Nothing here
 * touches `transactions`: that is the point.
 */

const NUM = (v: unknown): number => Math.round(Number(v ?? 0) * 100) / 100;

function row(r: Record<string, unknown> | null): LedgerRow | null {
  if (!r) return null;
  return { ...(r as unknown as LedgerRow), amount: NUM(r.amount), charge: NUM(r.charge) };
}

function fail(what: string, error: { message?: string } | null): never {
  throw new Error('estate ledger ' + what + ': ' + (error?.message ?? 'failed'));
}

export const estateStore: EstateStore = {
  async settings(): Promise<GatewaySettings> {
    const { data, error } = await db.from('estate_gateway').select('*').eq('id', 1).maybeSingle();
    if (error) fail('settings', error);
    if (!data) {
      const { data: made, error: e2 } = await db.from('estate_gateway').upsert({ id: 1 }).select('*').single();
      if (e2) fail('settings', e2);
      return made as GatewaySettings;
    }
    return data as GatewaySettings;
  },

  async saveSettings(patch: Partial<GatewaySettings>): Promise<void> {
    const { error } = await db.from('estate_gateway').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', 1);
    if (error) fail('save settings', error);
  },

  async isTradingReference(ref: string): Promise<boolean> {
    // Trading references are D/W/F plus ten hex characters; look before asking the database.
    if (!/^[DWF][0-9A-F]{10}$/.test(ref)) return false;
    const { data, error } = await db.from('transactions').select('id').eq('reference', ref).limit(1);
    if (error) fail('trading lookup', error);
    return (data ?? []).length > 0;
  },

  async isTradingReceipt(receipt: string): Promise<boolean> {
    const { data, error } = await db.from('transactions').select('id').eq('mpesa_receipt', receipt).limit(1);
    if (error) fail('trading receipt lookup', error);
    return (data ?? []).length > 0;
  },

  async byReceipt(receipt: string) {
    const { data, error } = await db.from('estate_ledger').select('*').eq('receipt', receipt).maybeSingle();
    if (error) fail('by receipt', error);
    return row(data);
  },

  async byCheckout(id: string) {
    if (!id) return null;
    const { data, error } = await db.from('estate_ledger').select('*').eq('checkout_request_id', id).maybeSingle();
    if (error) fail('by checkout', error);
    return row(data);
  },

  async byConversation(ids: string[]) {
    const list = ids.filter(Boolean);
    if (!list.length) return null;
    const quoted = list.map((v) => '"' + v.replace(/"/g, '') + '"').join(',');
    const { data, error } = await db.from('estate_ledger').select('*')
      .or('originator_id.in.(' + quoted + '),conversation_id.in.(' + quoted + ')')
      .limit(1);
    if (error) fail('by conversation', error);
    return row((data ?? [])[0] ?? null);
  },

  async byKey(key: string) {
    const { data, error } = await db.from('estate_ledger').select('*').eq('idempotency_key', key).maybeSingle();
    if (error) fail('by key', error);
    return row(data);
  },

  async byId(id: string) {
    const { data, error } = await db.from('estate_ledger').select('*').eq('id', id).maybeSingle();
    if (error) fail('by id', error);
    return row(data);
  },

  async insert(r: Partial<LedgerRow>) {
    const { data, error } = await db.from('estate_ledger').insert(r).select('*').single();
    if (!error) return { row: row(data)!, created: true };
    // A repeat from Safaricom: hand back the row that already holds it.
    if ((error as { code?: string }).code === '23505') {
      const existing = (r.receipt && (await estateStore.byReceipt(r.receipt))) ||
        (r.checkout_request_id && (await estateStore.byCheckout(r.checkout_request_id)));
      if (existing) return { row: existing, created: false };
    }
    fail('insert', error);
  },

  async update(id: string, patch: Partial<LedgerRow>): Promise<void> {
    const { error } = await db.from('estate_ledger').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) fail('update', error);
  },

  async reservePayout(p) {
    const { data, error } = await db.rpc('fpesa_estate_reserve_payout', {
      p_key: p.key, p_amount: p.amount, p_paybill: p.paybill, p_account: p.account,
      p_remarks: p.remarks, p_result_url: p.resultUrl, p_timeout_url: p.timeoutUrl, p_charge: p.charge ?? 0,
    });
    if (error) {
      if (/ESTATE_FUNDS_SHORT/.test(error.message)) {
        throw new EstateError('FUNDS_SHORT', 'Not enough rent money has come in through FPESA Markets to cover this payout', 409);
      }
      if (/ESTATE_BAD_(KEY|AMOUNT)/.test(error.message)) throw new EstateError('BAD_REQUEST', error.message, 400);
      fail('reserve', error);
    }
    const out = data as { created: boolean; row: Record<string, unknown> };
    return { created: !!out.created, row: row(out.row)! };
  },

  async totals(): Promise<Totals> {
    const { data, error } = await db.rpc('fpesa_estate_totals');
    if (error) fail('totals', error);
    const t = (data ?? {}) as Record<string, unknown>;
    return {
      received: NUM(t.received), relaying: NUM(t.relaying), paidOut: NUM(t.paidOut),
      inFlight: NUM(t.inFlight), available: NUM(t.available), unclaimed: NUM(t.unclaimed), charges: NUM(t.charges),
    };
  },

  async dueRelays(limit: number) {
    const { data, error } = await db.from('estate_ledger').select('*')
      .is('relayed_at', null).not('payload', 'is', null).lt('relay_attempts', 30)
      .not('status', 'in', '(verifying,rejected)')
      .lt('created_at', new Date(Date.now() - 20_000).toISOString())
      .order('created_at', { ascending: true }).limit(limit);
    if (error) fail('due relays', error);
    return (data ?? []).map((r) => row(r)!);
  },

  async lastNotice() {
    const { data, error } = await db.from('estate_ledger').select('created_at')
      .eq('direction', 'in').eq('kind', 'paybill').not('payload', 'is', null)
      .is('payload->body->>RecoveredBy', null)
      .order('created_at', { ascending: false }).limit(1);
    if (error) fail('last notice', error);
    return (data?.[0]?.created_at as string | undefined) ?? null;
  },

  async recent(limit: number) {
    const { data, error } = await db.from('estate_ledger').select('*').order('created_at', { ascending: false }).limit(limit);
    if (error) fail('recent', error);
    return (data ?? []).map((r) => row(r)!);
  },
};
