import { useApp } from '../store/app';
import { useOpenPnl } from '../lib/openPnl';
import { usd } from '../lib/format';
import { IconMenu, IconBriefcase, IconBell, IconChevron } from './Icons';
import type { Screen } from '../lib/screens';

type Props = {
  onMenu: () => void;
  onGo: (screen: Screen) => void;
};

/**
 * The bar across the top of every screen.
 *
 * Two controls on the left, two on the right, and nothing in the middle. The
 * screen's name is not up here: the tab bar already says which screen you are
 * on, and spending the widest part of the bar repeating it pushed the balance
 * into a corner.
 *
 * The count on the briefcase is open positions, which is what a briefcase
 * means — it is the one number up here that is worth a badge, and it is read
 * from the positions themselves rather than kept as a tally that can drift.
 */
export function TopBar({ onMenu, onGo }: Props): JSX.Element {
  const { user, openModal, balance, toUsd } = useApp();
  const { open } = useOpenPnl();

  return (
    <header className="topbar">
      <button className="tb-icon" onClick={onMenu} aria-label="Menu" aria-haspopup="dialog">
        <IconMenu size={22} />
      </button>

      <button
        className="tb-icon"
        onClick={() => onGo('trade')}
        aria-label={open > 0 ? open + ' open positions' : 'Positions'}
      >
        <IconBriefcase size={20} />
        {open > 0 && <span className="tb-badge tnum">{open}</span>}
      </button>

      <span className="tb-gap" />

      {user ? (
        <>
          <button className="tb-icon" onClick={() => onGo('history')} aria-label="History">
            <IconBell size={20} />
          </button>
          <button className="tb-acct" onClick={onMenu} aria-label="Account">
            <span className="tb-flag" aria-hidden="true">
              <i className="f-a" />
              <i className="f-b" />
            </span>
            <span className="tb-amt tnum">{usd(toUsd(balance))}</span>
            <IconChevron size={14} />
          </button>
        </>
      ) : (
        <>
          <button className="tb-ghost" onClick={() => openModal('login')}>Log in</button>
          <button className="tb-deposit" onClick={() => openModal('register')}>Register</button>
        </>
      )}
    </header>
  );
}
