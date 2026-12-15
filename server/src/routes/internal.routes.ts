import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../env.js';
import { hub } from '../realtime/hub.js';
import { solvency } from '../services/solvency.js';
import { settings } from '../services/settings.js';
import { forgetWarmCaches } from '../services/warm.js';
import { paymentConfig } from '../services/payment-config.js';
import { resetToken } from '../services/daraja.js';

export const internalRouter = Router();

/**
 * Service-to-service notifications from the operations console.
 *
 * The two services run as separate processes, so the console holds no sockets:
 * when an operator corrects a balance there, `hub.toUser` on that side reaches
 * nobody, and a trader watching their screen would see nothing until they next
 * reloaded. That is exactly the moment they have just phoned support about, so
 * it is worth closing.
 *
 * Authentication is a short-lived token signed with JWT_SECRET, which both
 * services already share. The token carries the payload, so a caller without
 * the secret cannot push a balance to anyone — and a captured token expires in
 * thirty seconds and can only restate numbers the database already holds.
 * Nothing here writes: it is a nudge to re-read, not a source of truth.
 */
internalRouter.post('/notify', (req, res) => {
  const token = String((req.body as { token?: unknown }).token ?? '');
  if (!token) {
    res.status(400).json({ error: 'NO_TOKEN' });
    return;
  }

  let claim: {
    kind?: string; sub?: string; demoBalance?: number; realBalance?: number;
  };
  try {
    claim = jwt.verify(token, env.jwtSecret) as typeof claim;
  } catch {
    res.status(401).json({ error: 'BAD_TOKEN' });
    return;
  }

  // The float changed in the console. Drop the cached book so the ceiling the
  // trade panel is drawn from is right on the next request rather than in ten
  // seconds. This only invalidates a cache — it reads nothing and writes
  // nothing, so the worst a replayed token can do is force one database read.
  if (claim.kind === 'float') {
    solvency.invalidate();
    res.json({ ok: true });
    return;
  }

  // The house edge changed in the console. Re-read it now rather than on the
  // next timer tick, so trades are not priced at the old spread for up to half
  // a minute after an operator has changed it. Like the float, this only
  // triggers a read.
  if (claim.kind === 'edge') {
    void settings.refresh();
    // The instance handling this notification is not necessarily the one that
    // will price the next trade, so the refresh above only helps here. Marking
    // the warm pass stale is what makes every other instance re-read on its
    // next request instead of waiting out the thirty seconds.
    forgetWarmCaches();
    res.json({ ok: true });
    return;
  }

  // The M-Pesa configuration changed in the console. Re-read it and drop the
  // cached access token, so the very next deposit uses the new shortcode rather
  // than the old one for another twenty seconds. This is what "it picks it up
  // automatically" actually consists of; the timer is only the fallback for
  // when the two services cannot reach each other.
  if (claim.kind === 'payments') {
    resetToken();
    void paymentConfig.refresh();
    res.json({ ok: true });
    return;
  }

  if (!claim.sub) {
    res.status(400).json({ error: 'NO_SUBJECT' });
    return;
  }

  hub.toUser(claim.sub, {
    type: 'balance',
    demoBalance: claim.demoBalance,
    realBalance: claim.realBalance,
  });
  res.json({ ok: true });
});

/**
 * Tells the trading service the shortcode has changed and to re-read it.
 *
 * The console holds no payment sockets and takes no payments; the trading
 * service is the one that will use these credentials. Without this, a shortcode
 * saved in the console would sit unused for up to the refresh interval — which
 * is the exact window in which an operator who has just fixed a wrong paybill
 * is watching a deposit fail and concluding the fix did not work.
 */
export async function notifyPaymentsChanged(): Promise<void> {
  if (env.appMode !== 'admin') {
    resetToken();
    await paymentConfig.refresh();
    return;
  }
  // The console keeps its own copy too, so its status view is right immediately.
  await paymentConfig.refresh();
  try {
    const token = jwt.sign({ kind: 'payments' }, env.jwtSecret, { expiresIn: '30s' });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    await fetch(env.upstreamUrl + '/api/internal/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
  } catch {
    // The trading service re-reads on its own timer within twenty seconds.
  }
}

/** Tells the trading service the house edge has changed and to re-read it. */
export async function notifyEdgeChanged(): Promise<void> {
  if (env.appMode !== 'admin') {
    await settings.refresh();
    return;
  }
  try {
    const token = jwt.sign({ kind: 'edge' }, env.jwtSecret, { expiresIn: '30s' });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    await fetch(env.upstreamUrl + '/api/internal/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
  } catch {
    // The trading service re-reads on its own timer within thirty seconds.
  }
}

/** Tells the trading service its cached view of the book is out of date. */
export async function notifyFloatChanged(): Promise<void> {
  if (env.appMode !== 'admin') {
    solvency.invalidate();
    return;
  }
  try {
    const token = jwt.sign({ kind: 'float' }, env.jwtSecret, { expiresIn: '30s' });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    await fetch(env.upstreamUrl + '/api/internal/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
  } catch {
    // The cache expires on its own within ten seconds regardless.
  }
}

/**
 * Signs and delivers a balance notification. Failure is deliberately silent at
 * the call site: the balance change itself has already been committed, and a
 * console that could not reach the trading service must not report the
 * adjustment as failed when it plainly succeeded.
 */
export async function notifyBalance(
  userId: string,
  demoBalance: number,
  realBalance: number
): Promise<void> {
  if (env.appMode !== 'admin') {
    hub.toUser(userId, { type: 'balance', demoBalance, realBalance });
    return;
  }
  try {
    const token = jwt.sign(
      { sub: userId, demoBalance, realBalance },
      env.jwtSecret,
      { expiresIn: '30s' }
    );
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    await fetch(env.upstreamUrl + '/api/internal/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
  } catch {
    // The trader picks the new balance up on their next load.
  }
}
