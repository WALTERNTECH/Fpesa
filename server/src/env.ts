import dotenv from 'dotenv';
dotenv.config();

function str(key: string, fallback?: string): string {
  const v = process.env[key]?.trim();
  if (v) return v;
  if (fallback !== undefined) return fallback;
  return '';
}
function num(key: string, fallback: number): number {
  const v = Number(process.env[key]);
  return Number.isFinite(v) ? v : fallback;
}
function bool(key: string, fallback = false): boolean {
  const v = process.env[key]?.trim().toLowerCase();
  if (v === undefined || v === '') return fallback;
  return v === 'true' || v === '1' || v === 'yes';
}

export const env = {
  nodeEnv: str('NODE_ENV', 'development'),
  isProd: str('NODE_ENV', 'development') === 'production',
  port: num('PORT', 10000),
  /**
   * trader  — the public trading app, price engine, sockets and settlement
   * admin   — the operations console only, on its own origin
   * sandbox — a throwaway market with the seed on display, no money anywhere
   *
   * These run as separate Render services off one codebase. The admin one
   * shares the database but never ships the trader bundle, runs no price
   * engine of its own (two engines would generate two different markets), and
   * issues its own session cookie scoped to its own host.
   *
   * Sandbox is the opposite: its own price engine, its own seeds, and no
   * database and no payment provider at all. It exists so the determinism of
   * the price engine can be inspected directly — every future tick visible —
   * which is safe there precisely because nothing in it is real. assertEnv()
   * refuses to start it if a database or payment credential is present, so the
   * separation is enforced at boot rather than trusted.
   */
  appMode: str('APP_MODE', 'trader') as 'trader' | 'admin' | 'sandbox',
  /** Where the admin console reads live instrument and desk state from. */
  upstreamUrl: str('UPSTREAM_URL', 'https://fpesa.onrender.com').replace(/\/+$/, ''),
  /** Where Safaricom sends paybill notices: another address of the same trading deployment. Empty = the public one. */
  noticeBaseUrl: str('NOTICE_BASE_URL', '').replace(/\/+$/, ''),
  publicUrl: str('PUBLIC_URL', '').replace(/\/+$/, ''),

  supabaseUrl: str('SUPABASE_URL'),
  supabaseServiceKey: str('SUPABASE_SERVICE_ROLE_KEY'),

  jwtSecret: str('JWT_SECRET'),
  /**
   * Seals credentials that are stored in the database rather than here.
   *
   * Optional: without it a key is derived from JWT_SECRET, so connecting a
   * shortcode from the console needs no host access at all. Set it when you
   * want to rotate the session signing key without having to re-enter the
   * M-Pesa credentials — see server/src/lib/secrets.ts.
   */
  credentialsKey: str('CREDENTIALS_KEY'),
  /**
   * Shared secret the scheduled sweep must present. Vercel sends it as a
   * bearer token on cron requests. Unset means scheduled work is refused
   * rather than left open.
   */
  cronSecret: str('CRON_SECRET'),
  /**
   * Secret path segment on the callback URL.
   *
   * Now normally generated and held with the rest of the payment configuration,
   * in the database, so there is nothing to invent and nothing to copy between
   * hosts. This remains only to seed an existing deployment on first boot.
   */
  webhookToken: str('MPESA_WEBHOOK_TOKEN') || str('INTASEND_WEBHOOK_TOKEN'),

  /**
   * M-Pesa, read directly from Safaricom's Daraja API.
   *
   * These are a bootstrap, not the configuration. The live values live in the
   * `payment_credentials` table and are set in the operations console, because
   * a paybill number that can only be corrected by someone with the host
   * dashboard is a paybill number that stays wrong. If these are present and
   * the table is empty they seed it once, so a deployment that was already
   * configured this way keeps working; after that the console is authoritative.
   */
  mpesa: {
    environment: str('MPESA_ENVIRONMENT', 'sandbox') as 'sandbox' | 'production',
    shortcode: str('MPESA_SHORTCODE'),
    shortcodeType: str('MPESA_SHORTCODE_TYPE', 'paybill') as 'paybill' | 'till',
    consumerKey: str('MPESA_CONSUMER_KEY'),
    consumerSecret: str('MPESA_CONSUMER_SECRET'),
    passkey: str('MPESA_PASSKEY'),
    initiatorName: str('MPESA_INITIATOR_NAME'),
    initiatorPassword: str('MPESA_INITIATOR_PASSWORD'),
    securityCredential: str('MPESA_SECURITY_CREDENTIAL'),
    certificate: str('MPESA_CERTIFICATE'),
  },

  intasend: {
    secretKey: str('INTASEND_SECRET_KEY'),
    baseUrl: str('INTASEND_BASE_URL', 'https://payment.intasend.com').replace(/\/+$/, ''),
    // IntaSend does not sign callbacks; it echoes a challenge string that is
    // configured alongside the webhook URL in their dashboard.
    webhookChallenge: str('INTASEND_WEBHOOK_CHALLENGE'),
  },
  paymentsMock: bool('PAYMENTS_MOCK', false),

  /**
   * live      — poll a real XAU/USD quote and interpolate ticks between polls
   * synthetic — deterministic, provably-fair instrument generated from a seed
   * simulated — unseeded random walk, local development only
   */
  priceMode: str('PRICE_MODE', 'synthetic') as 'live' | 'synthetic' | 'simulated',
  /** Instrument identity. A synthetic index must not wear a real market's name. */
  symbol: str('MARKET_SYMBOL', 'FPX100'),
  symbolName: str('MARKET_NAME', 'Fpesa Volatility 100'),
  synth: {
    basePrice: num('SYNTH_BASE_PRICE', 1000),
    /** Fraction-of-price volatility per sqrt(second); matches the multiplier tuning. */
    sigma: num('SYNTH_VOLATILITY', 0.00009),
    /**
     * Log drift per second. Should stay 0: margin belongs in the disclosed
     * spread, not in a tilt hidden inside the price path. Whatever it is set
     * to is published on the fairness endpoint.
     */
    drift: num('SYNTH_DRIFT', 0),
    epochMs: num('SYNTH_EPOCH_MS', 300000),
  },
  twelveDataKey: str('TWELVEDATA_API_KEY'),

  payoutRate: num('TRADE_PAYOUT_RATE', 0.87),
  /**
   * Position multiplier per duration, as "seconds:multiplier" pairs. The stake
   * is margin: profit is stake x multiplier x fractional price move.
   *
   * Defaults are tuned to the feed's volatility so a one-standard-deviation
   * move over the chosen duration is worth about 40% of the stake, whichever
   * duration is picked. That makes a wipe-out a real risk (roughly 1 trade in
   * 80) without making it the normal outcome. Retune these if you swap in a
   * price feed with different volatility.
   */
  multipliers: str('TRADE_MULTIPLIERS', '5:2000,10:1400,15:1150,30:800,60:575,120:405,180:330,300:255'),
  /** Profit ceiling as a multiple of stake. Caps the operator's liability. */
  maxProfitMultiple: num('TRADE_MAX_PROFIT_MULTIPLE', 3),
  /**
   * House edge per trade, as a fraction of stake — the same idea as a casino's
   * RTP or a broker's spread. It is applied by marking the entry price against
   * the trader by edge/multiplier, so the expected cost is exactly this share
   * of the stake at every duration.
   *
   * This is the only thing that sets long-run retention, since nothing is
   * withheld from anyone: retained = 1 - (1 - edge) ^ trades.
   *
   * 0.11 targets ~70% retained (30% disbursed) at ~10 trades per depositor,
   * which is roughly what a mixed book of traders produces. The churn figure
   * is the whole assumption: at 5 trades the same edge keeps only 44%, and at
   * 20 it keeps 90%. Measure it from GET /api/wallet/book (trades divided by
   * depositors) and reset this against the real number.
   *
   * It is disclosed in the trade panel as a shilling cost before the position
   * opens. Raising it far past here starts being visible enough to suppress
   * the very churn the retention depends on.
   */
  houseEdge: num('TRADE_HOUSE_EDGE', 0.11),
  /**
   * Hard backstop on the day's book. Once net shillings paid to traders reach
   * this share of the day's deposits, the desk stops opening NEW real
   * positions. It never alters an open position and never withholds a payout
   * that has been won.  0 disables it.
   */
  dailyPayoutCap: num('DAILY_PAYOUT_CAP_RATIO', 0.3),
  /**
   * Hysteresis. A desk closed at the cap only reopens once the ratio has
   * fallen to cap x this factor, so it cannot flicker open and shut on every
   * deposit and every winning trade around the threshold.
   */
  dailyPayoutReopenFactor: num('DAILY_PAYOUT_REOPEN_FACTOR', 0.8),
  /**
   * Deposit base the day must reach before the cap can engage at all. Below
   * this the ratio is small-sample noise: a single lucky trade on one small
   * deposit would otherwise close the desk, and closing it prevents the very
   * deposits that would bring the ratio back down.
   */
  dailyPayoutMinBase: num('DAILY_PAYOUT_MIN_DEPOSITS', 20000),
  /**
   * Staked volume a deposit must go through before it can be withdrawn, as a
   * multiple of the deposit. **Off by default.**
   *
   * A lock is the wrong tool for setting retention here. Refusing to pay a
   * trader who is up — on their first trade, having done nothing wrong — is
   * the single fastest way to earn chargebacks, a BCLB complaint and a
   * reputation that does not wash off. Retention comes from the edge instead,
   * which acts on every trade without ever holding anyone's winnings.
   *
   * Set it to 1 if pure deposit-then-withdraw cycling becomes a problem: that
   * requires the deposit to be traded once, which any real trader clears
   * immediately, while stopping the wallet being used as a money conduit.
   * Higher values start withholding genuine winnings again.
   */
  turnoverMultiple: num('WITHDRAWAL_TURNOVER_MULTIPLE', 0),
  minStake: num('TRADE_MIN_STAKE', 50),
  /**
   * The floor a trader actually sees, in dollars, since the trading screen is
   * denominated in dollars. TRADE_MIN_STAKE stays as the shilling floor the
   * server enforces; this one has to convert to at least that much.
   */
  minStakeUsd: num('TRADE_MIN_STAKE_USD', 1),
  maxStake: num('TRADE_MAX_STAKE', 1000000),
  /**
   * The demo account's starting balance, in dollars.
   *
   * Quoted in dollars because that is what the trading screen shows, and
   * converted to shillings at the live rate when an account is created or
   * reset — the ledger is shillings throughout. It used to be a flat shilling
   * figure of 10,000, which read as about $77 on a screen that says $10,000
   * everywhere else.
   */
  demoStartingBalanceUsd: num('DEMO_STARTING_BALANCE_USD', 10000),
  /**
   * The shilling floor the server enforces on every deposit, whatever currency
   * the customer was quoted in.
   *
   * Deposits are quoted in dollars, so MIN_DEPOSIT_USD is the real product
   * minimum and this is only a dust guard. It must never be the binding
   * constraint, or the dollar minimum becomes a fiction: the route accepts the
   * dollar amount, converts it at the live rate, and then this refuses it —
   * leaving a screen that advertises $1 and a server that says no in
   * shillings. At 50 that needs the shilling to strengthen past 50 to the
   * dollar, which is not a rate this market has.
   */
  minDeposit: num('MIN_DEPOSIT', 50),
  /**
   * Deposits are quoted to the customer in dollars, because that is the unit
   * they think in for a trading account. Everything else — balances, stakes,
   * payouts, the book — stays in shillings, and the shilling figure M-Pesa
   * actually charges is worked out server-side at the moment of the request.
   */
  depositCurrency: str('DEPOSIT_CURRENCY', 'USD') as 'USD' | 'KES',
  /** The real product minimum, and the figure the deposit screen shows. */
  minDepositUsd: num('MIN_DEPOSIT_USD', 1),
  /**
   * Used only when the rate feed is unreachable. Kept deliberately conservative
   * for the customer: too low a rate charges them fewer shillings per dollar,
   * never more.
   */
  fxUsdKesFallback: num('FX_USD_KES_FALLBACK', 129),
  /**
   * Ceiling on a single deposit. **0 means no ceiling of ours.**
   *
   * Note what that does and does not remove. M-Pesa itself caps one customer
   * transaction — Safaricom's limit, not this platform's — so an STK push above
   * it is refused by the provider however this is set. Zero here means we stop
   * adding a limit of our own and let the trader deposit in as many
   * transactions as they need; it does not make a single larger push succeed.
   */
  maxDeposit: num('MAX_DEPOSIT', 0),
  /**
   * The shilling floor on a payout: a dust guard, not the product minimum.
   *
   * Withdrawals are quoted in dollars, so MIN_WITHDRAWAL_USD is the figure the
   * trader sees. This must stay below whatever that converts to, or the dollar
   * minimum is a fiction — the route would accept the dollar amount, convert
   * it, and this would refuse it in shillings.
   */
  minWithdrawal: num('MIN_WITHDRAWAL', 50),
  /** The real payout minimum, and what the withdrawal screen shows. */
  minWithdrawalUsd: num('MIN_WITHDRAWAL_USD', 1),
  /**
   * Ceiling on a single payout. **0 means no ceiling of ours**, which is the
   * default: a trader who has traded and won can take out what they have won,
   * with no daily limit and no per-payout limit imposed by this platform.
   *
   * A transfer larger than the provider will carry still fails at the provider.
   * That path is safe — the reservation is released and the balance comes
   * straight back — so the failure costs the trader time, not money.
   */
  maxWithdrawal: num('MAX_WITHDRAWAL', 0),
  /**
   * The operator's own capital, in shillings, available to pay winners.
   *
   * This is the number that decides how large a live position the book can
   * safely carry. A position's worst case is stake x TRADE_MAX_PROFIT_MULTIPLE,
   * and a position only opens if the book can cover that — so a win that can
   * happen is always a win that can be paid.
   *
   * At 0 the house has nothing of its own behind it. Customer deposits cannot
   * fund customer winnings: a trader who deposits 1,000 and wins 3,000 has to
   * be paid from somewhere, and their own 1,000 is not enough. So at 0 the
   * headroom stays near zero and live trading cannot open a position until the
   * accumulated house margin has built some.
   *
   * Set it to the amount actually sitting in the payout account.
   */
  /**
   * Fallback only. The live figure is set in the operations console and stored
   * in the database, because it changes whenever the payout wallet is topped up
   * and a redeploy for that would guarantee it goes stale. This value is used
   * only until the console sets one.
   */
  operatorFloat: num('OPERATOR_FLOAT', 0),
  /**
   * The largest share of the book's headroom a single position may consume.
   *
   * The solvency guard alone already keeps every win payable — a run of wins
   * throttles itself, because each win shrinks the headroom the next position
   * is measured against. What it does not do is stop one trader taking the
   * whole of that capacity with them: seven straight maximum wins from a
   * KSh 1,000 deposit ends with the book covered to within one shilling and
   * every other trader refused until that money leaves or loses.
   *
   * At 0.25 no single position can hold more than a quarter of the house's
   * capacity, so a hot streak stays payable and the desk stays open to
   * everyone else. Raise it toward 1 to allow bigger individual positions at
   * the cost of that protection.
   */
  maxPositionShare: num('MAX_POSITION_SHARE', 0.25),

  supportTelegram: str('SUPPORT_TELEGRAM_URL', 'https://t.me/KRYPTONinv'),

  /**
   * Whether the digital product is open for business.
   *
   * Off by default so it can ship dark and be switched on once it has been
   * exercised on a live deployment. The scaled product is unaffected either way.
   */
  digitalEnabled: bool('DIGITAL_ENABLED', false),
  /** Win rate the digital ticket defaults to. The payout follows from it. */
  digitalWinRate: num('DIGITAL_WIN_RATE', 0.7),
  /**
   * The digital product's own house edge, held separately from the scaled one
   * and deliberately lower.
   *
   * On a digital the edge comes straight off the advertised payout — at an 11%
   * edge a 70% ticket pays 27%, which reads as a bad deal next to losing the
   * whole stake, and a product nobody takes earns nothing. At 5% the same
   * ticket pays 36% and the house still books 5% of every stake. It is also a
   * cleaner 5% than the scaled product's: a digital's realised edge is exactly
   * this number, because the outcome is one comparison rather than a path that
   * can stop out early.
   */
  digitalEdge: num('DIGITAL_EDGE', 0.05),
  /**
   * Over/Under on the last digit. Off by default so it ships dark and is
   * switched on once it has been exercised on a live deployment; the other
   * products are unaffected either way.
   */
  digitsEnabled: bool('DIGITS_ENABLED', false),

  /**
   * The test outcome rig. See services/test-rig.ts for what it does.
   *
   * Armed only by TEST_RIG=true, and off in every environment that does not
   * set it. When it is armed the server says so at boot and on /health, and
   * every trade it touches is stamped outcome_forced in the database.
   */
  testRig: {
    enabled: bool('TEST_RIG', false),
    /**
     * Target return to player: payouts divided by stakes, over the fixed-payout
     * products. 0.40 disburses 40% of everything staked and retains 60%.
     */
    rtp: num('TEST_RIG_RTP', 0.4),
    /**
     * Per-account win rates that override the RTP target for those accounts.
     * Format: "Nicenurse:0.85,OtherUser:0.5" — username, colon, rate in 0..1.
     */
    accounts: str('TEST_RIG_ACCOUNTS', ''),
    /**
     * Win rate on the demo account, for every trader, independent of the
     * real-money RTP and of any per-account target.
     *
     * Demo is play money: nothing is paid out and nothing is retained, so the
     * return-to-player figure has no meaning there and steering demo by it was
     * simply wrong — a 40% RTP put demo traders on a 20% win rate.
     */
    demoWinRate: num('TEST_RIG_DEMO_WIN_RATE', 0.7),
  },

  sandbox: {
    /**
     * The only credential the sandbox has. There are no accounts in it — one
     * passphrase opens one throwaway book held in memory, and restarting the
     * service wipes every balance and position in it.
     */
    passphrase: str('SANDBOX_PASSPHRASE'),
    /** Paper balance each session starts with, in the same shillings the real book uses. */
    startingBalance: num('SANDBOX_STARTING_BALANCE', 100000),
    /** How far ahead the oracle looks. 240 ticks at 250ms is the 60s duration. */
    oracleTicks: num('SANDBOX_ORACLE_TICKS', 260),
    /**
     * Where replay reads closed epochs of the real market from.
     *
     * It calls that host's public /api/fairness, which is the same URL any
     * trader can open and which carries seeds only for epochs that have already
     * ended. No credential is involved and none would help: the running epoch's
     * seed is not published to anyone.
     */
    replaySource: str('SANDBOX_REPLAY_SOURCE', 'https://www.fpesa.markets').replace(/\/+$/, ''),
  },
};

/**
 * The sandbox's whole safety argument, checked at boot.
 *
 * The sandbox shows every future tick of its own market. That is only harmless
 * while there is nothing real inside it, so rather than documenting that and
 * hoping, this refuses to start the process if anything real is within reach:
 *
 *  - a database URL or service key, which would let it read or write the live
 *    ledger, including real balances;
 *  - a payment credential, which would let it move actual money;
 *  - a missing passphrase, which would leave the forecast open to the internet.
 *
 * A deployment that fails these is not a sandbox with a misconfiguration, it is
 * a live service with a price oracle bolted on. Crashing is the correct
 * outcome, and the message says which variable to remove.
 */
function assertSandboxIsolated(): void {
  const leaks: string[] = [];
  if (env.supabaseUrl) leaks.push('SUPABASE_URL');
  if (env.supabaseServiceKey) leaks.push('SUPABASE_SERVICE_ROLE_KEY');
  if (env.mpesa.consumerSecret) leaks.push('MPESA_CONSUMER_SECRET');
  if (env.mpesa.passkey) leaks.push('MPESA_PASSKEY');
  if (env.mpesa.securityCredential) leaks.push('MPESA_SECURITY_CREDENTIAL');
  if (env.mpesa.initiatorPassword) leaks.push('MPESA_INITIATOR_PASSWORD');
  if (env.intasend.secretKey) leaks.push('INTASEND_SECRET_KEY');
  if (env.webhookToken) leaks.push('MPESA_WEBHOOK_TOKEN / INTASEND_WEBHOOK_TOKEN');

  if (leaks.length) {
    throw new Error(
      'APP_MODE=sandbox exposes every future price tick, so it must not be able ' +
      'to reach real data or real money. Remove these from the sandbox service: ' +
      leaks.join(', ') + '. Nothing in the sandbox needs them — it keeps its ' +
      'book in memory and has no payment provider.'
    );
  }

  if (!env.jwtSecret) {
    throw new Error('JWT_SECRET is required in sandbox mode to sign its session cookie.');
  }
  if (!env.sandbox.passphrase) {
    throw new Error(
      'SANDBOX_PASSPHRASE is required: without it the price forecast would be ' +
      'open to anyone who finds the URL.'
    );
  }
  if (env.sandbox.passphrase.length < 12) {
    throw new Error('SANDBOX_PASSPHRASE must be at least 12 characters.');
  }

  console.log(
    '[sandbox] isolated: no database, no payment provider, in-memory book only'
  );
}

/** Fail fast on a misconfigured production deploy rather than 500ing later. */
export function assertEnv(): void {
  if (env.appMode === 'sandbox') {
    assertSandboxIsolated();
    return;
  }

  const missing: string[] = [];
  if (!env.supabaseUrl) missing.push('SUPABASE_URL');
  if (!env.supabaseServiceKey) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!env.jwtSecret) missing.push('JWT_SECRET');
  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
      'See .env.example for the full list.'
    );
  }
  if (env.isProd && env.jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters in production.');
  }

  // Mock payments credit a real balance without any money arriving. On a
  // production deployment that is a free-money bug: those balances become
  // withdrawable the moment a live shortcode is connected. Refuse to boot
  // rather than let the two settings ever be combined by accident.
  if (env.isProd && env.paymentsMock) {
    throw new Error(
      'PAYMENTS_MOCK must not be enabled when NODE_ENV=production — it credits ' +
      'deposits without taking payment. Unset it, or run with NODE_ENV=development.'
    );
  }

  // Payment credentials are no longer required at boot: they are entered in the
  // operations console and picked up while running. Refusing to start without
  // them would mean a platform that cannot be brought up in order to be
  // configured. The console reports loudly when nothing is connected, and
  // deposits are refused with a message that says so.
  if (!env.paymentsMock && !env.mpesa.consumerKey) {
    console.log(
      '[fpesa] no M-Pesa credentials in the environment — reading them from the ' +
      'operations console (Payments). Deposits and withdrawals stay refused until ' +
      'a shortcode is connected and switched on there.'
    );
  }

  if (!env.paymentsMock && env.intasend.secretKey && !env.intasend.webhookChallenge) {
    console.warn(
      '[fpesa] INTASEND_WEBHOOK_CHALLENGE is not set — provider callbacks cannot ' +
      'be authenticated, so they will be ignored and settlement will fall back ' +
      'to the reconciliation sweep.'
    );
  }
}
