import { useApp } from '../store/app';
import { IconMenu, IconArrowDown } from './Icons';
import type { Screen } from '../lib/screens';

type Props = {
  screen: Screen;
  title: string;
  onMenu: () => void;
  /** Rendered to the right of the title — a screen's own controls. */
  tools?: JSX.Element;
};

/**
 * The bar across the top of every screen.
 *
 * The menu button is a control in its own right, on the left, with the screen
 * name beside it — not a chevron bolted onto the balance. Before this the two
 * were one widget, which meant a trader could not reach the account without
 * aiming at a number that changes four times a second.
 */
export function TopBar({ title, onMenu, tools }: Props): JSX.Element {
  const { user, openModal } = useApp();

  return (
    <header className="topbar">
      <button className="tb-menu" onClick={onMenu} aria-label="Menu" aria-haspopup="dialog">
        <IconMenu size={22} />
      </button>

      <h1 className="tb-title">{title}</h1>

      <div className="tb-tools">
        {tools}
        {user ? (
          <button className="tb-deposit" onClick={() => openModal('deposit')}>
            <IconArrowDown size={15} />
            Deposit
          </button>
        ) : (
          <>
            <button className="tb-ghost" onClick={() => openModal('login')}>Log in</button>
            <button className="tb-deposit" onClick={() => openModal('register')}>Register</button>
          </>
        )}
      </div>
    </header>
  );
}
