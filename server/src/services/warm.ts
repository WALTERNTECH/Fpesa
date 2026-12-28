import { settings } from './settings.js';
import { publishDigitPrecision } from './digits.js';
import { usdKes } from './fx.js';
import { exposureGuard } from './exposure.js';
import { paymentConfig } from './payment-config.js';
import { mailConfig } from './mail-config.js';

/**
 * Brings the cached-but-not-derivable values up to date for this instance.
 *
 * Most of the platform stopped needing a background loop when prices became
 * derived — but a handful of numbers genuinely are state someone sets, and
 * those were kept current by intervals that no longer exist:
 *
 *   - the house edge, set in the console, which prices every trade
 *   - the USD/KES rate
 *   - the desk's daily payout ratio
 *   - the M-Pesa credentials, saved in the console
 *   - the outgoing mailbox, saved in the console
 *
 * The payment credentials are the one where the default is actively harmful:
 * an unloaded config looks exactly like an unconfigured one, so a live
 * shortcode would have been reported as missing and every deposit refused,
 * with the console insisting nothing had been saved while the row sat in the
 * database.
 *
 * Without this they would each fall back to whatever the deploy was configured
 * with. That is the quiet kind of wrong: traders charged one spread while the
 * console shows another, and nobody sees an error.
 *
 * Refreshed at most once per TTL per instance and shared between concurrent
 * requests, so a busy function pays for it once rather than once per request.
 */

const TTL_MS = 30_000;
/**
 * How long a request will wait for this before carrying on without it.
 *
 * An unreachable database makes the Postgres client spend several seconds
 * failing, and a refresh that is meant to be a background courtesy must not
 * decide how long a trader waits for a page. Past this, the last good values
 * are used — which after the first successful warm are the real ones — and
 * the next request tries again.
 */
const BUDGET_MS = 2_500;

let lastAt = 0;
let inFlight: Promise<void> | null = null;

/** Waits for a pass, but never longer than the budget. */
function bounded(work: Promise<void>): Promise<void> {
  return Promise.race([
    work,
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, BUDGET_MS);
      // Never hold a function open just to time something out.
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);
}

export async function warmCaches(): Promise<void> {
  if (Date.now() - lastAt < TTL_MS) return;
  // A second request arriving mid-pass waits for the same work — but on its
  // own budget, not the first caller's remaining one.
  if (inFlight) return bounded(inFlight);

  const work = (async () => {
    // Settled, not all: one unreachable value must not take the others down
    // with it, and each already falls back to its last good reading.
    await Promise.allSettled([
      settings.refresh(),
      usdKes(),
      exposureGuard.read(TTL_MS),
      paymentConfig.refresh(),
      // Same reason as the payment credentials: a config that only loads in a
      // background task never loads at all on a serverless deploy, and an
      // unloaded mailbox is indistinguishable from an unconfigured one.
      mailConfig.load(),
    // Settlement reads a digit at this precision and refuses outright when a
    // symbol has no row, so publishing it is part of coming up — not a thing
    // to remember after adding a market.
    publishDigitPrecision(),
    ]);
    // Only a completed pass counts as warm, so a timed-out one is retried by
    // the next request rather than being treated as done for thirty seconds.
    lastAt = Date.now();
    inFlight = null;
  })();
  work.catch(() => {
    inFlight = null;
  });
  inFlight = work;

  await bounded(work);
}

/** For tests, and for the internal channel when the console changes a setting. */
export function forgetWarmCaches(): void {
  lastAt = 0;
  inFlight = null;
}
