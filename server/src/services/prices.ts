import { db } from '../lib/db.js';
import { env } from '../env.js';
import {
  currentEpoch,
  epochCovering,
  pathOf,
  priceAtTick,
  publicView,
  ticksElapsed,
  type LiveEpoch,
} from './epoch-store.js';
import {
  DEFAULT_SYMBOL,
  INSTRUMENTS,
  getInstrument,
  instrumentOr,
} from './instruments.js';

export type Tick = { symbol: string; price: number; ts: number };
export type Candle = { time: number; open: number; high: number; low: number; close: number };

/** The instrument a request means when it names none. */
export const SYMBOL = DEFAULT_SYMBOL;
export const TIMEFRAMES = ['1s', '5s', '15s', '1m', '5m'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

const TF_SECONDS: Record<Timeframe, number> = {
  '1s': 1, '5s': 5, '15s': 15, '1m': 60, '5m': 300,
};

const TICK_MS = 250;
const MAX_BARS = 600;
/** Ticks of log-returns the realised-volatility measure looks back over (~60s). */
const VOL_WINDOW = 240;

/**
 * The price feed, derived rather than accumulated.
 *
 * There is no tick timer here and nothing to start. Every answer is computed
 * from the epoch row that was running at the moment being asked about, which
 * is what lets this serve a market from a function that exists only for the
 * length of one request.
 *
 * It also fixed something the ticking engine got wrong by construction: a
 * position now settles at the price its expiry actually fell on, not at
 * whatever the price happened to be when a timer got round to firing.
 */

// ------------------------------------------------------------- path caching
/**
 * A replayed epoch never changes, so a warm instance should replay each one
 * once. Bounded because an instance can live for hours and the chart walks
 * backwards through epochs.
 */
const MAX_CACHED_PATHS = 48;
const paths = new Map<string, number[]>();

function fullPath(e: LiveEpoch): number[] {
  const key = e.symbol + ':' + e.epoch;
  const hit = paths.get(key);
  if (hit) return hit;
  const built = pathOf(e, Math.floor(e.epochMs / e.tickMs));
  paths.set(key, built);
  if (paths.size > MAX_CACHED_PATHS) {
    const oldest = paths.keys().next().value;
    if (oldest !== undefined) paths.delete(oldest);
  }
  return built;
}

/**
 * The price at a wall-clock instant inside an epoch.
 *
 * Deliberately reads from the full replayed path rather than replaying up to
 * the instant: one array per epoch is cheaper than one replay per question,
 * and both produce the same numbers because the generator is a pure function
 * of the tick index.
 */
function priceAtMoment(e: LiveEpoch, at: number): number {
  const n = ticksElapsed(e, at);
  if (n <= 0) return e.startPrice;
  const path = fullPath(e);
  return path[n - 1] ?? e.startPrice;
}

// ------------------------------------------------------------------ day open
const dayOpens = new Map<string, { day: number; price: number }>();

function utcDayStart(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Where this market opened today, for the session-change figure.
 *
 * Read from the first epoch of the UTC day rather than from whenever the
 * process happened to boot. The old engine used its own start price, so the
 * "change today" a trader saw reset itself on every deploy.
 */
async function dayOpenOf(symbol: string, fallback: number): Promise<number> {
  const day = utcDayStart(Date.now());
  const hit = dayOpens.get(symbol);
  if (hit && hit.day === day) return hit.price;

  const { data, error } = await db
    .from('fairness_epochs')
    .select('start_price')
    .eq('symbol', symbol)
    .gte('started_at', new Date(day).toISOString())
    .order('epoch', { ascending: true })
    .limit(1)
    .maybeSingle();

  const price = !error && data
    ? Number((data as { start_price: number | string }).start_price)
    : fallback;
  dayOpens.set(symbol, { day, price });
  return price;
}

// ----------------------------------------------------------------- the feed
class DerivedFeed {
  /**
   * Synthetic is the only mode a function can serve. A live upstream needs
   * something polling it between requests, and there is nothing between
   * requests here. Reported rather than silently substituted: quietly serving
   * a synthetic index to someone who configured a real one would be the worst
   * possible way to handle this.
   */
  private syntheticOnly(): boolean {
    return env.priceMode === 'synthetic';
  }

  has(symbol: string): boolean {
    return this.syntheticOnly() && INSTRUMENTS.some((i) => i.symbol === symbol);
  }

  tradeableSymbols(): string[] {
    return this.syntheticOnly() ? INSTRUMENTS.map((i) => i.symbol) : [];
  }

  isReady(): boolean {
    return this.syntheticOnly();
  }

  precisionFor(symbol: string): number {
    return instrumentOr(symbol).precision;
  }

  health(): { source: string; anchored: boolean; lastUpstreamAt: number; mode: string } {
    return {
      source: this.syntheticOnly() ? 'derived' : 'unsupported',
      anchored: this.isReady(),
      lastUpstreamAt: 0,
      mode: env.priceMode,
    };
  }

  /** The price right now. */
  async current(symbol: string = SYMBOL): Promise<Tick> {
    const now = Date.now();
    const e = await currentEpoch(symbol);
    return { symbol, price: e ? priceAtMoment(e, now) : 0, ts: now };
  }

  /**
   * The price at a past instant — the one settlement must use.
   *
   * Returns null when nothing was serving this market at that moment. A
   * settlement that invented a price for a gap would be making up the number
   * that decides whether someone won.
   */
  async priceAt(symbol: string, ts: number): Promise<number | null> {
    if (ts > Date.now()) return null;
    const e = await epochCovering(symbol, ts);
    return e ? priceAtMoment(e, ts) : null;
  }

  /**
   * Every price this market printed between two instants, oldest first.
   *
   * This is what replaces the push stream: a client asks what it missed and
   * gets exactly the ticks it missed, with their real timestamps. Nothing is
   * interpolated or resampled — these are the same numbers the socket used to
   * push, delivered in batches instead of one at a time.
   */
  async ticksBetween(symbol: string, after: number, until = Date.now()): Promise<Tick[]> {
    const e = await currentEpoch(symbol);
    if (!e) return [];
    const out: Tick[] = [];

    // Only the running epoch is walked. A client that has been away longer
    // than one epoch does not want five minutes of backfill at 4 a second; it
    // wants the current price, which the last entry here is.
    const from = Math.max(after, e.startedAt - 1);
    const firstTick = Math.max(1, ticksElapsed(e, from) + 1);
    const lastTick = ticksElapsed(e, until);
    if (lastTick < firstTick) return out;

    const path = fullPath(e);
    const start = Math.max(firstTick, lastTick - MAX_BARS + 1);
    for (let n = start; n <= lastTick; n++) {
      const price = path[n - 1];
      if (price === undefined) continue;
      out.push({ symbol, price, ts: e.startedAt + n * e.tickMs });
    }
    return out;
  }

  /**
   * The last `count` prices this market printed, newest last.
   *
   * Walks back through epochs until it has enough or runs out of market. Used
   * by the digit scan, which needs a long tail of closing digits and used to
   * get it by buffering ticks as they arrived — so it had nothing to say for
   * the first eight minutes after every restart.
   */
  async recentPrices(symbol: string, count: number): Promise<number[]> {
    const out: number[] = [];
    const now = Date.now();
    let at = now;
    for (let guard = 0; guard < 8 && out.length < count; guard++) {
      const e = await epochCovering(symbol, at) ?? (guard === 0 ? await currentEpoch(symbol) : null);
      if (!e) break;
      const upTo = ticksElapsed(e, Math.min(now, e.startedAt + e.epochMs - 1));
      if (upTo > 0) {
        const path = fullPath(e).slice(0, upTo);
        out.unshift(...path.slice(Math.max(0, path.length - (count - out.length))));
      }
      at = e.startedAt - 1;
    }
    return out.slice(-count);
  }

  /**
   * The path between two instants, for deciding whether a barrier was touched.
   *
   * The ticking engine checked barriers as prices arrived. Nothing arrives
   * here, so the check happens the other way round: when a position is being
   * settled, the stretch it was open for is replayed and examined. Same ticks,
   * same comparisons, same answer — and it no longer depends on the server
   * having been awake at the moment of the touch.
   */
  async pathBetween(symbol: string, from: number, to: number): Promise<Tick[]> {
    const out: Tick[] = [];
    let cursor = from;
    // A position used to be at most 60 seconds, which spanned one epoch or
    // two. It can now run five minutes, which is a whole epoch, so the walk
    // has to cross more of them — and the guard must not be a number that
    // quietly truncates the path if an epoch is ever shortened. Truncating it
    // would drop ticks, and a dropped tick is a stop-out that never happened.
    for (let guard = 0; guard < 16 && cursor < to; guard++) {
      const e = await epochCovering(symbol, cursor);
      if (!e) {
        // A gap. Jump to whatever epoch comes next rather than fabricating.
        const next = await epochCovering(symbol, cursor + 1000);
        if (!next) return out;
        cursor = next.startedAt;
        continue;
      }
      const epochEnd = e.startedAt + e.epochMs;
      const until = Math.min(to, epochEnd - 1);
      const firstTick = Math.max(1, ticksElapsed(e, cursor) + 1);
      const lastTick = ticksElapsed(e, until);
      if (lastTick >= firstTick) {
        const path = fullPath(e);
        for (let n = firstTick; n <= lastTick; n++) {
          const price = path[n - 1];
          if (price === undefined) continue;
          out.push({ symbol, price, ts: e.startedAt + n * e.tickMs });
        }
      }
      cursor = epochEnd;
    }
    return out;
  }

  async stats(symbol: string = SYMBOL): Promise<{
    price: number; change: number; changePct: number; dayOpen: number;
  }> {
    const e = await currentEpoch(symbol);
    if (!e) return { price: 0, change: 0, changePct: 0, dayOpen: 0 };
    const price = priceAtMoment(e, Date.now());
    const dayOpen = await dayOpenOf(symbol, e.startPrice);
    const p = e.precision;
    const change = price - dayOpen;
    return {
      price,
      change: roundTo(change, p),
      changePct: dayOpen ? Math.round((change / dayOpen) * 10000) / 100 : 0,
      dayOpen: roundTo(dayOpen, p),
    };
  }

  async snapshot(): Promise<Array<{
    symbol: string; name: string; volatility: number; precision: number;
    price: number; change: number; changePct: number; dayOpen: number;
  }>> {
    const list = this.tradeableSymbols();
    return Promise.all(
      list.map(async (symbol) => {
        const i = instrumentOr(symbol);
        return {
          symbol,
          name: i.name,
          volatility: i.volatility,
          precision: i.precision,
          ...(await this.stats(symbol)),
        };
      })
    );
  }

  /**
   * Chart bars, built from the prices this market actually printed.
   *
   * The old engine fabricated 600 bars of plausible-looking history at boot
   * because it had none — a chart of invented prices sitting directly above a
   * real one. These are derived from the epochs that actually ran, so a bar
   * either happened or is absent.
   *
   * Coarse timeframes read epoch start prices straight from the chain instead
   * of replaying, which is exact for 5m because an epoch *is* five minutes.
   */
  async history(symbol: string, tf: Timeframe): Promise<Candle[]> {
    const e = await currentEpoch(symbol);
    if (!e) return [];
    const step = TF_SECONDS[tf];

    if (step >= 300) return this.coarseHistory(symbol, step);

    // How many epochs back it takes to fill the chart, within reason.
    const perEpoch = e.epochMs / 1000 / step;
    const want = Math.min(Math.ceil(MAX_BARS / Math.max(perEpoch, 1)), 12);
    const epochs = await this.recentEpochs(symbol, want);
    if (!epochs.length) return [];

    const buckets = new Map<number, Candle>();
    for (const epoch of epochs) {
      const path = fullPath(epoch);
      const ticks = Math.min(path.length, ticksElapsed(epoch, Date.now()));
      // From 0, not 1. Tick 0 is the epoch's opening price — a real published
      // number, and the only one that exists in the first quarter-second of a
      // new epoch. Starting at 1 left the chart blank for anyone who arrived
      // just after a rotation, which is exactly when a market looks broken.
      for (let n = 0; n <= ticks; n++) {
        const price = n === 0 ? epoch.startPrice : path[n - 1]!;
        const sec = Math.floor((epoch.startedAt + n * epoch.tickMs) / 1000);
        const time = Math.floor(sec / step) * step;
        const bar = buckets.get(time);
        if (!bar) {
          buckets.set(time, { time, open: price, high: price, low: price, close: price });
        } else {
          bar.close = price;
          if (price > bar.high) bar.high = price;
          if (price < bar.low) bar.low = price;
        }
      }
    }
    const derived = [...buckets.values()].sort((a, z) => a.time - z.time);
    if (derived.length >= MAX_BARS || !epochs.length) return derived.slice(-MAX_BARS);

    // Not enough replayable history to fill the chart. Back the thin end with
    // the chain's own opening prices rather than showing a stub.
    const earliest = epochs[0]!.startedAt;
    const older = (await this.backfill(symbol, step, earliest))
      .filter((bar) => !buckets.has(bar.time));
    return [...older, ...derived].slice(-MAX_BARS);
  }

  /** 5m bars straight from the chain: one epoch, one bar. */
  private async coarseHistory(symbol: string, step: number): Promise<Candle[]> {
    const { data, error } = await db
      .from('fairness_epochs')
      .select('start_price,started_at')
      .eq('symbol', symbol)
      .order('epoch', { ascending: false })
      .limit(MAX_BARS);
    if (error || !data) return [];
    const rows = (data as Array<{ start_price: number | string; started_at: string }>)
      .map((r) => ({ price: Number(r.start_price), ts: new Date(r.started_at).getTime() }))
      .reverse();

    const out: Candle[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const close = rows[i + 1]?.price ?? row.price;
      const open = row.price;
      out.push({
        time: Math.floor(row.ts / 1000 / step) * step,
        open,
        high: Math.max(open, close),
        low: Math.min(open, close),
        close,
      });
    }
    return out;
  }

  /**
   * Bars for a market that has only just started generating them.
   *
   * A chain that has run for years but has only one derivable epoch — which
   * is every market the first time this deploys — can fill a 1s chart but not
   * a 1m one. Rather than draw almost nothing, the thin end is backed with the
   * opening price of each earlier epoch, read straight from the chain. They
   * are sparser than the requested timeframe and they are real: every one is a
   * price this market actually opened an epoch at.
   */
  private async backfill(symbol: string, step: number, before: number): Promise<Candle[]> {
    const { data, error } = await db
      .from('fairness_epochs')
      .select('start_price,started_at')
      .eq('symbol', symbol)
      .lt('started_at', new Date(before).toISOString())
      .order('epoch', { ascending: false })
      .limit(MAX_BARS);
    if (error || !data) return [];
    const rows = (data as Array<{ start_price: number | string; started_at: string }>)
      .map((r) => ({ price: Number(r.start_price), ts: new Date(r.started_at).getTime() }))
      .reverse();

    const out: Candle[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const close = rows[i + 1]?.price ?? row.price;
      out.push({
        time: Math.floor(row.ts / 1000 / step) * step,
        open: row.price,
        high: Math.max(row.price, close),
        low: Math.min(row.price, close),
        close,
      });
    }
    return out;
  }

  private async recentEpochs(symbol: string, count: number): Promise<LiveEpoch[]> {
    const now = Date.now();
    const out: LiveEpoch[] = [];
    const head = await currentEpoch(symbol);
    if (!head) return out;
    out.push(head);
    let at = head.startedAt - 1;
    for (let i = 1; i < count; i++) {
      const e = await epochCovering(symbol, at);
      if (!e) break;
      out.unshift(e);
      at = e.startedAt - 1;
      if (now - at > 24 * 60 * 60 * 1000) break;
    }
    return out;
  }

  /**
   * Volatility each market has actually shown over the last minute, and from
   * it the chance a position of the given duration is stopped out before it
   * expires.
   *
   * Measured from the replayed path rather than from a rolling buffer, so it
   * is available immediately instead of after four minutes of warm-up — the
   * old version returned null until it had seen 60 ticks, which on a process
   * that restarted often meant most of the time.
   */
  async scan(
    durationSec: number,
    multiplierFor: (symbol: string) => number
  ): Promise<Array<{
    symbol: string; name: string; volatility: number; designSigma: number;
    realisedSigma: number | null; relative: number | null;
    stopOutOdds: number | null; samples: number;
  }>> {
    const now = Date.now();
    return Promise.all(
      this.tradeableSymbols().map(async (symbol) => {
        const i = instrumentOr(symbol);
        const e = await currentEpoch(symbol);
        const design = i.sigma;
        let realised: number | null = null;
        let samples = 0;

        if (e) {
          const upTo = ticksElapsed(e, now);
          const path = fullPath(e);
          const from = Math.max(1, upTo - VOL_WINDOW);
          const window = path.slice(from - 1, upTo);
          samples = Math.max(0, window.length - 1);
          if (samples >= 60) {
            const returns: number[] = [];
            for (let n = 1; n < window.length; n++) {
              const a = window[n - 1]!;
              const b = window[n]!;
              if (a > 0 && b > 0) returns.push(Math.log(b / a));
            }
            const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
            const variance =
              returns.reduce((s, r) => s + (r - mean) * (r - mean), 0) /
              Math.max(returns.length - 1, 1);
            realised = Math.sqrt(variance) / Math.sqrt(TICK_MS / 1000);
          }
        }

        const barrier = 1 / multiplierFor(symbol);
        const sigma = realised ?? design;
        const travel = sigma * Math.sqrt(durationSec);
        const odds = travel > 0 ? 2 * (1 - normalCdf(barrier / travel)) : 0;
        return {
          symbol,
          name: i.name,
          volatility: i.volatility,
          designSigma: design,
          realisedSigma: realised,
          relative: realised === null ? null : realised / design,
          stopOutOdds: realised === null ? null : Math.max(0, Math.min(1, odds)),
          samples,
        };
      })
    );
  }

  /** The open commitment for a market: hash now, seed once the epoch closes. */
  async commitment(symbol: string = SYMBOL): Promise<ReturnType<typeof publicView> | null> {
    const e = await currentEpoch(symbol);
    return e ? publicView(e) : null;
  }

  async params(symbol: string = SYMBOL): Promise<{
    tickMs: number; epochMs: number; sigma: number; drift: number;
  }> {
    const e = await currentEpoch(symbol);
    const i = instrumentOr(symbol);
    return {
      tickMs: e?.tickMs ?? TICK_MS,
      epochMs: e?.epochMs ?? env.synth.epochMs,
      sigma: e?.sigma ?? i.sigma,
      drift: e?.drift ?? env.synth.drift,
    };
  }
}

function roundTo(n: number, precision: number): number {
  const f = Math.pow(10, precision);
  return Math.round(n * f) / f;
}

/** Abramowitz-Stegun 7.1.26. Accurate to ~7.5e-8, far past what is needed. */
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const prob =
    d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 +
      t * (-1.821255978 + t * 1.330274429))));
  return z > 0 ? 1 - prob : prob;
}

export const priceFeed = new DerivedFeed();
export { getInstrument, INSTRUMENTS };
