export type User = {
  id: string;
  username: string;
  phone: string;
  demoBalance: number;
  realBalance: number;
  isAdmin: boolean;
  turnoverRequired: number;
  turnoverProgress: number;
  /** An active promo's reduced spread, or null. Already expired ones arrive null. */
  promoEdge: number | null;
  promoUntil: string | null;
  promoCode: string | null;
};

export type AccountMode = 'demo' | 'real';
export type Direction = 'BUY' | 'SELL';

/**
 * Which ticket is being placed. A direction is not enough to say: Even and
 * Odd both submit BUY, as do Over and Under, so the pick is what tells one
 * button of a pair from the other.
 */
export type TradeBusy = Direction | 'OVER' | 'UNDER' | 'EVEN' | 'ODD';
export type TradeStatus = 'OPEN' | 'WON' | 'LOST' | 'TIE' | 'VOID';

/**
 * The two products.
 *
 * SCALED pays in proportion to how far price moved, so the win rate sits below
 * half and the size of the win varies. DIGITAL is decided by one comparison
 * against a barrier fixed at open: the win rate is wherever the barrier is put,
 * and the payout is fixed. Same house edge either way — only the shape differs.
 */
export type TradeType =
  | 'SCALED' | 'DIGITAL'
  | 'DIGITS_OVER' | 'DIGITS_UNDER' | 'DIGITS_EVEN' | 'DIGITS_ODD';

/** Which digit market the ticket is on. */
/**
 * Which product the ticket is on.
 *
 * Rise/Fall is not a digit market, but it belongs in the same switch because
 * it is the same choice to the trader: what am I trading. It is the only one
 * of the three whose position has a value between winning and losing.
 */
export type DigitMarket = 'EVEN_ODD' | 'OVER_UNDER' | 'RISE_FALL';

/** The ticket Fpesa Auto offers, with odds that are arithmetic not estimate. */
export type AutoTicket = {
  pick: 'OVER' | 'UNDER';
  digit: number;
  winChancePct: number;
  payoutPct: number;
};

/** One win rate on offer, priced for both sides. */
export type DigitalWinRate = {
  winRate: number;
  winRatePct: number;
  payoutRate: number;
  payoutPctOfStake: number;
  barrierMovePct: number;
  BUY: { barrier: number };
  SELL: { barrier: number };
  /** Always −(edge). Returned by the server so the ticket cannot quote better. */
  expectedPctOfStake: number;
};

/** One Over/Under ticket: the chance of winning and what it pays. */
export type DigitTicket = {
  pick: 'OVER' | 'UNDER' | 'EVEN' | 'ODD';
  digit: number;
  winChance: number;
  winChancePct: number;
  payoutRate: number;
  payoutPctOfStake: number;
  edge: number;
  expectedPctOfStake: number;
};

export type DigitsQuote = {
  edge: number;
  over: DigitTicket[];
  under: DigitTicket[];
  /** Both halves carry the same odds, so both carry the same payout. */
  even: DigitTicket;
  odd: DigitTicket;
};

/** One market as Fpesa Auto measured it. Counted, never predicted. */
export type MarketScan = {
  symbol: string;
  name: string;
  samples: number;
  evenCount: number;
  oddCount: number;
  evenPct: number;
  leaning: 'EVEN' | 'ODD';
  z: number;
  /** How often chance alone produces a lean this big. High means noise. */
  chanceAlonePct: number;
  unusual: boolean;
};

export type ScanReport = {
  ts: number;
  /** The offered ticket's real chance of winning, as a percentage. */
  conviction: number;
  markets: MarketScan[];
  /** The ticket on offer, with exact odds. Null if none prices. */
  ticket: AutoTicket | null;
  best: MarketScan | null;
  note: string;
};

export type DigitalQuote = {
  symbol: string;
  durationSec: number;
  price: number;
  edge: number;
  winRates: DigitalWinRate[];
};

export type Trade = {
  id: string;
  accountMode: AccountMode;
  symbol: string;
  direction: Direction;
  stake: number;
  durationSec: number;
  payoutRate: number;
  entryPrice: number;
  exitPrice: number | null;
  payout: number | null;
  profit: number | null;
  status: TradeStatus;
  openedAt: string;
  expiresAt: string;
  settledAt: string | null;
  multiplier: number;
  stopOutPrice: number | null;
  takeProfitPrice: number | null;
  maxProfit: number;
  closeReason: 'EXPIRY' | 'STOP_OUT' | 'TAKE_PROFIT' | null;
  tradeType: TradeType;
  /**
   * What the position settles against: a price for a digital, the picked digit
   * for an Over/Under. Null on a scaled position.
   */
  barrierPrice: number | null;
};

export type Run = {
  id: string;
  direction: Direction;
  symbol: string;
  stake: number;
  durationSec: number;
  totalCount: number;
  completedCount: number;
  netProfit: number;
  status: 'RUNNING' | 'DONE' | 'ABORTED';
  abortReason: string | null;
};

export type Candle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
};

export type Quote = {
  symbol: string;
  name: string;
  precision?: number;
  price: number;
  change: number;
  changePct: number;
  dayOpen: number;
  ts: number;
  feed: { source: string; anchored: boolean; lastUpstreamAt: number; mode: string };
};

export type NewsItem = {
  id: string;
  title: string;
  link: string;
  source: string;
  publishedAt: string;
};

export type ChatMessage = {
  id: string;
  username: string;
  body: string;
  createdAt: string;
};

export type FeedItem = {
  id: string;
  kind: string;
  username: string;
  amount: number;
  createdAt: string;
};

export type LeaderRow = {
  username: string;
  profit: number;
  wins: number;
  trades: number;
};

export type Transaction = {
  id: string;
  kind: 'DEPOSIT' | 'WITHDRAWAL' | 'ADJUSTMENT';
  amount: number;
  status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'EXPIRED';
  phone: string;
  reference: string;
  mpesaReceipt: string | null;
  message: string | null;
  /** M-Pesa's charge on a withdrawal; amount less this is what reaches the phone */
  charge?: number;
  createdAt: string;
  updatedAt: string;
};

export type DeskState = {
  open: boolean;
  reason: string | null;
  ratio: number;
  cap: number;
  reopenAt: number;
  minBase: number;
  armed: boolean;
};

/** One tradeable market. */
export type Instrument = {
  symbol: string;
  name: string;
  volatility: number;
  precision: number;
  multipliers: Record<string, number>;
};

/** An instrument with its live headline numbers, for the market switcher. */
export type MarketSummary = Instrument & {
  price: number;
  change: number;
  changePct: number;
  dayOpen: number;
};

/** One market's current condition, as measured rather than assumed. */
export type ScanMarket = {
  symbol: string;
  name: string;
  volatility: number;
  designSigma: number;
  realisedSigma: number | null;
  relative: number | null;
  /** Chance this duration is stopped out before expiry. Null until warm. */
  stopOutOdds: number | null;
  samples: number;
};

export type ScanResult = {
  durationSec: number;
  markets: ScanMarket[];
  best: string | null;
  ts: number;
};

export type HistoryWindow = {
  trades: number;
  wins: number;
  losses: number;
  ties: number;
  winRate: number;
  netProfit: number;
  volume: number;
  best: number;
  worst: number;
};

export type Lifetime = {
  deposits: number;
  withdrawals: number;
  adjustments: number;
  tradingNet: number;
  volume: number;
  trades: number;
  balance: number;
  netVsDeposits: number;
};

export type HistoryResponse = {
  mode: AccountMode;
  trades: Trade[];
  window: HistoryWindow;
  lifetime: Lifetime;
};

export type PlatformConfig = {
  minStake: number;
  minStakeUsd: number;
  maxStake: number;
  /** What the book can currently cover on a live trade. Demo ignores it. */
  maxStakeLive: number;
  payoutRate: number;
  durations: number[];
  multipliers: Record<string, number>;
  maxProfitMultiple: number;
  houseEdge: number;
  /** Whether the digital ticket is on offer. False hides the product switch. */
  digitalEnabled: boolean;
  /** Whether Over/Under on the last digit is on offer. */
  digitsEnabled: boolean;
  /** True while outcomes on test accounts are forced rather than settled by the market. */
  testMode?: boolean;
  turnoverMultiple: number;
  symbol: string;
  symbolName: string;
  instruments: Instrument[];
  provablyFair: boolean;
  desk: DeskState;
  minDeposit: number;
  /** Deposits are entered in this currency; the ledger stays in shillings. */
  depositCurrency: 'USD' | 'KES';
  minDepositUsd: number;
  usdKes: number;
  /** 0 means no ceiling of ours — see the server's env.ts. */
  maxDeposit: number;
  minWithdrawal: number;
  /** The payout minimum in dollars — what the withdrawal screen shows. */
  minWithdrawalUsd: number;
  /** M-Pesa's charge by amount sent; empty when none is taken out */
  withdrawalCharges?: Array<{ upTo: number; charge: number }>;
  /** Always matches depositCurrency: the platform quotes one currency. */
  withdrawalCurrency: 'USD' | 'KES';
  maxWithdrawal: number;
  supportTelegram: string;
  demoStartingBalance: number;
};

export type Timeframe = '1s' | '5s' | '15s' | '1m' | '5m';
