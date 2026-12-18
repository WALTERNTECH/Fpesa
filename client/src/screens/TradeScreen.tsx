import { useMemo } from 'react';
import { useApp, useTick } from '../store/app';
import { unrealisedProfit } from '../lib/pnl';
import { usd } from '../lib/format';
import { OpenPositions } from '../components/OpenPositions';
import type { Screen } from '../lib/screens';

type Props = { onGo: (s: Screen) => void };

/**
 * The account, and what it is doing right now.
 *
 * The three figures at the top are the ones a trading platform is expected to
 * lead with, computed the way this ledger actually works rather than copied
 * from a margin product. A stake leaves the balance the moment a position
 * opens, so here:
 *
 *   balance   what is free to stake
 *   equity    balance plus every open position marked to the current price
 *   in trades what is currently committed
 *
 * On a margin platform equity is balance plus floating P&L. Here the stake has
 * already gone, so equity has to add it back as well — otherwise an account
 * with everything in the market would read as empty.
 */
export function TradeScreen({ onGo }: Props): JSX.Element {
  const {
    user, accountMode, openTrades, symbol, instruments, config, toUsd, openModal,
  } = useApp();
  const { price } = useTick();

  const balance = user ? (accountMode === 'demo' ? user.demoBalance : user.realBalance) : 0;

  const { staked, floating, count } = useMemo(() => {
    let staked = 0;
    let floating = 0;
    let count = 0;
    for (const t of openTrades) {
      if (t.accountMode !== accountMode) continue;
      // Marked against its own market, not the one on screen.
      const summary = instruments.find((i) => i.symbol === t.symbol);
      const fromConfig = config.instruments.find((i) => i.symbol === t.symbol);
      const spot = t.symbol === symbol ? price : (summary?.price ?? 0);
      const precision = summary?.precision ?? fromConfig?.precision ?? 2;
      staked += t.stake;
      floating += spot ? unrealisedProfit(t, spot, precision) : 0;
      count += 1;
    }
    return { staked, floating, count };
  }, [openTrades, accountMode, instruments, config.instruments, symbol, price]);

  const equity = balance + staked + floating;

  if (!user) {
    return (
      <div className="screen trade-screen">
        <div className="mt-empty">
          <p>No account</p>
          <button className="btn btn-primary" onClick={() => openModal('login')}>Log in</button>
        </div>
      </div>
    );
  }

  return (
    <div className="screen trade-screen">
      <dl className="ledger">
        <div>
          <dt>Balance</dt>
          <dd className="tnum">{usd(toUsd(balance))}</dd>
        </div>
        <div>
          <dt>Equity</dt>
          <dd className="tnum">{usd(toUsd(equity))}</dd>
        </div>
        <div>
          <dt>In trades</dt>
          <dd className="tnum">{usd(toUsd(staked))}</dd>
        </div>
        {count > 0 && (
          <div>
            <dt>Open P&amp;L</dt>
            <dd className={'tnum ' + (floating >= 0 ? 'up' : 'down')}>
              {floating >= 0 ? '+' : '−'}
              {usd(toUsd(Math.abs(floating)))}
            </dd>
          </div>
        )}
      </dl>

      {count > 0 ? (
        <OpenPositions />
      ) : (
        <div className="mt-empty">
          <p>No open positions</p>
          <button className="btn btn-primary" onClick={() => onGo('charts')}>New trade</button>
        </div>
      )}
    </div>
  );
}
