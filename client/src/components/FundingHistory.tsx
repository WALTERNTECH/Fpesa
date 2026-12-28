import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { useApp } from '../store/app';
import { ksh, usd, clockTime, displayPhone } from '../lib/format';
import type { Transaction } from '../lib/types';
import { IconRefresh } from './Icons';
import { Skeleton } from './Skeleton';

type Props = { kind: 'DEPOSIT' | 'WITHDRAWAL' };

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function dayKey(d: Date): string {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function dayLabel(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  if (!y || !m || !d) return key;
  const date = new Date(y, m - 1, d);
  const today = dayKey(new Date());
  if (key === today) return 'Today';
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === dayKey(yesterday)) return 'Yesterday';
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * What a status means to the person reading it, rather than what the column
 * is called. A trader looking at a withdrawal wants to know whether the money
 * is coming, not which enum the row holds.
 */
const STATUS: Record<Transaction['status'], { label: string; tone: string }> = {
  SUCCESS: { label: 'Completed', tone: 'ok' },
  PENDING: { label: 'Processing', tone: 'wait' },
  FAILED: { label: 'Failed', tone: 'bad' },
  CANCELLED: { label: 'Cancelled', tone: 'bad' },
  EXPIRED: { label: 'Timed out', tone: 'bad' },
};

/**
 * The money in and the money out.
 *
 * Kept apart from the trading record on purpose: a deposit is not a trade, and
 * mixing the two is what makes a statement impossible to reconcile. Each side
 * carries its own total, so the question "how much have I put in" has an
 * answer on the screen rather than in a sum the trader has to do themselves.
 */
export function FundingHistory({ kind }: Props): JSX.Element {
  const { user, toUsd } = useApp();
  const [rows, setRows] = useState<Transaction[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!user) {
      setRows(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<{ transactions: Transaction[] }>('/wallet/transactions');
      setRows(res.transactions);
    } catch {
      setError('Could not load your transactions.');
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    void load();
  }, [load]);

  const mine = useMemo(
    () => (rows ?? []).filter((t) => t.kind === kind),
    [rows, kind]
  );

  // Only completed money counts towards a total. A pending withdrawal has not
  // left yet and a failed one never will, so adding either would overstate
  // what actually moved.
  const settled = useMemo(
    () => mine.filter((t) => t.status === 'SUCCESS').reduce((sum, t) => sum + t.amount, 0),
    [mine]
  );

  const groups = useMemo(() => {
    const map = new Map<string, Transaction[]>();
    for (const t of mine) {
      const key = dayKey(new Date(t.createdAt));
      const bucket = map.get(key);
      if (bucket) bucket.push(t);
      else map.set(key, [t]);
    }
    return [...map.entries()].sort((a, z) => (a[0] < z[0] ? 1 : -1));
  }, [mine]);

  const inbound = kind === 'DEPOSIT';

  if (!user) return <div className="mt-empty"><p>Empty history</p></div>;

  return (
    <div className="mt-pane">
      <div className="mt-totals">
        <div>
          <span className="k">{inbound ? 'Deposited' : 'Withdrawn'}</span>
          <span className={'v tnum ' + (inbound ? 'up' : 'down')}>{usd(toUsd(settled))}</span>
        </div>
        <div>
          <span className="k">Completed</span>
          <span className="v tnum">{mine.filter((x) => x.status === 'SUCCESS').length}</span>
        </div>
        <div>
          <span className="k">Pending</span>
          <span className="v tnum">{mine.filter((x) => x.status === 'PENDING').length}</span>
        </div>
        <div>
          <button className="mt-refresh" onClick={() => void load()} disabled={loading} aria-label="Refresh">
            <IconRefresh size={14} />
          </button>
        </div>
      </div>

      {loading && !mine.length && <Skeleton rows={5} />}
      {error && <div className="mt-note error">{error}</div>}
      {!error && !loading && !mine.length && <div className="mt-empty"><p>Empty history</p></div>}

      {groups.map(([key, items]) => (
        <section className="mt-day" key={key}>
          <header className="mt-day-head">
            <span>{dayLabel(key)}</span>
            <span className="tnum">
              {usd(toUsd(items.filter((t) => t.status === 'SUCCESS').reduce((s, t) => s + t.amount, 0)))}
            </span>
          </header>

          {items.map((t) => {
            const s = STATUS[t.status];
            return (
              <article className="mt-row" key={t.id}>
                <div className="mt-r1">
                  <span className="mt-sym">{inbound ? 'Deposit' : 'Withdrawal'}</span>
                  <span className={'pill ' + s.tone}>{s.label}</span>
                  <span className={'mt-pnl tnum ' + (inbound ? 'up' : 'down')}>
                    {inbound ? '+' : '−'}
                    {usd(toUsd(t.amount))}
                  </span>
                </div>
                <div className="mt-r2">
                  <span className="tnum">{clockTime(t.createdAt)}</span>
                  <span className="tnum">{displayPhone(t.phone)}</span>
                  {/* The receipt is the only thing tying this row to the
                      trader's own M-Pesa statement. */}
                  <span className="tnum">{t.mpesaReceipt ?? t.reference}</span>
                </div>
                {(t.charge ?? 0) > 0 && (
                  <div className="mt-r2">
                    <span className="tnum">
                      {ksh(t.amount - (t.charge ?? 0), true)} to M-Pesa, after its {ksh(t.charge ?? 0, true)} charge
                    </span>
                  </div>
                )}
              </article>
            );
          })}
        </section>
      ))}
    </div>
  );
}
