import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { useApp } from '../store/app';
import { usd } from '../lib/format';
import { Skeleton } from './Skeleton';
import type { HistoryResponse, Trade } from '../lib/types';

type Period = 'day' | 'month' | 'all';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Local YYYY-MM-DD. Deliberately not toISOString, which shifts to UTC. */
function dayKey(d: Date): string {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function monthKey(d: Date): string {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1);
}

/**
 * The window the server is asked for.
 *
 * Both ends are local wall-clock times converted to instants, so "3 September"
 * means the trader's 3 September rather than a UTC day that starts at 3am for
 * them.
 */
function windowFor(period: Period, day: string, month: string): { from?: string; to?: string } {
  if (period === 'day') {
    const [y, m, d] = day.split('-').map(Number);
    if (!y || !m || !d) return {};
    return {
      from: new Date(y, m - 1, d, 0, 0, 0, 0).toISOString(),
      to: new Date(y, m - 1, d, 23, 59, 59, 999).toISOString(),
    };
  }
  if (period === 'month') {
    const [y, m] = month.split('-').map(Number);
    if (!y || !m) return {};
    return {
      from: new Date(y, m - 1, 1, 0, 0, 0, 0).toISOString(),
      to: new Date(y, m, 0, 23, 59, 59, 999).toISOString(),
    };
  }
  return {};
}

function dayLabel(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y!, m! - 1, d!);
  const today = dayKey(new Date());
  const yesterday = dayKey(new Date(Date.now() - 86_400_000));
  if (key === today) return 'Today';
  if (key === yesterday) return 'Yesterday';
  return date.toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short' });
}

function clockOf(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

/**
 * Every figure stored here is shillings; the statement reads in dollars, so the
 * converter has to come from the component rather than being baked in.
 */
function signedUsd(kes: number, toUsd: (n: number) => number): string {
  return (kes >= 0 ? '+' : '−') + usd(toUsd(Math.abs(kes)));
}

/**
 * The trader's own record.
 *
 * Everything here is theirs and only theirs — this is a statement, not a
 * leaderboard. It answers the two questions a record has to answer: what
 * happened on each trade, and where the account stands against what has been
 * paid into it.
 */
export function TradeHistory(): JSX.Element {
  const { user, accountMode, openModal, instruments, toUsd } = useApp();

  const signed = (kes: number): string => signedUsd(kes, toUsd);
  const money = (kes: number): string => usd(toUsd(kes));

  const now = new Date();
  const [period, setPeriod] = useState<Period>('month');
  const [day, setDay] = useState(dayKey(now));
  const [month, setMonth] = useState(monthKey(now));
  const [symbol, setSymbol] = useState('');
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!user) {
      setData(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const { from, to } = windowFor(period, day, month);
      const params = new URLSearchParams({ mode: accountMode });
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      if (symbol) params.set('symbol', symbol);
      setData(await api.get<HistoryResponse>('/trades/history?' + params.toString()));
    } catch {
      setError('Could not load your history.');
    } finally {
      setLoading(false);
    }
  }, [user, accountMode, period, day, month, symbol]);

  useEffect(() => {
    void load();
  }, [load]);

  // Group by the day a position *closed*: that is the day its money moved.
  const groups = useMemo(() => {
    const map = new Map<string, Trade[]>();
    for (const t of data?.trades ?? []) {
      const key = dayKey(new Date(t.settledAt ?? t.openedAt));
      const bucket = map.get(key);
      if (bucket) bucket.push(t);
      else map.set(key, [t]);
    }
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
  }, [data]);

  if (!user) {
    return (
      <div className="mt-empty">
        <p>Empty history</p>
        <button className="btn btn-primary" onClick={() => openModal('login')}>Log in</button>
      </div>
    );
  }

  const w = data?.window;
  const life = data?.lifetime;

  return (
    <div className="mt-pane">
      {/* Filters above the record, the way a terminal puts them: the period
          you are looking at is part of reading the numbers. */}
      <div className="mt-filters">
        <div className="mt-seg" role="group" aria-label="Period">
          <button aria-pressed={period === 'day'} onClick={() => setPeriod('day')}>Day</button>
          <button aria-pressed={period === 'month'} onClick={() => setPeriod('month')}>Month</button>
          <button aria-pressed={period === 'all'} onClick={() => setPeriod('all')}>All</button>
        </div>

        {period === 'day' && (
          <input
            type="date"
            className="mt-input"
            value={day}
            max={dayKey(new Date())}
            onChange={(e) => setDay(e.target.value)}
            aria-label="Day"
          />
        )}
        {period === 'month' && (
          <input
            type="month"
            className="mt-input"
            value={month}
            max={monthKey(new Date())}
            onChange={(e) => setMonth(e.target.value)}
            aria-label="Month"
          />
        )}

        <select
          className="mt-input"
          value={symbol}
          onChange={(e) => setSymbol(e.target.value)}
          aria-label="Market"
        >
          <option value="">All symbols</option>
          {instruments.map((i) => (
            <option key={i.symbol} value={i.symbol}>{i.symbol}</option>
          ))}
        </select>
      </div>

      <div className="mt-totals">
        <div>
          <span className="k">Profit</span>
          <span className={'v tnum ' + ((w?.netProfit ?? 0) >= 0 ? 'up' : 'down')}>
            {w ? signed(w.netProfit) : '—'}
          </span>
        </div>
        <div>
          <span className="k">Trades</span>
          <span className="v tnum">{w?.trades ?? 0}</span>
        </div>
        <div>
          <span className="k">Won</span>
          <span className="v tnum">{w ? w.wins + '/' + w.losses : '—'}</span>
        </div>
        <div>
          <span className="k">Volume</span>
          <span className="v tnum">{w ? money(w.volume) : '—'}</span>
        </div>
      </div>

      {loading && <Skeleton rows={6} />}
      {error && <div className="mt-note error">{error}</div>}
      {!loading && !error && groups.length === 0 && (
        <div className="mt-empty"><p>Empty history</p></div>
      )}

      {groups.map(([key, rows]) => {
        const dayNet = rows.reduce((sum, r) => sum + (r.profit ?? 0), 0);
        return (
          <section className="mt-day" key={key}>
            <header className="mt-day-head">
              <span>{dayLabel(key)}</span>
              <span className={'tnum ' + (dayNet >= 0 ? 'up' : 'down')}>{signed(dayNet)}</span>
            </header>

            {rows.map((r) => {
              const profit = r.profit ?? 0;
              const won = r.status === 'WON';
              const lost = r.status === 'LOST';
              const what =
                r.tradeType === 'DIGITS_OVER'
                  ? 'over ' + (r.barrierPrice ?? '')
                  : r.tradeType === 'DIGITS_UNDER'
                    ? 'under ' + (r.barrierPrice ?? '')
                    : r.direction.toLowerCase();
              return (
                <article className="mt-row" key={r.id}>
                  <div className="mt-r1">
                    <span className="mt-sym">{r.symbol}</span>
                    <span className={'mt-side ' + (r.direction === 'BUY' ? 'buy' : 'sell')}>{what}</span>
                    <span className="mt-stake tnum">{money(r.stake)}</span>
                    <span className={'mt-pnl tnum ' + (won ? 'up' : lost ? 'down' : 'flat')}>
                      {signed(profit)}
                    </span>
                  </div>
                  <div className="mt-r2">
                    <span className="tnum">{clockOf(r.settledAt)}</span>
                    <span className="tnum">{r.entryPrice} → {r.exitPrice ?? '—'}</span>
                    <span className="tnum">{r.durationSec}s</span>
                  </div>
                </article>
              );
            })}
          </section>
        );
      })}

      {accountMode === 'real' && life && (
        <div className="mt-life">
          <div className="mt-life-head">Lifetime</div>
          <div className="mt-life-grid">
            <div><span className="k">Deposited</span><span className="v tnum">{money(life.deposits)}</span></div>
            <div><span className="k">Withdrawn</span><span className="v tnum">{money(life.withdrawals)}</span></div>
            <div><span className="k">Balance</span><span className="v tnum">{money(life.balance)}</span></div>
            <div><span className="k">Trades</span><span className="v tnum">{life.trades}</span></div>
          </div>
          <div className="mt-life-net">
            <span className="k">Against everything paid in</span>
            <span className={'v tnum ' + (life.netVsDeposits >= 0 ? 'up' : 'down')}>
              {signed(life.netVsDeposits)}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
