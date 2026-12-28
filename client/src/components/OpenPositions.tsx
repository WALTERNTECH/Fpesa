import { useEffect, useRef, useState } from 'react';
import { useApp, useTick } from '../store/app';
import { usd, price as fmtPrice } from '../lib/format';
import { isDigitTrade, lastDigit, unrealisedProfit } from '../lib/pnl';
import type { Trade } from '../lib/types';

/**
 * The open position, as a card of named figures.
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
 * So once the countdown ends a binary ticket shows no P&L and no return. The
 * outcome is genuinely not known yet, and the only honest thing on screen is
 * that it is settling.
 *
 * Note what the running figure on a binary is before expiry: not a fraction
 * of the payout, but the whole of it or the whole of the stake, depending on
 * where the digit stands this instant. It is one of the two amounts the
 * contract can actually pay, which is why it is allowed on screen at all.
 */
export function OpenPositions({ compact = false }: { compact?: boolean } = {}): JSX.Element | null {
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

  const marketOf = (s: string): { price: number; precision: number; name: string } => {
    const summary = instruments.find((i) => i.symbol === s);
    const fromConfig = config.instruments.find((i) => i.symbol === s);
    return {
      price: s === symbol ? price : (summary?.price ?? 0),
      precision: summary?.precision ?? fromConfig?.precision ?? 2,
      name: summary?.name ?? fromConfig?.name ?? s,
    };
  };

  /** The lead word: what was actually bet on, not just the direction. */
  const pickOf = (trade: Trade): string => {
    switch (trade.tradeType) {
      case 'DIGITS_OVER': return 'OVER ' + (trade.barrierPrice ?? '');
      case 'DIGITS_UNDER': return 'UNDER ' + (trade.barrierPrice ?? '');
      case 'DIGITS_EVEN': return 'EVEN';
      case 'DIGITS_ODD': return 'ODD';
      case 'DIGITAL': return trade.direction === 'BUY' ? 'ABOVE' : 'BELOW';
      default: return trade.direction;
    }
  };

  return (
    <div className={'ct-wrap' + (compact ? ' ct-inline' : '')}>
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

        const up = profit !== null && profit >= 0;
        const sell = trade.direction === 'SELL';

        // Elapsed time, nothing more. Deliberately not tinted by profit: a bar
        // filling green would read as progress towards winning, which it is not.
        const span = Math.max(trade.durationSec * 1000, 1);
        const gone = Math.min(Math.max(1 - (expires - now) / span, 0), 1);

        return (
          <article className="ct-card" key={trade.id}>
            <h3 className="ct-title">Current trade</h3>

            <dl className="ct-rows">
              <div>
                <dt>Current trade</dt>
                <dd>
                  <b className={sell ? 'down' : 'up'}>{pickOf(trade)}</b>{' '}
                  <span className="ct-mkt">{market.name}</span>
                </dd>
              </div>
              <div>
                <dt>Entry price</dt>
                <dd className="tnum">{fmtPrice(trade.entryPrice, market.precision)}</dd>
              </div>
              <div>
                <dt>{binary && trade.tradeType !== 'DIGITAL' ? 'Price now · digit' : 'Price now'}</dt>
                <dd className="tnum">
                  {spot > 0 ? fmtPrice(spot, market.precision) : '—'}
                  {binary && spot > 0 && trade.tradeType !== 'DIGITAL' && (
                    <> · <b>{lastDigit(spot, market.precision)}</b></>
                  )}
                </dd>
              </div>
              <div>
                <dt>Invested</dt>
                <dd className="tnum">{usd(toUsd(trade.stake))}</dd>
              </div>
              <div>
                <dt>Auto close</dt>
                <dd className={'tnum ct-clock' + (expired ? ' done' : '')}>
                  {expired ? 'now' : seconds + 's'}
                </dd>
              </div>
              <div>
                <dt>Live P&amp;L</dt>
                <dd className={'tnum ' + (profit === null ? 'ct-pending' : up ? 'up' : 'down')}>
                  {profit === null
                    ? 'settling'
                    : (up ? '+' : '−') + usd(toUsd(Math.abs(profit)))}
                </dd>
              </div>
              <div>
                <dt>Est. return</dt>
                <dd className={'tnum ' + (profit === null ? 'ct-pending' : up ? 'up' : 'down')}>
                  {profit === null ? '—' : usd(toUsd(Math.max(trade.stake + profit, 0)))}
                </dd>
              </div>
            </dl>

            <div className={'ct-bar' + (expired ? ' settling' : up ? ' up' : ' down')}>
              <span className="ct-fill" style={{ width: (gone * 100).toFixed(2) + '%' }} />
              <span className="ct-bar-text">
                {expired ? 'SETTLING TRADE' : 'PROCESSING TRADE (' + seconds + 'S)'}
              </span>
            </div>
          </article>
        );
      })}
    </div>
  );
}
