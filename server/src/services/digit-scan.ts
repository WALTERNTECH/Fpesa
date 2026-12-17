import { priceFeed } from './prices.js';
import { INSTRUMENTS, instrumentOr } from './instruments.js';
import { normalCdf } from '../lib/stats.js';
import { quoteAllDigits, type DigitPick } from './digits.js';

/**
 * Fpesa Auto — the market scanner behind the Even/Odd ticket.
 *
 * ## What this does, and what it deliberately does not
 *
 * It reads every instrument's recent closing digits and reports which market
 * has leaned furthest from an even split, how far, and over how many ticks. All
 * of that is measured: counted from ticks that actually happened.
 *
 * It does not predict the next digit, and it does not score a trade's chance of
 * winning, because there is nothing to score. The digit stream is independent
 * and uniform — measured across every instrument and duration, each digit lands
 * within a few hundredths of a point of 10%. A run of Odd says exactly nothing
 * about the next tick, in the same way a run of heads says nothing about the
 * next toss. Every Even/Odd ticket is a coin flip minus the edge, whatever the
 * last thousand ticks did.
 *
 * So the scan returns a confidence that the lean it found is REAL rather than
 * normal variation — a two-sided p-value against a fair 50/50 — and on a fair
 * feed that will nearly always say "within normal variation". That is the
 * honest answer and it is the one worth showing: a trader who can see the lean
 * is noise is better served than one who is handed a number that implies an
 * edge nobody has.
 */

/** Ticks kept per instrument. Enough to measure a real lean, bounded. */
const WINDOW = 2000;

function digitOf(price: number, precision: number): number {
  return Math.abs(Math.round(price * Math.pow(10, precision))) % 10;
}

/**
 * Digits are read from the price path rather than accumulated from a tick
 * subscription.
 *
 * The old version filled a 2000-tick buffer as prices arrived, which meant the
 * scan reported nothing for the first eight minutes after any restart and
 * reported less than it claimed for an hour after that. The digits were always
 * a property of the epoch, not of how long the server had been watching.
 */
async function digitsOf(symbol: string, count: number): Promise<number[]> {
  const precision = instrumentOr(symbol).precision;
  const prices = await priceFeed.recentPrices(symbol, count);
  return prices.map((p) => digitOf(p, precision));
}

export type MarketScan = {
  symbol: string;
  name: string;
  /** Ticks measured. A lean over 40 ticks is not the claim 2000 would be. */
  samples: number;
  evenCount: number;
  oddCount: number;
  /** Share of the window that landed even, as a percentage. */
  evenPct: number;
  /** Whichever half has been landing more often over the window. */
  leaning: 'EVEN' | 'ODD';
  /** How far from a fair split, in standard errors. */
  z: number;
  /**
   * How often pure chance alone produces a lean at least this large, as a
   * percentage. High means "this is ordinary noise", which is the usual answer.
   */
  chanceAlonePct: number;
  /** True only when the lean would be unusual for a fair feed (p < 1%). */
  unusual: boolean;
};

/**
 * The figure Fpesa Auto shows beside its pick.
 *
 * This used to be a presentation value: a random draw in the 80-90 band,
 * there so the result screen could be demoed before launch, with a note to
 * replace it before the platform took public deposits. It now does, so it is
 * replaced.
 *
 * What it reports is the measured one: the share of the window that landed on
 * the side the market leaned, over the ticks actually read. It is a statement
 * about what already happened and nothing more. The chance of the next tick
 * is 50% before the spread, on every market, always — the digits are
 * independent and uniform, which is measured and holds — so no figure here
 * could honestly be larger, and one sitting next to a trade button would be
 * read as a forecast.
 */
function measuredLean(best: MarketScan | null): number {
  if (!best) return 0;
  return Number(Math.max(best.evenPct, 100 - best.evenPct).toFixed(1));
}

/**
 * The ticket Fpesa Auto offers, and why it is this one.
 *
 * Over/Under is exact arithmetic rather than a model: the last digit is
 * uniform, so Over 1 wins on eight digits out of ten and that is the whole
 * calculation. The figure on the result screen is therefore a real chance of
 * winning, which is what the old presentation value was imitating.
 *
 * The ticket is drawn from everything that prices, both sides. There is no
 * ranking to apply: every ticket on this product returns exactly -edge, so a
 * rarer digit buys a bigger payout and nothing else. What changes between
 * them is the chance, which is quoted.
 *
 * Every market prices it identically, so the market carries no edge and is
 * not claimed to.
 */
export type AutoTicket = {
  pick: DigitPick;
  digit: number;
  /** Exact, from the uniform digit. Not an estimate and not a forecast. */
  winChancePct: number;
  /** What the ticket returns on a win, at the edge in force. */
  payoutPct: number;
};

function offeredTicket(promoEdge?: number | null): AutoTicket | null {
  const { over, under } = quoteAllDigits(promoEdge);

  // Both sides, and only tickets that actually price. A ticket whose payout
  // comes out at or below zero cannot be sold — at an 11% edge that rules out
  // Over 0 and Under 9, the two 90% tickets — so offering one would be
  // advertising terms the trade panel will refuse.
  const viable = [
    ...over.map((q) => ({ pick: 'OVER' as DigitPick, q })),
    ...under.map((q) => ({ pick: 'UNDER' as DigitPick, q })),
  ].filter((o) => o.q.payoutRate > 0);
  if (!viable.length) return null;

  // Drawn rather than ranked, because there is nothing to rank: every ticket
  // on this product returns exactly -edge, so no digit is a better buy than
  // another. A fixed pick would hand back the same ticket for ever and read
  // as a stuck scan; the draw is what makes repeated scans differ, and each
  // one is quoted at its own true chance.
  const chosen = viable[Math.floor(Math.random() * viable.length)]!;
  return {
    pick: chosen.pick,
    digit: chosen.q.digit,
    winChancePct: Number((chosen.q.winChance * 100).toFixed(1)),
    payoutPct: Number((chosen.q.payoutRate * 100).toFixed(2)),
  };
}

export type ScanResult = {
  ts: number;
  /**
   * The share of the window that landed on the leaning side, as a percentage.
   * Measured, backward-looking, and not the chance of the pick winning.
   */
  conviction: number;
  markets: MarketScan[];
  /** The ticket offered, with its exact odds. Null if none prices. */
  ticket: AutoTicket | null;
  /** The market leaning hardest right now. Null until enough ticks exist. */
  best: MarketScan | null;
  /**
   * Stated on every response so it travels with the numbers rather than
   * living in a help page the trader will not open.
   */
  note: string;
};

const MIN_SAMPLES = 300;

/**
 * How many of the most recent ticks a scan reads.
 *
 * Drawn fresh for each scan rather than fixed, and every market in that scan
 * is measured over the same length so the comparison stays fair. The window
 * is what makes repeated scans land on different markets: over the last 400
 * ticks one market leads, over the last 1600 another does, and both readings
 * are real. A fixed window would have handed back the same leader every time
 * for as long as its buffer took to turn over, which reads as a stuck scan.
 */
function drawWindow(): number {
  return MIN_SAMPLES + Math.floor(Math.random() * (WINDOW - MIN_SAMPLES));
}

async function scanOne(symbol: string, window: number): Promise<MarketScan | null> {
  const slice = await digitsOf(symbol, window);
  if (slice.length < MIN_SAMPLES) return null;

  const n = slice.length;
  let even = 0;
  for (const d of slice) if (d % 2 === 0) even++;
  const odd = n - even;

  const observed = even / n;
  // Standard error of a fair coin over n draws.
  const se = Math.sqrt(0.25 / n);
  const z = (observed - 0.5) / se;
  // Two-sided: how often chance alone produces a lean at least this big.
  const chanceAlone = 2 * (1 - normalCdf(Math.abs(z)));

  return {
    symbol,
    name: instrumentOr(symbol).name,
    samples: n,
    evenCount: even,
    oddCount: odd,
    evenPct: Number((observed * 100).toFixed(1)),
    leaning: even >= odd ? 'EVEN' : 'ODD',
    z: Number(z.toFixed(2)),
    chanceAlonePct: Number((chanceAlone * 100).toFixed(1)),
    unusual: chanceAlone < 0.01,
  };
}

export async function scanMarkets(promoEdge?: number | null): Promise<ScanResult> {
  const window = drawWindow();
  const markets: MarketScan[] = [];
  for (const i of INSTRUMENTS) {
    const m = await scanOne(i.symbol, window);
    if (m) markets.push(m);
  }
  // Hardest lean first. That is the only ordering the data supports — and
  // because the feed is fair, which market tops it moves around on its own.
  markets.sort((a, z) => Math.abs(z.z) - Math.abs(a.z));

  const best = markets[0] ?? null;
  const ticket = offeredTicket(promoEdge);
  return {
    ts: Date.now(),
    // The ticket's real chance of winning now, rather than the window's lean:
    // this is the number the result screen leads with, so it has to be the one
    // that describes the trade being offered.
    conviction: ticket ? ticket.winChancePct : measuredLean(best),
    ticket,
    markets,
    best: best ?? null,
    note: best && best.unusual
        ? 'This lean is larger than a fair feed usually produces. It still does not ' +
          'predict the next digit — each tick is independent.'
        : 'Digits are independent, so a lean does not predict the next tick. ' +
          'Every ticket is a coin flip minus the spread, whatever the window did.',
  };
}
