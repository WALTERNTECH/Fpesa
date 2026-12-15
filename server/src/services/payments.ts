import { env } from '../env.js';
import * as daraja from './daraja.js';
import * as intasend from './intasend.js';
import { paymentConfig } from './payment-config.js';
import type { ProviderTxn, TxKind, WebhookHint } from './payment-types.js';

export {
  PaymentError,
  type ProviderStatus,
  type ProviderTxn,
  type TxKind,
  type WebhookHint,
} from './payment-types.js';

/**
 * The payment provider.
 *
 * ## What changed and why
 *
 * Fpesa went through two M-Pesa resellers. The second, Palpluss, is gone: it
 * held the money in its own wallet, charged per payout from a *separate* fee
 * balance that looked identical to a funded wallet from our side, and signed
 * nothing on its callbacks. This now talks to Safaricom directly — the money
 * lands in the platform's own paybill, and there is no third party to be down.
 *
 * ## Why the choice is no longer a deploy-time constant
 *
 * It used to be `PAYMENTS_PROVIDER`, read once at import. The credentials now
 * live in the database and are set in the operations console, so the provider
 * is read per call. Changing it, or connecting a shortcode, takes effect within
 * seconds and restarts nothing.
 *
 * IntaSend remains reachable by setting the provider to `intasend` in the
 * console. It is not the default and is not maintained in step with the direct
 * integration; it exists as a fallback for the day Safaricom's own API is the
 * thing that is down.
 */
function active(): typeof daraja | typeof intasend {
  return paymentConfig.get().provider === 'intasend' ? intasend : daraja;
}

/** The live provider, for logs and the console. Changes without a restart. */
export function provider(): 'daraja' | 'intasend' {
  return paymentConfig.get().provider;
}

/** The URL segment callbacks arrive on, which differs per provider. */
export function callbackPath(): string {
  return provider() === 'intasend' ? 'intasend' : 'mpesa';
}

/**
 * The full callback address, or an empty string if it cannot be built yet.
 *
 * Callbacks always belong to the trading service — it is the only process that
 * mounts the webhook route — so the console, which runs as a separate service
 * on a separate host, resolves this against the trading service rather than
 * against itself. Getting that wrong would show an operator an address that
 * returns 404 to Safaricom and look, from the console, entirely correct.
 */
export function callbackUrl(): string {
  const base = env.appMode === 'admin' ? env.upstreamUrl : env.publicUrl;
  const token = paymentConfig.get().webhookToken;
  if (!base || !token) return '';
  return base + '/api/webhooks/' + callbackPath() + '/' + token;
}

export function setMockSettlementHandler(
  fn: (kind: TxKind, reference: string, status: ProviderTxn['status'], receipt: string) => void
): void {
  // Both adapters carry their own mock handler; wire both, since which one is
  // live can now change while the process is running.
  daraja.setMockSettlementHandler(fn);
  intasend.setMockSettlementHandler(fn);
}

export function initiateStkPush(params: {
  phone: string;
  amount: number;
  reference: string;
  callbackUrl: string;
}): Promise<ProviderTxn> {
  return active().initiateStkPush(params);
}

export function initiateB2CPayout(params: {
  phone: string;
  amount: number;
  reference: string;
  description: string;
  callbackUrl: string;
  name: string;
  payoutId?: string;
}): Promise<ProviderTxn> {
  return active().initiateB2CPayout(params);
}

/**
 * The id a payout will be known by, obtained before it is sent.
 *
 * On the direct integration this is the value a result callback has to quote
 * back, so it has to be on the transaction row before the request leaves — see
 * newPayoutId in daraja.ts. IntaSend issues its own tracking id and returns it,
 * so there is nothing to reserve and this is empty.
 */
export function newPayoutId(reference: string): string {
  return provider() === 'intasend' ? '' : daraja.newPayoutId(reference);
}

export function getStatus(kind: TxKind, providerId: string): Promise<ProviderTxn | null> {
  return active().getStatus(kind, providerId);
}

/**
 * Whether a transaction of this kind can be read back from the provider's API.
 *
 * This is the difference that matters most in going direct. A collection can
 * always be re-read, so a claimed success is never taken on trust. A Safaricom
 * payout cannot be re-read at all — the result callback is the only word there
 * will ever be — so the wallet must not treat "could not confirm" as "did not
 * happen" and refund money that may already have left the paybill.
 *
 * IntaSend could answer for both, which is why this is a per-provider question
 * rather than a constant.
 */
export function canVerify(kind: TxKind): boolean {
  const a = active();
  return 'canVerify' in a ? a.canVerify(kind) : true;
}

export function parseWebhook(body: Record<string, unknown>): WebhookHint | null {
  return active().parseWebhook(body);
}

export function challengeMatches(body: Record<string, unknown>): boolean {
  return active().challengeMatches(body);
}

/**
 * The payout wallet's balance, when the provider will tell us.
 *
 * Safaricom's account-balance API answers to a callback rather than to the
 * caller, so going direct means there is no figure to poll: the operator float
 * is the number set in the console, and the console says as much rather than
 * showing something that looks synced and is not.
 */
export function walletBalance(): Promise<number | null> {
  return active().walletBalance();
}
