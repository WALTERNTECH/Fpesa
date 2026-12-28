import { useEffect, useState } from 'react';
import { useApp, useTick } from '../store/app';
import { usd, price as fmtPrice } from '../lib/format';
import { isDigitTrade, lastDigit, unrealisedProfit } from '../lib/pnl';
import type { Trade } from '../lib/types';

/**
 * The current trade, as a card of named figures.
 *
 * ## Why no figure is shown once the countdown ends
 *
 * The running figure here is computed from the last tick this client received.
 * Settlement is computed on the server, from the price at the expiry tick —
 * a price this client may never see, because ticks are polled and a position
 * on a market other than the one on screen refreshes only every ten seconds.
 * A scaled position multiplies the gap between two prices by its multiplier,
 * so a stale tick is not a small error: it is how a position that closed at
 * +$30 could have been showing +$200 a moment earlier.
 *
 * Freezing the last running figure therefore asserted a result this client had
 * no way to know, and the server then contradicted it. Now the position says
 * it is settling, and closes on the figure the server actually settled it at,
 * which arrives a moment later.
 *
 * ## Why a binary shows no running figure either, past expiry
 *
 * A digit or digital ticket pays one amount or nothing, decided by a single
 * comparison at the expiry tick. The digit standing a fraction of a second
 * earlier says nothing about the one that settles it. Before expiry the figure
 * shown is the whole payout or the whole stake — one of the two amounts the
 * contract can actually pay, never a fraction of either.
 */
export function OpenPositions({ compact = false }: { compact?: boolean } = {}): JSX.Element | null {
  const { openTrades, justSettled, symbol, instruments, config, toUsd } = useApp();
  const { price } = useTick();
  const [now, setNow] = useState(() => Date.now());

  const settledIds = new Set(justSettled.map((t) => t.id));
  const running = openTrades.filter((t) => !settledIds.has(t.id));
  const cards = [...running, ...justSettled];

  useEffect(() => {
    if (cards.length === 0) return;
    const id = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(id);
  }, [cards.length]);

  if (cards.length === 0) return null;

  const marketOf = (s: string): { price: number; precision: number; name: string } => {
    const summary = instruments.find((i) => i.symbol === s);
    const fromConfig = config.instruments.find((i) => i.symbol === s);
    return {
      price: s === symbol ? price : (summary?.price ?? 0),
      precision: summary?.precision ?? fromConfig?.precision ?? 2,
      name: summary?.name ?? fromConfig?.name ?? s,
    };
  };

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
      {cards.map((trade) => {
        const market = marketOf(trade.symbol);
        const spot = market.price;

        // Settled: the server's own figures, not an estimate of them.
        const closed = settledIds.has(trade.id);
        const expires = Date.parse(trade.expiresAt);
        const expired = expires <= now;
        const seconds = Math.max(Math.ceil((expires - now) / 1000), 0);

        const binary = isDigitTrade(trade) || trade.tradeType === 'DIGITAL';

        // Open and running: the figure it would pay if it closed on this tick.
        // Open and past expiry: nothing — the server is deciding it.
        const profit = closed
          ? (trade.profit ?? 0)
          : expired
            ? null
            : unrealisedProfit(trade, spot, market.precision);

        const up = profit !== null && profit >= 0;
        const sell = trade.direction === 'SELL';

        const span = Math.max(trade.durationSec * 1000, 1);
        const gone = closed ? 1 : Math.min(Math.max(1 - (expires - now) / span, 0), 1);

        const shownPrice = closed ? (trade.exitPrice ?? 0) : spot;

        return (
          <article className={'ct-card' + (closed ? ' ct-closed' : '')} key={trade.id}>
            <h3 className="ct-title">{closed ? 'Trade closed' : 'Current trade'}</h3>

            <dl className="ct-rows">
              <div>
                <dt>{closed ? 'Trade' : 'Current trade'}</dt>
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
                <dt>
                  {closed ? 'Closed at' : 'Price now'}
                  {binary && trade.tradeType !== 'DIGITAL' ? ' · digit' : ''}
                </dt>
                <dd className="tnum">
                  {shownPrice > 0 ? fmtPrice(shownPrice, market.precision) : '—'}
                  {binary && shownPrice > 0 && trade.tradeType !== 'DIGITAL' && (
                    <> · <b>{lastDigit(shownPrice, market.precision)}</b></>
                  )}
                </dd>
              </div>
              <div>
                <dt>Invested</dt>
                <dd className="tnum">{usd(toUsd(trade.stake))}</dd>
              </div>
              {!closed && (
                <div>
                  <dt>Auto close</dt>
                  <dd className={'tnum ct-clock' + (expired ? ' done' : '')}>
                    {expired ? 'now' : seconds + 's'}
                  </dd>
                </div>
              )}
              <div>
                <dt>{closed ? 'Closed P&L' : 'Live P&L'}</dt>
                <dd className={'tnum ' + (profit === null ? 'ct-pending' : up ? 'up' : 'down')}>
                  {profit === null
                    ? 'settling'
                    : (up ? '+' : '−') + usd(toUsd(Math.abs(profit)))}
                </dd>
              </div>
              <div>
                <dt>{closed ? 'Returned' : 'Est. return'}</dt>
                <dd className={'tnum ' + (profit === null ? 'ct-pending' : up ? 'up' : 'down')}>
                  {profit === null ? '—' : usd(toUsd(Math.max(trade.stake + profit, 0)))}
                </dd>
              </div>
            </dl>

            <div
              className={
                'ct-bar' +
                (closed ? (up ? ' up' : ' down') : expired ? ' settling' : up ? ' up' : ' down')
              }
            >
              <span className="ct-fill" style={{ width: (gone * 100).toFixed(2) + '%' }} />
              <span className="ct-bar-text">
                {closed
                  ? 'CLOSED ' + (up ? '+' : '−') + usd(toUsd(Math.abs(profit ?? 0)))
                  : expired
                    ? 'SETTLING TRADE'
                    : 'PROCESSING TRADE (' + seconds + 'S)'}
              </span>
            </div>
          </article>
        );
      })}
    </div>
  );
}
