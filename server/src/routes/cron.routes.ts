import { Router, type Request, type Response, type NextFunction } from 'express';
import { env } from '../env.js';
import { priceFeed } from '../services/prices.js';
import { tradingEngine } from '../services/trading.js';
import { reconcileOnce } from '../services/wallet.js';
import { estateGateway } from '../services/estate-wiring.js';
import { paymentConfig } from '../services/payment-config.js';
import { utilityTopup } from '../services/utility-topup-wiring.js';
import { db } from '../lib/db.js';
import { timingSafeEqual } from 'node:crypto';

export const cronRouter = Router();

/**
 * The parts of the platform that must happen whether or not anyone is looking.
 *
 * Almost nothing needs a schedule once prices are derived rather than ticked —
 * a market with no visitors needs no ticks generated for it. Three things do:
 *
 *   - A position whose owner closed the tab still has to settle. Its outcome
 *     was already decided by the price path; this is only what tells them.
 *   - Epochs have to keep rotating on time so the chain stays contiguous and
 *     each new seed is the one whose hash was published in advance.
 *   - Money that arrived or left without a callback has to be noticed.
 *
 * Everything else that used to be an interval was a cache being refreshed, and
 * a cache is better read through than refreshed on a host where the thing
 * holding it may not exist a second from now.
 */

/**
 * Who is allowed to trigger a sweep.
 *
 * Two callers are accepted. Vercel's own daily cron signs with CRON_SECRET
 * from the environment. The every-minute schedule comes from pg_cron, which
 * signs with a secret generated inside the database and read back from it —
 * so that one is never typed anywhere, never pasted into a dashboard, and
 * never passes through anything between the two ends.
 *
 * With neither configured this refuses rather than running. An open endpoint
 * that settles trades and sweeps payments is not something to leave reachable
 * by anyone who guesses the path.
 */
let dbSecret: { value: string | null; at: number } = { value: null, at: 0 };
const SECRET_TTL_MS = 60_000;

async function schedulerSecret(): Promise<string | null> {
  if (dbSecret.value && Date.now() - dbSecret.at < SECRET_TTL_MS) return dbSecret.value;
  const { data, error } = await db.rpc('fpesa_scheduler_secret');
  if (error) {
    console.error('[cron] could not read the scheduler secret:', error.message);
    return dbSecret.value;
  }
  dbSecret = { value: (data as string | null) ?? null, at: Date.now() };
  return dbSecret.value;
}

/** Constant-time compare that does not leak length through early return. */
function matches(offered: string, expected: string): boolean {
  const a = Buffer.from(offered);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function onlyScheduler(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'UNAUTHORISED', message: 'Not the scheduler.' });
    return;
  }
  const offered = header.slice('Bearer '.length);

  const accepted: string[] = [];
  if (env.cronSecret) accepted.push(env.cronSecret);
  const fromDb = await schedulerSecret();
  if (fromDb) accepted.push(fromDb);

  if (!accepted.length) {
    res.status(503).json({
      error: 'NOT_CONFIGURED',
      message: 'No scheduler secret is configured, so scheduled work is refused.',
    });
    return;
  }
  if (!accepted.some((secret) => matches(offered, secret))) {
    res.status(401).json({ error: 'UNAUTHORISED', message: 'Not the scheduler.' });
    return;
  }
  next();
}

cronRouter.get('/sweep', (req, res, next) => {
  void onlyScheduler(req, res, next);
}, async (_req, res) => {
  const started = Date.now();

  // The console has no market and no positions. It shares this schedule only
  // because it shares a vercel.json, so it says so and stops.
  if (env.appMode === 'admin') {
    res.json({ skipped: 'console', ms: 0 });
    return;
  }

  const report: Record<string, unknown> = {};

  // Rotating first means a position expiring in the epoch that just opened can
  // be settled in this same pass.
  const rotated: string[] = [];
  for (const symbol of priceFeed.tradeableSymbols()) {
    try {
      const e = await priceFeed.commitment(symbol);
      if (e) rotated.push(symbol + '@' + e.epoch);
    } catch (err) {
      console.error('[cron] could not advance ' + symbol + ':', err);
    }
  }
  report.markets = rotated;

  // This job skips the usual warm-up, so it reads the Safaricom keys itself:
  // reconciling, top-ups and the paybill check all need them.
  report.keys = await paymentConfig.ready();

  try {
    report.settled = await tradingEngine.settleDue();
  } catch (err) {
    console.error('[cron] settlement sweep failed:', err);
    report.settled = 'failed';
  }

  try {
    await reconcileOnce();
    report.reconciled = true;
  } catch (err) {
    console.error('[cron] reconciliation failed:', err);
    report.reconciled = false;
  }

  // Phone payouts waiting for money to come back from Working.
  try {
    report.topups = await utilityTopup.sweep();
  } catch (err) {
    console.error('[cron] utility top-ups failed:', err);
    report.topups = 'failed';
  }

  // Paybill payments Safaricom never announced, asked for instead.
  try {
    report.pulled = await estateGateway.pullOnce();
  } catch (err) {
    console.error('[cron] estate pull failed:', err);
    report.pulled = 'failed';
  }

  // Paybill payments and Safaricom answers MarketSync has not heard yet.
  try {
    report.estate = await estateGateway.retryRelays();
  } catch (err) {
    console.error('[cron] estate relays failed:', err);
    report.estate = 'failed';
  }

  report.ms = Date.now() - started;
  res.json(report);
});
