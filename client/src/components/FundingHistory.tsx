import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { useApp } from '../store/app';
import { usd, clockTime, displayPhone } from '../lib/format';
import type { Transaction } from '../lib/types';
import { IconArrowDown, IconArrowUp, IconRefresh } from './Icons';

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
  const noun = inbound ? 'deposits' : 'withdrawals';

  if (!user) return <p className="muted pad">Log in to see your {noun}.</p>;

  return (
    <div className="statement">
      <div className="stmt-top">
        <div className="stmt-total">
          <span className="k">Total {inbound ? 'deposited' : 'withdrawn'}</span>
          <span className={'v tnum ' + (inbound ? 'up' : 'down')}>{usd(toUsd(settled))}</span>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => void load()} disabled={loading}>
          <IconRefresh size={14} />
          {loading ? 'Loading' : 'Refresh'}
        </button>
      </div>

      {error && <p className="form-error">{error}</p>}

      {!error && !loading && !mine.length && (
        <p className="muted pad">No {noun} yet.</p>
      )}

      {groups.map(([key, items]) => (
        <section className="stmt-day" key={key}>
          <header className="stmt-day-head">
            <span>{dayLabel(key)}</span>
            <span className="tnum">
              {usd(toUsd(items.filter((t) => t.status === 'SUCCESS').reduce((s, t) => s + t.amount, 0)))}
            </span>
          </header>

          {items.map((t) => {
            const s = STATUS[t.status];
            return (
              <article className="stmt-row" key={t.id}>
                <span className={'stmt-ico ' + (inbound ? 'in' : 'out')}>
                  {inbound ? <IconArrowDown size={15} /> : <IconArrowUp size={15} />}
                </span>

                <div className="stmt-main">
                  <div className="stmt-line">
                    <span className="stmt-what">{inbound ? 'Deposit' : 'Withdrawal'}</span>
                    <span className={'stmt-amt tnum ' + (inbound ? 'up' : 'down')}>
                      {inbound ? '+' : '−'}
                      {usd(toUsd(t.amount))}
                    </span>
                  </div>
                  <div className="stmt-line sub">
                    <span>
                      {clockTime(t.createdAt)} · {displayPhone(t.phone)}
                    </span>
                    <span className={'pill ' + s.tone}>{s.label}</span>
                  </div>
                  {/* The receipt is the only thing that ties this row to the
                      trader's own M-Pesa statement, so it is shown rather than
                      kept for support. */}
                  {t.mpesaReceipt && (
                    <div className="stmt-ref">M-Pesa {t.mpesaReceipt}</div>
                  )}
                  {t.status !== 'SUCCESS' && t.message && (
                    <div className="stmt-ref why">{t.message}</div>
                  )}
                </div>
              </article>
            );
          })}
        </section>
      ))}
    </div>
  );
}
