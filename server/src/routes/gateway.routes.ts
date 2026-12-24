import { Router, type NextFunction, type Request, type Response } from 'express';
import { EstateError, type EstateGateway } from '../services/estate-gateway.js';

/**
 * /api/gateway — FPESA MarketSync's way to the paybill. See estate-gateway.ts.
 *
 *   MarketSync, with its connect key (Authorization: Bearer fpk_…)
 *     GET  /estate/status            shortcode, readiness, rent ledger totals
 *     POST /estate/connect           where to send paybill payments
 *     POST /estate/stk               an STK prompt for rent
 *     POST /estate/stk/query         how a prompt ended
 *     POST /estate/payout            a B2B payout to a bank (idempotent on key)
 *     POST /estate/payout/resolve    a held payout, settled from the statement
 *     POST /estate/claim             a missed payment, by receipt: confirmed with
 *                                    Safaricom (Transaction Status), then passed on
 *
 *   Safaricom, behind the secret token in the address
 *     POST /estate/hook/:token/stk | /payout/result | /payout/timeout
 *     POST /paybill/:token/validate | /confirm
 */
export function gatewayRouter(gateway: () => EstateGateway): Router {
  const r = Router();
  const gw = () => gateway();

  const fail = (res: Response, err: unknown): void => {
    if (err instanceof EstateError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    console.error('[gateway] failed:', err);
    // Unknown on our side: the caller must treat it as "not sure", never as refused.
    res.status(500).json({ error: 'GATEWAY_ERROR', message: 'The gateway could not finish this request' });
  };

  const authed = (fn: (body: Record<string, unknown>) => Promise<unknown>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        await gw().authenticate(req.headers.authorization);
        res.json(await fn((req.body ?? {}) as Record<string, unknown>));
      } catch (err) {
        fail(res, err);
      }
    };

  r.get('/estate/status', authed(() => gw().status()));
  r.post('/estate/connect', authed((b) => gw().connect(b)));
  r.post('/estate/stk', authed((b) => gw().stk(b)));
  r.post('/estate/stk/query', authed((b) => gw().stkQuery(b)));
  r.post('/estate/payout', authed((b) => gw().payout(b)));
  r.post('/estate/payout/resolve', authed((b) => gw().resolvePayout(b)));
  r.post('/estate/payout/status', authed((b) => gw().payoutStatus(b)));
  r.post('/estate/claim', authed((b) => gw().claim(b)));
  r.post('/estate/claim/status', authed((b) => gw().claimStatus(b.receipt)));
  r.post('/estate/balance', authed(() => gw().requestBalance()));

  // Safaricom does not sign callbacks: the token is the gate, and every
  // amount is checked against what was asked for or kept in the ledger.
  const token = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (await gw().hookTokenMatches(String(req.params.token ?? ''))) {
        next();
        return;
      }
    } catch (err) {
      console.error('[gateway] token check failed:', err);
    }
    res.status(404).json({ ResultCode: 1, ResultDesc: 'Not found' });
  };
  const ack = { ResultCode: 0, ResultDesc: 'Accepted' };
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

  r.post('/estate/hook/:token/stk', token, async (req, res) => {
    await gw().onStkCallback(body(req)).catch((e) => console.error('[gateway] stk callback:', e));
    res.json(ack);
  });
  r.post('/estate/hook/:token/payout/result', token, async (req, res) => {
    await gw().onPayoutAnswer(body(req), false).catch((e) => console.error('[gateway] payout result:', e));
    res.json(ack);
  });
  r.post('/estate/hook/:token/payout/timeout', token, async (req, res) => {
    await gw().onPayoutAnswer(body(req), true).catch((e) => console.error('[gateway] payout timeout:', e));
    res.json(ack);
  });
  // Safaricom may post here about the pull registration; the sweep does the asking
  r.post('/estate/hook/:token/pull', token, (_req, res) => { res.json(ack); });
  r.post('/estate/hook/:token/move/result', token, async (req, res) => {
    await gw().onMoveAnswer(body(req), false).catch((e) => console.error('[gateway] move result:', e));
    res.json(ack);
  });
  r.post('/estate/hook/:token/move/timeout', token, async (req, res) => {
    await gw().onMoveAnswer(body(req), true).catch((e) => console.error('[gateway] move timeout:', e));
    res.json(ack);
  });
  r.post('/estate/hook/:token/balance/result', token, async (req, res) => {
    await gw().onBalanceAnswer(body(req), false).catch((e) => console.error('[gateway] balance result:', e));
    res.json(ack);
  });
  r.post('/estate/hook/:token/balance/timeout', token, async (req, res) => {
    await gw().onBalanceAnswer(body(req), true).catch((e) => console.error('[gateway] balance timeout:', e));
    res.json(ack);
  });
  r.post('/estate/hook/:token/receipt/result', token, async (req, res) => {
    await gw().onReceiptAnswer(body(req), false).catch((e) => console.error('[gateway] receipt result:', e));
    res.json(ack);
  });
  r.post('/estate/hook/:token/receipt/timeout', token, async (req, res) => {
    await gw().onReceiptAnswer(body(req), true).catch((e) => console.error('[gateway] receipt timeout:', e));
    res.json(ack);
  });
  // Two spellings of the same two addresses: /paybill is the first one registered
  // with Safaricom, /in the neutral one that replaced it. Both stay open.
  r.post(['/paybill/:token/validate', '/in/:token/validate'], token, async (req, res) => {
    res.json(await gw().onPaybillValidate(body(req)));
  });
  r.post(['/paybill/:token/confirm', '/in/:token/confirm'], token, async (req, res) => {
    // Kept in the ledger before anything else, so a payment is never lost
    // even if MarketSync is down; the sweep keeps offering it.
    await gw().onPaybillConfirm(body(req)).catch((e) => console.error('[gateway] paybill confirm:', e));
    res.json(ack);
  });

  return r;
}

/** /api/admin/estate — the console's view of the gateway. */
export function estateAdminRouter(gateway: () => EstateGateway): Router {
  const r = Router();
  const run = (fn: (b: Record<string, unknown>) => Promise<unknown>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        res.json(await fn((req.body ?? {}) as Record<string, unknown>));
      } catch (err) {
        if (err instanceof EstateError) {
          res.status(err.status).json({ error: err.code, message: err.message });
          return;
        }
        console.error('[estate console] failed:', err);
        res.status(500).json({ error: 'FAILED', message: (err as Error).message });
      }
    };
  r.get('/', run(() => gateway().view()));
  r.post('/key', run(() => gateway().newKey()));
  r.post('/enable', run(async (b) => { await gateway().setEnabled(b.on === true); return gateway().view(); }));
  r.post('/register', run(() => gateway().registerPaybill()));
  r.post('/resolve', run((b) => gateway().resolvePayout({ id: b.id, outcome: b.outcome, note: b.note })));
  // A payment Safaricom never announced: checked by receipt, then passed on
  r.post('/claim', run((b) => gateway().claim(b)));
  r.post('/balance', run(() => gateway().requestBalance()));
  // Backup for missing paybill notices: Safaricom's Pull Transactions API
  r.post('/pull/register', run((b) => gateway().registerPull(b.nominated)));
  r.post('/pull/run', run(() => gateway().pullOnce()));
  // Working → Utility when a phone payout is short, on or off
  r.post('/utility-topup', run(async (b) => { await gateway().setUtilityTopup(b.on === true); return gateway().view(); }));
  return r;
}
