import { useState } from 'react';
import { useApp } from './store/app';
import { TopBar } from './components/TopBar';
import { TabBar } from './components/TabBar';
import { AccountDrawer } from './components/AccountDrawer';
import { QuotesScreen } from './screens/QuotesScreen';
import { ChartScreen } from './screens/ChartScreen';
import { TradeScreen } from './screens/TradeScreen';
import { HistoryScreen } from './screens/HistoryScreen';
import { InstallPrompt } from './components/InstallPrompt';
import { AuthModal } from './components/AuthModal';
import { WalletModal } from './components/WalletModal';
import { FpesaAuto } from './components/FpesaAuto';
import { Toasts } from './components/Toasts';
import { SCREEN_TITLE, type Screen } from './lib/screens';

/**
 * The app shell.
 *
 * Four screens behind a tab bar rather than one page with everything stacked
 * on it. A phone cannot show a chart worth reading, a ticket, a position list
 * and a statement at once, and the previous layout tried — which is why the
 * chart was too short to analyse and the record lived in a dialog.
 *
 * Each screen owns its own scroll. The shell does not scroll at all, so the
 * top bar and the tab bar stay put, which is what makes it read as an app
 * rather than a long page.
 */
export function App(): JSX.Element {
  const { modal } = useApp();
  const [screen, setScreen] = useState<Screen>('charts');
  const [drawer, setDrawer] = useState(false);

  return (
    <div className="shell">
      <TopBar screen={screen} title={SCREEN_TITLE[screen]} onMenu={() => setDrawer(true)} />

      <main className="shell-body">
        {screen === 'quotes' && <QuotesScreen onGo={setScreen} />}
        {screen === 'charts' && <ChartScreen onGo={setScreen} />}
        {screen === 'trade' && <TradeScreen onGo={setScreen} />}
        {screen === 'history' && <HistoryScreen />}
      </main>

      <TabBar screen={screen} onGo={setScreen} />

      {drawer && <AccountDrawer onClose={() => setDrawer(false)} onGo={setScreen} />}

      <InstallPrompt />
      <Toasts />

      {(modal === 'login' || modal === 'register') && <AuthModal mode={modal} />}
      {(modal === 'deposit' || modal === 'withdraw') && <WalletModal kind={modal} />}
      {modal === 'auto' && <FpesaAuto />}
    </div>
  );
}
