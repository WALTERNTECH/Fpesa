import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { env, assertEnv } from './env.js';
import { attachUser } from './lib/auth.js';
import { hub } from './realtime/hub.js';
import { testRig } from './services/test-rig.js';
import { priceFeed } from './services/prices.js';
import { paymentConfig } from './services/payment-config.js';
import { warmCaches } from './services/warm.js';
import { authRouter } from './routes/auth.routes.js';
import { marketRouter } from './routes/market.routes.js';
import { tradeRouter } from './routes/trade.routes.js';
import { walletRouter } from './routes/wallet.routes.js';
import { socialRouter } from './routes/social.routes.js';
import { webhookRouter } from './routes/webhook.routes.js';
import { fairnessRouter } from './routes/fairness.routes.js';
import { adminRouter } from './routes/admin.routes.js';
import { internalRouter } from './routes/internal.routes.js';
import { sandboxRouter } from './routes/sandbox.routes.js';
import { cronRouter } from './routes/cron.routes.js';
import { gatewayRouter } from './routes/gateway.routes.js';
import { estateGateway } from './services/estate-wiring.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const isAdmin = env.appMode === 'admin';
const isSandbox = env.appMode === 'sandbox';
/**
 * Each mode serves exactly one bundle. The trader bundle is never served from
 * the console or the sandbox and vice versa, so a screen that shows the seed
 * cannot be reached from the host that takes deposits.
 */
const clientDist = path.resolve(
  here,
  isAdmin ? '../../client-admin/dist'
    : isSandbox ? '../../client-sandbox/dist'
      : '../../client/dist'
);

/**
 * Builds the Express app and nothing else.
 *
 * Kept apart from index.ts, which owns the process: the price engine, the
 * WebSocket hub, the settlement timers and the shutdown handler all live
 * there. The split is not tidiness — importing this module must be incapable
 * of starting a second price engine, and a host that imports the entry point
 * to get a request handler would do exactly that. Here there is nothing to
 * start.
 */
export function buildApp(): express.Express {
  assertEnv();

  const app = express();
  // Render terminates TLS ahead of us; without this, secure cookies and the
  // rate limiter both see the wrong client address.
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'https:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          // Required for the installable app: the manifest and the service
          // worker are both same-origin and must be explicitly allowed.
          manifestSrc: ["'self'"],
          workerSrc: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );
  app.use(cors({ origin: env.publicUrl || true, credentials: true }));
  app.use(express.json({ limit: '64kb' }));
  app.use(cookieParser());
  // attachUser resolves a session against the users table. The sandbox has no
  // users table and no database, so it carries its own cookie check instead.
  if (!isSandbox) app.use(attachUser);

  /**
   * The house edge, the FX rate and the desk's payout ratio are set elsewhere
   * and used here. They used to be kept current by intervals; with nothing
   * running between requests, each request makes sure they are fresh before
   * anything prices a trade from them.
   *
   * At most one refresh per instance per thirty seconds, so this is a no-op on
   * all but a handful of requests.
   *
   * Health goes through it too. It is the endpoint someone checks to find out
   * whether real money can move, and a cold instance answering "I have not
   * read the configuration" is a worse answer than one that waits. The pass
   * is bounded and never throws, so an unreachable database still gets a
   * reply — just a slower one that honestly says it does not know.
   *
   * The scheduler skips it: it does its own reading, and it is the one caller
   * that must not be delayed by a cache it is about to refresh anyway.
   */
  if (!isSandbox) {
    app.use('/api', (req, res, next) => {
      if (req.path.startsWith('/cron')) {
        next();
        return;
      }
      // Anything that may call Safaricom also waits for the keys themselves.
      // Paybill notices do not: they need no keys, and Safaricom is waiting.
      const needsKeys = /^\/(gateway\/estate|webhooks|wallet|internal|admin)(\/|$)/.test(req.path);
      void warmCaches().then(() => (needsKeys ? paymentConfig.ready() : undefined)).then(() => next(), () => next());
    });
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      uptime: Math.round(process.uptime()),
      feed: priceFeed.health(),
      online: hub.onlineCount(),
      // Reported unconditionally. An armed outcome rig must not be something
      // you have to know to go looking for.
      testRig: testRig.status(),
      // Whether money can actually move, without naming a single credential.
      // "The site is up but nothing can be deposited" is the failure most worth
      // being able to see from outside.
      // Reporting the in-memory defaults as though they were the saved
      // configuration would have this endpoint announce "sandbox" for a live
      // production shortcode. It says it does not know instead — which, now
      // that health warms like everything else, should only happen when the
      // database is genuinely unreachable.
      payments: isSandbox
        ? { provider: 'none' }
        : paymentConfig.isLoaded()
          ? {
              provider: paymentConfig.get().provider,
              environment: paymentConfig.get().environment,
              deposits: paymentConfig.canCollect(),
              withdrawals: paymentConfig.canPayout(),
            }
          : { configLoaded: false },
    });
  });

  // Scheduled work: settlement for traders who closed the tab, epoch
  // rotation, and the payment reconciliation sweep. Mounted in both real
  // modes because one vercel.json configures both deployments — the console's
  // copy answers and does nothing rather than returning a 404 every minute.
  if (!isSandbox) app.use('/api/cron', cronRouter);

  // No accounts exist in the sandbox, so the real auth surface — registration,
  // login, password changes, all of it backed by a database it does not have —
  // is not mounted there at all.
  if (!isSandbox) app.use('/api/auth', authRouter);

  if (isAdmin) {
    // Operations console: the trading, wallet, social and webhook surfaces are
    // not mounted at all, so a stolen admin session cannot reach them and the
    // payment callback has exactly one address in the world.
    app.use('/api/admin', adminRouter);
  } else if (isSandbox) {
    /**
     * The sandbox mounts its own API and nothing else — not even the public
     * market surface, because it runs its own market and the live price feed is
     * never started here. No wallet, no webhooks, no trades, no internal
     * channel, and no database behind any of it.
     */
    app.use('/api/sandbox', sandboxRouter);
  } else {
    app.use('/api/market', marketRouter);
    app.use('/api/trades', tradeRouter);
    app.use('/api/wallet', walletRouter);
    app.use('/api/social', socialRouter);
    app.use('/api/webhooks', webhookRouter);
    // FPESA MarketSync's rent and payouts through this paybill, on their own ledger.
    app.use('/api/gateway', gatewayRouter(() => estateGateway));
    app.use('/api/fairness', fairnessRouter);
    // Reached only by the operations console, and only with a token signed
    // using the shared JWT secret.
    app.use('/api/internal', internalRouter);
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Unknown endpoint.' });
  });

  // Static client. Hashed assets are immutable; index.html must never be cached
  // or users get stranded on an old bundle after a deploy.
  app.use(
    express.static(clientDist, {
      index: false,
      setHeaders: (res, filePath) => {
        const name = path.basename(filePath);
        if (name === 'sw.js') {
          // Revalidate on every request so a new worker rolls out promptly.
          // Deliberately not "no-store": some browsers refuse to register a
          // service worker whose script is served with it.
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Service-Worker-Allowed', '/');
        } else if (name === 'manifest.webmanifest') {
          res.setHeader('Cache-Control', 'public, max-age=3600');
        } else if (name === 'robots.txt' || name === 'sitemap.xml') {
          // Crawlers re-read these often; an hour is long enough to be cheap
          // and short enough that a correction is picked up the same day.
          res.setHeader('Cache-Control', 'public, max-age=3600');
        } else if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (/\.[0-9a-f]{8,}\./i.test(name)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    })
  );
  /**
   * Everything else is the app shell — but only "/" is a real page.
   *
   * The app has no client-side routing: login, register and the wallet are
   * dialogs on the same URL. Returning 200 for every path meant a crawler could
   * invent /pricing, /about, /anything and be told each one exists, which is a
   * soft 404 — Google indexes the duplicates and the real page competes with
   * its own shadows.
   *
   * The shell is still served so a mistyped link lands somewhere usable rather
   * than on a bare error, but the status tells the truth.
   */
  app.get('*', (req, res) => {
    const isRoot = req.path === '/' || req.path === '/index.html';
    res.status(isRoot ? 200 : 404);
    res.setHeader('Cache-Control', 'no-cache');
    if (!isRoot) res.setHeader('X-Robots-Tag', 'noindex');
    res.sendFile(path.join(clientDist, 'index.html'));
  });

  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ): void => {
      console.error('[server] unhandled error:', err);
      res.status(500).json({ error: 'SERVER_ERROR', message: 'Something went wrong.' });
    }
  );

  return app;
}
