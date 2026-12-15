/**
 * Fpesa, as a serverless function. Every /api/* path arrives here.
 *
 * It imports app.js, never index.js. That is the whole reason the two are
 * separate files: index.js owns the process — the background services, the
 * shutdown handling — and none of that can live on a host that freezes the
 * function the moment it has replied. Importing the entry point to get a
 * request handler would start all of it, once per cold start, on a machine
 * about to be suspended. app.js has nothing to start, which is what makes it
 * safe to import here.
 *
 * It is reached by a rewrite in vercel.json rather than by being named
 * api/[...path].mjs. Outside Next.js that filename compiles to the route
 * ^/api/([^/]+)$ — one segment and no more — so /api/health worked while
 * /api/auth/login was refused by the platform before this file ran. The
 * built routing table said so in as many words.
 */
import { buildApp } from '../server/dist/app.js';

/**
 * Once per cold start, not once per request.
 *
 * A missing variable throws in here, and an exception at module scope becomes
 * FUNCTION_INVOCATION_FAILED — a 500 with no body, identical whether the cause
 * is a typo in a secret or a bug in the code. Catching it costs nothing and
 * turns that into an answer that names the problem, which is worth having at
 * exactly the moment nobody can get in to read a log.
 */
let app = null;
let bootError = null;
try {
  app = buildApp();
} catch (err) {
  bootError = err instanceof Error ? err.message : String(err);
  console.error('[boot] ' + bootError);
}

export default function handler(req, res) {
  if (bootError) {
    // 503, not 500: nothing is broken, something is unset. The client shows a
    // server's message when it sends one, so this reaches the screen.
    res.statusCode = 503;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify({ error: 'NOT_CONFIGURED', message: bootError }));
    return;
  }

  // The rewrite carries the path the browser actually asked for in __path,
  // because a rewrite's destination is what some runtimes hand the function.
  // Reading it back works whether req.url arrived as the original path or as
  // the rewrite's destination, so this does not depend on which one Vercel
  // decides to pass.
  const cut = req.url.indexOf('?');
  const query = new URLSearchParams(cut === -1 ? '' : req.url.slice(cut + 1));
  const original = query.get('__path');

  if (original) {
    query.delete('__path');
    const rest = query.toString();
    req.url = original + (rest ? '?' + rest : '');
  }

  return app(req, res);
}
