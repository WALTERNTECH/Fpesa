import { useApp } from '../store/app';
import { usd } from '../lib/format';
import { IconMenu, IconChevron, IconArrowDown, IconArrowUp } from './Icons';

type Props = {
  onMenu: () => void;
};

/**
 * The bar across the top of every screen.
 *
 * Signed in it is the wallet: deposit, withdraw, and the balance they act on.
 *
 * ## Why there is no menu button once you are signed in
 *
 * The bar briefly carried a hamburger, a briefcase and a bell. The briefcase
 * went to Trade and the bell to History, both of which are already tabs along
 * the bottom, and the bell had no notifications feature behind it at all. That
 * left two of four controls duplicating the tab bar while the two actions a
 * trader cannot reach from anywhere else — money in and money out — were
 * buried in the drawer.
 *
 * The hamburger went with them because the account chip opens the same drawer,
 * and says so with its chevron. Keeping both meant two buttons for one panel,
 * and the 40px it cost was exactly what a long balance needed: at 375px with
 * the menu button still there, "12,480.55 USD" pushed the bar twelve pixels
 * past the screen.
 *
 * Signed out is the exception and keeps it. There is no account chip to open
 * the drawer then, and Support and Install app live nowhere else — a guest
 * with no menu button could not reach either. The signed-out bar has the room.
 *
 * Deposit is solid and withdraw is outlined because they are not equals: one
 * is routine, the other occasional. Both keep real labels rather than bare
 * arrows, except below 360px, where the labels drop and the arrows carry them.
 *
 * ## Why the balance sits on the left
 *
 * It used to sit on the right with both buttons, behind a spacer that pushed
 * all three over — which left the whole left half of the bar empty and made
 * three deliberate controls look dropped in wherever they fell. The balance
 * is what the bar is about, so it anchors the left edge, and the two things
 * you do to it sit against the right. Each edge now holds something, and the
 * space between them is the only space in the bar.
 */
export function TopBar({ onMenu }: Props): JSX.Element {
  const { user, openModal, balance, toUsd } = useApp();

  return (
    <header className="topbar">
      {user ? (
        <>
          <button
            className="tb-acct"
            onClick={onMenu}
            aria-label="Account and menu"
            aria-haspopup="dialog"
          >
            <span className="tb-flag" aria-hidden="true">
              <i className="f-a" />
              <i className="f-b" />
            </span>
            <span className="tb-amt tnum">{usd(toUsd(balance))}</span>
            <IconChevron size={14} />
          </button>

          <span className="tb-gap" />

          <div className="tb-cash">
            <button className="tb-pay dep" onClick={() => openModal('deposit')}>
              <IconArrowDown size={13} />
              <span className="tb-lbl">Deposit</span>
            </button>
            <button className="tb-pay wdr" onClick={() => openModal('withdraw')}>
              <IconArrowUp size={13} />
              <span className="tb-lbl">Withdraw</span>
            </button>
          </div>
        </>
      ) : (
        <>
          <button className="tb-icon" onClick={onMenu} aria-label="Menu" aria-haspopup="dialog">
            <IconMenu size={22} />
          </button>
          <span className="tb-gap" />
          <button className="tb-ghost" onClick={() => openModal('login')}>Log in</button>
          <button className="tb-deposit" onClick={() => openModal('register')}>Register</button>
        </>
      )}
    </header>
  );
}
