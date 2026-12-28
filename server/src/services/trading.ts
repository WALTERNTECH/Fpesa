import { env } from '../env.js';
import { db, pgErrorCode } from '../lib/db.js';
import { priceFeed, SYMBOL } from './prices.js';
import { testRig } from './test-rig.js';
import { getInstrument, instrumentOr } from './instruments.js';
import { exposureGuard } from './exposure.js';
import { executionStats } from './execution-stats.js';
import { settings } from './settings.js';
import { quoteDigital, digitalsEnabled, isOfferedWinRate, digitalEdgeFor } from './digital.js';
import { quoteDigit, quoteParity, digitsEnabled, isOfferedDigit, type DigitPick } from './digits.js';
import { solvency } from './solvency.js';
import { hub } from '../realtime/hub.js';

export type TradeRow = {
  id: string;
  user_id: string;
  account_mode: 'demo' | 'real';
  symbol: string;
  direction: 'BUY' | 'SELL';
  stake: string | number;
  duration_sec: number;
  payout_rate: string | number;
  entry_price: string | number;
  exit_price: string | number | null;
  payout: string | number | null;
  profit: string | number | null;
  status: 'OPEN' | 'WON' | 'LOST' | 'TIE' | 'VOID';
  opened_at: string;
  expires_at: string;
  settled_at: string | null;
  multiplier: string | number;
  stop_out_price: string | number | null;
  take_profit_price: string | number | null;
  max_profit: string | number | null;
  close_reason: 'EXPIRY' | 'STOP_OUT' | 'TAKE_PROFIT' | null;
  trade_type:
    | 'SCALED' | 'DIGITAL'
    | 'DIGITS_OVER' | 'DIGITS_UNDER' | 'DIGITS_EVEN' | 'DIGITS_ODD';
  barrier_price: string | number | null;
  run_id?: string | null;
};

export type PublicTrade = {
  id: string;
  accountMode: 'demo' | 'real';
  symbol: string;
  direction: 'BUY' | 'SELL';
  stake: number;
  durationSec: number;
  payoutRate: number;
  entryPrice: number;
  exitPrice: number | null;
  payout: number | null;
  profit: number | null;
  status: TradeRow['status'];
  openedAt: string;
  expiresAt: string;
  settledAt: string | null;
  multiplier: number;
  stopOutPrice: number | null;
  takeProfitPrice: number | null;
  maxProfit: number;
  closeReason: TradeRow['close_reason'];
  /** Which product this is. Both fixed-payout kinds settle on `barrierPrice`. */
  tradeType: TradeRow['trade_type'];
  /**
   * What the position is settled against, fixed when it opened: a price for a
   * digital, and the picked digit 0-9 for an Over/Under. Null on a scaled
   * position, which has no barrier — it is paid on the size of the move.
   * Without this the client cannot show the terms after a position is placed,
   * nor tell the products apart in history.
   */
  barrierPrice: number | null;
};

export function toPublicTrade(row: TradeRow): PublicTrade {
  return {
    id: row.id,
    accountMode: row.account_mode,
    symbol: row.symbol,
    direction: row.direction,
    stake: Number(row.stake),
    durationSec: row.duration_sec,
    payoutRate: Number(row.payout_rate),
    entryPrice: Number(row.entry_price),
    exitPrice: row.exit_price === null ? null : Number(row.exit_price),
    payout: row.payout === null ? null : Number(row.payout),
    profit: row.profit === null ? null : Number(row.profit),
    status: row.status,
    openedAt: row.opened_at,
    expiresAt: row.expires_at,
    settledAt: row.settled_at,
    multiplier: Number(row.multiplier ?? 1),
    stopOutPrice: row.stop_out_price === null ? null : Number(row.stop_out_price),
    takeProfitPrice: row.take_profit_price === null ? null : Number(row.take_profit_price),
    maxProfit: Number(row.max_profit ?? row.stake),
    closeReason: row.close_reason,
    // Rows written before the digital product existed have no trade_type; the
    // column defaults to SCALED and so does this, so old history reads right.
    tradeType: row.trade_type ?? 'SCALED',
    barrierPrice: row.barrier_price == null ? null : Number(row.barrier_price),
  };
}

export const ALLOWED_DURATIONS = [5, 10, 15, 30, 60, 120, 180, 300] as const;
export type Duration = (typeof ALLOWED_DURATIONS)[number];

/**
 * Base multipliers, parsed once from TRADE_MULTIPLIERS ("5:2000,10:1400,...").
 * These are expressed against the reference instrument; every other instrument
 * scales off them by its own `multiplierScale`.
 */
const MULTIPLIERS: Map<number, number> = (() => {
  const map = new Map<number, number>();
  for (const pair of env.multipliers.split(',')) {
    const [secs, mult] = pair.split(':');
    const s = Number(secs);
    const m = Number(mult);
    if (Number.isFinite(s) && Number.isFinite(m) && m > 0) map.set(s, m);
  }

  /**
   * A duration the environment did not name is filled in from the law the
   * named ones already follow, not from a flat constant.
   *
   * Price travels `sigma * sqrt(T)`, and the stop-out sits a move of
   * `1 / multiplier` away, so holding `multiplier * sqrt(T)` constant is what
   * keeps the stop-out the same number of standard deviations away at every
   * length. The shipped values obey it: 2000 at 5s gives 1414 at 10s, 1155 at
   * 15s, 816 at 30s, 577 at 60s, and they are set a shade under each of those.
   *
   * The old fallback was a flat 1000 for anything unnamed. On a five-minute
   * position that puts the stop-out 0.1% away when the market travels 0.156%
   * in that time — under one standard deviation, so it would stop out almost
   * on contact. An environment variable listing only the short durations would
   * have shipped exactly that.
   */
  const anchor = map.get(5) ?? 2000;
  for (const d of ALLOWED_DURATIONS) {
    if (!map.has(d)) map.set(d, Math.round(anchor * Math.sqrt(5 / d)));
  }
  return map;
})();

/**
 * The multiplier for one duration on one instrument.
 *
 * Scaling by the instrument's inverse volatility is what keeps the stop-out the
 * same distance in standard deviations everywhere — see instruments.ts. Without
 * it, a low-volatility index would never resolve inside 5 seconds and a
 * high-volatility one would stop out almost on contact.
 */
export function multiplierFor(durationSec: number, symbol: string = SYMBOL): number {
  const base = MULTIPLIERS.get(durationSec) ?? 1000;
  const scaled = base * instrumentOr(symbol).multiplierScale;
  // Whole numbers keep the figure readable in the UI and on the trade record;
  // the rounding error is far below one tick of price.
  return Math.round(scaled);
}

/**
 * Marks the entry price against the trader so that a position opened and
 * closed with no price movement costs exactly `houseEdge` of the stake.
 *
 * profit = stake x M x (exit - entry)/entry, so an entry offset of edge/M
 * produces a profit of -stake x edge at a flat market. Dividing by the
 * multiplier is what keeps the edge identical across durations even though
 * the multipliers differ.
 */
export function applySpread(
  mid: number,
  direction: 'BUY' | 'SELL',
  multiplier: number,
  precision = 2,
  /**
   * Overridable only so the sandbox's replay can ask "what would this epoch have
   * cost the book at a different edge" without restating the formula somewhere
   * it could quietly drift out of step. Every caller on the live path leaves it
   * alone and gets env.houseEdge, exactly as before.
   */
  edge: number = env.houseEdge
): number {
  const offset = edge / multiplier;
  const sign = direction === 'BUY' ? 1 : -1;
  return roundTo(mid * (1 + sign * offset), precision);
}

/**
 * The price levels at which a position closes itself.
 *
 * Stop-out sits where the loss equals the whole stake — the trader can lose
 * what they staked and not a shilling more. Take-profit sits at the liability
 * ceiling. Both are computed at entry and shown to the trader, so the exit
 * conditions are known before the position is opened.
 */
export function exitLevels(
  entry: number,
  direction: 'BUY' | 'SELL',
  multiplier: number,
  maxProfitMultiple: number,
  precision = 2
): { stopOut: number; takeProfit: number } {
  const lossMove = 1 / multiplier;
  const gainMove = maxProfitMultiple / multiplier;
  const sign = direction === 'BUY' ? 1 : -1;
  return {
    stopOut: roundTo(entry * (1 - sign * lossMove), precision),
    takeProfit: roundTo(entry * (1 + sign * gainMove), precision),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function roundTo(n: number, precision: number): number {
  const f = Math.pow(10, precision);
  return Math.round(n * f) / f;
}

/** Running profit on an open position at the current price. */
export function unrealisedProfit(
  trade: Pick<PublicTrade, 'stake' | 'multiplier' | 'entryPrice' | 'direction' | 'maxProfit'>,
  price: number
): number {
  const move = (price - trade.entryPrice) / trade.entryPrice;
  const signed = trade.direction === 'BUY' ? move : -move;
  const raw = trade.stake * trade.multiplier * signed;
  return round2(Math.min(Math.max(raw, -trade.stake), trade.maxProfit));
}

export class TradeError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export type RunRow = {
  id: string;
  user_id: string;
  account_mode: 'demo' | 'real';
  direction: 'BUY' | 'SELL' | 'AUTO';
  symbol: string;
  stake: string | number;
  duration_sec: number;
  total_count: number;
  completed_count: number;
  net_profit: string | number;
  status: 'RUNNING' | 'DONE' | 'ABORTED';
  abort_reason: string | null;
};

export type PublicRun = {
  id: string;
  direction: 'BUY' | 'SELL' | 'AUTO';
  symbol: string;
  stake: number;
  durationSec: number;
  totalCount: number;
  completedCount: number;
  netProfit: number;
  status: RunRow['status'];
  abortReason: string | null;
};

export function toPublicRun(row: RunRow): PublicRun {
  return {
    id: row.id,
    direction: row.direction,
    symbol: row.symbol ?? SYMBOL,
    stake: Number(row.stake),
    durationSec: row.duration_sec,
    totalCount: row.total_count,
    completedCount: row.completed_count,
    netProfit: Number(row.net_profit),
    status: row.status,
    abortReason: row.abort_reason,
  };
}

/**
 * Resolves a run's configured side into a side for one leg.
 *
 * AUTO is a coin flip, deliberately. The instrument has no drift, so no rule
 * derived from past prices does better than chance — and a rule dressed up as
 * one would be selling the trader a reason that does not exist. Each leg is
 * flipped separately so a run is three independent positions rather than one
 * tripled bet.
 */
/**
 * A trader's promo spread, or undefined.
 *
 * Only used by run legs, which resume after a settlement and therefore hold no
 * session. One lookup by primary key on a path that already touches the
 * database several times.
 */
async function promoEdgeFor(userId: string): Promise<number | undefined> {
  const { data, error } = await db
    .from('users')
    .select('promo_edge, promo_until')
    .eq('id', userId)
    .maybeSingle();
  if (error || !data) return undefined;
  const row = data as { promo_edge: string | number | null; promo_until: string | null };
  if (!row.promo_until || Date.parse(row.promo_until) <= Date.now()) return undefined;
  if (row.promo_edge === null) return undefined;
  return Number(row.promo_edge);
}

function legDirection(configured: 'BUY' | 'SELL' | 'AUTO'): 'BUY' | 'SELL' {
  if (configured !== 'AUTO') return configured;
  return Math.random() < 0.5 ? 'BUY' : 'SELL';
}

/**
 * The market with the lowest measured chance of a stop-out at this duration.
 * Null while the feed is still gathering samples, in which case the caller
 * falls back to whatever the trader already had selected.
 */
export async function pickBestMarket(durationSec: number): Promise<string | null> {
  const rows = (
    await priceFeed.scan(durationSec, (symbol) => multiplierFor(durationSec, symbol))
  ).filter((r) => r.stopOutOdds !== null);
  if (!rows.length) return null;
  rows.sort((a, z) => (a.stopOutOdds ?? 1) - (z.stopOutOdds ?? 1));
  return rows[0]!.symbol;
}

/** What the tick monitor needs to decide whether a position must close now. */
type LivePosition = {
  id: string;
  symbol: string;
  direction: 'BUY' | 'SELL';
  stopOut: number;
  takeProfit: number;
};

class TradingEngine {
  private timers = new Map<string, NodeJS.Timeout>();
  private live = new Map<string, LivePosition>();
  private leaderboardTimer: NodeJS.Timeout | null = null;
  private unsubscribeTicks: (() => void) | null = null;

  async start(): Promise<void> {
    await this.recoverOpenTrades();

    // Nothing subscribes to ticks any more, because nothing emits them. A
    // barrier is no longer noticed as prices go past it — it is found by
    // replaying the stretch the position was open for, at the point of
    // settlement. Same ticks, same comparisons, same outcome, and it no longer
    // depends on this process having been awake at the instant of the touch.

    this.leaderboardTimer = setInterval(() => void this.publishLeaderboard(), 20_000);
    void this.publishLeaderboard();
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.live.clear();
    this.unsubscribeTicks?.();
    if (this.leaderboardTimer) clearInterval(this.leaderboardTimer);
  }

  /**
   * What a position did, decided by replaying the stretch it was open for.
   *
   * This is the change that lets positions settle without a process watching
   * them. The old engine compared each arriving tick against the barriers and
   * closed on the first touch; here the same ticks are generated from the
   * epoch and walked in order, so the first touch is found the same way.
   *
   * Two things are better for it. The exit is the price at the instant the
   * position ended rather than whenever a timer fired, and a stop-out that
   * happened while nothing was running is still a stop-out — it used to be
   * possible for a restart to carry a position straight past its barrier.
   *
   * Returns null when the market has no price for part of the window. A
   * settlement must never invent the number that decides whether someone won.
   */
  private async resolve(row: TradeRow): Promise<
    { reason: 'EXPIRY' | 'STOP_OUT' | 'TAKE_PROFIT'; exit: number } | null
  > {
    const symbol = row.symbol;
    const openedAt = new Date(row.opened_at).getTime();
    const expiresAt = new Date(row.expires_at).getTime();
    const stopOut = row.stop_out_price === null ? null : Number(row.stop_out_price);
    const takeProfit = row.take_profit_price === null ? null : Number(row.take_profit_price);

    // Fixed-payout products have no barrier: they are decided at expiry only,
    // so the path between is irrelevant to them.
    if (stopOut !== null && takeProfit !== null) {
      const path = await priceFeed.pathBetween(symbol, openedAt, Math.min(expiresAt, Date.now()));
      for (const tick of path) {
        const hitStop =
          row.direction === 'BUY' ? tick.price <= stopOut : tick.price >= stopOut;
        const hitTarget =
          row.direction === 'BUY' ? tick.price >= takeProfit : tick.price <= takeProfit;
        if (hitStop) return { reason: 'STOP_OUT', exit: tick.price };
        if (hitTarget) return { reason: 'TAKE_PROFIT', exit: tick.price };
      }
    }

    if (Date.now() < expiresAt) return null;

    const exit = await priceFeed.priceAt(symbol, expiresAt);
    if (exit === null) return null;
    return { reason: 'EXPIRY', exit };
  }

  /**
   * Settles everything that is due, for one trader or for all of them.
   *
   * This is what the poll endpoint and the sweep both call. Positions used to
   * be closed by a timer per position, which is the one thing a function
   * cannot hold, so the trigger moved to "somebody asked" plus a sweep for
   * everyone who closed their tab.
   */
  async settleDue(userId?: string): Promise<number> {
    let q = db.from('trades').select('*').eq('status', 'OPEN');
    if (userId) q = q.eq('user_id', userId);
    const { data, error } = await q.limit(200);
    if (error) {
      console.error('[trading] could not list open trades:', error.message);
      return 0;
    }
    let settled = 0;
    for (const row of (data ?? []) as TradeRow[]) {
      const outcome = await this.resolve(row);
      if (!outcome) continue;
      await this.settle(row.id, outcome.reason, row.symbol, outcome.exit);
      settled++;
    }
    return settled;
  }

  /**
   * A restart (or a Render cold start) must not strand money in OPEN trades.
   * Anything already past expiry settles immediately; the rest get fresh timers.
   */
  private async recoverOpenTrades(): Promise<void> {
    const { data, error } = await db
      .from('trades')
      .select('*')
      .eq('status', 'OPEN');
    if (error) {
      console.error('[trading] failed to load open trades:', error.message);
      return;
    }
    const rows = (data ?? []) as TradeRow[];
    if (rows.length) console.log('[trading] recovering ' + rows.length + ' open trade(s)');
    for (const row of rows) {
      const trade = toPublicTrade(row);
      const msLeft = new Date(row.expires_at).getTime() - Date.now();
      const outcome = await this.resolve(row);
      if (outcome) {
        await this.settle(row.id, outcome.reason, trade.symbol, outcome.exit);
      } else if (msLeft > 0) {
        // Barriers have to be watched again after a restart, or a recovered
        // position could run past its stop-out untouched until expiry.
        this.track(trade);
        this.scheduleSettlement(row.id, msLeft, trade.symbol);
      }
    }
  }

  private track(trade: PublicTrade): void {
    if (trade.stopOutPrice === null || trade.takeProfitPrice === null) return;
    this.live.set(trade.id, {
      id: trade.id,
      symbol: trade.symbol,
      direction: trade.direction,
      stopOut: trade.stopOutPrice,
      takeProfit: trade.takeProfitPrice,
    });
  }

  private scheduleSettlement(tradeId: string, msFromNow: number, symbol: string): void {
    const existing = this.timers.get(tradeId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(tradeId);
      this.live.delete(tradeId);
      void this.settle(tradeId, 'EXPIRY', symbol);
    }, Math.max(msFromNow, 0));
    this.timers.set(tradeId, timer);
  }

  async placeTrade(params: {
    userId: string;
    mode: 'demo' | 'real';
    direction: 'BUY' | 'SELL';
    stake: number;
    durationSec: Duration;
    symbol?: string;
    runId?: string;
    runIndex?: number;
    /**
     * The spread this trader pays, when it differs from the platform's. Passed
     * in rather than looked up because it rides on the session that the caller
     * already holds — a query here would sit on the trade path and delay the
     * entry stamp.
     */
    edge?: number;
    /** Which product: the scaled original, a digital, or Over/Under on a digit. */
    tradeType?:
      | 'SCALED' | 'DIGITAL'
      | 'DIGITS_OVER' | 'DIGITS_UNDER' | 'DIGITS_EVEN' | 'DIGITS_ODD';
    /** The digit an Over/Under ticket settles against. */
    digit?: number;
    /** Digitals only: the share of positions that win, which sets the payout. */
    winRate?: number;
  }): Promise<{ trade: PublicTrade; balance: number }> {
    const { userId, mode, direction, stake, durationSec } = params;
    // Clock starts before any awaiting, so the measurement includes the desk
    // check — which reads the database and is the slowest thing between a
    // trader tapping and their entry price being taken.
    const arrivedAt = Date.now();

    const instrument = getInstrument(params.symbol ?? SYMBOL);
    if (!instrument || !priceFeed.has(instrument.symbol)) {
      throw new TradeError('UNKNOWN_MARKET', 'That market is not available for trading.');
    }
    const symbol = instrument.symbol;
    const priceOnArrival = (await priceFeed.current(symbol)).price;

    if (!Number.isFinite(stake)) {
      throw new TradeError('INVALID_STAKE', 'Enter a valid trade amount.');
    }
    const rounded = Math.round(stake * 100) / 100;
    if (rounded < env.minStake || rounded > env.maxStake) {
      throw new TradeError(
        'STAKE_OUT_OF_RANGE',
        'Trade amount must be between KSh ' + env.minStake + ' and KSh ' +
          env.maxStake.toLocaleString('en-KE') + '.'
      );
    }
    if (!ALLOWED_DURATIONS.includes(durationSec)) {
      throw new TradeError('INVALID_DURATION', 'Choose one of the offered trade durations.');
    }

    // Refuse to open a position until the feed has a real quote behind it.
    // Straight after a cold start the price is still the fallback seed, and a
    // trade opened there would settle against a number we invented.
    if (!priceFeed.isReady()) {
      throw new TradeError(
        'FEED_NOT_READY',
        'Market feed is still connecting. Try again in a few seconds.',
        503
      );
    }

    // The desk stops taking new risk once the day's disbursement target is
    // met. Open positions are unaffected and demo is never gated.
    if (mode === 'real') {
      const allowed = await exposureGuard.allowRealTrade();
      if (!allowed.ok) {
        throw new TradeError('DESK_CLOSED', allowed.reason, 503);
      }
    }

    // The entry price is whatever the server's feed says right now — never a
    // value supplied by the browser.
    const mid = (await priceFeed.current(symbol)).price;
    const multiplier = multiplierFor(durationSec, symbol);
    // House edge, applied the way a broker applies a spread: the entry is
    // marked against the trader by edge/multiplier, so the expected cost is
    // exactly env.houseEdge of the stake, identically at every duration and on
    // every instrument.
    // The live edge, not the deploy-time one. Read synchronously from cache so
    // pricing never waits on the database — see services/settings.ts.
    // A promo's reduced spread if this trader holds one, otherwise the
    // platform's live edge. Bounded here as well as at every write, because a
    // bad value would mis-price a real position.
    const isDigital = params.tradeType === 'DIGITAL';
    const digitPick: DigitPick | null =
      params.tradeType === 'DIGITS_OVER' ? 'OVER'
      : params.tradeType === 'DIGITS_UNDER' ? 'UNDER'
      : null;
    // Even/Odd has no digit to pick: both halves carry the same odds.
    const parityPick: 'EVEN' | 'ODD' | null =
      params.tradeType === 'DIGITS_EVEN' ? 'EVEN'
      : params.tradeType === 'DIGITS_ODD' ? 'ODD'
      : null;
    const scaledEdge =
      typeof params.edge === 'number' && params.edge >= 0 && params.edge <= 0.2
        ? params.edge
        : settings.houseEdge();
    // A digital is priced off its own, lower edge — see digitalEdgeFor. The
    // trader's pass still applies to it when the pass is the better rate.
    const edge =
      isDigital || digitPick || parityPick ? digitalEdgeFor(params.edge ?? null) : scaledEdge;

    if (parityPick && !digitsEnabled()) {
      throw new TradeError('DIGITS_OFF', 'That product is not available yet.', 503);
    }
    if (digitPick) {
      if (!digitsEnabled()) {
        throw new TradeError('DIGITS_OFF', 'That product is not available yet.', 503);
      }
      if (params.digit === undefined || !isOfferedDigit(digitPick, params.digit)) {
        throw new TradeError('VALIDATION', 'Choose an offered digit.');
      }
    }
    if (isDigital) {
      if (!digitalsEnabled()) {
        throw new TradeError('DIGITAL_OFF', 'That product is not available yet.', 503);
      }
      if (!isOfferedWinRate(params.winRate ?? env.digitalWinRate)) {
        throw new TradeError('VALIDATION', 'Choose one of the offered win rates.');
      }
    }

    // A digital carries its edge in the payout rather than in the entry price,
    // so it opens at the mid with no spread applied. Marking the entry as well
    // would charge the edge twice.
    const quote = isDigital
      ? quoteDigital({
          winRate: params.winRate ?? env.digitalWinRate,
          durationSec,
          price: mid,
          sigma: instrument.sigma,
          edge,
          direction,
          precision: instrument.precision,
        })
      : null;

    // Over/Under is decided by the closing digit, so it has no barrier to
    // place and nothing to price off volatility — the odds are arithmetic.
    const digitQuote = digitPick
      ? quoteDigit(digitPick, params.digit!, edge)
      : parityPick
      ? quoteParity(parityPick, edge)
      : null;

    // Both fixed-payout products carry their edge in the payout, so they open
    // at the mid. Marking the entry as well would charge it twice.
    const entry = quote || digitQuote
      ? mid
      : applySpread(mid, direction, multiplier, instrument.precision, edge);
    const { stopOut, takeProfit } = quote || digitQuote
      // Neither fixed-payout product has running exit levels: they settle at
      // expiry only, so the tick-by-tick barrier scan must never see them.
      ? { stopOut: null as number | null, takeProfit: null as number | null }
      : exitLevels(entry, direction, multiplier, env.maxProfitMultiple, instrument.precision);

    // For a digital this is the win payout, which is exactly what the solvency
    // guard should reserve: the most the position can ever pay out.
    const maxProfit = quote
      ? Math.round(rounded * quote.payoutRate * 100) / 100
      : digitQuote
      ? Math.round(rounded * digitQuote.payoutRate * 100) / 100
      : Math.round(rounded * env.maxProfitMultiple * 100) / 100;

    // Everything above this line is what stands between the tap and the price
    // the trader is given; everything below is bookkeeping that cannot change
    // it, because the entry is already fixed.
    const stampedAt = Date.now();
    const writeStartedAt = stampedAt;

    const { data, error } = await db.rpc('fpesa_place_trade', {
      p_user: userId,
      p_mode: mode,
      p_direction: direction,
      p_stake: rounded,
      p_duration: durationSec,
      p_entry: entry,
      p_payout_rate: env.payoutRate,
      p_symbol: symbol,
      p_multiplier: multiplier,
      p_stop_out: stopOut,
      p_take_profit: takeProfit,
      p_max_profit: maxProfit,
      // Checked inside the same transaction that debits the balance, so two
      // trades arriving together cannot both pass a limit only one fits in.
      p_operator_float: env.operatorFloat,
      p_position_share: env.maxPositionShare,
      p_trade_type: digitPick
        ? 'DIGITS_' + digitPick
        : parityPick
        ? 'DIGITS_' + parityPick
        : isDigital
        ? 'DIGITAL'
        : 'SCALED',
      // On Over/Under the barrier column carries the picked digit rather than
      // a price — the thing the position is settled against either way.
      // Even/Odd has no barrier at all; Over/Under stores the picked digit here.
      p_barrier: quote ? quote.barrier : digitPick ? digitQuote!.digit : null,
    });

    if (error) {
      const code = pgErrorCode(error.message);
      if (code === 'INSUFFICIENT_FUNDS') {
        throw new TradeError(
          'INSUFFICIENT_FUNDS',
          mode === 'demo'
            ? 'Your demo balance is too low for that amount.'
            : 'Insufficient balance. Deposit to continue trading.'
        );
      }
      if (code === 'FLOAT_LIMIT') {
        // The book cannot cover this position's maximum payout. Refusing to
        // take the bet is the honest failure; taking it and being unable to pay
        // the win is the one this exists to prevent.
        const room = Number(/FLOAT_LIMIT:([0-9.]+)/.exec(error.message)?.[1] ?? 0);
        const affordable = Math.floor(room / env.maxProfitMultiple);
        throw new TradeError(
          'FLOAT_LIMIT',
          affordable >= env.minStake
            ? 'The largest live trade available right now is KSh ' +
              affordable.toLocaleString('en-KE') + '. Try that or less.'
            : 'Live trading is at capacity for the moment. Demo is unaffected.',
          503
        );
      }
      // Over/Under settles off the instrument's display precision and the
      // database refuses the trade when the symbol has no row for it. That is
      // a gap in our setup, not something the trader did, so say so plainly
      // instead of asking them to try again at something that cannot succeed.
      if (code === 'DIGITS_UNAVAILABLE') {
        throw new TradeError(
          'DIGITS_UNAVAILABLE',
          'Over/Under and Even/Odd are not available on this market yet. The other markets have them.',
          503
        );
      }
      if (code === 'DIGIT_RANGE') {
        throw new TradeError(
          'DIGIT_RANGE',
          'Over 9 and Under 0 can never win, so they are not offered. Pick another digit.',
          400
        );
      }
      if (code === 'DIGIT_REQUIRED') {
        throw new TradeError('DIGIT_REQUIRED', 'Pick a digit from 0 to 9 for this ticket.', 400);
      }
      if (code === 'BARRIER_REQUIRED') {
        throw new TradeError('BARRIER_REQUIRED', 'That ticket needs a barrier price.', 400);
      }
      if (code === 'INVALID_TYPE') {
        throw new TradeError('INVALID_TYPE', 'That trade type is not offered.', 400);
      }
      if (code === 'USER_NOT_FOUND') throw new TradeError('USER_NOT_FOUND', 'Account not found.', 404);
      console.error('[trading] place failed:', error.message);
      throw new TradeError('TRADE_FAILED', 'Could not open the trade. Please try again.', 500);
    }

    const result = data as { trade: TradeRow; balance: string | number };
    if (params.runId) {
      // The place function is shared with hand-placed trades, so the run
      // linkage is attached here rather than threaded through its signature.
      await db
        .from('trades')
        .update({ run_id: params.runId, run_index: params.runIndex ?? null })
        .eq('id', result.trade.id);
      result.trade.run_id = params.runId;
    }
    const trade = toPublicTrade(result.trade);
    this.track(trade);
    this.scheduleSettlement(trade.id, durationSec * 1000, symbol);

    // Recorded after the position is safely open, so measurement can never be
    // what delays or breaks a trade. The drift is expressed against the barrier
    // rather than in shillings: the same move means something different on an
    // index at 6,500 and one at 1,000, but a share of the stop-out distance is
    // comparable everywhere.
    try {
      const barrier = mid / multiplier;
      executionStats.record({
        symbol,
        stampMs: stampedAt - arrivedAt,
        writeMs: Date.now() - writeStartedAt,
        driftShareOfBarrier: barrier > 0 ? Math.abs(mid - priceOnArrival) / barrier : 0,
      });
    } catch (err) {
      // The position is already open and the trader is owed their receipt. A
      // statistics failure must not turn a successful trade into an error the
      // client shows as a failure, so it is logged and dropped.
      console.error('[trading] execution stats failed (trade is unaffected):', err);
    }

    return { trade, balance: Number(result.balance) };
  }

  /**
   * Starts an auto-run: the same ticket placed `count` times, each leg opening
   * only once the previous has settled.
   *
   * Sequencing lives on the server rather than in the browser so a locked
   * phone, a dropped connection or a closed tab cannot strand a run half way
   * through. Nothing about a leg differs from a hand-placed trade — same entry,
   * same barriers, same settlement.
   */
  async startRun(params: {
    userId: string;
    mode: 'demo' | 'real';
    direction: 'BUY' | 'SELL' | 'AUTO';
    stake: number;
    durationSec: Duration;
    count: number;
    symbol?: string;
    /** The trader's promo spread, if they hold one. See placeTrade. */
    edge?: number;
  }): Promise<{ run: PublicRun; trade: PublicTrade; balance: number }> {
    const { userId, mode, direction, stake, durationSec, count } = params;

    // 'AUTO' hands the choice of market to the scan: the instrument whose
    // measured volatility currently gives this duration the lowest chance of
    // being stopped out. Direction is still a coin flip per leg — the series is
    // driftless, so where to stand can be chosen and which way to face cannot.
    const requested =
      params.symbol && params.symbol.toUpperCase() === 'AUTO'
        ? (await pickBestMarket(durationSec)) ?? SYMBOL
        : params.symbol ?? SYMBOL;

    const instrument = getInstrument(requested);
    if (!instrument || !priceFeed.has(instrument.symbol)) {
      throw new TradeError('UNKNOWN_MARKET', 'That market is not available for trading.');
    }

    const { data, error } = await db
      .from('trade_runs')
      .insert({
        user_id: userId,
        account_mode: mode,
        direction,
        symbol: instrument.symbol,
        stake: Math.round(stake * 100) / 100,
        duration_sec: durationSec,
        total_count: count,
      })
      .select('*')
      .single();
    if (error || !data) {
      console.error('[trading] could not open run:', error?.message);
      throw new TradeError('RUN_FAILED', 'Could not start the auto-run.', 500);
    }
    const run = data as RunRow;

    try {
      const first = await this.placeTrade({
        userId, mode, direction: legDirection(direction), stake, durationSec,
        symbol: instrument.symbol, runId: run.id, runIndex: 1, edge: params.edge,
      });
      return { run: toPublicRun(run), ...first };
    } catch (err) {
      // The run never got off the ground; close it rather than leave a
      // RUNNING row that nothing will ever advance.
      await db.rpc('fpesa_abort_run', {
        p_run: run.id,
        p_reason: err instanceof TradeError ? err.message : 'Could not open the first trade',
      });
      throw err;
    }
  }

  /**
   * Records a settled leg against its run and opens the next one.
   *
   * A leg that cannot be funded, or a desk that has since closed, ends the run
   * cleanly with a reason rather than silently stopping — the trader is told
   * how many legs actually ran and what the net came to.
   */
  private async advanceRun(runId: string, profit: number, userId: string): Promise<void> {
    const { data, error } = await db.rpc('fpesa_advance_run', {
      p_run: runId,
      p_profit: profit,
    });
    if (error) {
      console.error('[trading] advance run failed:', error.message);
      return;
    }
    const result = data as { stale?: true; run?: RunRow; more?: boolean };
    if (result.stale || !result.run) return;

    const run = result.run;
    if (!result.more) {
      hub.toUser(userId, { type: 'run', run: toPublicRun(run) });
      return;
    }

    try {
      const next = await this.placeTrade({
        userId,
        edge: await promoEdgeFor(userId),
        mode: run.account_mode,
        direction: legDirection(run.direction),
        stake: Number(run.stake),
        durationSec: run.duration_sec as Duration,
        symbol: run.symbol,
        runId: run.id,
        runIndex: run.completed_count + 1,
      });
      hub.toUser(userId, {
        type: 'run',
        run: toPublicRun(run),
        trade: next.trade,
        balance: next.balance,
      });
    } catch (err) {
      const reason =
        err instanceof TradeError ? err.message : 'The next trade could not be opened.';
      const { data: aborted } = await db.rpc('fpesa_abort_run', {
        p_run: run.id,
        p_reason: reason,
      });
      const a = aborted as { run?: RunRow } | null;
      hub.toUser(userId, {
        type: 'run',
        run: a?.run ? toPublicRun(a.run) : { ...toPublicRun(run), status: 'ABORTED', abortReason: reason },
      });
    }
  }

  /** Settles one trade against its own market's feed. Safe to call twice. */
  async settle(
    tradeId: string,
    reason: 'EXPIRY' | 'STOP_OUT' | 'TAKE_PROFIT',
    symbol: string = SYMBOL,
    /**
     * The price the position actually ended at. Passed in rather than read
     * here, because "the price now" and "the price when this expired" stopped
     * being the same thing once settlement stopped being driven by a timer —
     * and it is the second one that decides the outcome.
     */
    exitPrice?: number
  ): Promise<void> {
    const exit = exitPrice ?? (await priceFeed.current(symbol)).price;
    this.live.delete(tradeId);

    // Null unless the test rig is armed, in which case it decides fixed-payout
    // outcomes instead of the closing digit and the row is stamped as forced.
    const force = await testRig.decide(tradeId);

    const { data, error } = await db.rpc('fpesa_settle_trade', {
      p_trade: tradeId,
      p_exit: exit,
      p_reason: reason,
      p_force: force,
    });

    if (error) {
      console.error('[trading] settle failed for ' + tradeId + ':', error.message);
      // Retry once shortly; a transient DB blip should not strand a stake.
      this.scheduleSettlement(tradeId, 3000, symbol);
      return;
    }

    const result = data as
      | { already_settled: true }
      | { trade: TradeRow; balance: string | number };

    if ('already_settled' in result) return;

    const trade = toPublicTrade(result.trade);
    const balance = Number(result.balance);

    hub.toUser(result.trade.user_id, { type: 'trade', trade, balance });

    // A leg of an auto-run pulls the next leg in behind it.
    if (result.trade.run_id) {
      void this.advanceRun(result.trade.run_id, trade.profit ?? 0, result.trade.user_id);
    }

    // Real-money wins above a threshold surface on the public activity feed.
    if (trade.accountMode === 'real' && trade.status === 'WON' && (trade.profit ?? 0) >= 500) {
      const { data: userRow } = await db
        .from('users')
        .select('username')
        .eq('id', result.trade.user_id)
        .maybeSingle();
      const username = (userRow as { username?: string } | null)?.username;
      if (username) {
        await db.from('activity_feed').insert({
          kind: 'BIG_WIN',
          username,
          amount: trade.profit ?? 0,
        });
        hub.broadcast({
          type: 'feed',
          kind: 'BIG_WIN',
          username: maskUsername(username),
          amount: trade.profit ?? 0,
          createdAt: new Date().toISOString(),
        });
      }
    }

    if (trade.accountMode === 'real') {
      void this.publishLeaderboard();
      // A settled position releases the headroom it was holding, so the next
      // trader should see the larger ceiling straight away.
      void solvency.read(0);
    }
  }

  async publishLeaderboard(): Promise<void> {
    const rows = await getLeaderboard();
    hub.broadcast({ type: 'leaderboard', rows });
  }
}

export type LeaderboardRow = {
  username: string;
  profit: number;
  wins: number;
  trades: number;
};

export async function getLeaderboard(limit = 5): Promise<LeaderboardRow[]> {
  const { data, error } = await db.rpc('fpesa_leaderboard', { p_limit: limit });
  if (error) {
    console.error('[trading] leaderboard failed:', error.message);
    return [];
  }
  return ((data ?? []) as Array<{
    username: string;
    profit: string | number;
    wins: string | number;
    trades: string | number;
  }>).map((r) => ({
    username: maskUsername(r.username),
    profit: Number(r.profit),
    wins: Number(r.wins),
    trades: Number(r.trades),
  }));
}

/**
 * Public boards and feeds show a partly-masked handle. Traders get recognition
 * without the site publishing a full list of who holds a balance.
 */
export function maskUsername(name: string): string {
  if (name.length <= 2) return name[0] + '*';
  if (name.length <= 4) return name.slice(0, 2) + '*'.repeat(name.length - 2);
  return name.slice(0, 3) + '*'.repeat(Math.min(name.length - 3, 4));
}

export const tradingEngine = new TradingEngine();
