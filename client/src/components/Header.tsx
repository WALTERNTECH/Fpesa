import { useState } from 'react';
import { useApp } from '../store/app';
import { usd, price as fmtPrice, initials } from '../lib/format';
import { AccountDrawer } from './AccountDrawer';
import { BrandMark, IconArrowDown, IconArrowUp, IconMenu } from './Icons';

export function Brand(): JSX.Element {
  return (
    <a className="brand" href="/" aria-label="Fpesa">
      <span className="brand-mark">
        <BrandMark size={18} />
      </span>
      <span className="brand-word">
        <em>F</em>pesa
      </span>
    </a>
  );
}

export function Header(): JSX.Element {
  const { user, quote, price, tickDir, accountMode, openModal, config, toUsd } = useApp();
  const [drawerOpen, setDrawerOpen] = useState(false);


  const change = quote ? price - quote.dayOpen : 0;
  const changePct = quote && quote.dayOpen ? (change / quote.dayOpen) * 100 : 0;
  const up = change >= 0;
  const balance = user ? (accountMode === 'demo' ? user.demoBalance : user.realBalance) : 0;


  return (
    <header className="header">
      <div className="header-inner">
        <Brand />

        {quote && (
          <div className="header-quote" title={config.symbolName}>
            <span className="sym">{config.symbol}</span>
            <span className={'px tnum' + (tickDir ? ' tick-' + tickDir : '')}>
              {fmtPrice(price)}
            </span>
            <span className={'chg tnum ' + (up ? 'up' : 'down')}>
              {up ? '+' : '−'}
              {Math.abs(changePct).toFixed(2)}%
            </span>
          </div>
        )}

        <div className="header-actions">
          {!user ? (
            <>
              <button className="btn btn-ghost btn-sm" onClick={() => openModal('login')}>
                Log in
              </button>
              <button className="btn btn-primary btn-sm" onClick={() => openModal('register')}>
                Register
              </button>
            </>
          ) : (
            <>
              <button
                className="acct-btn"
                onClick={() => setDrawerOpen(true)}
                aria-haspopup="dialog"
                aria-label="Account menu"
              >
                <span className="avatar self">{initials(user.username)}</span>
                <span className="acct-meta">
                  <span className="bal tnum">{usd(toUsd(balance))}</span>
                  <span className="who">{accountMode === 'demo' ? 'Demo' : 'Live'}</span>
                </span>
                <IconMenu size={18} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Funding is the one action that should never be behind a menu: a trader
          who cannot fund the account cannot do anything else either. Its own
          row, so both labels fit at any width. */}
      {user && (
        <div className="header-money">
          <button className="money-btn deposit" onClick={() => openModal('deposit')}>
            <IconArrowDown size={16} />
            Deposit
          </button>
          <button className="money-btn withdraw" onClick={() => openModal('withdraw')}>
            <IconArrowUp size={16} />
            Withdraw
          </button>
        </div>
      )}
      {drawerOpen && <AccountDrawer onClose={() => setDrawerOpen(false)} />}
    </header>
  );
}
