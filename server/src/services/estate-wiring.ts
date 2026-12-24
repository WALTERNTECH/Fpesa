import { env } from '../env.js';
import { EstateGateway } from './estate-gateway.js';
import { estateMpesa } from './estate-daraja.js';
import { estateStore } from './estate-store.js';

/**
 * The production gateway: Postgres ledger + Daraja with FPESA Markets' own
 * credentials. Safaricom always calls the trading deployment, so the console
 * (which runs separately) builds those addresses from UPSTREAM_URL.
 */
export const estateGateway = new EstateGateway(estateStore, estateMpesa, {
  publicBase: () => (env.appMode === 'admin' ? env.upstreamUrl : env.publicUrl),
  noticeBase: () => env.noticeBaseUrl,
});
