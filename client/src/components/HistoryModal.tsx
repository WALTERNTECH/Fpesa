import { useState } from 'react';
import { useApp } from '../store/app';
import { Modal } from './Modal';
import { TradeHistory } from './TradeHistory';
import { FundingHistory } from './FundingHistory';

type Tab = 'trades' | 'deposits' | 'withdrawals';

const TABS: { id: Tab; label: string }[] = [
  { id: 'trades', label: 'Trades' },
  { id: 'deposits', label: 'Deposits' },
  { id: 'withdrawals', label: 'Withdrawals' },
];

/**
 * The account statement.
 *
 * Three records that answer different questions and should never have been one
 * list: what the trading did, what was paid in, and what was taken out. The
 * trading record was the only one the app showed, which left a trader with no
 * way to check a deposit had landed or a withdrawal had been sent — the two
 * things people check first when real money is involved.
 */
export function HistoryModal(): JSX.Element {
  const { closeModal } = useApp();
  const [tab, setTab] = useState<Tab>('trades');

  return (
    <Modal title="History" onClose={closeModal}>
      <div className="stmt-tabs" role="tablist" aria-label="Statement">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={'stmt-tab' + (tab === t.id ? ' on' : '')}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'trades' && <TradeHistory />}
      {tab === 'deposits' && <FundingHistory kind="DEPOSIT" />}
      {tab === 'withdrawals' && <FundingHistory kind="WITHDRAWAL" />}
    </Modal>
  );
}
