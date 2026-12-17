import { db } from '../lib/db.js';
import { env } from '../env.js';
import { walletBalance } from './payments.js';

export type BookFloat = {
  cash: number;
  operatorFloat: number;
  owed: number;
  atRisk: number;
  headroom: number;
};

const EMPTY: BookFloat = { cash: 0, operatorFloat: 0, owed: 0, atRisk: 0, headroom: 0 };

/**
 * The book's capacity to pay a winner.
 *
 * This is a cached *display* of the figure the database computes. The decision
 * that matters — whether one position may open — is made inside
 * fpesa_place_trade in the same transaction that debits the balance, because
 * two trades arriving together must not both pass a limit only one of them
 * fits in. Nothing here is allowed to authorise a trade.
 */
class SolvencyView {
  private cached: BookFloat = EMPTY;
  private readAt = 0;
  private inflight: Promise<BookFloat> | null = null;
  private floatTimer: NodeJS.Timeout | null = null;
  /**
   * Whether the build-phase relaxation currently applies.
   *
   * Read from the database rather than kept here, because the database is
   * where it is decided: the setting only counts while payouts cannot run, and
   * fpesa_solvency_guard_relaxed() is the single answer both the ceiling shown
   * in the panel and the check inside fpesa_place_trade come from. Two
   * independent opinions about this would show a trader a ceiling the
   * placement does not honour.
   */
  private relaxedFlag = false;

  /** Fresh enough for a ceiling shown in the UI; never used to permit a trade. */
  async read(maxAgeMs = 10_000): Promise<BookFloat> {
    if (Date.now() - this.readAt < maxAgeMs) return this.cached;
    if (this.inflight) return this.inflight;

    this.inflight = (async () => {
      try {
        const { data, error } = await db.rpc('fpesa_book_float', {
          p_operator_float: env.operatorFloat,
        });
        if (error) throw new Error(error.message);
        const row = data as Record<string, string | number>;
        this.cached = {
          cash: Number(row.cash ?? 0),
          operatorFloat: Number(row.operatorFloat ?? 0),
          owed: Number(row.owed ?? 0),
          atRisk: Number(row.atRisk ?? 0),
          headroom: Number(row.headroom ?? 0),
        };
        const { data: relaxed } = await db.rpc('fpesa_solvency_guard_relaxed');
        this.relaxedFlag = relaxed === true;
        this.readAt = Date.now();
      } catch (err) {
        console.error('[solvency] could not read the book float:', err);
        // Keep the last known figure rather than reporting infinite capacity.
      } finally {
        this.inflight = null;
      }
      return this.cached;
    })();

    return this.inflight;
  }

  /**
   * Keeps the operator float in step with the payout wallet.
   *
   * The float is supposed to describe money that can actually be paid out. Set
   * by hand it is correct only until someone moves funds, and a float above the
   * real balance authorises winnings that cannot be paid — the exact failure the
   * guard exists to prevent. Where a provider will report its payout balance,
   * this reads it rather than trusting anyone to remember.
   *
   * **Nothing reports it now.** Safaricom's account-balance API answers to a
   * callback rather than to the caller, so going direct means this loop has
   * nothing to poll and the float is whatever the console says it is. The loop
   * is kept because the shape is right and a provider that does answer can be
   * plugged back in — but the honest position today is that the operator must
   * lower the float themselves when they take money out, and the console says
   * so in those words rather than implying a sync that is not happening.
   *
   * A failed read changes nothing: the last synced figure stands, which is
   * conservative in the direction that matters, because a wallet that has been
   * topped up simply keeps the smaller ceiling until the next poll succeeds.
   */
  async startFloatSync(everyMs = 60_000): Promise<void> {
    if (this.floatTimer) return;

    // Ask once before committing to a timer. If the provider cannot answer at
    // all there is nothing to poll, and a minute-by-minute loop that provably
    // does nothing is worse than no loop: it reads, in the log and in the code,
    // like the float is being kept honest automatically when it is not.
    if ((await walletBalance()) === null) {
      console.log(
        '[solvency] the provider reports no payout balance, so the operator float is ' +
        'whatever the console says it is. Lower it yourself when you take money out ' +
        'of the paybill — the guard trusts it completely.'
      );
      return;
    }

    const sync = async (): Promise<void> => {
      try {
        const balance = await walletBalance();
        if (balance === null) return;
        const { error } = await db.rpc('fpesa_sync_operator_float', { p_value: balance });
        if (error) {
          console.error('[solvency] float sync rejected:', error.message);
          return;
        }
        this.readAt = 0;
      } catch (err) {
        console.error('[solvency] could not read the payout wallet:', err);
      }
    };
    void sync();
    this.floatTimer = setInterval(() => void sync(), everyMs);
  }

  stopFloatSync(): void {
    if (this.floatTimer) clearInterval(this.floatTimer);
    this.floatTimer = null;
  }

  /** Last figure read, without touching the database. */
  peek(): BookFloat {
    return this.cached;
  }

  /**
   * Drops the cache so the next read hits the database.
   *
   * Called when the operator changes the float. Ten seconds of staleness is
   * harmless in the direction that matters — the authoritative check runs
   * inside the trade transaction — but after the float is *lowered* it leaves
   * the panel advertising a ceiling the book no longer has, and a trader typing
   * that number and being refused is the exact experience the ceiling exists
   * to prevent.
   */
  invalidate(): void {
    this.readAt = 0;
  }

  /**
   * The largest live stake the book could currently cover, given that a
   * position's worst case is stake x maxProfitMultiple.
   *
   * Returned so the trade panel can show a real ceiling instead of letting
   * someone type an amount that is only refused after they tap.
   */
  /** True while the guard is deliberately stood down for the build. */
  isRelaxed(): boolean {
    return this.relaxedFlag;
  }

  maxLiveStake(headroom = this.cached.headroom): number {
    // Relaxed, the book is not the constraint, so quoting a ceiling derived
    // from it would be a fiction the placement does not enforce.
    if (this.relaxedFlag) return env.maxStake;
    if (env.maxProfitMultiple <= 0) return env.maxStake;
    // A position may only take a share of the book, so the ceiling is measured
    // against that share rather than the whole of headroom.
    const room = Math.max(0, headroom) * env.maxPositionShare;
    const affordable = Math.floor(room / env.maxProfitMultiple);
    return Math.max(0, Math.min(env.maxStake, affordable));
  }
}

export const solvency = new SolvencyView();
