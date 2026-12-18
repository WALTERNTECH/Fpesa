import { useEffect, useMemo } from 'react';
import { useApp } from '../store/app';
import { useInstall } from '../lib/pwa';
import { unrealisedProfit } from '../lib/pnl';
import { usd, displayPhone, initials } from '../lib/format';
import {
  BrandMark,
  IconArrowDown,
  IconArrowUp,
  IconChart,
  IconDownload,
  IconLogout,
  IconRefresh,
  IconClose,
} from './Icons';

type Props = { onClose: () => void };

/**
 * The account panel behind the menu button.
 *
 * Built to answer, without tapping anything, the questions a platform is
 * expected to answer on one screen: whose account this is, what the money is
 * doing right now, and where the record lives. Before this the balance was a
 * single number in the header and the statement had no way in at all.
 *
 * The figures follow the way the ledger actually works rather than copying a
 * margin platform's labels. A stake is taken out of the balance the moment a
 * position opens — so free cash and equity are genuinely different numbers
 * here, and showing only one of them would misstate the account whenever a
 * trade is running.
 */
export function AccountDrawer({ onClose }: Props): JSX.Element {
  const {
    user, accountMode, setAccountMode, openModal, logout, resetDemo,
    openTrades, price, symbol, instruments, config, toUsd,
  } = useApp();
  const { available: canInstall, canPrompt, install } = useInstall();

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  const balance = user ? (accountMode === 'demo' ? user.demoBalance : user.realBalance) : 0;

  // Positions are marked against their own market, not the one on screen —
  // the same rule the positions list follows, for the same reason.
  const { staked, floating } = useMemo(() => {
    let staked = 0;
    let floating = 0;
    for (const t of openTrades) {
      if (t.accountMode !== accountMode) continue;
      const summary = instruments.find((i) => i.symbol === t.symbol);
      const fromConfig = config.instruments.find((i) => i.symbol === t.symbol);
      const spot = t.symbol === symbol ? price : (summary?.price ?? 0);
      const precision = summary?.precision ?? fromConfig?.precision ?? 2;
      staked += t.stake;
      floating += spot ? unrealisedProfit(t, spot, precision) : 0;
    }
    return { staked, floating };
  }, [openTrades, accountMode, instruments, config.instruments, symbol, price]);

  // Balance is what is free; the stake is already out of it. Equity puts the
  // running positions back on top, so it is what the account is worth if every
  // open trade settled at this instant.
  const equity = balance + staked + floating;

  const go = (fn: () => void) => () => {
    onClose();
    fn();
  };

  return (
    <div className="drawer-wrap" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Account">
        <header className="drawer-head">
          <span className="drawer-brand">
            <BrandMark size={20} />
            <span className="brand-word"><em>F</em>pesa</span>
          </span>
          <button className="modal-close" onClick={onClose} aria-label="Close">
            <IconClose size={18} />
          </button>
        </header>

        {user ? (
          <>
            <div className="drawer-id">
              <span className="avatar self lg">{initials(user.username)}</span>
              <div>
                <div className="n">{user.username}</div>
                <div className="p">{displayPhone(user.phone)}</div>
              </div>
              <span className={'mode-tag ' + accountMode}>
                {accountMode === 'demo' ? 'Demo' : 'Live'}
              </span>
            </div>

            <div className="drawer-equity">
              <span className="k">Equity</span>
              <span className="v tnum">{usd(toUsd(equity))}</span>
            </div>

            <dl className="drawer-figs">
              <div>
                <dt>Balance</dt>
                <dd className="tnum">{usd(toUsd(balance))}</dd>
              </div>
              <div>
                <dt>In trades</dt>
                <dd className="tnum">{usd(toUsd(staked))}</dd>
              </div>
              <div>
                <dt>Open P&amp;L</dt>
                <dd className={'tnum ' + (floating >= 0 ? 'up' : 'down')}>
                  {floating >= 0 ? '+' : '−'}
                  {usd(toUsd(Math.abs(floating)))}
                </dd>
              </div>
              <div>
                <dt>Positions</dt>
                <dd className="tnum">{openTrades.filter((t) => t.accountMode === accountMode).length}</dd>
              </div>
            </dl>

            <nav className="drawer-nav">
              <button onClick={go(() => openModal('deposit'))}>
                <IconArrowDown size={16} />
                Deposit
              </button>
              <button onClick={go(() => openModal('withdraw'))}>
                <IconArrowUp size={16} />
                Withdraw
              </button>
              <button onClick={go(() => openModal('history'))}>
                <IconChart size={16} />
                History
              </button>

              <div className="menu-sep" />

              <button onClick={go(() => setAccountMode(accountMode === 'demo' ? 'real' : 'demo'))}>
                <IconRefresh size={16} />
                Switch to {accountMode === 'demo' ? 'live' : 'demo'}
              </button>
              {accountMode === 'demo' && (
                <button onClick={go(() => void resetDemo())}>
                  <IconRefresh size={16} />
                  Reset demo balance
                </button>
              )}
              {canInstall && (
                <button
                  className="accent"
                  onClick={go(() => {
                    if (canPrompt) void install();
                    else document.querySelector('.install-sheet')?.scrollIntoView({ block: 'center' });
                  })}
                >
                  <IconDownload size={16} />
                  Install app
                </button>
              )}

              <div className="menu-sep" />

              <button className="danger" onClick={go(() => void logout())}>
                <IconLogout size={16} />
                Log out
              </button>
            </nav>
          </>
        ) : (
          <div className="drawer-guest">
            <p className="muted">Log in to see your balance and your statement.</p>
            <button className="btn btn-primary" onClick={go(() => openModal('login'))}>Log in</button>
            <button className="btn btn-ghost" onClick={go(() => openModal('register'))}>Create account</button>
          </div>
        )}

        {/* There is no broker behind this account, so the panel names the
            platform rather than borrowing a counterparty's credibility — and
            it does not invent a legal entity the rest of the app never
            claims. The line under the figures is the app's own warning. */}
        <footer className="drawer-foot">
          <span>Fpesa · Synthetic indices</span>
          <span className="muted">You can lose the full amount you stake on a trade.</span>
        </footer>
      </aside>
    </div>
  );
}
