import { Router } from 'express';
import { env } from '../env.js';
import { db, pgErrorCode } from '../lib/db.js';
import { hashPassword, normalisePhone, requireAuth } from '../lib/auth.js';
import { startFloatTopUp, WalletError } from '../services/wallet.js';
import { notifyBalance, notifyEdgeChanged, notifyFloatChanged } from './internal.routes.js';
import { exposureGuard } from '../services/exposure.js';
import { solvency } from '../services/solvency.js';
import { priceFeed, SYMBOL } from '../services/prices.js';
import { ALLOWED_DURATIONS, multiplierFor } from '../services/trading.js';
import { winRateAt as sharedWinRateAt } from '../lib/stats.js';
import { paymentsRouter } from './payments.routes.js';
import { estateAdminRouter } from './gateway.routes.js';
import { estateGateway } from '../services/estate-wiring.js';
import { mailConfig } from '../services/mail-config.js';
import { sendTest } from '../services/mailer.js';
import { mailTemplates, PLACEHOLDERS, DEFAULTS, type TemplateKey } from '../services/mail-templates.js';

export const adminRouter = Router();

/** The reference ticket every quoted win rate is measured on. */
function winRateAt(edge: number): number {
  return sharedWinRateAt(edge, multiplierFor(10, SYMBOL), env.synth.sigma, 10);
}

adminRouter.use(requireAuth, (req, res, next) => {
  if (!req.user!.isAdmin) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Admins only.' });
    return;
  }
  next();
});

type InstrumentView = {
  symbol: string;
  name: string;
  mode: string;
  price: number;
  change: number;
  changePct: number;
  provablyFair: boolean;
  epoch: number | null;
  commitment: string | null;
  params: { tickMs: number; epochMs: number; sigma: number; drift: number } | null;
};

type DeskView = {
  open: boolean;
  ratio: number;
  cap: number;
  reopenAt: number;
  armed: boolean;
  minBase: number;
};

/**
 * The operations console runs no price engine of its own — a second engine
 * would generate a second, different market — so it reads live instrument and
 * desk state from the trading service instead. Book figures still come
 * straight from the shared database, so they stay correct even if the trading
 * service is unreachable.
 */
async function fromUpstream(): Promise<{
  instrument: InstrumentView | null;
  desk: DeskView | null;
  ok: boolean;
}> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const [fairRes, cfgRes] = await Promise.all([
      fetch(env.upstreamUrl + '/api/fairness', { signal: ctrl.signal }),
      fetch(env.upstreamUrl + '/api/market/config', { signal: ctrl.signal }),
    ]);
    clearTimeout(timer);
    if (!fairRes.ok || !cfgRes.ok) return { instrument: null, desk: null, ok: false };

    const fair = (await fairRes.json()) as Record<string, never>;
    const cfg = (await cfgRes.json()) as Record<string, never>;
    const f = fair as unknown as {
      symbol: string; name?: string; mode: string; provablyFair: boolean;
      current?: { epoch: number; seedHash: string };
      parameters?: { tickMs: number; epochMs: number; sigma: number; drift: number };
    };
    const c = cfg as unknown as {
      symbol: string; symbolName: string;
      desk: DeskView;
    };

    return {
      ok: true,
      instrument: {
        symbol: f.symbol ?? c.symbol,
        name: f.name ?? c.symbolName,
        mode: f.mode,
        price: 0, // filled from the quote below
        change: 0,
        changePct: 0,
        provablyFair: Boolean(f.provablyFair),
        epoch: f.current?.epoch ?? null,
        commitment: f.current?.seedHash ?? null,
        params: f.parameters ?? null,
      },
      desk: c.desk ?? null,
    };
  } catch {
    return { instrument: null, desk: null, ok: false };
  }
}

async function upstreamQuote(): Promise<{ price: number; change: number; changePct: number }> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(env.upstreamUrl + '/api/market/quote', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return { price: 0, change: 0, changePct: 0 };
    const q = (await res.json()) as { price: number; change: number; changePct: number };
    return { price: q.price, change: q.change, changePct: q.changePct };
  } catch {
    return { price: 0, change: 0, changePct: 0 };
  }
}

/**
 * Operator overview: the book, the float, and the shape of the instrument.
 *
 * What this deliberately does not contain is any forward price. The engine can
 * produce one — it is deterministic — but serving it would let whoever holds
 * this endpoint take the other side of every customer position with certainty,
 * which is the thing the published commitment scheme exists to rule out. The
 * distribution is here instead: it is what can be known about the future
 * without knowing an individual outcome.
 */
adminRouter.get('/overview', async (_req, res) => {
  const { data, error } = await db.rpc('fpesa_admin_overview');
  if (error) {
    console.error('[admin] overview failed:', error.message);
    res.status(500).json({ error: 'LOAD_FAILED', message: 'Could not load the overview.' });
    return;
  }

  const day = await exposureGuard.read(0);
  const book = await solvency.read(0);
  const remote = env.appMode === 'admin';

  let instrument: InstrumentView | null;
  let desk: DeskView | null;
  let upstreamOk = true;

  if (remote) {
    const up = await fromUpstream();
    upstreamOk = up.ok;
    desk = up.desk;
    instrument = up.instrument;
    if (instrument) {
      const q = await upstreamQuote();
      instrument.price = q.price;
      instrument.change = q.change;
      instrument.changePct = q.changePct;
    }
  } else {
    const commitment = await priceFeed.commitment();
    const params = await priceFeed.params();
    const quote = await priceFeed.stats();
    const state = exposureGuard.state();
    instrument = {
      symbol: SYMBOL,
      name: env.symbolName,
      mode: env.priceMode,
      price: quote.price,
      change: quote.change,
      changePct: quote.changePct,
      provablyFair: commitment !== null,
      epoch: commitment ? commitment.epoch : null,
      commitment: commitment ? commitment.seedHash : null,
      params: commitment ? params : null,
    };
    desk = {
      open: state.open,
      ratio: state.ratio,
      cap: state.cap,
      reopenAt: state.reopenAt,
      armed: state.armed,
      minBase: state.minBase,
    };
  }

  const sigma = instrument?.params?.sigma ?? null;
  const price = instrument?.price ?? 0;

  res.json({
    ...(data as Record<string, unknown>),
    desk: desk ?? {
      open: true, ratio: day.payoutRatio, cap: env.dailyPayoutCap,
      reopenAt: env.dailyPayoutCap * env.dailyPayoutReopenFactor,
      armed: day.deposits >= env.dailyPayoutMinBase, minBase: env.dailyPayoutMinBase,
    },
    exposure: day,
    /**
     * Whether the book can pay what it might owe. headroom is what is left
     * after every live balance and the worst case on every open position; it is
     * what limits how large a live trade may be.
     */
    float: {
      ...book,
      maxLiveStake: solvency.maxLiveStake(book.headroom),
      positionShare: env.maxPositionShare,
    },
    instrument,
    upstream: remote ? { ok: upstreamOk, url: env.upstreamUrl } : undefined,
    settings: {
      houseEdge: env.houseEdge,
      turnoverMultiple: env.turnoverMultiple,
      dailyPayoutCap: env.dailyPayoutCap,
      dailyPayoutReopenFactor: env.dailyPayoutReopenFactor,
      dailyPayoutMinBase: env.dailyPayoutMinBase,
      maxProfitMultiple: env.maxProfitMultiple,
      minStake: env.minStake,
      maxStake: env.maxStake,
      multipliers: Object.fromEntries(
        ALLOWED_DURATIONS.map((d) => [String(d), multiplierFor(d)])
      ),
    },
    /**
     * How the instrument behaves, per duration — the operator's real forecast.
     * A 1-sigma move is what roughly two thirds of positions land inside, and
     * the stop-out figure is how far price must run to wipe a stake at that
     * duration's multiplier.
     */
    distribution:
      sigma === null
        ? null
        : ALLOWED_DURATIONS.map((d) => {
            const s = sigma * Math.sqrt(d);
            const mult = multiplierFor(d);
            return {
              duration: d,
              multiplier: mult,
              oneSigmaPct: Number((s * 100).toFixed(4)),
              oneSigmaPrice: Number((price * s).toFixed(2)),
              oneSigmaStakePct: Number((s * mult * 100).toFixed(1)),
              stopOutMovePct: Number(((1 / mult) * 100).toFixed(4)),
              stopOutOdds: Number((2 * (1 - normalCdf(1 / (s * mult))) * 100).toFixed(2)),
            };
          }),
  });
});

type OpenRow = {
  direction: 'BUY' | 'SELL';
  stake: string | number;
  multiplier: string | number;
  entry_price: string | number;
  stop_out_price: string | number | null;
  max_profit: string | number | null;
  expires_at: string;
};

/**
 * The book's live directional risk.
 *
 * This is the operator's actual signal. Not where price is going — nothing
 * knowable says that on a driftless walk — but where the house is exposed if
 * it goes somewhere. If most open stake is on Buy, the house is short and a
 * rally is what costs money.
 *
 * The ladder prices that out: for each candidate move it sums what every open
 * position would pay or lose, applying the same clamps settlement applies, and
 * flips the sign to the house's side.
 */
async function liveExposure(price: number): Promise<{
  openCount: number;
  buyStake: number;
  sellStake: number;
  netBias: number;
  worstCase: number;
  ladder: Array<{ movePct: number; priceAt: number; housePnl: number }>;
} | null> {
  const { data, error } = await db
    .from('trades')
    .select('direction, stake, multiplier, entry_price, stop_out_price, max_profit, expires_at')
    .eq('status', 'OPEN')
    .eq('account_mode', 'real')
    .limit(2000);
  if (error) {
    console.error('[admin] exposure read failed:', error.message);
    return null;
  }
  const rows = (data ?? []) as OpenRow[];

  let buyStake = 0;
  let sellStake = 0;
  for (const r of rows) {
    const stake = Number(r.stake);
    if (r.direction === 'BUY') buyStake += stake;
    else sellStake += stake;
  }

  const traderPnlAt = (p: number): number =>
    rows.reduce((sum, r) => {
      const stake = Number(r.stake);
      const entry = Number(r.entry_price);
      const mult = Number(r.multiplier);
      const cap = r.max_profit === null ? stake : Number(r.max_profit);
      const move = (p - entry) / entry;
      const signed = r.direction === 'BUY' ? move : -move;
      return sum + Math.min(Math.max(stake * mult * signed, -stake), cap);
    }, 0);

  const moves = [-0.002, -0.001, -0.0005, -0.00025, 0, 0.00025, 0.0005, 0.001, 0.002];
  const ladder = moves.map((m) => {
    const at = Math.round(price * (1 + m) * 100) / 100;
    return {
      movePct: Number((m * 100).toFixed(3)),
      priceAt: at,
      // Positive is good for the house: what the traders lose, the book keeps.
      housePnl: Math.round(-traderPnlAt(at) * 100) / 100,
    };
  });

  return {
    openCount: rows.length,
    buyStake: Math.round(buyStake * 100) / 100,
    sellStake: Math.round(sellStake * 100) / 100,
    netBias: Math.round((buyStake - sellStake) * 100) / 100,
    worstCase: Math.round(Math.min(...ladder.map((l) => l.housePnl)) * 100) / 100,
    ladder,
  };
}

/**
 * The operator float: how much of your own capital stands behind the book.
 *
 * Setting it moves no money. It is a statement about what is in the payout
 * wallet, and the solvency guard trusts it completely — so a figure larger than
 * the wallet really holds authorises winnings that cannot be paid. That is why
 * it is audited like a balance adjustment and why the reason is mandatory.
 */
adminRouter.get('/float', async (_req, res) => {
  const [book, setting, history, payoutsLive] = await Promise.all([
    solvency.read(0),
    db.from('platform_settings').select('value, reason, updated_at, updated_by')
      .eq('key', 'operator_float').maybeSingle(),
    db.from('platform_settings_log')
      .select('id, old_value, new_value, reason, created_at, admin_id')
      .eq('key', 'operator_float').order('created_at', { ascending: false }).limit(20),
    db.rpc('fpesa_payouts_live'),
  ]);

  const rows = (history.data ?? []) as Array<Record<string, unknown>>;
  const ids = [...new Set(rows.map((r) => String(r.admin_id)))];
  const { data: people } = ids.length
    ? await db.from('users').select('id, username').in('id', ids)
    : { data: [] as Array<{ id: string; username: string }> };
  const nameOf = new Map(
    ((people ?? []) as Array<{ id: string; username: string }>).map((p) => [p.id, p.username])
  );

  const s = setting.data as Record<string, unknown> | null;
  res.json({
    float: book.operatorFloat,
    book,
    maxLiveStake: solvency.maxLiveStake(book.headroom),
    guardRelaxed: solvency.isRelaxed(),
    payoutsLive: payoutsLive.data === true,
    positionShare: env.maxPositionShare,
    maxProfitMultiple: env.maxProfitMultiple,
    /** True once it has been set here rather than inherited from the deploy. */
    managed: Boolean(s),
    reason: s ? s.reason : null,
    updatedAt: s ? s.updated_at : null,
    history: rows.map((r) => ({
      id: r.id,
      from: r.old_value === null ? null : Number(r.old_value),
      to: Number(r.new_value),
      reason: r.reason,
      admin: nameOf.get(String(r.admin_id)) ?? '—',
      createdAt: r.created_at,
    })),
  });
});

adminRouter.post('/float', async (req, res) => {
  const body = req.body as { amount?: unknown; reason?: unknown };
  const amount = Number(body.amount);
  const reason = String(body.reason ?? '').trim();

  if (!Number.isFinite(amount) || amount < 0) {
    res.status(400).json({
      error: 'INVALID_VALUE',
      message: 'Enter the amount in the payout wallet. It cannot be negative.',
    });
    return;
  }
  if (reason.length < 3) {
    res.status(400).json({
      error: 'REASON_REQUIRED',
      message: 'Give a reason — it is stored against the change.',
    });
    return;
  }

  const { data, error } = await db.rpc('fpesa_set_operator_float', {
    p_admin: req.user!.id,
    p_value: Math.round(amount * 100) / 100,
    p_reason: reason,
  });

  if (error) {
    const code = pgErrorCode(error.message);
    if (code === 'INVALID_VALUE' || code === 'REASON_REQUIRED') {
      res.status(400).json({ error: code, message: 'Check the amount and the reason.' });
      return;
    }
    console.error('[admin] float update failed:', error.message);
    res.status(500).json({ error: 'FLOAT_FAILED', message: 'Could not save the float.' });
    return;
  }

  const result = data as { previous: number | null; value: number };
  console.log(
    '[admin] ' + req.user!.username + ' set the operator float to ' + result.value +
    ' (was ' + (result.previous ?? 'unset') + '): ' + reason
  );

  // The cached view is what the trade panel's ceiling is drawn from, and the
  // trading service keeps its own. Clear both, or a float that was just lowered
  // leaves traders being offered a stake the book can no longer cover.
  await notifyFloatChanged();
  const book = await solvency.read(0);
  res.json({
    ok: true,
    previous: result.previous,
    float: result.value,
    book,
    maxLiveStake: solvency.maxLiveStake(book.headroom),
  });
});

/**
 * Arm or switch off the solvency guard.
 *
 * Armed, a live position only opens if the book could cover its maximum
 * payout. Off, it opens regardless, and balances can grow past the money
 * standing behind them.
 *
 * This was briefly coupled to the payout configuration so that connecting
 * withdrawals re-armed it automatically. The operator asked for the switch to
 * stay in their hands, so the coupling is gone and the state is whatever was
 * last set here.
 *
 * That leaves one combination worth naming, because nothing now prevents it:
 * guard off with payouts live means a trader can win more than the book holds
 * and be paid it, out of a paybill that also holds other traders' deposits.
 * The response carries the figures so the console can say so plainly.
 */
adminRouter.post('/solvency-guard', async (req, res) => {
  const relaxed = (req.body as { relaxed?: unknown }).relaxed === true;
  const reason = String((req.body as { reason?: unknown }).reason ?? '').trim();
  if (reason.length < 3) {
    res.status(400).json({
      error: 'REASON_REQUIRED',
      message: 'Give a reason — it is stored against the change.',
    });
    return;
  }

  const { data, error } = await db.rpc('fpesa_set_solvency_guard', {
    p_admin: req.user!.id,
    p_relaxed: relaxed,
    p_reason: reason,
  });

  if (error) {
    const code = pgErrorCode(error.message);
    if (code === 'REASON_REQUIRED') {
      res.status(400).json({ error: code, message: 'Give a reason.' });
      return;
    }
    console.error('[admin] solvency guard update failed:', error.message);
    res.status(500).json({ error: 'GUARD_FAILED', message: 'Could not change the guard.' });
    return;
  }

  console.log(
    '[admin] ' + req.user!.username + ' ' + (relaxed ? 'stood down' : 'restored') +
    ' the solvency guard: ' + reason
  );

  await notifyFloatChanged();
  const book = await solvency.read(0);
  res.json({
    ...(data as Record<string, unknown>),
    book,
    maxLiveStake: solvency.maxLiveStake(book.headroom),
  });
});

/**
 * Top the float up with real money.
 *
 * Setting the float by hand is a claim; this is the claim with a receipt. The
 * operator pays the paybill from their own phone and the float rises by
 * exactly what Safaricom confirms arrived — never by what was typed, and never
 * before the money lands.
 *
 * The prompt is sent from here but the callback goes to the trading app, which
 * is the half that serves webhooks; callbackUrl() already resolves to the
 * upstream when running as the console. The two halves share a database, so
 * the result finds this transaction by reference wherever it was started.
 */
adminRouter.post('/float/topup', async (req, res) => {
  const amount = Number((req.body as { amount?: unknown }).amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    res.status(400).json({ error: 'VALIDATION', message: 'Enter a valid amount.' });
    return;
  }

  const rawPhone = (req.body as { phone?: string }).phone;
  const phone = rawPhone ? normalisePhone(String(rawPhone)) : req.user!.phone;
  if (!phone) {
    res.status(400).json({
      error: 'INVALID_PHONE',
      message: 'Enter a valid Safaricom number, like 0712345678.',
    });
    return;
  }

  try {
    const tx = await startFloatTopUp({ id: req.user!.id, phone }, amount, phone);
    console.log(
      '[admin] ' + req.user!.username + ' started a KSh ' + Math.round(amount) +
      ' float top-up from ' + phone + ' (' + tx.reference + ')'
    );
    res.status(202).json({
      transaction: tx,
      message:
        'Check your phone and enter your M-Pesa PIN to pay KSh ' +
        Math.round(amount).toLocaleString('en-KE') +
        '. The float rises when Safaricom confirms it.',
    });
  } catch (err) {
    if (err instanceof WalletError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    console.error('[admin] float top-up failed:', err);
    res.status(500).json({ error: 'TOPUP_FAILED', message: 'Could not start the top-up.' });
  }
});

/** Polled by the console while the STK prompt is on the operator's phone. */
adminRouter.get('/float/topup/:reference', async (req, res) => {
  const { data } = await db
    .from('transactions')
    .select('reference, amount, status, phone, mpesa_receipt, result_desc, created_at')
    .eq('reference', req.params.reference)
    .eq('kind', 'FLOAT_TOPUP')
    .maybeSingle();

  if (!data) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'No such top-up.' });
    return;
  }

  const r = data as Record<string, unknown>;
  const book = await solvency.read(0);
  res.json({
    reference: r.reference,
    amount: Number(r.amount),
    status: r.status,
    phone: r.phone,
    receipt: r.mpesa_receipt,
    detail: r.result_desc,
    createdAt: r.created_at,
    float: book.operatorFloat,
    book,
    maxLiveStake: solvency.maxLiveStake(book.headroom),
  });
});

/**
 * Market conditions, for the operator.
 *
 * The console runs no price engine of its own — starting one would generate a
 * second, different market — so this comes from the trading service, the same
 * way the instrument view does.
 *
 * It answers "where is risk lowest right now", which is a real question with a
 * real answer. It does not answer "which way will it go": nothing can, on a
 * series with no drift, and an endpoint that claimed to would put the operator
 * on the other side of information customers are staking money against.
 */
adminRouter.get('/conditions', async (_req, res) => {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const upstream = await fetch(env.upstreamUrl + '/api/market/conditions', {
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!upstream.ok) {
      res.status(502).json({ error: 'UPSTREAM', message: 'Could not read market conditions.' });
      return;
    }
    res.json(await upstream.json());
  } catch {
    res.status(502).json({ error: 'UPSTREAM', message: 'Could not reach the trading service.' });
  }
});

/**
 * The house edge — the price of the product.
 *
 * It was an environment variable, which meant repricing needed a redeploy. It
 * now sits beside the operator float: same table, same audit log, same
 * mandatory reason, because changing what every trader pays is at least as
 * consequential as restating the payout wallet.
 *
 * Bounded 0–20% in the database. Above that it is not a spread — at 80% a
 * position would lose four fifths of its stake the moment it opened — and a
 * stray keystroke must not be able to make every trade on the platform
 * unwinnable.
 */
adminRouter.get('/edge', async (_req, res) => {
  const [setting, history] = await Promise.all([
    db.from('platform_settings').select('value, reason, updated_at')
      .eq('key', 'house_edge').maybeSingle(),
    db.from('platform_settings_log')
      .select('id, old_value, new_value, reason, created_at, admin_id')
      .eq('key', 'house_edge').order('created_at', { ascending: false }).limit(20),
  ]);

  const rows = (history.data ?? []) as Array<Record<string, unknown>>;
  const ids = [...new Set(rows.map((r) => String(r.admin_id)))];
  const { data: people } = ids.length
    ? await db.from('users').select('id, username').in('id', ids)
    : { data: [] as Array<{ id: string; username: string }> };
  const nameOf = new Map(
    ((people ?? []) as Array<{ id: string; username: string }>).map((p) => [p.id, p.username])
  );

  const s = setting.data as Record<string, unknown> | null;
  res.json({
    edge: s ? Number(s.value) : env.houseEdge,
    /** True once set here rather than inherited from the deploy. */
    managed: Boolean(s),
    deployDefault: env.houseEdge,
    min: 0,
    max: 0.2,
    reason: s ? s.reason : null,
    updatedAt: s ? s.updated_at : null,
    history: rows.map((r) => ({
      id: r.id,
      from: r.old_value === null ? null : Number(r.old_value),
      to: Number(r.new_value),
      reason: r.reason,
      admin: nameOf.get(String(r.admin_id)) ?? '—',
      createdAt: r.created_at,
    })),
  });
});

adminRouter.post('/edge', async (req, res) => {
  const body = req.body as { edge?: unknown; reason?: unknown };
  const edge = Number(body.edge);
  const reason = String(body.reason ?? '').trim();

  if (!Number.isFinite(edge) || edge < 0 || edge > 0.2) {
    res.status(400).json({
      error: 'INVALID_VALUE',
      message: 'The edge must be between 0% and 20%. Enter it as a fraction, so 0.05 is 5%.',
    });
    return;
  }
  if (reason.length < 3) {
    res.status(400).json({
      error: 'REASON_REQUIRED',
      message: 'Give a reason — it is stored against the change.',
    });
    return;
  }

  const { data, error } = await db.rpc('fpesa_set_house_edge', {
    p_admin: req.user!.id,
    p_value: edge,
    p_reason: reason,
  });

  if (error) {
    const code = pgErrorCode(error.message);
    if (code === 'INVALID_VALUE' || code === 'REASON_REQUIRED') {
      res.status(400).json({ error: code, message: 'Check the value and the reason.' });
      return;
    }
    console.error('[admin] edge update failed:', error.message);
    res.status(500).json({ error: 'EDGE_FAILED', message: 'Could not save the edge.' });
    return;
  }

  const result = data as { previous: number | null; value: number };
  console.log(
    '[admin] ' + req.user!.username + ' set the house edge to ' +
    (result.value * 100).toFixed(2) + '% (was ' +
    (result.previous === null ? 'unset' : (Number(result.previous) * 100).toFixed(2) + '%') +
    '): ' + reason
  );

  // The trading service prices from a cached copy, so tell it to re-read rather
  // than leaving trades on the old spread for up to half a minute.
  await notifyEdgeChanged();

  res.json({ ok: true, previous: result.previous, edge: result.value });
});

/**
 * The test rig's on/off switch.
 *
 * ## What it can and cannot reach
 *
 * Armed from here, the rig forces outcomes on demo accounts and on accounts
 * flagged is_test. It does not touch anybody else. A real account that is not
 * flagged belongs to a member of the public who deposited real money through
 * M-Pesa, and their trades settle on the closing digit whatever this says —
 * the guard is in the settlement path, in test-rig.ts, not in this route.
 *
 * That boundary is why this is allowed to be a button. Repricing the product
 * is one thing; deciding whether a stranger's trade wins is another, and no
 * console control should be able to do the second.
 *
 * TEST_RIG=true in the environment is unchanged and still covers everything.
 * It is a property of the deployment rather than a click, and a deployment
 * that sets it is one nobody's real money is on.
 */
adminRouter.get('/test-rig', async (_req, res) => {
  const [setting, history] = await Promise.all([
    db.from('platform_settings').select('value, reason, updated_at')
      .eq('key', 'test_rig').maybeSingle(),
    db.from('platform_settings_log')
      .select('id, old_value, new_value, reason, created_at, admin_id')
      .eq('key', 'test_rig').order('created_at', { ascending: false }).limit(20),
  ]);

  const rows = (history.data ?? []) as Array<Record<string, unknown>>;
  const ids = [...new Set(rows.map((r) => String(r.admin_id)))];
  const { data: people } = ids.length
    ? await db.from('users').select('id, username').in('id', ids)
    : { data: [] as Array<{ id: string; username: string }> };
  const nameOf = new Map(
    ((people ?? []) as Array<{ id: string; username: string }>).map((p) => [p.id, p.username])
  );

  const { count: testAccounts } = await db
    .from('users').select('id', { count: 'exact', head: true }).eq('is_test', true);

  const s = setting.data as Record<string, unknown> | null;
  res.json({
    on: s ? Number(s.value) === 1 : false,
    /** Set in the environment, which covers every account and cannot be undone here. */
    envArmed: env.testRig.enabled,
    rtp: env.testRig.rtp,
    demoWinRate: env.testRig.demoWinRate,
    /** How many accounts the switch can actually reach, besides demo. */
    testAccounts: testAccounts ?? 0,
    reason: s ? s.reason : null,
    updatedAt: s ? s.updated_at : null,
    history: rows.map((r) => ({
      id: r.id,
      from: r.old_value === null ? null : Number(r.old_value) === 1,
      to: Number(r.new_value) === 1,
      reason: r.reason,
      admin: nameOf.get(String(r.admin_id)) ?? '—',
      createdAt: r.created_at,
    })),
  });
});

adminRouter.post('/test-rig', async (req, res) => {
  const body = req.body as { on?: unknown; reason?: unknown };
  const on = body.on === true || body.on === 'true';
  const reason = String(body.reason ?? '').trim();

  if (reason.length < 3) {
    res.status(400).json({
      error: 'REASON_REQUIRED',
      message: 'Give a reason — it is stored against the change.',
    });
    return;
  }

  const { data, error } = await db.rpc('fpesa_set_test_rig', {
    p_admin: req.user!.id,
    p_on: on,
    p_reason: reason,
  });

  if (error) {
    if (pgErrorCode(error.message) === 'REASON_REQUIRED') {
      res.status(400).json({ error: 'REASON_REQUIRED', message: 'Give a reason.' });
      return;
    }
    console.error('[admin] test rig update failed:', error.message);
    res.status(500).json({ error: 'RIG_FAILED', message: 'Could not change the test rig.' });
    return;
  }

  const result = data as { previous: number | null; value: number };
  console.log(
    '[admin] ' + req.user!.username + ' turned the test rig ' + (on ? 'ON' : 'OFF') +
    ' (demo and flagged accounts only): ' + reason
  );

  // Same cache the edge lives in, so the same nudge re-reads it.
  await notifyEdgeChanged();

  res.json({ ok: true, previous: result.previous === null ? null : result.previous === 1, on });
});

/**
 * Promo codes: a reduced spread, handed out, redeemed by a trader.
 *
 * What a code is really selling is a win rate, so the listing says so in those
 * terms. At 11% a trader wins 39% of positions; at 2%, 48%; at zero, exactly
 * 50% and not a fraction more. An operator choosing a number should see what it
 * buys rather than work it out afterwards.
 */
adminRouter.get('/promos', async (_req, res) => {
  const { data, error } = await db
    .from('promo_codes')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) {
    console.error('[admin] promo list failed:', error.message);
    res.status(500).json({ error: 'LOAD_FAILED', message: 'Could not load promo codes.' });
    return;
  }

  const rows = (data ?? []) as Array<Record<string, unknown>>;
  res.json({
    houseEdge: env.houseEdge,
    codes: rows.map((r) => ({
      code: r.code,
      edge: Number(r.edge),
      hours: r.hours,
      maxRedemptions: r.max_redemptions === null ? null : Number(r.max_redemptions),
      redemptions: Number(r.redemptions),
      expiresAt: r.expires_at,
      active: r.active,
      note: r.note,
      createdAt: r.created_at,
      // The honest headline: what this code does to a 10s FPX100 ticket.
      winRate: Number((winRateAt(Number(r.edge)) * 100).toFixed(1)),
    })),
  });
});

adminRouter.post('/promos', async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const code = String(b.code ?? '').trim().toUpperCase();
  const edge = Number(b.edge);
  const hours = Number(b.hours);
  const maxRedemptions = b.maxRedemptions === null || b.maxRedemptions === undefined
    ? null : Number(b.maxRedemptions);
  const note = String(b.note ?? '').trim() || null;

  if (!/^[A-Z0-9_-]{3,32}$/.test(code)) {
    res.status(400).json({
      error: 'VALIDATION',
      message: 'Code must be 3–32 characters: letters, digits, dash or underscore.',
    });
    return;
  }
  if (!Number.isFinite(edge) || edge < 0 || edge > 0.2) {
    res.status(400).json({
      error: 'VALIDATION',
      message: 'The promo spread must be between 0% and 20%. Enter it as a fraction.',
    });
    return;
  }
  if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
    res.status(400).json({ error: 'VALIDATION', message: 'Hours must be between 1 and 720.' });
    return;
  }
  if (maxRedemptions !== null && (!Number.isFinite(maxRedemptions) || maxRedemptions < 1)) {
    res.status(400).json({ error: 'VALIDATION', message: 'Leave the limit blank or set at least 1.' });
    return;
  }

  const { error } = await db.from('promo_codes').insert({
    code,
    edge,
    hours,
    max_redemptions: maxRedemptions,
    note,
    created_by: req.user!.id,
  });

  if (error) {
    if (error.message.includes('duplicate key')) {
      res.status(400).json({ error: 'DUPLICATE', message: 'That code already exists.' });
      return;
    }
    console.error('[admin] promo create failed:', error.message);
    res.status(500).json({ error: 'CREATE_FAILED', message: 'Could not create the code.' });
    return;
  }

  console.log(
    '[admin] ' + req.user!.username + ' created promo ' + code + ' at ' +
    (edge * 100).toFixed(1) + '% for ' + hours + 'h'
  );
  res.status(201).json({ ok: true, code, edge, hours, winRate: winRateAt(edge) });
});

/** Turns a code off without deleting it, so redemptions already granted stand. */
adminRouter.post('/promos/:code/disable', async (req, res) => {
  const { error } = await db
    .from('promo_codes')
    .update({ active: false })
    .eq('code', String(req.params.code).toUpperCase());
  if (error) {
    res.status(500).json({ error: 'UPDATE_FAILED', message: 'Could not disable the code.' });
    return;
  }
  res.json({ ok: true });
});

// ------------------------------------------------------------ user accounts

/**
 * The register: every account, newest first.
 *
 * An optional `q` narrows it by username or phone. It used to be mandatory,
 * which meant an operator had to already know who they were looking for before
 * they could see anyone — no use at all for "who signed up today" or for
 * finding the account that just phoned about a missing deposit.
 */
adminRouter.get('/users', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const limit = Math.min(Number(req.query.limit ?? 100) || 100, 500);
  const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);

  let query = db
    .from('users')
    .select(
      'id, username, phone, demo_balance, real_balance, is_admin, is_active, is_test, created_at, last_seen_at',
      { count: 'exact' }
    )
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (q.length > 0) query = query.or('username.ilike.%' + q + '%,phone.ilike.%' + q + '%');

  const { data, error, count } = await query;

  if (error) {
    console.error('[admin] user list failed:', error.message);
    res.status(500).json({ error: 'LOAD_FAILED', message: 'Could not load accounts.' });
    return;
  }

  res.json({
    total: count ?? 0,
    offset,
    limit,
    users: ((data ?? []) as Array<Record<string, unknown>>).map((u) => ({
      id: u.id,
      username: u.username,
      phone: u.phone,
      demoBalance: Number(u.demo_balance),
      realBalance: Number(u.real_balance),
      isAdmin: Boolean(u.is_admin),
      isActive: Boolean(u.is_active),
      isTest: Boolean(u.is_test),
      testWinRate:
        u.test_win_rate === null || u.test_win_rate === undefined
          ? null
          : Number(u.test_win_rate),
      createdAt: u.created_at,
      lastSeenAt: u.last_seen_at,
    })),
  });
});

/** One account in full, with its recent money movements and adjustments. */
adminRouter.get('/users/:id', async (req, res) => {
  const [userRes, txRes, adjRes, stmtRes, ovRes] = await Promise.all([
    db.from('users')
      .select('id, username, phone, demo_balance, real_balance, is_admin, is_active, is_test, created_at, last_seen_at')
      .eq('id', req.params.id)
      .maybeSingle(),
    db.from('transactions')
      .select('id, kind, amount, status, reference, mpesa_receipt, result_code, result_desc, created_at')
      .eq('user_id', req.params.id)
      .order('created_at', { ascending: false })
      .limit(25),
    db.from('admin_adjustments')
      .select('id, account_mode, amount, balance_before, balance_after, reason, created_at, admin_id')
      .eq('user_id', req.params.id)
      .order('created_at', { ascending: false })
      .limit(25),
    db.rpc('fpesa_user_statement', { p_user: req.params.id }),
    db.from('statement_override_log')
      .select('id, deposits, withdrawals, trades, net_vs_deposits, reason, created_at')
      .eq('user_id', req.params.id)
      .order('created_at', { ascending: false })
      .limit(10),
  ]);

  const u = userRes.data as Record<string, unknown> | null;
  if (userRes.error || !u) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Account not found.' });
    return;
  }

  res.json({
    user: {
      id: u.id,
      username: u.username,
      phone: u.phone,
      demoBalance: Number(u.demo_balance),
      realBalance: Number(u.real_balance),
      isAdmin: Boolean(u.is_admin),
      isActive: Boolean(u.is_active),
      isTest: Boolean(u.is_test),
      testWinRate:
        u.test_win_rate === null || u.test_win_rate === undefined
          ? null
          : Number(u.test_win_rate),
      createdAt: u.created_at,
      lastSeenAt: u.last_seen_at,
    },
    statement: stmtRes.data ?? null,
    transactions: (txRes.data ?? []) as unknown[],
    adjustments: (adjRes.data ?? []) as unknown[],
    statementEdits: (ovRes.data ?? []) as unknown[],
  });
});

/**
 * Manual balance adjustment.
 *
 * This exists because deposits do fail — the STK push times out, the callback
 * never arrives, the reconciliation sweep finds nothing — and the money is
 * genuinely gone from the customer's phone. Someone has to be able to put it
 * where it belongs.
 *
 * It is also the single most abusable call in the system, so it is built to
 * leave a trail rather than to be convenient: a reason is required, the whole
 * change is one locked transaction, the balance either side is recorded, and a
 * real-money credit also writes a line into the trader's own statement so they
 * see it too. Nothing here can quietly move money.
 */
adminRouter.post('/users/:id/balance', async (req, res) => {
  const body = req.body as { amount?: unknown; mode?: unknown; reason?: unknown };
  const amount = Number(body.amount);
  const mode = body.mode === 'demo' ? 'demo' : 'real';
  const reason = String(body.reason ?? '').trim();

  if (!Number.isFinite(amount) || amount === 0) {
    res.status(400).json({
      error: 'INVALID_AMOUNT',
      message: 'Enter an amount to credit (or a negative amount to debit).',
    });
    return;
  }
  if (reason.length < 3) {
    res.status(400).json({
      error: 'REASON_REQUIRED',
      message: 'Give a reason — it is stored against the adjustment.',
    });
    return;
  }

  const { data, error } = await db.rpc('fpesa_admin_adjust_balance', {
    p_admin: req.user!.id,
    p_user: req.params.id,
    p_mode: mode,
    p_amount: Math.round(amount * 100) / 100,
    p_reason: reason,
  });

  if (error) {
    const code = pgErrorCode(error.message);
    const known: Record<string, [number, string]> = {
      USER_NOT_FOUND: [404, 'Account not found.'],
      INSUFFICIENT_FUNDS: [400, 'That debit would take the balance below zero.'],
      REASON_REQUIRED: [400, 'Give a reason for the adjustment.'],
      INVALID_AMOUNT: [400, 'Enter a non-zero amount.'],
      INVALID_MODE: [400, 'Choose the demo or the live balance.'],
    };
    const hit = known[code ?? ''];
    if (hit) {
      res.status(hit[0]).json({ error: code, message: hit[1] });
      return;
    }
    console.error('[admin] balance adjust failed:', error.message);
    res.status(500).json({ error: 'ADJUST_FAILED', message: 'Could not adjust the balance.' });
    return;
  }

  const result = data as {
    adjustmentId: string; mode: 'demo' | 'real';
    before: number; after: number; demoBalance: number; realBalance: number;
  };

  console.log(
    '[admin] ' + req.user!.username + ' adjusted ' + result.mode + ' balance of ' +
    req.params.id + ' by ' + amount + ' (' + result.before + ' -> ' + result.after + '): ' + reason
  );

  // The trader may well be looking at the screen — they have usually just
  // phoned about this — so push the new balance rather than leaving them to
  // discover it on their next reload. The console holds no sockets of its own,
  // so this hops to the trading service.
  await notifyBalance(
    req.params.id,
    Number(result.demoBalance),
    Number(result.realBalance)
  );

  res.json({
    ok: true,
    adjustmentId: result.adjustmentId,
    mode: result.mode,
    before: Number(result.before),
    after: Number(result.after),
    demoBalance: Number(result.demoBalance),
    realBalance: Number(result.realBalance),
  });
});

/**
 * Corrects the lifetime figures on an account.
 *
 * A field left empty returns that figure to what the records actually say, so
 * an override can always be undone. The live balance is not editable here on
 * purpose — it is spendable money, so it goes through the balance adjustment
 * above and its own audit trail. Letting a displayed balance drift away from
 * the one a trader can stake would be a bug with someone's money in it.
 */
/**
 * Make a test account, flagged from the moment it exists.
 *
 * Testing needs fresh accounts constantly — a password gets forgotten, a
 * balance ends up in a state worth starting over from — and signing up
 * through the trader app produces an ordinary account that then has to be
 * found and flagged by hand. Skipping that step once is all it takes for a
 * test account to be treated as a real one, or for the rig to be widened
 * until it covers people it should not.
 *
 * So the console makes them directly, flagged, with a balance already on
 * them. Being born flagged means it is out of the solvency book, limited to
 * withdrawing what it paid in, and reachable by the test rig, without
 * anybody having to remember anything.
 */
adminRouter.post('/users/test', async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const username = String(body.username ?? '').trim();
  const password = String(body.password ?? '');
  const reason = String(body.reason ?? '').trim();
  const demoBalance = Number(body.demoBalance ?? 0);
  const realBalance = Number(body.realBalance ?? 0);

  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    res.status(400).json({
      error: 'INVALID_USERNAME',
      message: 'Username: 3 to 20 letters, numbers or underscores.',
    });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: 'WEAK_PASSWORD', message: 'Use at least 8 characters.' });
    return;
  }
  if (reason.length < 3) {
    res.status(400).json({ error: 'REASON_REQUIRED', message: 'Give a reason.' });
    return;
  }
  for (const [what, v] of [['demo', demoBalance], ['live', realBalance]] as const) {
    if (!Number.isFinite(v) || v < 0 || v > 10_000_000) {
      res.status(400).json({
        error: 'INVALID_AMOUNT',
        message: 'The ' + what + ' balance must be between 0 and 10,000,000.',
      });
      return;
    }
  }

  const phone = normalisePhone(String(body.phone ?? ''));
  if (!phone) {
    res.status(400).json({ error: 'INVALID_PHONE', message: 'Enter a Kenyan phone number.' });
    return;
  }

  const { data: clash } = await db
    .from('users').select('id').or('username.eq.' + username + ',phone.eq.' + phone)
    .limit(1).maybeSingle();
  if (clash) {
    res.status(409).json({
      error: 'TAKEN',
      message: 'That username or phone number already has an account.',
    });
    return;
  }

  const { data, error } = await db
    .from('users')
    .insert({
      username,
      phone,
      password_hash: await hashPassword(password),
      demo_balance: demoBalance,
      real_balance: realBalance,
      is_test: true,
    })
    .select('id, username, phone, demo_balance, real_balance')
    .single();

  if (error || !data) {
    console.error('[admin] test account create failed:', error?.message);
    res.status(500).json({ error: 'CREATE_FAILED', message: 'Could not create the account.' });
    return;
  }

  const row = data as Record<string, unknown>;
  console.log(
    '[admin] ' + req.user!.username + ' created test account ' + username + ': ' + reason
  );

  res.status(201).json({
    ok: true,
    user: {
      id: row.id,
      username: row.username,
      phone: row.phone,
      demoBalance: Number(row.demo_balance),
      realBalance: Number(row.real_balance),
      isTest: true,
    },
  });
});

/**
 * Mark an account as one of ours, or stop marking it.
 *
 * A flagged account is a testing account: it is kept out of the solvency
 * book, it may only withdraw what it actually paid in, and the test rig is
 * allowed to force its outcomes. All three follow from one fact — its
 * balance is not necessarily money anybody deposited.
 *
 * This is the control that decides what the test rig switch can reach, which
 * is why it is a logged, reasoned action per account rather than a blanket
 * setting. An account nobody has flagged is treated as belonging to a member
 * of the public, so every new signup is outside the rig by default and stays
 * that way unless somebody deliberately says otherwise.
 */
adminRouter.post('/users/:id/test-flag', async (req, res) => {
  const body = req.body as { on?: unknown; reason?: unknown; winRate?: unknown };
  const on = body.on === true || body.on === 'true';
  const reason = String(body.reason ?? '').trim();

  if (reason.length < 3) {
    res.status(400).json({ error: 'REASON_REQUIRED', message: 'Give a reason.' });
    return;
  }

  // Blank, or the flag coming off, means no per-account target: the rig
  // steers the account by its overall return-to-player figure instead.
  // Keeping a rate on an unflagged account would be a setting that looks
  // live and does nothing, because the rig does not reach it.
  let winRate: number | null = null;
  if (on && body.winRate !== undefined && String(body.winRate).trim() !== '') {
    const parsed = Number(body.winRate);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      res.status(400).json({
        error: 'RATE_RANGE',
        message: 'The win rate is a share between 0 and 1, so 0.85 for 85%.',
      });
      return;
    }
    winRate = Math.round(parsed * 1000) / 1000;
  }

  const { data: before } = await db
    .from('users').select('username, is_test').eq('id', req.params.id).maybeSingle();
  if (!before) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'No such account.' });
    return;
  }

  const { error } = await db
    .from('users')
    .update({ is_test: on, test_win_rate: winRate })
    .eq('id', req.params.id);
  if (error) {
    console.error('[admin] test flag failed:', error.message);
    res.status(500).json({ error: 'FLAG_FAILED', message: 'Could not change the flag.' });
    return;
  }

  const who = (before as { username: string }).username;
  console.log(
    '[admin] ' + req.user!.username + ' ' + (on ? 'flagged' : 'unflagged') +
    ' ' + who + ' as a test account' +
    (winRate === null ? '' : ' at a ' + Math.round(winRate * 100) + '% win rate') +
    ': ' + reason
  );

  res.json({ ok: true, username: who, isTest: on, testWinRate: winRate });
});

adminRouter.post('/users/:id/statement', async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const reason = String(body.reason ?? '').trim();

  if (reason.length < 3) {
    res.status(400).json({
      error: 'REASON_REQUIRED',
      message: 'Give a reason — it is stored against the correction.',
    });
    return;
  }

  /** '' and null both mean "use the records"; anything else must be a number. */
  const optional = (raw: unknown): number | null | undefined => {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return undefined;
    return n;
  };

  const deposits = optional(body.deposits);
  const withdrawals = optional(body.withdrawals);
  const trades = optional(body.trades);
  // The net figure is the only one that may legitimately be negative — it is
  // profit and loss against everything paid in.
  const netRaw = body.netVsDeposits;
  const net =
    netRaw === undefined || netRaw === null || netRaw === ''
      ? null
      : Number.isFinite(Number(netRaw))
        ? Number(netRaw)
        : undefined;

  if (deposits === undefined || withdrawals === undefined || trades === undefined || net === undefined) {
    res.status(400).json({
      error: 'INVALID_VALUE',
      message: 'Amounts must be numbers, and deposits, withdrawals and trades cannot be negative.',
    });
    return;
  }

  const { data, error } = await db.rpc('fpesa_set_statement_override', {
    p_admin: req.user!.id,
    p_user: req.params.id,
    p_deposits: deposits,
    p_withdrawals: withdrawals,
    p_trades: trades === null ? null : Math.round(trades),
    p_net: net,
    p_reason: reason,
  });

  if (error) {
    const code = pgErrorCode(error.message);
    const known: Record<string, [number, string]> = {
      USER_NOT_FOUND: [404, 'Account not found.'],
      REASON_REQUIRED: [400, 'Give a reason for the correction.'],
      NEGATIVE_VALUE: [400, 'Deposits, withdrawals and trades cannot be negative.'],
    };
    const hit = known[code ?? ''];
    if (hit) {
      res.status(hit[0]).json({ error: code, message: hit[1] });
      return;
    }
    console.error('[admin] statement override failed:', error.message);
    res.status(500).json({ error: 'OVERRIDE_FAILED', message: 'Could not save the correction.' });
    return;
  }

  const cleared = deposits === null && withdrawals === null && trades === null && net === null;
  console.log(
    '[admin] ' + req.user!.username + (cleared ? ' cleared' : ' set') +
    ' statement figures for ' + req.params.id + ': ' + reason
  );

  res.json({ ok: true, statement: data });
});

/** Every manual adjustment made on the platform, newest first. */
adminRouter.get('/adjustments', async (_req, res) => {
  const { data, error } = await db
    .from('admin_adjustments')
    .select('id, user_id, admin_id, account_mode, amount, balance_before, balance_after, reason, created_at')
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) {
    res.status(500).json({ error: 'LOAD_FAILED', message: 'Could not load adjustments.' });
    return;
  }

  const rows = (data ?? []) as Array<Record<string, unknown>>;
  const ids = [...new Set(rows.flatMap((r) => [String(r.user_id), String(r.admin_id)]))];
  const { data: people } = ids.length
    ? await db.from('users').select('id, username').in('id', ids)
    : { data: [] as Array<{ id: string; username: string }> };
  const nameOf = new Map(
    ((people ?? []) as Array<{ id: string; username: string }>).map((p) => [p.id, p.username])
  );

  res.json({
    adjustments: rows.map((r) => ({
      id: r.id,
      user: nameOf.get(String(r.user_id)) ?? '—',
      admin: nameOf.get(String(r.admin_id)) ?? '—',
      mode: r.account_mode,
      amount: Number(r.amount),
      before: Number(r.balance_before),
      after: Number(r.balance_after),
      reason: r.reason,
      createdAt: r.created_at,
    })),
  });
});

/** Abramowitz-Stegun 7.1.26 — plenty accurate for an operations readout. */
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p =
    d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 +
      t * (-1.821255978 + t * 1.330274429))));
  return z > 0 ? 1 - p : p;
}

/**
 * The M-Pesa connection, in its own file because it is the one part of the
 * console that holds credentials and the rules about what may be sent back out
 * are worth keeping in one place. Mounted behind the same admin gate as
 * everything above.
 */
adminRouter.use('/payments', paymentsRouter);
// The real-estate gateway (FPESA MarketSync): key, switch, paybill addresses, rent ledger.
adminRouter.use('/estate', estateAdminRouter(() => estateGateway));


/**
 * The mailbox outgoing mail is sent from.
 *
 * Read-back never includes the password — only whether one is stored. An
 * endpoint that echoes a mailbox password back turns it into something any
 * console session, and anything that can read a console session, can take.
 */
adminRouter.get('/mail', async (_req, res) => {
  if (!mailConfig.isLoaded()) await mailConfig.load();
  res.json({ mail: mailConfig.publicView(), missing: mailConfig.missing() });
});

adminRouter.post('/mail', async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (v === undefined ? undefined : String(v ?? ''));

  const port = b.port === undefined ? undefined : Number(b.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    res.status(400).json({ error: 'BAD_PORT', message: 'Port must be a number between 1 and 65535.' });
    return;
  }

  const fromEmail = str(b.fromEmail);
  if (fromEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fromEmail.trim())) {
    res.status(400).json({ error: 'BAD_FROM', message: 'The from address is not a valid email address.' });
    return;
  }

  try {
    await mailConfig.save(
      {
        enabled: b.enabled === undefined ? undefined : b.enabled === true,
        host: str(b.host),
        port,
        secure: b.secure === undefined ? undefined : b.secure === true,
        username: str(b.username),
        // Absent means "keep what is stored"; empty string means "clear it".
        // Treating them alike would wipe a working mailbox whenever someone
        // changed the port.
        password: b.password === undefined ? undefined : String(b.password ?? ''),
        fromName: str(b.fromName),
        fromEmail,
        replyTo: str(b.replyTo),
      },
      req.user!.id
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not save the mail settings.';
    res.status(500).json({ error: 'SAVE_FAILED', message });
    return;
  }

  res.json({ mail: mailConfig.publicView(), missing: mailConfig.missing() });
});

/** Proves the mailbox works without involving a trader. */
adminRouter.post('/mail/test', async (req, res) => {
  const to = String((req.body as { to?: unknown }).to ?? '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
    res.status(400).json({ error: 'BAD_ADDRESS', message: 'Enter an address to send the test to.' });
    return;
  }
  if (!mailConfig.isLoaded()) await mailConfig.load();
  const result = await sendTest(to);
  if (!result.sent) {
    res.status(502).json({ error: 'SEND_FAILED', message: result.reason ?? 'The test could not be sent.' });
    return;
  }
  res.json({ sent: true, to });
});


const TEMPLATE_KEYS: TemplateKey[] = ['welcome', 'withdrawal_paid'];

/** What each message says, and what it may refer to. */
adminRouter.get('/mail/templates', async (_req, res) => {
  if (!mailTemplates.isLoaded()) await mailTemplates.load();
  res.json({
    templates: mailTemplates.all().map((t) => ({
      ...t,
      placeholders: PLACEHOLDERS[t.key],
      isDefault:
        t.subject === DEFAULTS[t.key].subject &&
        t.heading === DEFAULTS[t.key].heading &&
        t.body === DEFAULTS[t.key].body,
    })),
  });
});

adminRouter.post('/mail/templates/:key', async (req, res) => {
  const key = req.params.key as TemplateKey;
  if (!TEMPLATE_KEYS.includes(key)) {
    res.status(404).json({ error: 'NO_TEMPLATE', message: 'There is no such message.' });
    return;
  }

  const b = req.body as Record<string, unknown>;

  // Putting it back the way it shipped is its own action, so a cleared field
  // cannot be mistaken for one.
  if (b.reset === true) {
    await mailTemplates.reset(key, req.user!.id);
    res.json({ template: mailTemplates.get(key) });
    return;
  }

  const subject = String(b.subject ?? '').trim();
  const heading = String(b.heading ?? '').trim();
  const body = String(b.body ?? '').trim();

  // A message with no subject or no words is not a message. Saving one would
  // mean a trader receiving a blank email at the moment they are told their
  // money has moved.
  if (!subject || !heading || !body) {
    res.status(400).json({
      error: 'EMPTY',
      message: 'Subject, heading and body all need words. Use Reset to restore the original.',
    });
    return;
  }
  if (subject.length > 200 || heading.length > 200 || body.length > 8000) {
    res.status(400).json({ error: 'TOO_LONG', message: 'That is longer than a message can be.' });
    return;
  }

  // An unknown placeholder is rejected rather than left to reach a trader: it
  // would arrive as literal braces in the middle of a receipt.
  const known = new Set(PLACEHOLDERS[key].map((p) => p.token.slice(2, -2)));
  const used = [...(subject + ' ' + heading + ' ' + body).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!);
  const unknown = [...new Set(used.filter((u) => !known.has(u)))];
  if (unknown.length) {
    res.status(400).json({
      error: 'UNKNOWN_PLACEHOLDER',
      message:
        'This message has nothing to put in ' +
        unknown.map((u) => '{{' + u + '}}').join(', ') +
        '. Allowed here: ' +
        (PLACEHOLDERS[key].map((p) => p.token).join(', ') || 'none'),
    });
    return;
  }

  try {
    await mailTemplates.save(key, { subject, heading, body }, req.user!.id);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not save the message.';
    res.status(500).json({ error: 'SAVE_FAILED', message });
    return;
  }

  res.json({ template: mailTemplates.get(key) });
});
