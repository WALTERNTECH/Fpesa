/**
 * Working -> Utility, by itself, when a phone payout comes back short.
 *
 * ## Why it exists
 *
 * Phone payouts (B2C: trader withdrawals, agents and fees paid to an M-Pesa
 * number) leave from the paybill's Utility account. Bank payouts (B2B) leave
 * from Working. Payments land in Utility, and Safaricom can sweep Utility into
 * Working on its side so that bank payouts work — which leaves Utility empty
 * and every phone payout refused, with the money one account over.
 *
 * Safaricom's API has one internal transfer, BusinessTransferFromMMFToUtility,
 * and this uses it: the refused payout is kept open, what it needs is moved
 * back, and the payout is sent once more when Safaricom confirms the move.
 *
 * ## Why it cannot pay twice
 *
 * It starts only from a result in which Safaricom said the payout FAILED for
 * lack of money (code 1), so nothing is in flight. One payout gets one top-up,
 * ever (unique on kind + ref). Each step is claimed in the database before it
 * is acted on, so a repeated callback or two running sweeps cannot both send.
 * If the process dies after the send was claimed, the payout is left as "not
 * known" for a person, never sent again.
 *
 * ## Why it needs no switching on
 *
 * While Utility holds the money nothing here runs. If the move is refused —
 * Working is empty too, or the initiator lacks the role — the payout fails
 * exactly as it did before this existed.
 */

export type TopupKind = 'estate' | 'trader';
/** asked: move requested · moved: money is in Utility · sending: payout claimed · done · failed · unknown */
export type TopupStatus = 'asked' | 'moved' | 'sending' | 'done' | 'failed' | 'unknown';

export type TopupRow = {
  id: string;
  kind: TopupKind;
  ref: string;
  amount: number;
  status: TopupStatus;
  conversation_id: string | null;
  originator_id: string | null;
  /** The refusal, kept so it can be applied if the top-up does not work */
  result: unknown;
  note: string | null;
  created_at: string;
  updated_at: string;
};

export interface TopupStore {
  on(): Promise<boolean>;
  setOn(on: boolean): Promise<void>;
  /** Null when this payout already has its one top-up. */
  start(p: { kind: TopupKind; ref: string; amount: number; result: unknown }): Promise<TopupRow | null>;
  find(kind: TopupKind, ref: string): Promise<TopupRow | null>;
  byConversation(ids: string[]): Promise<TopupRow | null>;
  patch(id: string, p: Partial<TopupRow>): Promise<void>;
  /** Moves a row on only if it is still where the caller thinks it is. */
  advance(id: string, from: TopupStatus, to: TopupStatus, note?: string): Promise<boolean>;
  open(): Promise<TopupRow[]>;
  recent(limit: number): Promise<TopupRow[]>;
}

/** What each side does with its own payout. */
export interface TopupHandler {
  /** Send it again. Must do nothing if the payout has been settled meanwhile. */
  resend(ref: string): Promise<void>;
  /** The top-up did not work: apply the refusal as if this did not exist. */
  giveUp(ref: string, result: unknown): Promise<void>;
}

export type MoveCall = (p: { amount: number }) => Promise<Record<string, unknown>>;

/** Safaricom's fee on the phone payout is taken from Utility as well. */
const FEE_ROOM = 50;
/** No answer to the move in this long: fall back to the refusal. */
const MOVE_WAIT_MS = 10 * 60_000;
const SEND_WAIT_MS = 5 * 60_000;

export class UtilityTopup {
  constructor(
    private store: TopupStore,
    private move: MoveCall,
    private handlers: Record<TopupKind, TopupHandler>
  ) {}

  /**
   * A phone payout was refused for lack of money. True: this has it, leave the
   * payout open. False: nothing can be done, let it fail.
   */
  async take(kind: TopupKind, ref: string, payoutAmount: number, result: unknown): Promise<boolean> {
    if (!(await this.store.on())) return false;
    const amount = Math.ceil(payoutAmount) + FEE_ROOM;
    const row = await this.store.start({ kind, ref, amount, result });
    if (!row) {
      // Safaricom repeats results. While the move is under way the repeat is
      // old news; once the payout has been sent again, a refusal is final.
      const existing = await this.store.find(kind, ref);
      return existing?.status === 'asked' || existing?.status === 'moved';
    }
    try {
      const res = await this.move({ amount });
      if (String(res.ResponseCode ?? '') !== '0') {
        throw new Error(String(res.ResponseDescription ?? 'Safaricom refused the transfer'));
      }
      await this.store.patch(row.id, {
        conversation_id: String(res.ConversationID ?? '') || null,
        originator_id: String(res.OriginatorConversationID ?? '') || null,
      });
      return true;
    } catch (err) {
      const e = err as { detail?: string | null; message?: string };
      // Refused, or no answer. Either way the payout itself is known to have
      // failed; a move that did happen only leaves money in Utility.
      const won = await this.store.advance(row.id, 'asked', 'failed', String(e.detail ?? e.message ?? 'not moved').slice(0, 300));
      return !won;
    }
  }

  /** Safaricom's answer to the transfer. False when it is not one of these. */
  async onMoveAnswer(body: Record<string, unknown>, timedOut: boolean): Promise<boolean> {
    const r = body?.Result as Record<string, unknown> | undefined;
    if (!r) return false;
    const row = await this.store.byConversation([r.OriginatorConversationID, r.ConversationID].map((v) => String(v ?? '')).filter(Boolean));
    if (!row) return false;
    if (!timedOut && String(r.ResultCode) === '0') {
      if (await this.store.advance(row.id, 'asked', 'moved', 'Moved to Utility')) await this.send(row);
    } else {
      await this.drop(row, timedOut ? 'Safaricom timed out' : 'Safaricom: ' + String(r.ResultDesc ?? 'refused'));
    }
    return true;
  }

  private async send(row: TopupRow): Promise<void> {
    if (!(await this.store.advance(row.id, 'moved', 'sending', 'Sending the payout again'))) return;
    try {
      await this.handlers[row.kind].resend(row.ref);
      await this.store.advance(row.id, 'sending', 'done', 'KES ' + row.amount + ' moved to Utility and the payout sent again');
    } catch (err) {
      await this.store.advance(row.id, 'sending', 'unknown', String((err as Error).message).slice(0, 300));
      console.error('[topup] ' + row.kind + ' ' + row.ref + ' could not be sent again:', err);
    }
  }

  private async drop(row: TopupRow, why: string): Promise<void> {
    if (await this.store.advance(row.id, 'asked', 'failed', why.slice(0, 300))) {
      await this.handlers[row.kind].giveUp(row.ref, row.result);
    }
  }

  /** From the minute sweep: moves nobody answered, and sends that were cut off. */
  async sweep(): Promise<{ open: number }> {
    const rows = await this.store.open();
    const now = Date.now();
    for (const row of rows) {
      const age = now - Date.parse(row.updated_at);
      if (row.status === 'asked' && age > MOVE_WAIT_MS) await this.drop(row, 'Safaricom did not answer the transfer');
      else if (row.status === 'moved' && age > 60_000) await this.send(row);
      else if (row.status === 'sending' && age > SEND_WAIT_MS) {
        await this.store.advance(row.id, 'sending', 'unknown', 'Cut off while sending again: check the M-Pesa statement');
      }
    }
    return { open: rows.length };
  }

  async view(): Promise<{ on: boolean; recent: Array<Pick<TopupRow, 'id' | 'kind' | 'amount' | 'status' | 'note' | 'created_at'>> }> {
    const rows = await this.store.recent(10);
    return {
      on: await this.store.on(),
      recent: rows.map(({ id, kind, amount, status, note, created_at }) => ({ id, kind, amount, status, note, created_at })),
    };
  }

  setOn(on: boolean): Promise<void> {
    return this.store.setOn(on);
  }
}
