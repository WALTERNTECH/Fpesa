import { useApp } from '../store/app';
import { usd } from '../lib/format';
import { useOpenPnl } from '../lib/openPnl';
import type { Screen } from '../lib/screens';

type Props = { screen: Screen; onGo: (s: Screen) => void };

function Quotes(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M7 10V3M7 3L4 6M7 3l3 3M17 14v7M17 21l3-3M17 21l-3-3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
function Charts(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M7 4v16M17 4v16" strokeLinecap="round" />
      <rect x="4" y="8" width="6" height="7" rx="1.5" />
      <rect x="14" y="6" width="6" height="9" rx="1.5" />
    </svg>
  );
}
function Trade(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M4 15l5-5 4 3 7-7" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="4" cy="15" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="9" cy="10" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="13" cy="13" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="20" cy="6" r="1.6" fill="currentColor" stroke="none" />
    </svg>
  );
}
function History(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M3 12a9 9 0 1 0 3-6.7" strokeLinecap="round" />
      <path d="M3 4v4h4M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * The bar along the bottom.
 *
 * Four destinations, with the account's own balance sitting under the middle
 * one. The balance belongs here rather than in the header: it is the number a
 * trader glances at constantly, and down here it is beside the thumb instead
 * of competing with the market name for the top of the screen.
 */
export function TabBar({ screen, onGo }: Props): JSX.Element {
  const { user, accountMode, toUsd } = useApp();
  const balance = user ? (accountMode === 'demo' ? user.demoBalance : user.realBalance) : 0;
  // While a position is open MT5 shows what it is doing to you, not what you
  // started with. With none open the balance is the useful number again.
  const { total, counted } = useOpenPnl();

  const item = (id: Screen, label: string, Icon: () => JSX.Element) => (
    <button
      key={id}
      className={'tab' + (screen === id ? ' on' : '')}
      aria-current={screen === id ? 'page' : undefined}
      onClick={() => onGo(id)}
    >
      <Icon />
      <span>{label}</span>
    </button>
  );

  return (
    <nav className="tabbar" aria-label="Sections">
      {item('quotes', 'Quotes', Quotes)}
      {item('charts', 'Charts', Charts)}

      <button
        className={'tab mid' + (screen === 'trade' ? ' on' : '')}
        aria-current={screen === 'trade' ? 'page' : undefined}
        onClick={() => onGo('trade')}
      >
        <Trade />
        <span
          className={
            'tab-bal tnum' + (counted > 0 ? (total >= 0 ? ' live up' : ' live down') : '')
          }
        >
          {!user
            ? 'Trade'
            : counted > 0
              ? (total >= 0 ? '' : '−') + usd(toUsd(Math.abs(total)))
              : usd(toUsd(balance))}
        </span>
      </button>

      {item('history', 'History', History)}
    </nav>
  );
}
