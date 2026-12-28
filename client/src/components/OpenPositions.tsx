import { useEffect, useRef, useState } from 'react';
import { useApp, useTick } from '../store/app';
import { usd, price as fmtPrice, durationLabel } from '../lib/format';
import { isDigitTrade, lastDigit, unrealisedProfit } from '../lib/pnl';

/**
 * Open positions, as rows rather than cards.
 *
 * ## Why a binary ticket stops showing a figure at expiry
 *
 * A scaled position has a value at every instant, because its payout is a
 * continuous function of the price. Freezing that at the countdown's end is
 * right: settlement uses the price at expiry, and the last figure the trader
 * saw is within a poll of it.
 *
 * A digit or digital ticket has no such value. It pays one amount or nothing,
 * decided by a single comparison at the expiry tick, and the digit standing a
 * fraction of a second earlier says nothing about the one that settles it.
 * Freezing that figure was showing a trader "+$90" on a ticket that then
 * settled as a loss — the display had no way to be right, and happened to be
 * wrong half the time.
 *
 * So once the countdown ends a binary ticket shows no figure at all. The
 * outcome is genuinely not known yet, and the only honest thing on screen is
 * that it is settling.
 */
type Props = {
  /**
   * The chart screen's variant: no header, tighter rows.
   *
   * It is the same component rather than a second one because the rules about
   * when a binary ticket may show a figure are subtle and were got wrong once
   * already. A separate compact implementation would be a second place for
   * them to drift.
   */
  compact?: boolean;
};

export function OpenPositions({ compact = false }: Props = {}): JSX.Element | null {
  const { openTrades, symbol, instruments, config, toUsd } = useApp();
  const { price } = useTick();
  const [now, setNow] = useState(() => Date.now());

  /** The running figure as it stood when a continuous position expired. */
  const atExpiry = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (openTrades.length === 0) return;
    const id = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(id);
  }, [openTrades.length]);

  useEffect(() => {
    const open = new Set(openTrades.map((t) => t.id));
    for (const id of atExpiry.current.keys()) {
      if (!open.has(id)) atExpiry.current.delete(id);
    }
  }, [openTrades]);

  if (openTrades.length === 0) return null;

  /** The price and precision belonging to the position's own market. */
  const marketOf = (s: string): { price: number; precision: number } => {
    const summary = instruments.find((i) => i.symbol === s);
    const fromConfig = config.instruments.find((i) => i.symbol === s);
    return {
      price: s === symbol ? price : (summary?.price ?? 0),
      precision: summary?.precision ?? fromConfig?.precision ?? 2,
    };
  };

  return (
    <div className={'mt-pane' + (compact ? ' pos-inline' : '')}>
      {!compact && (
        <div className="pos-bar">
          <span>Positions</span>
          <span className="tnum">{openTrades.length}</span>
        </div>
      )}

      {openTrades.map((trade) => {
        const market = marketOf(trade.symbol);
        const spot = market.price;
        const expires = Date.parse(trade.expiresAt);
        const expired = expires <= now;
        const seconds = Math.max(Math.ceil((expires - now) / 1000), 0);

        const binary = isDigitTrade(trade) || trade.tradeType === 'DIGITAL';
        const live = unrealisedProfit(trade, spot, market.precision);
        if (!expired && !binary) atExpiry.current.set(trade.id, live);

        // Continuous: frozen at expiry. Binary: nothing, until it settles.
        const profit = binary
          ? expired
            ? null
            : live
          : expired
            ? (atExpiry.current.get(trade.id) ?? live)
            : live;

        const what =
          trade.tradeType === 'DIGITS_OVER'
            ? 'over ' + (trade.barrierPrice ?? '')
            : trade.tradeType === 'DIGITS_UNDER'
              ? 'under ' + (trade.barrierPrice ?? '')
              : trade.tradeType === 'DIGITS_EVEN'
                ? 'even'
                : trade.tradeType === 'DIGITS_ODD'
                  ? 'odd'
                  : trade.tradeType === 'DIGITAL'
                    ? 'fixed'
                    : trade.direction.toLowerCase();

        const winning = profit !== null && profit > 0;

        // How far through its life the position is. Derived from the clock
        // alone — it is elapsed time, not a claim about the outcome.
        const span = Math.max(trade.durationSec * 1000, 1);
        const gone = Math.min(Math.max(1 - (expires - now) / span, 0), 1);

        return (
          <article className="pos-row" key={trade.id}>
            <div className="pos-main">
              <div className="pos-head">
                <span className="pos-sym">{trade.symbol},</span>
                <span className={'pos-side ' + (trade.direction === 'BUY' ? 'buy' : 'sell')}>
                  {what} {usd(toUsd(trade.stake))}
                </span>
                <span className="pos-len">{durationLabel(trade.durationSec)}</span>
              </div>
              <div className="pos-prices tnum">
                {fmtPrice(trade.entryPrice, market.precision)} →{' '}
                {spot > 0 ? fmtPrice(spot, market.precision) : '—'}
                {binary && spot > 0 && trade.tradeType !== 'DIGITAL' && (
                  <> · {lastDigit(spot, market.precision)}</>
                )}
              </div>
            </div>
            <div className="pos-right">
              {profit === null ? (
                <span className="pos-settling">settling</span>
              ) : (
                <span className={'pos-pnl tnum ' + (winning ? 'up' : 'down')}>
                  {winning ? '' : '−'}
                  {usd(toUsd(Math.abs(profit)))}
                </span>
              )}
              <span className={'pos-clock tnum' + (expired ? ' done' : '')}>
                {expired ? '0s' : seconds + 's'}
              </span>
            </div>
            <span
              className={'pos-prog' + (expired ? ' done' : '')}
              aria-hidden="true"
            >
              <i style={{ width: (gone * 100).toFixed(2) + '%' }} />
            </span>
          </article>
        );
      })}
    </div>
  );
}
