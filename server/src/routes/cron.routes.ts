import { Router, type Request, type Response, type NextFunction } from 'express';
import { env } from '../env.js';
import { priceFeed } from '../services/prices.js';
import { tradingEngine } from '../services/trading.js';
import { reconcileOnce } from '../services/wallet.js';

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
 * Vercel signs scheduled requests with CRON_SECRET. Without one set, this
 * refuses rather than running: an open endpoint that settles trades and sweeps
 * payments is not something to leave reachable by anyone who guesses the path.
 */
function onlyScheduler(req: Request, res: Response, next: NextFunction): void {
  const expected = env.cronSecret;
  if (!expected) {
    res.status(503).json({
      error: 'NOT_CONFIGURED',
      message: 'CRON_SECRET is not set, so scheduled work is refused.',
    });
    return;
  }
  const offered = req.get('authorization');
  if (offered !== 'Bearer ' + expected) {
    res.status(401).json({ error: 'UNAUTHORISED', message: 'Not the scheduler.' });
    return;
  }
  next();
}

cronRouter.get('/sweep', onlyScheduler, async (_req, res) => {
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

  report.ms = Date.now() - started;
  res.json(report);
});
