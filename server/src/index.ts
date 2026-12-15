import { createServer } from 'node:http';
import { env } from './env.js';
import { buildApp } from './app.js';
import { hub } from './realtime/hub.js';
import { publishDigitPrecision } from './services/digits.js';
import { testRig } from './services/test-rig.js';
import { priceFeed } from './services/prices.js';
import { tradingEngine } from './services/trading.js';
import { primeNews } from './services/news.js';
import { startReconciliation } from './services/wallet.js';
import { paymentConfig } from './services/payment-config.js';
import { solvency } from './services/solvency.js';
import { startFx } from './services/fx.js';
import { exposureGuard } from './services/exposure.js';
import { settings } from './services/settings.js';
import { sandboxBook } from './services/sandbox.js';
import { shadowFeed } from './services/sandbox-mirror.js';

const isAdmin = env.appMode === 'admin';
const isSandbox = env.appMode === 'sandbox';

/**
 * The long-running process: the app, plus everything that has to keep ticking.
 *
 * A serverless host imports app.ts instead and never reaches this file, which
 * is deliberate — none of what starts below survives a function that freezes
 * after it replies, and half of it starting and stopping repeatedly would be
 * worse than it not starting at all.
 */
async function main(): Promise<void> {
  const app = buildApp();

  const server = createServer(app);

  // The M-Pesa configuration lives in the database and is set in the console,
  // so both services read it: the trading app to take payments, the console to
  // show and change it. The sandbox has no database and no payments at all.
  if (!isSandbox) paymentConfig.start();

  if (isSandbox) {
    // Its own markets, seeded from this process's own random bytes at boot. The
    // live price feed is deliberately not started: the sandbox neither reads it
    // nor needs it, which is what makes it impossible to repoint at live.
    sandboxBook.start();
    // Follows production's public tick stream so the shadow book runs on the
    // prices production actually sent, not on a re-derivation of them.
    shadowFeed.start();
  } else if (!isAdmin) {
    // Nothing to start: the price is derived from the epoch row on demand.
    // The first request for any market opens its epoch.
    hub.attach(server);
    await tradingEngine.start();
    primeNews();
    startReconciliation();
    exposureGuard.start();
    // Reads the payout wallet and keeps the float honest without anyone
    // having to remember to update it.
    // Keeps the live house edge in step with the console without a redeploy.
    settings.start();
    await solvency.startFloatSync();
    startFx();
    // Settlement reads the last digit at the precision the ticket displayed,
    // and SQL cannot know what that is. Publishing it here keeps the database
    // in step with the instrument config on every deploy.
    await publishDigitPrecision();
    // Records closing digits so Fpesa Auto measures real ticks.
    // The digit scan reads the price path directly; nothing to start.
    // Says loudly if outcomes are being decided by the server rather than the
    // market. Prints nothing at all when it is off, which is the normal case.
    testRig.announce();
    // Puts the rig's accounts outside the solvency book and — just as
    // important — brings everyone else back inside it. Runs on every boot,
    // armed or not, so disarming the rig is enough to restore the book.
    await testRig.syncFlags();
  }

  server.listen(env.port, () => {
    const what = isAdmin ? 'operations console' : isSandbox ? 'sandbox' : 'trading app';
    console.log(
      '[fpesa] ' + what +
      ' listening on port ' + env.port + ' (' + env.nodeEnv + ')'
    );
  });

  const shutdown = (signal: string): void => {
    console.log('[fpesa] ' + signal + ' received, shutting down');
    // Publish the running epochs' seeds first. They are owed to anyone who
    // traded in them, and a restart used to strand one per instrument as
    // committed-but-never-revealed.
    // Epoch seeds live in the database now, so a shutdown no longer strands
    // one per instrument as committed-but-never-revealed. Nothing to publish.
    if (isSandbox) {
      sandboxBook.stop();
      shadowFeed.stop();
    }
    tradingEngine.stop();
    exposureGuard.stop();
    paymentConfig.stop();

    hub.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[fpesa] failed to start:', err);
  process.exit(1);
});

