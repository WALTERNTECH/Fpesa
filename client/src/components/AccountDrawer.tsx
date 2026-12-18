import { useEffect } from 'react';
import { useApp } from '../store/app';
import { useInstall } from '../lib/pwa';
import { displayPhone, initials } from '../lib/format';
import {
  IconArrowDown,
  IconArrowUp,
  IconChart,
  IconDownload,
  IconLogout,
  IconRefresh,
  IconBolt,
  IconTelegram,
} from './Icons';
import type { Screen } from '../lib/screens';

type Props = { onClose: () => void; onGo: (s: Screen) => void };

/**
 * The menu behind the three lines.
 *
 * It opens on the account rather than on a list of links: who this is, which
 * account it is, and the way to switch — because on a platform with a demo
 * and a live account side by side, which one you are on is the single most
 * expensive thing to be wrong about.
 *
 * The figures are not repeated here. They have a screen of their own now, and
 * a balance in two places is a balance that will eventually disagree with
 * itself.
 */
export function AccountDrawer({ onClose, onGo }: Props): JSX.Element {
  const {
    user, accountMode, setAccountMode, openModal, logout, resetDemo, scanBusy,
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

  const go = (fn: () => void) => () => {
    onClose();
    fn();
  };

  const isDemo = accountMode === 'demo';

  return (
    <div className="drawer-wrap" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Menu">
        {user ? (
          <header className="dw-account">
            <span className="avatar self lg">{initials(user.username)}</span>
            <div className="dw-who">
              <div className="n">{user.username}</div>
              <div className="p">{displayPhone(user.phone)} · Fpesa {isDemo ? 'Demo' : 'Live'}</div>
            </div>
            {isDemo && <span className="dw-flag">Demo</span>}
          </header>
        ) : (
          <header className="dw-account guest">
            <div className="dw-who">
              <div className="n">Not signed in</div>
              <div className="p">Fpesa · Synthetic indices</div>
            </div>
          </header>
        )}

        {user && (
          <button className="dw-switch" onClick={go(() => setAccountMode(isDemo ? 'real' : 'demo'))}>
            <IconRefresh size={15} />
            Switch to {isDemo ? 'live' : 'demo'} account
          </button>
        )}

        <nav className="dw-nav">
          <button onClick={go(() => onGo('charts'))}>
            <IconChart size={18} />
            Trade
          </button>
          <button onClick={go(() => onGo('quotes'))}>
            <IconRefresh size={18} />
            Markets
          </button>
          <button onClick={go(() => onGo('history'))}>
            <IconChart size={18} />
            History
          </button>
          <button onClick={go(() => openModal('auto'))}>
            <IconBolt size={18} />
            {scanBusy ? 'Scanning…' : 'Fpesa Auto'}
          </button>

          {user && (
            <>
              <div className="dw-sep" />
              <button onClick={go(() => openModal('deposit'))}>
                <IconArrowDown size={18} />
                Deposit
              </button>
              <button onClick={go(() => openModal('withdraw'))}>
                <IconArrowUp size={18} />
                Withdraw
              </button>
              {isDemo && (
                <button onClick={go(() => void resetDemo())}>
                  <IconRefresh size={18} />
                  Reset demo balance
                </button>
              )}
            </>
          )}

          <div className="dw-sep" />
          <a href="https://t.me/KRYPTONinv" target="_blank" rel="noreferrer">
            <IconTelegram size={18} />
            Support
          </a>
          {canInstall && (
            <button
              className="accent"
              onClick={go(() => {
                if (canPrompt) void install();
                else document.querySelector('.install-sheet')?.scrollIntoView({ block: 'center' });
              })}
            >
              <IconDownload size={18} />
              Install app
            </button>
          )}

          {user ? (
            <>
              <div className="dw-sep" />
              <button className="danger" onClick={go(() => void logout())}>
                <IconLogout size={18} />
                Log out
              </button>
            </>
          ) : (
            <>
              <div className="dw-sep" />
              <button onClick={go(() => openModal('login'))}>Log in</button>
              <button className="accent" onClick={go(() => openModal('register'))}>Create account</button>
            </>
          )}
        </nav>

        <footer className="dw-foot">
          <span>Fpesa · Synthetic indices</span>
          <span className="muted">You can lose the full amount you stake on a trade.</span>
        </footer>
      </aside>
    </div>
  );
}
