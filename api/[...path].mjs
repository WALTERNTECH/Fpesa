/**
 * The Fpesa operations console, as a serverless function.
 *
 * Vercel maps this one file to every /api/* path, so Express does the routing
 * it already does and nothing above it has to know the route table.
 *
 * It imports app.js, never index.js. That is the whole reason the two are
 * separate files: index.js owns the process — the price engine, the WebSocket
 * hub, the settlement timers, the reconciliation sweep — and none of that can
 * live on a host that freezes the function the moment it has replied. Importing
 * the entry point to get a request handler would start all of it, once per cold
 * start, on a machine that is about to be suspended. app.js has nothing to
 * start, which is what makes it safe to import here.
 *
 * This is why only the console runs on Vercel. The trading app needs the parts
 * that live in index.js.
 */
import { buildApp } from '../server/dist/app.js';

// Once per cold start, not once per request.
const app = buildApp();

export default app;
