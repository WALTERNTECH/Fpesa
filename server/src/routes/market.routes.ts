import { Router } from 'express';
import { db } from '../lib/db.js';
import { priceFeed, SYMBOL, TIMEFRAMES, type Timeframe } from '../services/prices.js';
import { getInstrument, INSTRUMENTS } from '../services/instruments.js';
import { getNews } from '../services/news.js';
import {
  ALLOWED_DURATIONS,
  multiplierFor,
  toPublicRun,
  toPublicTrade,
  tradingEngine,
  type RunRow,
  type TradeRow,
} from '../services/trading.js';
import { exposureGuard } from '../services/exposure.js';
import { solvency } from '../services/solvency.js';
import { analyseTrade } from '../lib/stats.js';
import { env } from '../env.js';
import { peekRate, toKes } from '../services/fx.js';
import { settings } from '../services/settings.js';
import { paymentConfig } from '../services/payment-config.js';
import { MPESA_PAYOUT_BANDS } from '../services/payout-charge.js';
import { executionStats } from '../services/execution-stats.js';
import { testRig } from '../services/test-rig.js';

export const marketRouter = Router();

/**
 * What this client missed — the endpoint that replaces the WebSocket.
 *
 * Vercel functions have no socket to attach a server to, so the push stream
 * became a pull one. That costs almost nothing here because the prices are
 * derived: a client says when it last heard from us and gets back exactly the
 * ticks that happened since, with their real timestamps. Nothing is
 * interpolated, resampled or invented — these are the same numbers the socket
 * used to push, delivered in batches rather than one at a time.
 *
 * Settlement rides along. A position used to be closed by a timer that a
 * function cannot hold, so the trigger is now "its owner asked", with the
 * sweep in /api/internal/sweep covering anyone who closed the tab.
 */
marketRouter.get('/stream', async (req, res) => {
  const symbol = pickSymbol(req.query.symbol);
  if (!symbol) {
    res.status(400).json({ error: 'UNKNOWN_MARKET', message: 'No such market.' });
    return;
  }
  const now = Date.now();
  const rawSince = Number(req.query.since);
  // A client with no cursor, or one that has been away long enough that
  // backfilling would be noise, gets the recent tail rather than nothing.
  const since =
    Number.isFinite(rawSince) && rawSince > 0 && now - rawSince < 120_000
      ? rawSince
      : now - 5_000;

  const user = req.user ?? null;
  const out: Record<string, unknown> = { now, symbol };

  // Settle first, so a position that ended in the last second is already
  // closed by the time this response describes the account.
  let settledNow = 0;
  if (user && req.query.settle === '1') {
    try {
      settledNow = await tradingEngine.settleDue(user.id);
    } catch (err) {
      console.error('[stream] settlement sweep failed:', err);
    }
  }

  out.ticks = await priceFeed.ticksBetween(symbol, since, now);

  /**
   * Prices cost nothing to serve — they are computed, and the epoch row behind
   * them is held briefly. The account does cost something, so it is not read
   * on every poll of every trader.
   *
   * It is read when something actually happened, which settleDue has just
   * told us, and otherwise on the slow heartbeat the client asks for. That
   * keeps a settlement instant, which is the only part a trader can feel,
   * without putting three queries behind every tick on the chart.
   */
  const full = settledNow > 0 || req.query.full === '1';

  if (user && full) {
    const { data: settled } = await db
      .from('trades')
      .select('*')
      .eq('user_id', user.id)
      .neq('status', 'OPEN')
      .gt('settled_at', new Date(since).toISOString())
      .order('settled_at', { ascending: true })
      .limit(25);
    const rows = (settled ?? []) as TradeRow[];
    if (rows.length) out.trades = rows.map(toPublicTrade);

    // trade_runs has no updated_at, so rather than ask what changed, send
    // back the run that is still going (its leg count and running profit move
    // as legs settle) plus anything that finished since the last poll. A run
    // repeated unchanged costs the client nothing: it sets the same values.
    const { data: runs } = await db
      .from('trade_runs')
      .select('*')
      .eq('user_id', user.id)
      .or('status.eq.RUNNING,finished_at.gt.' + new Date(since).toISOString())
      .limit(5);
    const runRows = (runs ?? []) as RunRow[];
    if (runRows.length) out.runs = runRows.map(toPublicRun);

    const { data: account } = await db
      .from('users')
      .select('demo_balance,real_balance')
      .eq('id', user.id)
      .maybeSingle();
    if (account) {
      const a = account as { demo_balance: string | number; real_balance: string | number };
      out.balance = {
        demoBalance: Number(a.demo_balance),
        realBalance: Number(a.real_balance),
      };
    }

  }

  if (user && req.query.present === '1') {
    const { data: online } = await db.rpc('fpesa_mark_present', { p_user: user.id });
    out.online = Number(online ?? 0);
  }

  out.desk = exposureGuard.state();
  res.json(out);
});

/** Resolves ?symbol=, falling back to the default instrument. */
function pickSymbol(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return SYMBOL;
  const instrument = getInstrument(String(raw));
  if (!instrument || !priceFeed.has(instrument.symbol)) return null;
  return instrument.symbol;
}

/** Every tradeable market with its live headline numbers. */
marketRouter.get('/instruments', async (_req, res) => {
  res.json({
    instruments: (await priceFeed.snapshot()).map((i) => ({
      ...i,
      multipliers: Object.fromEntries(
        ALLOWED_DURATIONS.map((d) => [String(d), multiplierFor(d, i.symbol)])
      ),
    })),
    ts: Date.now(),
  });
});

marketRouter.get('/quote', async (req, res) => {
  const symbol = pickSymbol(req.query.symbol);
  if (!symbol) {
    res.status(400).json({ error: 'UNKNOWN_MARKET', message: 'No such market.' });
    return;
  }
  const instrument = getInstrument(symbol)!;
  res.json({
    symbol,
    name: instrument.name,
    precision: instrument.precision,
    ...(await priceFeed.stats(symbol)),
    ts: Date.now(),
    feed: priceFeed.health(),
  });
});

marketRouter.get('/candles', async (req, res) => {
  const symbol = pickSymbol(req.query.symbol);
  if (!symbol) {
    res.status(400).json({ error: 'UNKNOWN_MARKET', message: 'No such market.' });
    return;
  }
  const tf = String(req.query.tf ?? '5s');
  if (!TIMEFRAMES.includes(tf as Timeframe)) {
    res.status(400).json({
      error: 'BAD_TIMEFRAME',
      message: 'Timeframe must be one of ' + TIMEFRAMES.join(', ') + '.',
    });
    return;
  }
  res.json({
    symbol,
    timeframe: tf,
    precision: getInstrument(symbol)!.precision,
    candles: await priceFeed.history(symbol, tf as Timeframe),
  });
});

/**
 * Exact odds and costs for a proposed position.
 *
 * Everything here is closed-form, because the instrument is a driftless walk
 * and there is nothing to infer. It deliberately returns no Buy/Sell call: on
 * this series a direction would be a coin flip presented as advice to someone
 * about to stake real money against the spread.
 */
marketRouter.get('/analyse', async (req, res) => {
  const stake = Number(req.query.stake);
  const durationSec = Number(req.query.durationSec);
  const symbol = pickSymbol(req.query.symbol);

  if (!symbol) {
    res.status(400).json({ error: 'UNKNOWN_MARKET', message: 'No such market.' });
    return;
  }
  if (!Number.isFinite(stake) || stake < env.minStake || stake > env.maxStake) {
    res.status(400).json({
      error: 'VALIDATION',
      message: 'Amount must be between KSh ' + env.minStake + ' and KSh ' +
        env.maxStake.toLocaleString('en-KE') + '.',
    });
    return;
  }
  if (!(ALLOWED_DURATIONS as readonly number[]).includes(durationSec)) {
    res.status(400).json({ error: 'VALIDATION', message: 'Choose an offered duration.' });
    return;
  }

  const params = await priceFeed.params(symbol);
  // Fall back to the instrument's configured volatility when running against a
  // live feed, where volatility is a property of the market rather than ours.
  const sigma = params.sigma || getInstrument(symbol)!.sigma;

  res.json(
    analyseTrade({
      stake,
      durationSec,
      multiplier: multiplierFor(durationSec, symbol),
      houseEdge: settings.houseEdge(),
      sigma,
      maxProfitMultiple: env.maxProfitMultiple,
    })
  );
});

/**
 * What every market is doing right now, ranked for a ticket of this duration.
 *
 * This is what Fpesa Auto runs before it opens anything. It measures, it does
 * not forecast: realised volatility over the last minute, and from it the
 * chance a position of this length is stopped out before expiry. The best
 * market is the one where that chance is lowest at this moment.
 */
marketRouter.get('/scan', async (req, res) => {
  const durationSec = Number(req.query.durationSec ?? 10);
  if (!(ALLOWED_DURATIONS as readonly number[]).includes(durationSec)) {
    res.status(400).json({ error: 'VALIDATION', message: 'Choose an offered duration.' });
    return;
  }

  const rows = (
    await priceFeed.scan(durationSec, (symbol) => multiplierFor(durationSec, symbol))
  ).sort((a, z) => {
      // Markets still gathering samples sort last rather than winning by
      // default on a null.
      if (a.stopOutOdds === null) return 1;
      if (z.stopOutOdds === null) return -1;
      return a.stopOutOdds - z.stopOutOdds;
  });

  const ready = rows.filter((r) => r.stopOutOdds !== null);
  res.json({
    durationSec,
    markets: rows,
    // Null while the feed is still warming up; the caller then trades whatever
    // market the trader already had selected rather than guessing.
    best: ready.length ? ready[0]!.symbol : null,
    ts: Date.now(),
  });
});

/**
 * Every market against every duration, as measured right now.
 *
 * This is the operator's version of what the scanner runs before a batch, with
 * the whole grid rather than one row of it: the volatility each instrument has
 * actually shown over the last minute, and from it the chance a position of
 * each length is stopped out before it expires.
 *
 * What it reports is where risk currently sits, not where price is going. On a
 * driftless series those are different questions and only the first has an
 * answer — realised volatility wanders around its design figure minute to
 * minute, so one market genuinely is a calmer place to stand than another, but
 * nothing about that says which way the next tick falls.
 */
marketRouter.get('/conditions', async (_req, res) => {
  const durations = [...ALLOWED_DURATIONS];

  // One scan per duration, not one per cell — the volatility figures inside a
  // scan are the same for every duration, only the barrier moves.
  const byDuration = await Promise.all(
    durations.map(async (durationSec) => ({
      durationSec,
      rows: await priceFeed.scan(durationSec, (symbol) => multiplierFor(durationSec, symbol)),
    }))
  );

  const shortest = byDuration[0]!;
  const markets = shortest.rows.map((base) => {
    const grid: Record<string, {
      multiplier: number;
      stopOutOdds: number | null;
      expectedMovePct: number | null;
      barrierPct: number;
      barrierSigma: number | null;
    }> = {};

    for (const { durationSec, rows } of byDuration) {
      const row = rows.find((r) => r.symbol === base.symbol);
      const multiplier = multiplierFor(durationSec, base.symbol);
      // How far price is expected to travel over the life of the position.
      const travelPct =
        row && row.realisedSigma !== null
          ? row.realisedSigma * Math.sqrt(durationSec) * 100
          : null;
      // How far it must travel against the position to wipe the stake out.
      const barrierPct = (1 / multiplier) * 100;

      grid[String(durationSec)] = {
        multiplier,
        stopOutOdds: row?.stopOutOdds ?? null,
        expectedMovePct: travelPct === null ? null : Number(travelPct.toFixed(4)),
        barrierPct: Number(barrierPct.toFixed(4)),
        /**
         * The barrier expressed in standard deviations of the move expected
         * over this duration — the one figure on the board that is comparable
         * across every market and every length. The multiplier ladder is built
         * to hold it near 2.5 everywhere; anything below that is a cell priced
         * looser than intended, anything above is tighter.
         */
        barrierSigma:
          travelPct === null || travelPct === 0
            ? null
            : Number((barrierPct / travelPct).toFixed(3)),
      };
    }

    return {
      symbol: base.symbol,
      name: base.name,
      volatility: base.volatility,
      designSigma: base.designSigma,
      realisedSigma: base.realisedSigma,
      /** Above 1 the market is livelier than designed, below 1 calmer. */
      relative: base.relative,
      samples: base.samples,
      durations: grid,
    };
  });

  // The calmest cell on the board at this moment. Null while the feed is still
  // gathering samples, rather than a market winning by default on a null.
  let best: { symbol: string; durationSec: number; stopOutOdds: number } | null = null;
  for (const m of markets) {
    for (const durationSec of durations) {
      const odds = m.durations[String(durationSec)]?.stopOutOdds;
      if (odds === null || odds === undefined) continue;
      if (!best || odds < best.stopOutOdds) {
        best = { symbol: m.symbol, durationSec, stopOutOdds: odds };
      }
    }
  }

  res.json({
    ts: Date.now(),
    durations,
    markets,
    best,
    houseEdge: settings.houseEdge(),
    maxProfitMultiple: env.maxProfitMultiple,
  });
});

/**
 * Execution timing: how long the server takes to stamp an entry price, and how
 * far price moved while it was doing it.
 *
 * Public because it is a fairness figure, not a secret: it says how closely the
 * price a trader was given matched the one on their screen when they tapped.
 * See services/execution-stats.ts for why the drift is reported against the
 * barrier rather than in shillings.
 */
marketRouter.get('/execution', (_req, res) => {
  res.json(executionStats.summary());
});

marketRouter.get('/news', async (_req, res) => {
  const items = await getNews();
  res.json({ items });
});

marketRouter.get('/config', async (req, res) => {
  const tradeable = new Set(priceFeed.tradeableSymbols());
  const book = await solvency.read();
  // A test account is outside the book, so the book's ceiling does not apply
  // to it. Placement agrees: fpesa_place_trade skips the float limit for these
  // accounts, and a panel quoting a lower ceiling than the server enforces
  // would just be wrong.
  const outsideTheBook = testRig.isTestAccount(req.user?.username);
  res.json({
    // Included so a client loading while the desk is shut knows immediately,
    // rather than finding out by having a tap rejected. Changes after load
    // arrive over the socket as a "desk" message.
    desk: exposureGuard.state(),
    minStake: env.minStake,
    minStakeUsd: env.minStakeUsd,
    maxStake: env.maxStake,
    /**
     * The largest live stake the book can currently cover. Demo is unaffected.
     * Shown so the panel offers a ceiling that is real rather than letting
     * someone type an amount that is only refused after they tap.
     */
    maxStakeLive: outsideTheBook ? env.maxStake : solvency.maxLiveStake(book.headroom),
    payoutRate: env.payoutRate,
    durations: [...ALLOWED_DURATIONS],
    /** Multipliers for the default market; per-market values ship with each instrument. */
    multipliers: Object.fromEntries(
      ALLOWED_DURATIONS.map((d) => [String(d), multiplierFor(d, SYMBOL)])
    ),
    instruments: INSTRUMENTS.filter((i) => tradeable.has(i.symbol)).map((i) => ({
      symbol: i.symbol,
      name: i.name,
      volatility: i.volatility,
      precision: i.precision,
      multipliers: Object.fromEntries(
        ALLOWED_DURATIONS.map((d) => [String(d), multiplierFor(d, i.symbol)])
      ),
    })),
    maxProfitMultiple: env.maxProfitMultiple,
    // Disclosed, not buried: the trader can see the cost of opening a position
    // before they open one, the same way a broker publishes its spread.
    houseEdge: settings.houseEdge(),
    // Whether the digital ticket is on offer. The client needs it to know
    // whether to show that product at all, and it makes the flag checkable
    // from outside rather than only in a dashboard.
    digitalEnabled: env.digitalEnabled,
    /** Whether Over/Under on the last digit is on offer. */
    digitsEnabled: env.digitsEnabled,
    /**
     * Whether the platform is in test mode.
     *
     * Published rather than kept to the console, because while it is true
     * the outcomes on test accounts are forced rather than decided by the
     * market, and accounts created now are made as test accounts. Somebody
     * arriving at the site is entitled to know that before they put money
     * in. It is false, and the notice gone, the moment the rig is off.
     */
    testMode: settings.testRigOn(),
    turnoverMultiple: env.turnoverMultiple,
    minDeposit: env.minDeposit,
    /** Deposits are entered in this currency; everything else is shillings. */
    depositCurrency: env.depositCurrency,
    minDepositUsd: env.minDepositUsd,
    usdKes: peekRate(),
    maxDeposit: env.maxDeposit,
    minWithdrawal: env.minWithdrawal,
    minWithdrawalUsd: env.minWithdrawalUsd,
    // Shown before a withdrawal is confirmed; empty when no charge is taken out of it
    withdrawalCharges: paymentConfig.get().provider === 'daraja' ? MPESA_PAYOUT_BANDS : [],
    /**
     * Deliberately the same value as depositCurrency. The platform quotes in
     * one currency in both directions — money going out in shillings while
     * money coming in is in dollars is just two screens disagreeing about what
     * an account is denominated in.
     */
    withdrawalCurrency: env.depositCurrency,
    maxWithdrawal: env.maxWithdrawal,
    symbol: SYMBOL,
    symbolName: getInstrument(SYMBOL)?.name ?? env.symbolName,
    provablyFair: env.priceMode === 'synthetic',
    supportTelegram: env.supportTelegram,
    // Sent in shillings because the whole config payload is, and the client
    // converts it for display like every other figure.
    demoStartingBalance: toKes(env.demoStartingBalanceUsd, peekRate()),
  });
});
