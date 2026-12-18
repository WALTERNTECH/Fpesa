import { useState } from 'react';
import { TradeHistory } from '../components/TradeHistory';
import { FundingHistory } from '../components/FundingHistory';

type Tab = 'trades' | 'deposits' | 'withdrawals';

const TABS: { id: Tab; label: string }[] = [
  { id: 'trades', label: 'Positions' },
  { id: 'deposits', label: 'Deposits' },
  { id: 'withdrawals', label: 'Withdrawals' },
];

/**
 * The record.
 *
 * Three tabs rather than one list, because they answer different questions and
 * a statement that mixes them cannot be reconciled: what the trading did, what
 * was paid in, what was taken out. The trading record keeps its own period
 * picker — day, month, or everything — since that is the filter a statement is
 * actually read through.
 */
export function HistoryScreen(): JSX.Element {
  const [tab, setTab] = useState<Tab>('trades');

  return (
    <div className="screen history-screen">
      <div className="mt-tabs" role="tablist" aria-label="Record">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={'mt-tab' + (tab === t.id ? ' on' : '')}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="mt-body">
        {tab === 'trades' && <TradeHistory />}
        {tab === 'deposits' && <FundingHistory kind="DEPOSIT" />}
        {tab === 'withdrawals' && <FundingHistory kind="WITHDRAWAL" />}
      </div>
    </div>
  );
}
