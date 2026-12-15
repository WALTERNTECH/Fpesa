import { Router } from 'express';
import { challengeMatches, parseWebhook, provider } from '../services/payments.js';
import { paymentConfig } from '../services/payment-config.js';
import { handleProviderCallback } from '../services/wallet.js';

export const webhookRouter = Router();

/**
 * Provider callback for both collections and payouts.
 *
 * A payment webhook is an unauthenticated public endpoint that moves money, so
 * it is gated several ways:
 *
 *   1. a secret token in the URL path, known only to the provider. It is
 *      generated with the rest of the payment configuration and rotatable from
 *      the console, so it is no longer something anyone has to invent.
 *   2. a body-level check where the provider offers one. Safaricom signs
 *      nothing and echoes nothing, so on the direct integration this gate does
 *      not exist and the others carry the weight.
 *   3. for collections, the body is only ever a hint: handleProviderCallback
 *      re-reads the transaction from Safaricom before any balance changes, and
 *      refuses to credit a claimed success it cannot confirm.
 *   4. for payouts, which cannot be re-read at all, the callback must quote
 *      back the originator id we generated — a value only Safaricom has ever
 *      been given. See the note on conversationId in daraja.ts.
 *
 * Gates 3 and 4 are the ones that actually matter. Anyone who learns this URL
 * can post a convincing "payment succeeded" body; nobody can make Safaricom's
 * own API agree with it, or guess a 128-bit value they were never sent.
 *
 * Every historical path is still mounted, because a callback already in flight
 * when the provider changed must not land on a 404 and be retried into the
 * void.
 */
async function handleCallback(
  req: import('express').Request,
  res: import('express').Response
): Promise<void> {
  const expected = paymentConfig.get().webhookToken;
  if (!expected || req.params.token !== expected) {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;

  if (!challengeMatches(body)) {
    console.warn('[webhook] rejected callback with a bad or missing challenge');
    res.status(401).json({ error: 'BAD_CHALLENGE' });
    return;
  }

  // Acknowledge immediately. Safaricom retries on a non-2xx and treats a slow
  // reply as a timeout, and we reconcile independently anyway, so processing
  // must not happen inside the response.
  res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });

  try {
    const hint = parseWebhook(body);
    if (!hint) {
      console.warn('[webhook] unrecognised payload shape:', JSON.stringify(body).slice(0, 300));
      return;
    }
    // A collection callback carries no account reference — Safaricom's STK
    // envelope simply has no field for it — so an absent reference is normal
    // and is resolved from the provider id downstream. Only a delivery with
    // neither is useless.
    if (!hint.reference && !hint.providerId) {
      console.warn('[webhook] callback carried neither a reference nor an id');
      return;
    }
    await handleProviderCallback(hint);
  } catch (err) {
    console.error('[webhook] processing failed:', err);
  }
}

webhookRouter.post('/mpesa/:token', handleCallback);
// Retained so callbacks registered against the old integrations still land.
webhookRouter.post('/palpluss/:token', handleCallback);
webhookRouter.post('/intasend/:token', handleCallback);

console.log('[webhook] provider at boot: ' + provider());
