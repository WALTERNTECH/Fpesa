import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

/* ---------------------------------------------------------------- types */
type Overview = {
  users: {
    total: number; funded: number; activeToday: number;
    liability: number; turnoverOutstanding: number;
  };
  cash: { deposits: number; withdrawals: number; pending: number; netCash: number };
  real: {
    trades: number; volume: number; netToTraders: number; houseMargin: number;
    marginPct: number; won: number; lost: number; stoppedOut: number;
    winRate: number; disbursedPct: number;
  };
  demo: { trades: number; volume: number };
  recentTrades: Array<{
    settled_at: string; direction: string; stake: number; profit: number;
    status: string; close_reason: string | null; duration_sec: number; multiplier: number;
  }>;
  desk: {
    open: boolean; ratio: number; cap: number; reopenAt: number;
    armed: boolean; minBase: number;
  };
  float: {
    cash: number; operatorFloat: number; owed: number;
    atRisk: number; headroom: number; maxLiveStake: number;
    positionShare: number;
  };
  instrument: {
    symbol: string; name: string; mode: string; price: number; changePct: number;
    provablyFair: boolean; epoch: number | null; commitment: string | null;
    params: { tickMs: number; epochMs: number; sigma: number; drift: number } | null;
  };
  settings: {
    houseEdge: number; turnoverMultiple: number; dailyPayoutCap: number;
    maxProfitMultiple: number; minStake: number; maxStake: number;
  };
  distribution: Array<{
    duration: number; multiplier: number; oneSigmaPct: number; oneSigmaPrice: number;
    oneSigmaStakePct: number; stopOutMovePct: number; stopOutOdds: number;
  }> | null;
  upstream?: { ok: boolean; url: string };
};

type RigView = {
  on: boolean;
  envArmed: boolean;
  rtp: number;
  demoWinRate: number;
  testAccounts: number;
  reason: string | null;
  updatedAt: string | null;
  history: Array<{
    id: string; from: boolean | null; to: boolean;
    reason: string; admin: string; createdAt: string;
  }>;
};

type EdgeView = {
  edge: number;
  managed: boolean;
  deployDefault: number;
  min: number;
  max: number;
  reason: string | null;
  updatedAt: string | null;
  history: Array<{
    id: number;
    from: number | null;
    to: number;
    reason: string;
    admin: string;
    createdAt: string;
  }>;
};

type Cell = {
  multiplier: number;
  stopOutOdds: number | null;
  expectedMovePct: number | null;
  barrierPct: number;
  barrierSigma: number | null;
};

type Conditions = {
  ts: number;
  durations: number[];
  markets: Array<{
    symbol: string; name: string; volatility: number;
    designSigma: number; realisedSigma: number | null; relative: number | null;
    samples: number;
    durations: Record<string, Cell>;
  }>;
  best: { symbol: string; durationSec: number; stopOutOdds: number } | null;
  houseEdge: number;
  maxProfitMultiple: number;
};

/* --------------------------------------------------------------- helpers */
const kes = new Intl.NumberFormat('en-KE', { maximumFractionDigits: 0 });
const ksh = (n: number): string => 'KSh ' + kes.format(Number.isFinite(n) ? n : 0);

function ago(iso: string): string {
  const s = Math.max(Math.floor((Date.now() - Date.parse(iso)) / 1000), 0);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch('/api' + path, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!res.ok) {
    const e = parsed as { message?: string } | null;
    throw new Error(e?.message ?? 'Request failed (' + res.status + ')');
  }
  return parsed as T;
}

/* ----------------------------------------------------------------- login */
function Login({ onIn }: { onIn: () => void }): JSX.Element {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await call('/auth/login', { username, password });
      onIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not sign in.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gate">
      <form className="gate-card" onSubmit={(e) => void submit(e)}>
        <div className="gate-brand">
          Fpesa <span>Operations</span>
        </div>
        <p className="gate-sub">Operator access only.</p>
        {error && <div className="err">{error}</div>}
        <label htmlFor="u">Username</label>
        <input id="u" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
        <label htmlFor="p">Password</label>
        <input id="p" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        <button className="btn" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}

/* ------------------------------------------------------------- dashboard */
function Stat({ k, v, tone }: { k: string; v: string; tone?: 'up' | 'down' }): JSX.Element {
  return (
    <div className="stat">
      <div className="stat-k">{k}</div>
      <div className={'stat-v' + (tone ? ' ' + tone : '')}>{v}</div>
    </div>
  );
}

type Tab = 'book' | 'conditions' | 'accounts' | 'payments' | 'account';
const TABS: Tab[] = ['book', 'conditions', 'accounts', 'payments', 'account'];

/**
 * The open tab, kept in the URL.
 *
 * Not for navigation's sake — there are four tabs and a back button nobody
 * needs. It is so a link can point at one: "go to the console and set the
 * shortcode" is a thing that gets said to somebody, and a link that lands on
 * the Payments tab is the difference between that working and a reply asking
 * where it is. replaceState rather than pushState keeps the back button
 * meaning "leave the console" rather than "undo a click".
 */
function tabFromUrl(): Tab {
  try {
    const asked = new URLSearchParams(window.location.search).get('tab');
    return TABS.find((t) => t === asked) ?? 'book';
  } catch {
    return 'book';
  }
}

/**
 * Change the username and password this console signs in with.
 *
 * The console has no e-mail reset, because it has no e-mail — so without this
 * screen a forgotten password means editing the database by hand, and the
 * person who does that then chooses the operator's password for them. One
 * save, both fields, and from then on it is theirs.
 */
function CredentialsPanel(): JSX.Element {
  const [current, setCurrent] = useState('');
  const [username, setUsername] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = useCallback(async (): Promise<void> => {
    setBusy(true);
    setNote(null);
    setError(null);
    try {
      const body: Record<string, string> = { currentPassword: current };
      if (username.trim()) body.username = username.trim();
      if (next) {
        body.newPassword = next;
        body.confirmPassword = confirm;
      }
      const out = await call<{ changed: string[]; username?: string }>('/auth/credentials', body);
      const what = out.changed.length ? out.changed.join(' and ') : 'nothing';
      setNote(
        out.changed.length
          ? 'Saved. Your ' + what + ' changed — use ' +
            (out.username ?? 'the same username') + ' next time you sign in.'
          : 'Nothing needed changing.',
      );
      setCurrent('');
      setUsername('');
      setNext('');
      setConfirm('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }, [current, username, next, confirm]);

  const wantsPassword = next.length > 0 || confirm.length > 0;
  const ready =
    current.length > 0 &&
    (username.trim().length > 0 || wantsPassword) &&
    (!wantsPassword || (next.length >= 6 && next === confirm));

  return (
    <section className="panel">
      <h2>Your sign-in</h2>
      <p className="muted">
        Change the username or the password for this console. Leave a field blank to keep it.
      </p>

      <div className="adjust">
        <div className="row">
          <label>
            Current password
            <input
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </label>
        </div>
        <div className="row">
          <label>
            New username
            <input
              type="text"
              autoComplete="username"
              placeholder="leave blank to keep it"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </label>
        </div>
        <div className="row">
          <label>
            New password
            <input
              type="password"
              autoComplete="new-password"
              placeholder="leave blank to keep it"
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          </label>
          <label>
            Repeat new password
            <input
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </label>
        </div>
      </div>

      {wantsPassword && next.length > 0 && next.length < 6 && (
        <p className="muted">At least six characters.</p>
      )}
      {wantsPassword && confirm.length > 0 && next !== confirm && (
        <p className="err">The two passwords do not match.</p>
      )}

      <button disabled={!ready || busy} onClick={() => void save()}>
        {busy ? 'Saving…' : 'Save sign-in'}
      </button>

      {note && <p className="ok">{note}</p>}
      {error && <p className="err">{error}</p>}

      <p className="muted">
        There is no e-mail reset for this account. If you lose the password again it has to be
        reset in the database by hand, so keep it somewhere you will still have.
      </p>
    </section>
  );
}

function Dashboard({ onOut }: { onOut: () => void }): JSX.Element {
  const [tab, setTabState] = useState<Tab>(tabFromUrl);
  const tabsRef = useRef<HTMLElement | null>(null);

  /**
   * Keep the open tab on screen.
   *
   * The bar scrolls sideways on a phone because five labels do not fit, which
   * means a deep link can land on a tab that is off to the right — the panel
   * is correct but nothing in the bar looks selected.
   */
  useEffect(() => {
    const open = tabsRef.current?.querySelector('button[aria-pressed="true"]');
    open?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab]);

  const setTab = useCallback((next: Tab): void => {
    setTabState(next);
    try {
      const url = new URL(window.location.href);
      if (next === 'book') url.searchParams.delete('tab');
      else url.searchParams.set('tab', next);
      window.history.replaceState(null, '', url);
    } catch {
      // A URL the browser will not let us rewrite changes nothing that matters.
    }
  }, []);

  const [d, setD] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState<Date | null>(null);

  const load = useCallback(async () => {
    try {
      setD(await call<Overview>('/admin/overview'));
      setAt(new Date());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load.');
    }
  }, []);

  // The overview polls every 15s; there is no reason to keep hitting it while
  // the operator is working on an account.
  useEffect(() => {
    if (tab !== 'book') return;
    void load();
    const id = window.setInterval(() => void load(), 15000);
    return () => window.clearInterval(id);
  }, [load, tab]);

  return (
    <>
      <header className="top">
        <div className="top-brand">
          Fpesa <span>Operations</span>
        </div>
        <div className="top-right">
          {tab === 'book' && at && (
            <span className="top-at">updated {at.toLocaleTimeString('en-KE')}</span>
          )}
          {tab === 'book' && (
            <button className="btn ghost" onClick={() => void load()}>Refresh</button>
          )}
          <button
            className="btn ghost"
            onClick={() => {
              void call('/auth/logout', {}).finally(onOut);
            }}
          >
            Sign out
          </button>
        </div>
      </header>

      <main className="wrap">
        <nav className="tabs" ref={tabsRef}>
          <button aria-pressed={tab === 'book'} onClick={() => setTab('book')}>The book</button>
          <button aria-pressed={tab === 'conditions'} onClick={() => setTab('conditions')}>
            Conditions
          </button>
          <button aria-pressed={tab === 'accounts'} onClick={() => setTab('accounts')}>Accounts</button>
          <button aria-pressed={tab === 'payments'} onClick={() => setTab('payments')}>Payments</button>
          <button aria-pressed={tab === 'account'} onClick={() => setTab('account')}>Your sign-in</button>
        </nav>

        {tab === 'accounts' && <Accounts />}
        {tab === 'conditions' && <ConditionsBoard />}
        {tab === 'payments' && (
          <>
            <PaymentsPanel />
            <EstatePanel />
            <MailPanel />
          </>
        )}
        {tab === 'account' && <CredentialsPanel />}

        {tab === 'book' && error && <div className="err">{error}</div>}
        {tab === 'book' && !d && !error && <div className="muted">Loading…</div>}

        {tab === 'book' && <FloatEditor />}
        {tab === 'book' && <EdgeEditor />}
        {tab === 'book' && <TestRigSwitch />}

        {tab === 'book' && d && (
          <>
            {d.upstream && !d.upstream.ok && (
              <div className="warn">
                Cannot reach the trading service at {d.upstream.url} — instrument and desk
                figures below are unavailable. Book figures come from the database and are
                still accurate.
              </div>
            )}

            <section>
              <h2>The book today</h2>
              <div className="grid">
                <Stat k="Deposits in" v={ksh(d.cash.deposits)} />
                <Stat k="Withdrawals out" v={ksh(d.cash.withdrawals)} />
                <Stat k="Net cash" v={ksh(d.cash.netCash)} tone={d.cash.netCash >= 0 ? 'up' : 'down'} />
                <Stat
                  k="Disbursed"
                  v={d.real.disbursedPct.toFixed(1) + '%'}
                  tone={d.real.disbursedPct <= d.settings.dailyPayoutCap * 100 ? 'up' : 'down'}
                />
                <Stat k="House margin" v={ksh(d.real.houseMargin)} tone={d.real.houseMargin >= 0 ? 'up' : 'down'} />
                <Stat k="Margin on volume" v={d.real.marginPct.toFixed(2) + '%'} />
                <Stat k="Pending transfers" v={String(d.cash.pending)} />
                <Stat k="Owed to traders" v={ksh(d.users.liability)} />
              </div>
              <p className="note">
                Target {(d.settings.dailyPayoutCap * 100).toFixed(0)}% disbursed, from a{' '}
                {(d.settings.houseEdge * 100).toFixed(0)}% edge over {d.settings.turnoverMultiple}×
                turnover. <b>Margin on volume</b> settling near {(d.settings.houseEdge * 100).toFixed(0)}%
                is the sign the model is behaving; a drift there shows up long before the bank balance does.
              </p>
            </section>

            {d.float && (
              <section>
                <h2>Can the book pay?</h2>
                <div className="grid">
                  <Stat k="Cash held" v={ksh(d.float.cash)} />
                  <Stat k="Your float" v={ksh(d.float.operatorFloat)} />
                  <Stat k="Owed to traders" v={ksh(d.float.owed)} tone="down" />
                  <Stat k="At risk on open trades" v={ksh(d.float.atRisk)} tone="down" />
                  <Stat
                    k="Headroom"
                    v={ksh(d.float.headroom)}
                    tone={d.float.headroom > 0 ? 'up' : 'down'}
                  />
                  <Stat k="Largest live trade" v={ksh(d.float.maxLiveStake)} />
                </div>
                <p className="note">
                  <b>Headroom</b> is what is left after every trader&rsquo;s balance and the
                  worst case on every open position. A live trade only opens if the book can
                  cover its maximum payout, so a win that can happen is a win that can be
                  paid. One position may take at most{' '}
                  {(d.float.positionShare * 100).toFixed(0)}% of headroom, which is what stops
                  a trader on a winning run consuming the whole book and closing the desk to
                  everyone else — so the largest live trade is headroom ×{' '}
                  {(d.float.positionShare * 100).toFixed(0)}% ÷ {d.settings.maxProfitMultiple}.
                  {d.float.maxLiveStake < d.settings.minStake ? (
                    <>
                      {' '}<b>Live trading cannot open a position right now</b> — traders are
                      told it is at capacity and sent to demo. Set <b>your float</b> at the top
                      of this tab to what is actually sitting in the payout account, or let the
                      house margin build it up.
                    </>
                  ) : d.float.maxLiveStake < d.settings.minStake * 10 ? (
                    <>
                      {' '}<b>Live trading is capped at {ksh(d.float.maxLiveStake)} a trade</b>{' '}
                      and traders see that ceiling on anything larger. Your float reads{' '}
                      {ksh(d.float.operatorFloat)}, so the only money backing a payout is
                      traders&rsquo; own deposits less what they are already owed. Set it at the
                      top of this tab and the ceiling rises with it.
                    </>
                  ) : null}
                </p>
              </section>
            )}

            <section>
              <h2>Desk</h2>
              <div className="grid">
                <Stat k="Live trading" v={d.desk.open ? 'Open' : 'Paused'} tone={d.desk.open ? 'up' : 'down'} />
                <Stat k="Payout ratio" v={(d.desk.ratio * 100).toFixed(1) + '%'} />
                <Stat k="Closes at" v={(d.desk.cap * 100).toFixed(0) + '%'} />
                <Stat k="Reopens at" v={(d.desk.reopenAt * 100).toFixed(0) + '%'} />
              </div>
              {!d.desk.armed && (
                <p className="note">
                  Cap inactive — the day needs {ksh(d.desk.minBase)} of deposits before the ratio
                  means anything.
                </p>
              )}
            </section>

            <section>
              <h2>Trading &amp; traders</h2>
              <div className="grid">
                <Stat k="Live trades" v={String(d.real.trades)} />
                <Stat k="Live volume" v={ksh(d.real.volume)} />
                <Stat k="Trader win rate" v={d.real.winRate.toFixed(1) + '%'} />
                <Stat k="Stopped out" v={String(d.real.stoppedOut)} />
                <Stat k="Demo trades" v={String(d.demo.trades)} />
                <Stat k="Registered" v={String(d.users.total)} />
                <Stat k="Funded" v={String(d.users.funded)} />
                <Stat k="Active today" v={String(d.users.activeToday)} />
              </div>
              <p className="note">
                Outstanding turnover across all accounts: {ksh(d.users.turnoverOutstanding)} — the
                trading still owed before those balances can be withdrawn.
              </p>
            </section>

            {d.distribution && (
              <section>
                <h2>How the instrument behaves</h2>
                <p className="note nomargin">
                  {d.instrument.symbol} · {d.instrument.name} · price {d.instrument.price} ·
                  sigma {d.instrument.params?.sigma} · drift {d.instrument.params?.drift} ·
                  epoch {d.instrument.epoch}
                </p>
                <div className="tw">
                  <table>
                    <thead>
                      <tr>
                        <th>Duration</th><th>Multiplier</th><th>Typical move</th>
                        <th>= of stake</th><th>Wipe-out move</th><th>Wipe-out odds</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.distribution.map((r) => (
                        <tr key={r.duration}>
                          <td>{r.duration}s</td>
                          <td>×{r.multiplier.toLocaleString('en-KE')}</td>
                          <td>{r.oneSigmaPct.toFixed(3)}% ({r.oneSigmaPrice})</td>
                          <td>{r.oneSigmaStakePct.toFixed(0)}%</td>
                          <td>{r.stopOutMovePct.toFixed(3)}%</td>
                          <td>{r.stopOutOdds.toFixed(2)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="note">
                  This is the forecast: the distribution, not individual outcomes. Roughly two
                  thirds of positions land inside the typical move. The engine is deterministic and
                  every closed epoch replays from its published seed — which is also why no future
                  price appears here. If this screen could show the next tick, the published
                  fairness proof would be worthless the day anyone noticed.
                </p>
              </section>
            )}

            <section>
              <h2>Recent live trades</h2>
              <div className="tw">
                <table>
                  <thead>
                    <tr><th>When</th><th>Side</th><th>Stake</th><th>Result</th><th>Closed by</th></tr>
                  </thead>
                  <tbody>
                    {d.recentTrades.length === 0 && (
                      <tr><td colSpan={5} className="muted">No live trades settled yet.</td></tr>
                    )}
                    {d.recentTrades.map((t, i) => (
                      <tr key={i}>
                        <td>{ago(t.settled_at)} ago</td>
                        <td>{t.direction}</td>
                        <td>{ksh(Number(t.stake))}</td>
                        <td className={Number(t.profit) >= 0 ? 'up' : 'down'}>
                          {Number(t.profit) >= 0 ? '+' : '−'}{ksh(Math.abs(Number(t.profit)))}
                        </td>
                        <td>{t.close_reason ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </main>
    </>
  );
}



/* ----------------------------------------------------------- operator float */
type FloatView = {
  float: number;
  book: { cash: number; operatorFloat: number; owed: number; atRisk: number; headroom: number };
  maxLiveStake: number;
  guardRelaxed: boolean;
  payoutsLive: boolean;
  positionShare: number;
  maxProfitMultiple: number;
  managed: boolean;
  reason: string | null;
  updatedAt: string | null;
  history: Array<{
    id: string; from: number | null; to: number;
    reason: string; admin: string; createdAt: string;
  }>;
};

/**
 * The float: how much of the operator's own money stands behind the book.
 *
 * Saving here moves nothing. It is a statement about what is in the payout
 * wallet, and the solvency guard believes it without checking — so a number
 * larger than the wallet really holds authorises winnings that cannot be paid.
 * That is the whole reason it is audited and the reason is required.
 */
function FloatEditor(): JSX.Element {
  const [d, setD] = useState<FloatView | null>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [topAmount, setTopAmount] = useState('');
  const [topPhone, setTopPhone] = useState('');
  const [topBusy, setTopBusy] = useState(false);
  const [topStage, setTopStage] = useState<string | null>(null);
  const [topError, setTopError] = useState<string | null>(null);
  const [guardBusy, setGuardBusy] = useState(false);
  const [guardReason, setGuardReason] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await call<FloatView>('/admin/float');
      setD(next);
      setAmount(String(next.float));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the float.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const value = Number(amount);
  const valid = Number.isFinite(value) && value >= 0 && reason.trim().length >= 3 &&
    (!d || value !== d.float);

  const save = async (): Promise<void> => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const res = await call<{ previous: number | null; float: number; maxLiveStake: number }>(
        '/admin/float', { amount: value, reason: reason.trim() }
      );
      setNotice(
        'Float ' + (res.previous === null ? 'set to ' : ksh(res.previous) + ' to ') +
        ksh(res.float) + ' — largest live trade is now ' + ksh(res.maxLiveStake)
      );
      setReason('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the float.');
    } finally {
      setBusy(false);
    }
  };

  const topValue = Number(topAmount);
  const canTop = Number.isFinite(topValue) && topValue > 0 && !topBusy;

  /**
   * Send the prompt, then wait for Safaricom rather than assuming.
   *
   * The float only moves when the callback confirms the money arrived, so the
   * console watches the transaction instead of reporting success on a 202 —
   * an STK prompt that is never answered would otherwise read as funded.
   */
  const topUp = async (): Promise<void> => {
    setTopBusy(true); setTopError(null); setTopStage('Sending the prompt…'); setNotice(null);
    try {
      const started = await call<{ transaction: { reference: string }; message: string }>(
        '/admin/float/topup',
        { amount: topValue, ...(topPhone.trim() ? { phone: topPhone.trim() } : {}) }
      );
      const ref = started.transaction.reference;
      setTopStage(started.message);

      const deadline = Date.now() + 120_000;
      for (;;) {
        await new Promise((r) => setTimeout(r, 2500));
        const s = await call<{ status: string; detail: string | null; receipt: string | null;
                              float: number; maxLiveStake: number }>('/admin/float/topup/' + ref);
        if (s.status === 'SUCCESS') {
          setTopStage(null);
          setTopAmount('');
          setNotice(
            'Received' + (s.receipt ? ' (' + s.receipt + ')' : '') + '. Float is now ' +
            ksh(s.float) + ' — largest live trade ' + ksh(s.maxLiveStake) + '.'
          );
          await load();
          return;
        }
        if (s.status !== 'PENDING') {
          setTopStage(null);
          setTopError(s.detail || 'The payment was not completed.');
          return;
        }
        if (Date.now() > deadline) {
          setTopStage(null);
          setTopError(
            'Still waiting on Safaricom. If you paid, the float updates by itself when ' +
            'the confirmation lands — reload in a minute.'
          );
          return;
        }
      }
    } catch (err) {
      setTopStage(null);
      setTopError(err instanceof Error ? err.message : 'Could not start the top-up.');
    } finally {
      setTopBusy(false);
    }
  };

  const setGuard = async (relaxed: boolean): Promise<void> => {
    setGuardBusy(true); setError(null); setNotice(null);
    try {
      const res = await call<{ relaxed: boolean; maxLiveStake: number }>(
        '/admin/solvency-guard',
        { relaxed, reason: guardReason.trim() || (relaxed ? 'build phase' : 'restored') }
      );
      setNotice(
        res.relaxed
          ? 'Guard off. Positions open regardless of what the book could pay. It stays ' +
            'off until you arm it here.'
          : 'Guard armed. Largest live trade is ' + ksh(res.maxLiveStake) + '.'
      );
      setGuardReason('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the guard.');
    } finally {
      setGuardBusy(false);
    }
  };

  if (!d) return <section><h2>Float</h2><p className="muted">Loading…</p></section>;

  // What the trader can stake follows from the float, so show the arithmetic
  // rather than leaving the operator to discover the ceiling by testing it.
  const projected = Number.isFinite(value) && value >= 0
    ? Math.floor(
        Math.max(0, d.book.cash + value - d.book.owed - d.book.atRisk) *
        d.positionShare / d.maxProfitMultiple
      )
    : null;

  return (
    <section>
      <h2>Money behind the book</h2>

      {d.guardRelaxed && (
        <div className="err">
          <b>The solvency guard is off.</b> A position opens whether or not the book could
          pay it, so balances can grow past the money behind them.{' '}
          {d.payoutsLive
            ? 'Withdrawals are live, so those balances can also leave — paid out of ' +
              'whatever is in the paybill, which holds ' + ksh(d.book.cash) + ' with ' +
              ksh(d.book.owed) + ' of it owed to traders.'
            : 'Withdrawals are not connected, so nothing can leave yet.'}
        </div>
      )}

      {!d.guardRelaxed && d.float === 0 && (
        <div className="warn">
          Your float is zero, so the only money behind a payout is traders&rsquo; own
          deposits less what they are already owed — {ksh(d.book.headroom)} of headroom,
          capping a live trade at <b>{ksh(d.maxLiveStake)}</b>. Top up below, or record
          what is already in the payout wallet.
        </div>
      )}
      {error && <div className="err">{error}</div>}
      {notice && <div className="ok">{notice}</div>}

      <div className="grid">
        <Stat k="Your float" v={ksh(d.float)} tone={d.float > 0 ? 'up' : 'down'} />
        <Stat k="Cash held" v={ksh(d.book.cash)} />
        <Stat k="Owed to traders" v={ksh(d.book.owed)} />
        <Stat k="Risk on open trades" v={ksh(d.book.atRisk)} />
        <Stat k="Headroom" v={ksh(d.book.headroom)} tone={d.book.headroom > 0 ? 'up' : 'down'} />
        <Stat k="Largest live trade" v={ksh(d.maxLiveStake)} />
      </div>

      <div className="adjust" style={{ marginTop: 14 }}>
        <h3 className="sub">Add money by M-Pesa</h3>
        {topError && <div className="err">{topError}</div>}
        {topStage && <p className="preview">{topStage}</p>}
        <div className="row">
          <label>
            Amount to pay in (KSh)
            <input
              type="number"
              value={topAmount}
              onChange={(e) => { setTopAmount(e.target.value); setTopError(null); }}
              placeholder="e.g. 50000"
            />
          </label>
          <label>
            Pay from
            <input
              value={topPhone}
              onChange={(e) => { setTopPhone(e.target.value); setTopError(null); }}
              placeholder="your M-Pesa number"
            />
          </label>
        </div>
        <button className="btn" disabled={!canTop} onClick={() => void topUp()}>
          {topBusy ? 'Waiting for M-Pesa…' : 'Send me the prompt'}
        </button>
        <p className="note nomargin">
          This pays your own paybill from your own phone and raises the float by exactly
          what Safaricom confirms arrived — so the figure has a receipt behind it rather
          than your word. It credits no trading balance and never appears in the feed.
        </p>
      </div>

      <div className="adjust">
        <h3 className="sub">Or record what is already there</h3>
        <div className="row">
          <label>
            Amount in the payout wallet
            <input
              type="number"
              value={amount}
              onChange={(e) => { setAmount(e.target.value); setNotice(null); }}
            />
          </label>
          <label>
            Reason
            <input
              value={reason}
              onChange={(e) => { setReason(e.target.value); setNotice(null); }}
              placeholder="e.g. topped the IntaSend wallet up to 120,000"
            />
          </label>
        </div>

        {projected !== null && d && value !== d.float && (
          <p className="preview">
            Headroom becomes {ksh(d.book.cash + value - d.book.owed - d.book.atRisk)} and the
            largest live trade becomes <b>{ksh(projected)}</b>.
          </p>
        )}

        <button className="btn" disabled={!valid || busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save float'}
        </button>

        <p className="note nomargin">
          This does not move money. It records what is actually in the payout wallet, and the
          guard trusts it: set it higher than the wallet really holds and the platform will
          approve winnings it cannot pay. Lower it whenever you take money out.
        </p>
      </div>

      <div className="adjust">
        <h3 className="sub">
          Solvency guard{' '}
          <span className={d.guardRelaxed ? 'pill warn-pill' : 'pill'}>
            {d.guardRelaxed ? 'OFF' : 'ARMED'}
          </span>
        </h3>
        <p className="note nomargin" style={{ marginBottom: 10 }}>
          {d.guardRelaxed
            ? 'Off. A position opens at any size the account can fund — up to ' +
              ksh(d.maxLiveStake) + ' — whether or not the book could pay it.'
            : 'Armed. A live position only opens if the book could cover its maximum ' +
              'payout, which is what caps a trade at ' + ksh(d.maxLiveStake) + ' today.'}
          {d.payoutsLive && d.guardRelaxed
            ? ' Withdrawals are live, so a win it could not cover can still be paid out.'
            : ''}
        </p>
        <div className="row">
          <label>
            Reason
            <input
              value={guardReason}
              onChange={(e) => setGuardReason(e.target.value)}
              placeholder={d.guardRelaxed ? 'e.g. done testing' : 'e.g. testing with real money'}
            />
          </label>
        </div>
        <button
          className={'btn' + (d.guardRelaxed ? '' : ' ghost')}
          disabled={guardBusy}
          onClick={() => void setGuard(!d.guardRelaxed)}
        >
          {guardBusy
            ? 'Saving…'
            : d.guardRelaxed
              ? 'Arm the guard'
              : 'Switch the guard off'}
        </button>
      </div>

      {d.history.length > 0 && (
        <div className="tw" style={{ marginTop: 14 }}>
          <table>
            <thead>
              <tr><th>When</th><th>From</th><th>To</th><th>By</th><th>Reason</th></tr>
            </thead>
            <tbody>
              {d.history.map((h) => (
                <tr key={h.id}>
                  <td>{ago(h.createdAt)} ago</td>
                  <td>{h.from === null ? '—' : ksh(h.from)}</td>
                  <td>{ksh(h.to)}</td>
                  <td>{h.admin}</td>
                  <td>{h.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* -------------------------------------------------------------- accounts */
type Account = {
  id: string; username: string; phone: string;
  demoBalance: number; realBalance: number;
  isAdmin: boolean; isActive: boolean; isTest: boolean; createdAt: string; lastSeenAt: string;
  testWinRate: number | null;
};

type Statement = {
  deposits: number; withdrawals: number; adjustments: number;
  realNet: number; realVolume: number; realTrades: number;
  realBalance: number; demoBalance: number; netVsDeposits: number;
  derived: { deposits: number; withdrawals: number; trades: number; netVsDeposits: number };
  override: { reason: string; updatedAt: string; fields: string[] | null } | null;
};

type AccountDetail = {
  user: Account;
  statement: Statement | null;
  transactions: Array<{
    id: string; kind: string; amount: string | number; status: string;
    reference: string; mpesa_receipt: string | null; result_code: string | null;
    result_desc: string | null; created_at: string;
  }>;
  adjustments: Array<{
    id: string; account_mode: string; amount: string | number;
    balance_before: string | number; balance_after: string | number;
    reason: string; created_at: string;
  }>;
  statementEdits: Array<{
    id: string; deposits: string | number | null; withdrawals: string | number | null;
    trades: number | null; net_vs_deposits: string | number | null;
    reason: string; created_at: string;
  }>;
};

const day = (iso: string): string => new Date(iso).toLocaleDateString('en-KE', {
  day: 'numeric', month: 'short', year: 'numeric',
});

/* ------------------------------------------------------- test account flag */
/**
 * Whether this account is one of ours.
 *
 * Flagging it says its balance is not necessarily money anybody deposited,
 * and three things follow: it leaves the solvency book, it may withdraw only
 * what it actually paid in, and the test rig is allowed to force its
 * outcomes. Unflagged is the default for every new signup, which is what
 * keeps the rig away from people who are not us.
 */
function TestFlagEditor({ user, onDone }: {
  user: Account;
  onDone: (notice: string) => Promise<void>;
}): JSX.Element {
  const [reason, setReason] = useState('');
  const [rate, setRate] = useState(
    user.testWinRate === null ? '' : String(user.testWinRate)
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const flip = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const next = !user.isTest;
      await call<{ ok: boolean }>(
        '/admin/users/' + user.id + '/test-flag',
        { on: next, reason: reason.trim(), winRate: next ? rate.trim() : '' }
      );
      setReason('');
      await onDone(
        user.username + (next ? ' is now a test account.' : ' is no longer a test account.')
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the flag.');
    } finally {
      setBusy(false);
    }
  };

  // Saving a rate on an account that is already flagged, without flipping it.
  const saveRate = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await call<{ ok: boolean }>(
        '/admin/users/' + user.id + '/test-flag',
        { on: true, reason: reason.trim(), winRate: rate.trim() }
      );
      setReason('');
      await onDone(
        rate.trim() === ''
          ? user.username + ' now follows the rig\u2019s overall RTP target.'
          : user.username + ' is now steered to a ' +
            Math.round(Number(rate) * 100) + '% win rate.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the win rate.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h2>Test account</h2>
      {error && <div className="err">{error}</div>}

      <div className="grid">
        <Stat k="Flagged" v={user.isTest ? 'yes' : 'no'} />
        <Stat k="In the solvency book" v={user.isTest ? 'no' : 'yes'} />
        <Stat k="Test rig may force it" v={user.isTest ? 'yes' : 'no'} />
        <Stat k="Can withdraw" v={user.isTest ? 'what it paid in' : 'its balance'} />
        <Stat
          k="Steered to"
          v={
            !user.isTest
              ? 'nothing \u2014 not flagged'
              : user.testWinRate === null
                ? 'the rig\u2019s RTP target'
                : Math.round(user.testWinRate * 100) + '% of trades won'
          }
        />
      </div>

      <div className="adjust">
        <div className="row">
          <label>
            Reason
            <input
              value={reason}
              onChange={(e) => { setReason(e.target.value); setError(null); }}
              placeholder={user.isTest ? 'e.g. handing this account to a real trader' : 'e.g. our own account, balance credited by hand'}
            />
          </label>
        </div>
        <div className="row">
          <label>
            Win rate while the rig is on
            <input
              value={rate}
              onChange={(e) => { setRate(e.target.value); setError(null); }}
              placeholder="blank = use the rig’s RTP target"
              inputMode="decimal"
            />
          </label>
        </div>
        <p className="hint">
          A share, so 0.85 means this account wins 85% of its trades. It applies
          only while the account is flagged and the rig is on.
        </p>

        <div className="row">
          <button
            className="btn"
            disabled={busy || reason.trim().length < 3}
            onClick={() => void flip()}
          >
            {busy ? 'Saving…' : user.isTest ? 'Unflag as a test account' : 'Flag as a test account'}
          </button>
          {user.isTest && (
            <button
              className="btn"
              disabled={busy || reason.trim().length < 3}
              onClick={() => void saveRate()}
            >
              {busy ? 'Saving…' : 'Save win rate'}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------- balance adjuster */
function BalanceEditor({ user, statement, onDone }: {
  user: Account;
  statement: Statement | null;
  onDone: (notice: string) => Promise<void>;
}): JSX.Element {
  const [mode, setMode] = useState<'real' | 'demo'>('real');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const value = Number(amount);
  const current = mode === 'real' ? user.realBalance : user.demoBalance;
  const after = current + (Number.isFinite(value) ? value : 0);
  const valid = Number.isFinite(value) && value !== 0 && reason.trim().length >= 3 && after >= 0;

  const touch = (fn: () => void) => { fn(); setConfirming(false); setError(null); };

  const apply = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const res = await call<{ before: number; after: number; mode: string }>(
        '/admin/users/' + user.id + '/balance',
        { amount: value, mode, reason: reason.trim() }
      );
      setAmount(''); setReason(''); setConfirming(false);
      await onDone(user.username + ': ' + res.mode + ' balance ' + ksh(res.before) + ' to ' + ksh(res.after));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not adjust the balance.');
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h2>Credit or debit the balance</h2>
      {error && <div className="err">{error}</div>}
      <div className="adjust">
        <div className="row">
          <label>
            Account
            <select value={mode} onChange={(e) => touch(() => setMode(e.target.value as 'real' | 'demo'))}>
              <option value="real">Live — {ksh(user.realBalance)}</option>
              <option value="demo">Demo — {ksh(user.demoBalance)}</option>
            </select>
          </label>
          <label>
            Amount (negative to debit)
            <input
              type="number"
              value={amount}
              onChange={(e) => touch(() => setAmount(e.target.value))}
              placeholder="e.g. 2000 or -500"
            />
          </label>
        </div>
        <label>
          Reason (stored against the adjustment)
          <input
            value={reason}
            onChange={(e) => touch(() => setReason(e.target.value))}
            placeholder="e.g. M-Pesa deposit received but never recorded"
          />
        </label>

        {Number.isFinite(value) && value !== 0 && (
          <p className={'preview' + (after < 0 ? ' bad' : '')}>
            {mode === 'real' ? 'Live' : 'Demo'} balance {ksh(current)} to <b>{ksh(after)}</b>
            {after < 0 && ' — a debit cannot take the balance below zero.'}
          </p>
        )}

        {!confirming ? (
          <button className="btn" disabled={!valid || busy} onClick={() => setConfirming(true)}>
            Review adjustment
          </button>
        ) : (
          <div className="confirm">
            <p>
              {value > 0 ? 'Credit' : 'Debit'} <b>{ksh(Math.abs(value))}</b>{' '}
              {value > 0 ? 'to' : 'from'} <b>{user.username}</b> on the{' '}
              {mode === 'real' ? 'live' : 'demo'} balance. This is recorded against your
              account{mode === 'real' ? ' and appears in their own statement.' : '.'}
            </p>
            <div className="row">
              <button className="btn" disabled={busy} onClick={() => void apply()}>
                {busy ? 'Applying…' : 'Confirm'}
              </button>
              <button className="btn ghost" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {statement && mode === 'real' && (
          <p className="note nomargin">
            A credit here also adds a line to the trader&rsquo;s own statement, so they can see it.
          </p>
        )}
      </div>
    </section>
  );
}

/* --------------------------------------------------- lifetime figure editor */
function StatementEditor({ user, statement, onDone }: {
  user: Account;
  statement: Statement;
  onDone: (notice: string) => Promise<void>;
}): JSX.Element {
  const asText = (n: number | null | undefined): string =>
    n === null || n === undefined ? '' : String(n);

  const ov = statement.override;
  const has = (f: string): boolean => Boolean(ov && ov.fields && ov.fields.includes(f));

  // Pre-filled only where a correction is already in force. An empty box means
  // "use what the records say", which is also how a correction is undone.
  const [deposits, setDeposits] = useState(has('deposits') ? asText(statement.deposits) : '');
  const [withdrawals, setWithdrawals] = useState(has('withdrawals') ? asText(statement.withdrawals) : '');
  const [trades, setTrades] = useState(has('trades') ? asText(statement.realTrades) : '');
  const [net, setNet] = useState(has('netVsDeposits') ? asText(statement.netVsDeposits) : '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (clear: boolean): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await call<{ statement: Statement }>('/admin/users/' + user.id + '/statement', {
        deposits: clear ? '' : deposits,
        withdrawals: clear ? '' : withdrawals,
        trades: clear ? '' : trades,
        netVsDeposits: clear ? '' : net,
        reason: reason.trim() || (clear ? 'Reset to the recorded figures' : ''),
      });
      if (clear) { setDeposits(''); setWithdrawals(''); setTrades(''); setNet(''); }
      setReason('');
      await onDone(clear
        ? user.username + ': lifetime figures reset to the records'
        : user.username + ': lifetime figures updated');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the correction.');
    } finally {
      setBusy(false);
    }
  };

  const d = statement.derived;

  return (
    <section>
      <h2>Lifetime figures</h2>
      {error && <div className="err">{error}</div>}

      <div className="adjust">
        <div className="row">
          <label>
            Deposited
            <input type="number" value={deposits} onChange={(e) => setDeposits(e.target.value)}
              placeholder={'records say ' + d.deposits} />
          </label>
          <label>
            Withdrawn
            <input type="number" value={withdrawals} onChange={(e) => setWithdrawals(e.target.value)}
              placeholder={'records say ' + d.withdrawals} />
          </label>
        </div>
        <div className="row">
          <label>
            Trades
            <input type="number" value={trades} onChange={(e) => setTrades(e.target.value)}
              placeholder={'records say ' + d.trades} />
          </label>
          <label>
            Against everything paid in
            <input type="number" value={net} onChange={(e) => setNet(e.target.value)}
              placeholder={'works out to ' + d.netVsDeposits} />
          </label>
        </div>
        <label>
          Reason (stored against the correction)
          <input value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. two M-Pesa deposits in July were never recorded" />
        </label>

        <p className="note nomargin">
          Leave a box empty to use what the records say. <b>Balance now</b> is not here on
          purpose — it is money the trader can stake, so it moves through the credit and
          debit above.
        </p>

        <div className="row">
          <button className="btn" disabled={busy || reason.trim().length < 3} onClick={() => void save(false)}>
            {busy ? 'Saving…' : 'Save figures'}
          </button>
          {ov && (
            <button className="btn ghost" disabled={busy} onClick={() => void save(true)}>
              Reset to records
            </button>
          )}
        </div>

        {ov && (
          <p className="preview">
            Currently corrected: <b>{(ov.fields ?? []).join(', ') || 'none'}</b> — {ov.reason}{' '}
            ({ago(ov.updatedAt)} ago)
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * The house edge — the price of the product.
 *
 * It lived in TRADE_HOUSE_EDGE, which meant repricing needed a redeploy and so
 * in practice never happened. Changing what every trader pays deserves the same
 * treatment as restating the payout wallet, so it is audited the same way and
 * the reason is mandatory.
 *
 * The panel shows what the number actually does to a trader rather than leaving
 * it as an abstraction: the cost on a ticket, and how long a deposit survives.
 * An edge is easy to set carelessly when it is expressed as 0.11.
 */
function EdgeEditor(): JSX.Element {
  const [d, setD] = useState<EdgeView | null>(null);
  const [pct, setPct] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await call<EdgeView>('/admin/edge');
      setD(next);
      setPct((next.edge * 100).toFixed(2));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the edge.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const entered = Number(pct);
  const asFraction = entered / 100;
  const valid =
    Number.isFinite(entered) && entered >= 0 && entered <= 20 &&
    reason.trim().length >= 3 && (!d || Math.abs(asFraction - d.edge) > 1e-9);

  const save = async (): Promise<void> => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const res = await call<{ previous: number | null; edge: number }>(
        '/admin/edge', { edge: Number(asFraction.toFixed(6)), reason: reason.trim() }
      );
      setNotice(
        'Edge ' +
        (res.previous === null ? 'set to ' : (res.previous * 100).toFixed(2) + '% to ') +
        (res.edge * 100).toFixed(2) + '%. It applies to the next position opened.'
      );
      setReason('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the edge.');
    } finally {
      setBusy(false);
    }
  };

  if (!d) return <section><h2>House edge</h2><p className="muted">Loading…</p></section>;

  // A KSh 1,000 ticket, and how many average trades a KSh 5,000 deposit buys at
  // this edge. Both are what the operator is really choosing.
  const shown = Number.isFinite(asFraction) ? asFraction : d.edge;
  const perTicket = Math.round(1000 * shown);
  const AVG_STAKE = 366;
  const trades = shown > 0 ? Math.round(5000 / (AVG_STAKE * shown)) : null;

  return (
    <section>
      <h2>House edge</h2>

      {error && <div className="err">{error}</div>}
      {notice && <div className="ok">{notice}</div>}

      <div className="grid">
        <Stat k="Charged per trade" v={(d.edge * 100).toFixed(2) + '%'} />
        <Stat k="On a KSh 1,000 ticket" v={ksh(Math.round(1000 * d.edge))} />
        <Stat k="Source" v={d.managed ? 'set here' : 'from the deploy'} />
        <Stat k="Allowed range" v={(d.min * 100) + '% – ' + (d.max * 100) + '%'} />
      </div>

      <div className="adjust">
        <div className="row">
          <label>
            Edge, as a percentage
            <input
              type="number"
              step="0.5"
              min={0}
              max={20}
              value={pct}
              onChange={(e) => { setPct(e.target.value); setNotice(null); }}
            />
          </label>
          <label>
            Reason
            <input
              value={reason}
              onChange={(e) => { setReason(e.target.value); setNotice(null); }}
              placeholder="e.g. lowered so traders last longer"
            />
          </label>
        </div>

        {Number.isFinite(entered) && entered >= 0 && entered <= 20 && (
          <p className="preview">
            A KSh 1,000 ticket costs <b>{ksh(perTicket)}</b> to open.
            {trades !== null && (
              <> A KSh 5,000 deposit lasts roughly <b>{trades}</b> trades at your
              average stake of {ksh(AVG_STAKE)}.</>
            )}
          </p>
        )}

        <button className="btn" disabled={!valid || busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save edge'}
        </button>
      </div>

      {d.history.length > 0 && (
        <div className="scroll" style={{ marginTop: 12 }}>
          <table>
            <thead>
              <tr><th>When</th><th>From</th><th>To</th><th>Reason</th><th>By</th></tr>
            </thead>
            <tbody>
              {d.history.map((h) => (
                <tr key={h.id}>
                  <td>{new Date(h.createdAt).toLocaleString('en-KE')}</td>
                  <td>{h.from === null ? '—' : (h.from * 100).toFixed(2) + '%'}</td>
                  <td>{(h.to * 100).toFixed(2)}%</td>
                  <td>{h.reason}</td>
                  <td>{h.admin}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/**
 * The test rig's on/off switch.
 *
 * While it is on, outcomes on demo and on accounts flagged for testing are
 * forced to hit a target rather than decided by the market. Every trade it
 * touches is stamped outcome_forced in the database, so the trades it made
 * can always be told apart from real ones afterwards.
 *
 * It cannot reach an ordinary live account. That is enforced on the server,
 * in the settlement path, not by this screen — the screen only says so.
 */
function TestRigSwitch(): JSX.Element {
  const [d, setD] = useState<RigView | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    try {
      setD(await call<RigView>('/admin/test-rig'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the test rig.');
    }
  };

  useEffect(() => { void load(); }, []);

  const flip = async (): Promise<void> => {
    if (!d) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const next = !d.on;
      await call<{ ok: boolean; on: boolean }>(
        '/admin/test-rig', { on: next, reason: reason.trim() }
      );
      setReason('');
      setNotice(
        next
          ? 'Test rig ON. Demo and flagged accounts are being steered; everyone else trades normally.'
          : 'Test rig OFF. Every account settles on the market again.'
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the test rig.');
    } finally {
      setBusy(false);
    }
  };

  if (!d) return <section><h2>Test rig</h2><p className="muted">Loading…</p></section>;

  return (
    <section>
      <h2>Test rig</h2>

      {error && <div className="err">{error}</div>}
      {notice && <div className="ok">{notice}</div>}

      {d.envArmed && (
        <div className="err">
          TEST_RIG is set in the environment, so the rig is on for <b>every</b> account,
          live ones included. This switch cannot turn that off — clear the variable and
          redeploy.
        </div>
      )}

      <div className="grid">
        <Stat k="State" v={d.on || d.envArmed ? 'ON' : 'off'} />
        <Stat k="Reaches" v={d.envArmed ? 'every account' : 'demo + ' + d.testAccounts + ' test'} />
        <Stat k="Demo win rate" v={(d.demoWinRate * 100).toFixed(0) + '%'} />
        <Stat k="Target RTP" v={(d.rtp * 100).toFixed(0) + '%'} />
      </div>

      <p className="preview">
        Forced outcomes apply to demo accounts and to the {d.testAccounts} account
        {d.testAccounts === 1 ? '' : 's'} flagged for testing. <b>While this is on, any
        account that signs up is created as a test account</b> and the rig reaches it —
        so sign up in the app and the new account is covered, with nothing to flag by
        hand. Accounts that already existed are not touched; flag those individually if
        you want them in.
      </p>
      <p className="preview">
        Turning it off stops the forcing, and new signups are ordinary accounts again.
        It does not unflag what was made while it was on — those balances may be the
        product of forced outcomes, and promoting them to real accounts would put
        manufactured money into the solvency book. Unflag them one at a time if you
        really mean to. Every forced trade is stamped <b>outcome_forced</b>.
      </p>
      <p className="preview">
        While it is on the trader app carries a <b>test mode</b> notice saying results
        are simulated and not to deposit. It disappears when you switch this off.
      </p>

      <div className="adjust">
        <div className="row">
          <label>
            Reason
            <input
              value={reason}
              onChange={(e) => { setReason(e.target.value); setNotice(null); }}
              placeholder={d.on ? 'e.g. done testing payouts' : 'e.g. testing the win path on NICENURSE'}
            />
          </label>
        </div>

        <button
          className="btn"
          disabled={busy || reason.trim().length < 3}
          onClick={() => void flip()}
        >
          {busy ? 'Saving…' : d.on ? 'Turn the test rig OFF' : 'Turn the test rig ON'}
        </button>
      </div>

      {d.history.length > 0 && (
        <div className="scroll" style={{ marginTop: 12 }}>
          <table>
            <thead>
              <tr><th>When</th><th>To</th><th>Reason</th><th>By</th></tr>
            </thead>
            <tbody>
              {d.history.map((h) => (
                <tr key={h.id}>
                  <td>{new Date(h.createdAt).toLocaleString('en-KE')}</td>
                  <td>{h.to ? 'ON' : 'off'}</td>
                  <td>{h.reason}</td>
                  <td>{h.admin}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/**
 * Where risk sits right now, across every market and every duration.
 *
 * Each instrument is *designed* to put its stop-out the same distance away —
 * multipliers are scaled by volatility precisely so that a 10s position is
 * about as survivable on V100 as on V10. On paper the five are interchangeable.
 *
 * Realised volatility does not sit still on its design figure, though. Over any
 * given minute one market runs hot and another runs quiet, while the barrier
 * stays where it is. That gap is what this board measures: how lively each
 * market has actually been over the last minute, and from it the chance a
 * position of each length is stopped out before it expires.
 *
 * So it says where the calmest place to stand is, which is a real and checkable
 * fact about the present. It says nothing about direction, because there is
 * nothing to say — the series is driftless and every tick is an independent
 * draw, so no reading of the past shifts the odds on the next one. A position
 * opened in the calmest cell is still a coin flip on side. What changes is how
 * likely it is to reach expiry at all rather than being stopped out on the way.
 */
function ConditionsBoard(): JSX.Element {
  const [c, setC] = useState<Conditions | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setC(await call<Conditions>('/admin/conditions'));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load conditions.');
    }
  }, []);

  // Volatility is measured over a rolling minute, so polling faster than this
  // would only redraw the same figure.
  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(id);
  }, [load]);

  if (error) return <div className="err">{error}</div>;
  if (!c) return <div className="muted">Measuring…</div>;

  // Every stop-out figure on the board, so cells can be shaded against the
  // riskiest one currently showing rather than a fixed scale that sits flat.
  const all = c.markets.flatMap((m) =>
    c.durations
      .map((d) => m.durations[String(d)]?.stopOutOdds)
      .filter((v): v is number => typeof v === 'number')
  );
  const worst = all.length ? Math.max(...all) : 0;
  const warming = c.markets.filter((m) => m.realisedSigma === null);

  // Barrier distance averaged across markets, one figure per duration. The
  // ladder is supposed to hold this flat at 2.5σ; where it sags is where the
  // house is giving away more room than it meant to.
  const barrierByDuration = c.durations.map((durationSec) => {
    const vals = c.markets
      .map((m) => m.durations[String(durationSec)]?.barrierSigma)
      .filter((v): v is number => typeof v === 'number');
    return {
      durationSec,
      sigma: vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null,
    };
  });
  const ladder = barrierByDuration
    .map((b) => b.sigma)
    .filter((v): v is number => v !== null);
  const loosest = ladder.length ? Math.max(...ladder) : null;

  return (
    <>
      <section>
        <h2>Conditions now</h2>

        {c.best ? (
          <div className="cond-best">
            <div>
              <div className="stat-k">Calmest right now</div>
              <div className="stat-v">
                {c.best.symbol} · {c.best.durationSec}s
              </div>
            </div>
            <div>
              <div className="stat-k">Stop-out chance</div>
              <div className="stat-v up">{(c.best.stopOutOdds * 100).toFixed(1)}%</div>
            </div>
            <div>
              <div className="stat-k">Spread paid to open</div>
              <div className="stat-v">{(c.houseEdge * 100).toFixed(1)}%</div>
            </div>
          </div>
        ) : (
          <div className="muted">Not enough ticks yet — the feed needs about a minute.</div>
        )}

        {/* Said plainly and kept on screen, because a board of green and red
            cells invites being read as a forecast, which it is not. */}
        <p className="cond-note">
          These are survival odds, not direction. The calmest cell is the one
          least likely to stop out before expiry — whether price then goes up or
          down is an even chance in every cell on this board, and the spread is
          charged either way.
        </p>
      </section>

      <section>
        <h2>Stop-out chance by market and duration</h2>
        <div className="cond-scroll">
          <table className="cond-grid">
            <thead>
              <tr>
                <th>Market</th>
                {c.durations.map((d) => <th key={d}>{d}s</th>)}
                <th>Volatility</th>
              </tr>
            </thead>
            <tbody>
              {c.markets.map((m) => (
                <tr key={m.symbol}>
                  <th scope="row">
                    <span className="cg-sym">{m.symbol}</span>
                    <span className="cg-vol">V{m.volatility}</span>
                  </th>
                  {c.durations.map((d) => {
                    const cell = m.durations[String(d)];
                    const odds = cell?.stopOutOdds ?? null;
                    const isBest =
                      c.best !== null &&
                      c.best.symbol === m.symbol &&
                      c.best.durationSec === d;
                    return (
                      <td
                        key={d}
                        className={'cg-cell' + (isBest ? ' pick' : '')}
                        title={
                          cell
                            ? '×' + cell.multiplier +
                              ' · barrier ' + cell.barrierPct.toFixed(3) + '%' +
                              ' · expected move ' +
                              (cell.expectedMovePct === null
                                ? 'n/a'
                                : cell.expectedMovePct.toFixed(3) + '%') +
                              (cell.barrierSigma === null
                                ? ''
                                : ' · barrier at ' + cell.barrierSigma.toFixed(2) + '\u03c3')
                            : undefined
                        }
                      >
                        {odds === null ? (
                          <span className="muted">&mdash;</span>
                        ) : (
                          <>
                            <i
                              className="cg-fill"
                              style={{ width: (worst > 0 ? (odds / worst) * 100 : 0) + '%' }}
                              aria-hidden="true"
                            />
                            <span>{(odds * 100).toFixed(1)}%</span>
                          </>
                        )}
                      </td>
                    );
                  })}
                  <td className="cg-sigma">
                    {m.relative === null || m.realisedSigma === null ? (
                      <span className="muted">warming</span>
                    ) : (
                      <>
                        {/* The multiple is the headline because the raw figure
                            is a per-root-second sigma — a number with four
                            leading zeros, which reads as nothing at a glance.
                            Against design it reads as "10% livelier than it
                            should be", which is the actionable form. */}
                        <b className={m.relative > 1 ? 'down' : 'up'}>
                          {m.relative > 1 ? '\u2191' : '\u2193'} {m.relative.toFixed(2)}&times;
                        </b>
                        <span>
                          {(m.realisedSigma * Math.sqrt(60) * 100).toFixed(4)}%/min
                        </span>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Averaged down the columns rather than across the rows, because this
            asks a different question from the grid above: not "which market is
            calm right now" but "which duration is priced loosest" — a property
            of the multiplier ladder, which does not move minute to minute. A
            cell below the target is one where the stake survives more often
            than the ladder intends. */}
        {barrierByDuration.some((b) => b.sigma !== null) && (
          <div className="cond-scroll">
            <table className="cond-grid cond-ladder">
              <thead>
                <tr>
                  <th>Barrier distance</th>
                  {c.durations.map((d) => <th key={d}>{d}s</th>)}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">
                    <span className="cg-sym">Mean</span>
                    <span className="cg-vol">target 2.50&#963;</span>
                  </th>
                  {barrierByDuration.map(({ durationSec, sigma }) => (
                    <td
                      key={durationSec}
                      className={
                        'cg-cell' +
                        (sigma !== null && sigma === loosest ? ' loose' : '')
                      }
                    >
                      {sigma === null ? <span className="muted">&mdash;</span>
                        : <span>{sigma.toFixed(2)}&#963;</span>}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        )}

        <p className="cond-legend">
          Bars are relative to the riskiest cell showing. Hover a cell for its
          barrier, the move expected over that duration, and the multiplier.
          <b> Realised &#963;</b> is measured over the last minute; the arrow
          compares it with the volatility the market is designed for, so up means
          it is running livelier than usual and every duration on that row is
          riskier than its design figure.
          {warming.length > 0 && ' ' + warming.map((m) => m.symbol).join(', ') +
            (warming.length === 1 ? ' is' : ' are') + ' still gathering ticks.'}
        </p>

        <p className="cond-legend">
          <b>Barrier distance</b> is how far the stop-out sits from the opening
          price, measured in standard deviations of the move expected over that
          duration. It is the one figure comparable across every market and
          length, and the multiplier ladder is built to hold it at 2.50&#963;
          everywhere. The highlighted column is the loosest duration currently
          on offer — the one where a stake survives to expiry most often. That is
          a property of the ladder, not of today&rsquo;s prices, so it barely
          moves; if it drifts far from target, the multipliers want re-cutting.
        </p>
      </section>
    </>
  );
}

/**
 * Accounts: the register, and the tools to correct an account.
 *
 * The list loads on its own rather than waiting for a search. An operator
 * usually arrives here without a name in hand — "who signed up today", or the
 * account that just called about a deposit that never landed — and a search box
 * with nothing behind it answers neither.
 *
 * Both editors below can move real money or restate a financial record, so both
 * demand a reason, show the before and after, and are logged. That trail is the
 * difference between an operations tool and an unaudited key to the float.
 */
/* ----------------------------------------------------- new test account */
/**
 * Make a test account from here, flagged before it has ever been used.
 *
 * Signing up through the trader app makes an ordinary account that then has
 * to be found and flagged by hand, and the one time that is forgotten is the
 * time a test account gets treated as somebody's real one. Born flagged, it
 * is out of the solvency book, limited to withdrawing what it paid in, and
 * reachable by the test rig, with nothing to remember.
 */
function NewTestAccount({ onDone }: {
  onDone: (notice: string) => Promise<void>;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [demo, setDemo] = useState('10000');
  const [live, setLive] = useState('0');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const valid =
    /^[A-Za-z0-9_]{3,20}$/.test(username.trim()) &&
    phone.trim().length >= 9 &&
    password.length >= 8 &&
    reason.trim().length >= 3;

  const create = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const res = await call<{ user: { username: string } }>('/admin/users/test', {
        username: username.trim(),
        phone: phone.trim(),
        password,
        demoBalance: Number(demo) || 0,
        realBalance: Number(live) || 0,
        reason: reason.trim(),
      });
      setUsername(''); setPhone(''); setPassword(''); setReason('');
      setDemo('10000'); setLive('0'); setOpen(false);
      await onDone(res.user.username + ' created as a test account.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the account.');
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <section>
        <h2>New test account</h2>
        <p className="note nomargin">
          Creates an account already flagged for testing, so the test rig reaches it
          and it stays out of the solvency book.
        </p>
        <button className="btn" onClick={() => setOpen(true)}>New test account</button>
      </section>
    );
  }

  return (
    <section>
      <h2>New test account</h2>
      {error && <div className="err">{error}</div>}
      <div className="adjust">
        <div className="row">
          <label>
            Username
            <input value={username} onChange={(e) => { setUsername(e.target.value); setError(null); }} placeholder="tester04" />
          </label>
          <label>
            Phone
            <input value={phone} onChange={(e) => { setPhone(e.target.value); setError(null); }} placeholder="0712345678" />
          </label>
        </div>
        <div className="row">
          <label>
            Password
            <input type="password" value={password} onChange={(e) => { setPassword(e.target.value); setError(null); }} placeholder="at least 8 characters" />
          </label>
          <label>
            Reason
            <input value={reason} onChange={(e) => { setReason(e.target.value); setError(null); }} placeholder="e.g. testing the digits payout" />
          </label>
        </div>
        <div className="row">
          <label>
            Demo balance
            <input type="number" min={0} value={demo} onChange={(e) => setDemo(e.target.value)} />
          </label>
          <label>
            Live balance
            <input type="number" min={0} value={live} onChange={(e) => setLive(e.target.value)} />
          </label>
        </div>
        <div className="row">
          <button className="btn" disabled={!valid || busy} onClick={() => void create()}>
            {busy ? 'Creating…' : 'Create test account'}
          </button>
          <button className="btn ghost" disabled={busy} onClick={() => { setOpen(false); setError(null); }}>
            Cancel
          </button>
        </div>
      </div>
    </section>
  );
}

function Accounts(): JSX.Element {
  const [q, setQ] = useState('');
  const [users, setUsers] = useState<Account[] | null>(null);
  const [total, setTotal] = useState(0);
  const [detail, setDetail] = useState<AccountDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const list = useCallback(async (term: string) => {
    setBusy(true); setError(null);
    try {
      const res = await call<{ users: Account[]; total: number }>(
        '/admin/users' + (term.trim() ? '?q=' + encodeURIComponent(term.trim()) : '')
      );
      setUsers(res.users);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load accounts.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { void list(''); }, [list]);

  // Typing filters the register; an empty box shows all of it again.
  useEffect(() => {
    const id = window.setTimeout(() => void list(q), q ? 300 : 0);
    return () => window.clearTimeout(id);
  }, [q, list]);

  const open = useCallback(async (id: string) => {
    setBusy(true); setError(null);
    try {
      setDetail(await call<AccountDetail>('/admin/users/' + id));
      // The editors render below a list that can be several screens long, so
      // on a phone the tap would otherwise appear to do nothing at all.
      window.setTimeout(() => {
        document.getElementById('account-detail')?.scrollIntoView({
          behavior: 'smooth', block: 'start',
        });
      }, 60);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the account.');
    } finally {
      setBusy(false);
    }
  }, []);

  const afterChange = useCallback(async (message: string) => {
    setNotice(message);
    if (detail) await open(detail.user.id);
    await list(q);
  }, [detail, open, list, q]);

  const target = detail?.user;

  return (
    <>
      <NewTestAccount onDone={afterChange} />

      <section>
        <div className="acct-head">
          <h2>Accounts{users ? ' · ' + total : ''}</h2>
          <input
            className="acct-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter by username or phone"
            aria-label="Filter accounts"
          />
        </div>

        {error && <div className="err">{error}</div>}
        {notice && <div className="ok">{notice}</div>}

        {!users && !error && <p className="muted">Loading accounts…</p>}
        {users && busy && <p className="muted">Refreshing…</p>}
        {users && !busy && users.length === 0 && <p className="muted">No accounts matched.</p>}

        {/* Cards, not a table. The console is used on a phone, and a
            seven-column table there scrolls sideways with the action in the
            last column — the button was present the whole time and simply
            off-screen, which is the same as not existing. */}
        {users && users.length > 0 && (
          <div className="acct-list">
            {users.map((u) => {
              const isOpen = Boolean(target && target.id === u.id);
              return (
                <div className={'acct-card' + (isOpen ? ' is-open' : '')} key={u.id}>
                  <div className="ac-top">
                    <span className="ac-name">
                      {u.username}
                      {u.isAdmin && <span className="pill">admin</span>}
                    </span>
                    <span className="ac-phone">{u.phone}</span>
                  </div>

                  <div className="ac-figs">
                    <span className="k">Live balance</span>
                    <span className={'v' + (u.realBalance > 0 ? ' up' : '')}>{ksh(u.realBalance)}</span>
                    <span className="k">Demo</span>
                    <span className="v muted">{ksh(u.demoBalance)}</span>
                  </div>

                  <div className="ac-meta">
                    Joined {day(u.createdAt)} · seen {ago(u.lastSeenAt)} ago
                  </div>

                  <button
                    className={'btn ac-edit' + (isOpen ? ' ghost' : '')}
                    disabled={busy}
                    onClick={() => {
                      if (isOpen) { setDetail(null); return; }
                      void open(u.id);
                    }}
                  >
                    {isOpen ? 'Close' : 'Edit balance & figures'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {target && detail && (
        <>
          <section id="account-detail">
            <h2>
              {target.username}
              <button className="btn ghost sm close" onClick={() => setDetail(null)}>Close</button>
            </h2>
            <div className="grid">
              <Stat k="Live balance" v={ksh(target.realBalance)} />
              <Stat k="Demo balance" v={ksh(target.demoBalance)} />
              <Stat k="Deposited" v={ksh(Number(detail.statement?.deposits ?? 0))} />
              <Stat k="Withdrawn" v={ksh(Number(detail.statement?.withdrawals ?? 0))} />
              <Stat k="Trades" v={String(detail.statement?.realTrades ?? 0)} />
              <Stat
                k="Against paid in"
                v={ksh(Number(detail.statement?.netVsDeposits ?? 0))}
                tone={Number(detail.statement?.netVsDeposits ?? 0) >= 0 ? 'up' : 'down'}
              />
            </div>
            <p className="note nomargin">
              {target.phone} · joined {day(target.createdAt)} · last seen {ago(target.lastSeenAt)} ago
            </p>
          </section>

          <TestFlagEditor user={target} onDone={afterChange} />

          <BalanceEditor user={target} statement={detail.statement} onDone={afterChange} />

          {detail.statement && (
            <StatementEditor user={target} statement={detail.statement} onDone={afterChange} />
          )}

          <section>
            <h2>Money movements</h2>
            <div className="tw">
              <table>
                <thead>
                  <tr><th>When</th><th>Kind</th><th>Amount</th><th>Status</th><th>Reference</th></tr>
                </thead>
                <tbody>
                  {detail.transactions.length === 0 && (
                    <tr><td colSpan={5} className="muted">Nothing yet.</td></tr>
                  )}
                  {detail.transactions.map((t) => (
                    <tr key={t.id}>
                      <td>{ago(t.created_at)} ago</td>
                      <td>{t.kind === 'ADJUSTMENT' ? 'Manual ' + (t.result_code ?? '') : t.kind}</td>
                      <td>{ksh(Number(t.amount))}</td>
                      <td>{t.status}</td>
                      <td className="ref">{t.mpesa_receipt ?? t.reference}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {detail.adjustments.length > 0 && (
            <section>
              <h2>Balance adjustments</h2>
              <div className="tw">
                <table>
                  <thead>
                    <tr><th>When</th><th>Account</th><th>Amount</th><th>Balance</th><th>Reason</th></tr>
                  </thead>
                  <tbody>
                    {detail.adjustments.map((x) => (
                      <tr key={x.id}>
                        <td>{ago(x.created_at)} ago</td>
                        <td>{x.account_mode}</td>
                        <td className={Number(x.amount) >= 0 ? 'up' : 'down'}>
                          {Number(x.amount) >= 0 ? '+' : '−'}{ksh(Math.abs(Number(x.amount)))}
                        </td>
                        <td>{ksh(Number(x.balance_before))} to {ksh(Number(x.balance_after))}</td>
                        <td>{x.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {detail.statementEdits.length > 0 && (
            <section>
              <h2>Lifetime figure corrections</h2>
              <div className="tw">
                <table>
                  <thead>
                    <tr>
                      <th>When</th><th>Deposited</th><th>Withdrawn</th>
                      <th>Trades</th><th>Against paid in</th><th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.statementEdits.map((x) => {
                      const cell = (v: string | number | null): string =>
                        v === null ? 'records' : String(v);
                      return (
                        <tr key={x.id}>
                          <td>{ago(x.created_at)} ago</td>
                          <td>{cell(x.deposits)}</td>
                          <td>{cell(x.withdrawals)}</td>
                          <td>{cell(x.trades)}</td>
                          <td>{cell(x.net_vs_deposits)}</td>
                          <td>{x.reason}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ app */
export function App(): JSX.Element {
  const [state, setState] = useState<'checking' | 'out' | 'in'>('checking');

  const check = useCallback(async () => {
    try {
      const me = await call<{ user: { isAdmin: boolean } | null }>('/auth/me');
      setState(me.user?.isAdmin ? 'in' : 'out');
    } catch {
      setState('out');
    }
  }, []);

  useEffect(() => { void check(); }, [check]);

  if (state === 'checking') return <div className="gate"><div className="muted">…</div></div>;
  if (state === 'out') return <Login onIn={() => void check()} />;
  return <Dashboard onOut={() => setState('out')} />;
}

/* --------------------------------------------------------------- payments */
type PaymentsView = {
  provider: 'daraja' | 'intasend';
  environment: 'sandbox' | 'production';
  shortcode: string;
  shortcodeType: 'paybill' | 'till';
  initiatorName: string;
  enabled: boolean;
  saved: {
    consumerKey: boolean; consumerSecret: boolean; passkey: boolean;
    securityCredential: boolean; initiatorPassword: boolean; certificate: boolean;
  };
  deposits: boolean;
  withdrawals: boolean;
  missing: string[];
  missingForDeposits?: string[];
  missingForPayouts?: string[];
  blocker?: string | null;
  unreadable: boolean;
  callbackUrl: string;
  callbackReady: boolean;
  lastCheck: { at: string; ok: boolean | null; detail: string | null } | null;
  updatedAt: string | null;
  mock: boolean;
  awaitingResult: Array<{
    reference: string; user: string; amount: number; phone: string;
    createdAt: string; minutes: number; indeterminate: boolean;
  }>;
  history: Array<{
    id: string; fields: string[]; provider: string; environment: string;
    shortcode: string | null; enabled: boolean; reason: string;
    admin: string; createdAt: string;
  }>;
};

type CheckResult = {
  ok: boolean;
  steps: Array<{ name: string; ok: boolean; detail: string }>;
  summary: string;
};

/** A secret field: never shows a value back, only whether one is held. */
function Secret({ label, saved, value, onChange, hint }: {
  label: string;
  saved: boolean;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
}): JSX.Element {
  return (
    <label>
      {label} {saved ? <span className="pill">saved</span> : <span className="pill warn-pill">not set</span>}
      <input
        type="password"
        autoComplete="new-password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={saved ? 'leave blank to keep' : hint ?? ''}
      />
    </label>
  );
}

/**
 * The M-Pesa connection.
 *
 * Everything here used to be an environment variable on the host, which meant a
 * paybill could only be connected or corrected by whoever could reach the
 * hosting dashboard. The point of this panel is that the person running the
 * desk can do it: type the shortcode, save, and the trading service picks it up
 * within seconds with nothing restarted.
 *
 * Two deliberate frictions remain. Saving credentials does not switch payments
 * on — that is a separate, explicit act, because a half-entered paybill that
 * silently went live would fail every deposit at Safaricom where the error text
 * tells the trader nothing. And every change wants a reason, which is stored,
 * because this is the setting that decides where customers' money goes.
 */
function PaymentsPanel(): JSX.Element {
  const [d, setD] = useState<PaymentsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [check, setCheck] = useState<CheckResult | null>(null);

  const [environment, setEnvironment] = useState<'sandbox' | 'production'>('sandbox');
  const [shortcodeType, setShortcodeType] = useState<'paybill' | 'till'>('paybill');
  const [shortcode, setShortcode] = useState('');
  const [initiatorName, setInitiatorName] = useState('');
  const [consumerKey, setConsumerKey] = useState('');
  const [consumerSecret, setConsumerSecret] = useState('');
  const [passkey, setPasskey] = useState('');
  const [securityCredential, setSecurityCredential] = useState('');
  const [initiatorPassword, setInitiatorPassword] = useState('');
  const [certificate, setCertificate] = useState('');
  const [reason, setReason] = useState('');
  const [showPayout, setShowPayout] = useState(false);

  const [testPhone, setTestPhone] = useState('');
  const [testAmount, setTestAmount] = useState('1');
  const [confirmPrompt, setConfirmPrompt] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await call<PaymentsView>('/admin/payments');
      setD(next);
      setEnvironment(next.environment);
      setShortcodeType(next.shortcodeType);
      setShortcode(next.shortcode);
      setInitiatorName(next.initiatorName);
      // Once deposits are live, payouts are the only thing left to set up, so
      // the fields for it should not be behind a button an operator has to
      // know to look for.
      if (next.deposits && !next.withdrawals) setShowPayout(true);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the payment settings.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const clearSecrets = (): void => {
    setConsumerKey(''); setConsumerSecret(''); setPasskey('');
    setSecurityCredential(''); setInitiatorPassword(''); setCertificate('');
  };

  const save = async (enable?: boolean): Promise<void> => {
    if (reason.trim().length < 3) {
      setError('Give a reason for the change — it is stored against it.');
      return;
    }
    setBusy('save'); setError(null); setNotice(null); setCheck(null);
    try {
      const res = await call<{ deposits: boolean; withdrawals: boolean; missing: string[];
        missingForPayouts?: string[]; blocker?: string | null }>(
        '/admin/payments',
        {
          reason: reason.trim(),
          environment,
          shortcodeType,
          shortcode: shortcode.trim(),
          initiatorName: initiatorName.trim(),
          consumerKey: consumerKey.trim(),
          consumerSecret: consumerSecret.trim(),
          passkey: passkey.trim(),
          securityCredential: securityCredential.trim(),
          initiatorPassword: initiatorPassword.trim(),
          certificate: certificate.trim(),
          ...(enable === undefined ? {} : { enabled: enable }),
        }
      );
      // Say the one thing to do next. The old message pasted the whole
      // outstanding list after "nothing is live yet", so an operator whose
      // deposits were fully configured and merely switched off was told the
      // blockers were two payout credentials they did not need.
      setNotice(
        res.deposits
          ? 'Saved. Deposits are live' +
            (res.withdrawals
              ? ' and withdrawals are configured.'
              : '. Withdrawals also need ' + (res.missingForPayouts || []).join(' and ') + '.')
          : 'Saved, but deposits are not live: ' + (res.blocker ?? 'it is switched off') + '.'
      );
      setReason('');
      clearSecrets();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setBusy(null);
    }
  };

  const runCheck = async (): Promise<void> => {
    setBusy('check'); setError(null); setNotice(null);
    try {
      setCheck(await call<CheckResult>('/admin/payments/test', {}));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The check could not be run.');
    } finally {
      setBusy(null);
    }
  };

  const sendPrompt = async (): Promise<void> => {
    setBusy('prompt'); setError(null); setNotice(null);
    try {
      const res = await call<{ message: string; note: string }>('/admin/payments/prompt', {
        phone: testPhone.trim(),
        amount: Number(testAmount),
      });
      setNotice(res.message + ' ' + res.note);
      setConfirmPrompt(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The prompt could not be sent.');
    } finally {
      setBusy(null);
    }
  };

  if (!d) {
    return (
      <section>
        <h2>Payments</h2>
        {error ? <div className="err">{error}</div> : <p className="muted">Loading…</p>}
      </section>
    );
  }

  const live = d.deposits && d.environment === 'production';

  return (
    <>
      <section>
        <h2>M-Pesa</h2>

        {d.unreadable && (
          <div className="err">
            The saved credentials <b>cannot be decrypted</b>. JWT_SECRET or CREDENTIALS_KEY has
            changed since they were entered, so nothing can be sent to Safaricom. Enter them
            again below — the shortcode itself is unaffected.
          </div>
        )}
        {d.mock && (
          <div className="warn">
            <b>PAYMENTS_MOCK is on.</b> Deposits are credited without any money arriving.
            This must never be the case on the live platform.
          </div>
        )}
        {!d.enabled && !d.unreadable && (
          <div className="warn">
            M-Pesa is <b>switched off</b>. Deposits and withdrawals are refused with a message
            asking the trader to try again shortly. Save the credentials, check the connection,
            then switch it on.
          </div>
        )}
        {d.enabled && !d.deposits && (
          <div className="err">
            Switched on but incomplete, so every deposit is refused. Still missing:{' '}
            <b>{(d.missingForDeposits ?? d.missing).join(', ')}</b>.
          </div>
        )}
        {d.deposits && !d.withdrawals && (
          <div className="warn">
            Deposits are live. <b>Withdrawals are not</b> — they are authorised by an M-Pesa API
            operator rather than the passkey, and still need{' '}
            <b>{(d.missingForPayouts ?? []).join(' and ')}</b>. Traders can fund their accounts
            and trade; payout requests are held until this is finished.
          </div>
        )}
        {d.environment === 'sandbox' && d.enabled && (
          <div className="warn">
            This is Safaricom&apos;s <b>sandbox</b>. Prompts appear and settle, but no real money
            moves and nothing reaches your paybill.
          </div>
        )}
        {error && <div className="err">{error}</div>}
        {notice && <div className="ok">{notice}</div>}

        <div className="grid">
          <Stat k="Deposits" v={d.deposits ? 'Live' : 'Refused'} tone={d.deposits ? 'up' : 'down'} />
          <Stat k="Withdrawals" v={d.withdrawals ? 'Live' : 'Refused'} tone={d.withdrawals ? 'up' : 'down'} />
          <Stat k="Shortcode" v={d.shortcode || '—'} />
          <Stat
            k="Environment"
            v={d.environment === 'production' ? 'Production' : 'Sandbox'}
            tone={live ? 'up' : undefined}
          />
        </div>

        {d.lastCheck && (
          <p className={d.lastCheck.ok ? 'preview' : 'preview bad'}>
            Connection checked {ago(d.lastCheck.at)} ago: {d.lastCheck.detail}
          </p>
        )}

        <div className="adjust" style={{ marginTop: 14 }}>
          <div className="row">
            <label>
              Environment
              <select
                value={environment}
                onChange={(e) => setEnvironment(e.target.value as 'sandbox' | 'production')}
              >
                <option value="sandbox">Sandbox — test, no real money</option>
                <option value="production">Production — real money</option>
              </select>
            </label>
            <label>
              Type
              <select
                value={shortcodeType}
                onChange={(e) => setShortcodeType(e.target.value as 'paybill' | 'till')}
              >
                <option value="paybill">Paybill</option>
                <option value="till">Till / Buy Goods</option>
              </select>
            </label>
            <label>
              Shortcode
              <input
                inputMode="numeric"
                value={shortcode}
                onChange={(e) => setShortcode(e.target.value.replace(/\D/g, ''))}
                placeholder="e.g. 4123456"
              />
            </label>
          </div>

          <div className="row">
            <Secret
              label="Consumer key"
              saved={d.saved.consumerKey}
              value={consumerKey}
              onChange={setConsumerKey}
              hint="from the Daraja app"
            />
            <Secret
              label="Consumer secret"
              saved={d.saved.consumerSecret}
              value={consumerSecret}
              onChange={setConsumerSecret}
              hint="from the Daraja app"
            />
            <Secret
              label="Passkey"
              saved={d.saved.passkey}
              value={passkey}
              onChange={setPasskey}
              hint="Lipa na M-Pesa online passkey"
            />
          </div>

          <p className="note nomargin">
            These four are all a deposit needs. The consumer key and secret come from your app
            on developer.safaricom.co.ke; the passkey comes from the Lipa na M-Pesa Online
            product on the same shortcode. There is nothing to register at Safaricom&apos;s end
            for deposits — the callback address is sent with every prompt.
          </p>

          <button
            className={'btn sm' + (d.deposits && !d.withdrawals ? '' : ' ghost')}
            onClick={() => setShowPayout(!showPayout)}
          >
            {showPayout
              ? 'Hide payout settings'
              : d.deposits && !d.withdrawals
                ? 'Set up withdrawals'
                : 'Payout settings (withdrawals)'}
          </button>

          {showPayout && (
            <>
              <div className="row">
                <label>
                  Initiator name
                  <input
                    value={initiatorName}
                    onChange={(e) => setInitiatorName(e.target.value)}
                    placeholder="the B2C API operator username"
                  />
                </label>
                <Secret
                  label="Security credential"
                  saved={d.saved.securityCredential}
                  value={securityCredential}
                  onChange={setSecurityCredential}
                  hint="the generated string from the portal"
                />
              </div>
              <div className="row">
                <Secret
                  label="Initiator password"
                  saved={d.saved.initiatorPassword}
                  value={initiatorPassword}
                  onChange={setInitiatorPassword}
                  hint="only if you have no generated credential"
                />
                <label>
                  Safaricom certificate {d.saved.certificate
                    ? <span className="pill">saved</span>
                    : <span className="pill warn-pill">not set</span>}
                  {/* A textarea, not an input: a .cer is PEM across many
                      lines, and a single-line field silently strips every
                      newline on paste. The server repairs a flattened one
                      anyway, but there is no reason to break it first. */}
                  <textarea
                    rows={4}
                    spellCheck={false}
                    value={certificate}
                    onChange={(e) => setCertificate(e.target.value)}
                    placeholder="paste the whole .cer file, only if using the password"
                  />
                </label>
              </div>
              <p className="note nomargin">
                Withdrawals are authorised by a B2C API operator rather than by the passkey.
                Either paste the <b>security credential</b> Safaricom&apos;s portal generates —
                the shortest path — or give the initiator password together with their public
                certificate, and it is computed here. Deposits work without any of this; only
                withdrawals are held.
              </p>
            </>
          )}

          <div className="row">
            <label style={{ flex: '1 1 100%' }}>
              Reason
              <input
                value={reason}
                onChange={(e) => { setReason(e.target.value); setNotice(null); }}
                placeholder="e.g. connected the new paybill 4123456"
              />
            </label>
          </div>

          <div className="row">
            <button className="btn" disabled={busy !== null} onClick={() => void save()}>
              {busy === 'save' ? 'Saving…' : 'Save'}
            </button>
            <button className="btn ghost" disabled={busy !== null} onClick={() => void runCheck()}>
              {busy === 'check' ? 'Checking…' : 'Check connection'}
            </button>
            {d.enabled ? (
              <button className="btn ghost" disabled={busy !== null} onClick={() => void save(false)}>
                Switch M-Pesa off
              </button>
            ) : (
              <button className="btn" disabled={busy !== null} onClick={() => void save(true)}>
                Switch M-Pesa on
              </button>
            )}
          </div>

          <p className="note nomargin">
            A saved secret is never shown again, here or anywhere — leave a field blank to keep
            what is stored, or type <b>clear</b> to remove it. Saving does not switch payments
            on; that is the separate button, and it is refused until the four deposit fields are
            all present.
          </p>
        </div>
      </section>

      {check && (
        <section>
          <h2>Connection check</h2>
          <div className={check.ok ? 'ok' : 'err'}>{check.summary}</div>
          <div className="tw">
            <table>
              <thead><tr><th>Step</th><th>Result</th><th>Detail</th></tr></thead>
              <tbody>
                {check.steps.map((s) => (
                  <tr key={s.name}>
                    <td>{s.name}</td>
                    <td>{s.ok ? 'OK' : 'Failed'}</td>
                    <td>{s.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="note">
            The check proves the keys authenticate and that the shortcode and passkey are
            accepted. It cannot prove the paybill is yours and live for this app — only a real
            prompt shows that.
          </p>
        </section>
      )}

      <section>
        <h2>Send a real test prompt</h2>
        <p className="note nomargin">
          This collects a real amount into your own shortcode. It is the only complete proof
          that the paybill is live. The money lands in the paybill and is credited to no
          trading account.
        </p>
        <div className="adjust" style={{ marginTop: 10 }}>
          <div className="row">
            <label>
              Phone
              <input
                inputMode="tel"
                value={testPhone}
                onChange={(e) => { setTestPhone(e.target.value); setConfirmPrompt(false); }}
                placeholder="0712345678"
              />
            </label>
            <label>
              Amount (KSh)
              <input
                inputMode="numeric"
                value={testAmount}
                onChange={(e) => { setTestAmount(e.target.value.replace(/\D/g, '')); setConfirmPrompt(false); }}
                placeholder="1"
              />
            </label>
          </div>
          {confirmPrompt ? (
            <div className="confirm">
              <p>
                Send an M-Pesa prompt for <b>{ksh(Number(testAmount) || 0)}</b> to{' '}
                <b>{testPhone}</b>? Paying it moves real money into shortcode {d.shortcode}.
              </p>
              <div className="row">
                <button className="btn" disabled={busy !== null} onClick={() => void sendPrompt()}>
                  {busy === 'prompt' ? 'Sending…' : 'Yes, send it'}
                </button>
                <button className="btn ghost" onClick={() => setConfirmPrompt(false)}>Cancel</button>
              </div>
            </div>
          ) : (
            <button
              className="btn ghost"
              disabled={!testPhone.trim() || !Number(testAmount) || !d.deposits}
              onClick={() => setConfirmPrompt(true)}
            >
              Send test prompt
            </button>
          )}
          {!d.deposits && (
            <p className="note nomargin">Switch M-Pesa on first — a prompt cannot be sent while it is off.</p>
          )}
        </div>
      </section>

      <section>
        <h2>Callback address</h2>
        {d.callbackReady ? (
          <>
            <p className="preview" style={{ wordBreak: 'break-all' }}>{d.callbackUrl}</p>
            <p className="note nomargin">
              Safaricom is given this with every request, so deposits need nothing registered at
              their end. The secret segment is what keeps the address unguessable; it is stored
              with the rest of the configuration and travels with the platform.
            </p>
          </>
        ) : (
          <div className="warn">
            No callback address yet — PUBLIC_URL is not set on the trading service, so Safaricom
            has nowhere to answer. Deposits are refused until it is.
          </div>
        )}
      </section>

      {d.awaitingResult.length > 0 && (
        <section>
          <h2>Payouts awaiting Safaricom&apos;s result</h2>
          <div className="warn">
            Safaricom has not answered on {d.awaitingResult.length}{' '}
            {d.awaitingResult.length === 1 ? 'payout' : 'payouts'}. These are <b>not</b> refunded
            automatically, because a B2C result cannot be read back and the money may already
            have gone out. Check the M-Pesa statement, then settle each one here.
          </div>
          <div className="tw">
            <table>
              <thead>
                <tr><th>Reference</th><th>Trader</th><th>Amount</th><th>To</th><th>Waiting</th><th /></tr>
              </thead>
              <tbody>
                {d.awaitingResult.map((p) => (
                  <PendingPayout key={p.reference} p={p} onDone={() => void load()} />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {d.history.length > 0 && (
        <section>
          <h2>Changes</h2>
          <div className="tw">
            <table>
              <thead>
                <tr><th>When</th><th>Changed</th><th>Shortcode</th><th>On</th><th>By</th><th>Reason</th></tr>
              </thead>
              <tbody>
                {d.history.map((h) => (
                  <tr key={h.id}>
                    <td>{ago(h.createdAt)} ago</td>
                    <td>{h.fields.join(', ')}</td>
                    <td>{h.shortcode ?? '—'}</td>
                    <td>{h.enabled ? 'yes' : 'no'}</td>
                    <td>{h.admin}</td>
                    <td>{h.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="note">
            Which fields changed, never their values. A credential history in plain text would be
            worse than no history at all.
          </p>
        </section>
      )}
    </>
  );
}

/**
 * One payout with no result, and the two ways out of it.
 *
 * Marking it paid needs the receipt from the statement, so the record points at
 * the line it was settled from rather than at somebody's recollection.
 */
function PendingPayout({ p, onDone }: {
  p: { reference: string; user: string; amount: number; phone: string; minutes: number; indeterminate: boolean };
  onDone: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<'paid' | 'failed'>('paid');
  const [receipt, setReceipt] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await call('/admin/payments/payouts/' + encodeURIComponent(p.reference) + '/resolve', {
        outcome,
        receipt: receipt.trim(),
        reason: reason.trim(),
      });
      setOpen(false);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not settle it.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <tr>
        <td>{p.reference}</td>
        <td>{p.user}</td>
        <td>{ksh(p.amount)}</td>
        <td>{p.phone}</td>
        <td>{p.indeterminate ? 'timed out' : p.minutes + 'm'}</td>
        <td>
          <button className="btn ghost sm" onClick={() => setOpen(!open)}>
            {open ? 'Close' : 'Settle'}
          </button>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={6}>
            {error && <div className="err">{error}</div>}
            <div className="adjust">
              <div className="row">
                <label>
                  What the statement shows
                  <select value={outcome} onChange={(e) => setOutcome(e.target.value as 'paid' | 'failed')}>
                    <option value="paid">It was paid — close it as sent</option>
                    <option value="failed">It never went out — refund the trader</option>
                  </select>
                </label>
                {outcome === 'paid' && (
                  <label>
                    M-Pesa receipt
                    <input
                      value={receipt}
                      onChange={(e) => setReceipt(e.target.value.toUpperCase())}
                      placeholder="e.g. QKA81LK5CY"
                    />
                  </label>
                )}
                <label>
                  Note
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="e.g. found on the 14:02 statement line"
                  />
                </label>
              </div>
              <button
                className="btn"
                disabled={busy || reason.trim().length < 3 || (outcome === 'paid' && !receipt.trim())}
                onClick={() => void submit()}
              >
                {busy ? 'Settling…' : outcome === 'paid' ? 'Close as paid' : 'Refund the trader'}
              </button>
              <p className="note nomargin">
                {outcome === 'paid' ? (
                  <>
                    Closing it as paid leaves {ksh(p.amount)} off {p.user}&apos;s balance, where it
                    already is. Do this only once the statement shows the money left.
                  </>
                ) : (
                  <>
                    Refunding returns {ksh(p.amount)} to {p.user}. Do this only once the statement
                    shows the money did <b>not</b> leave — if it did, the platform has paid twice.
                  </>
                )}{' '}
                Neither can be undone from here.
              </p>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}


type MailView = {
  enabled: boolean;
  host: string | null;
  port: number;
  secure: boolean;
  username: string | null;
  fromName: string;
  fromEmail: string | null;
  replyTo: string | null;
  hasPassword: boolean;
  ready: boolean;
};

/**
 * The mailbox the platform sends from.
 *
 * Mail is the only channel that reaches a trader after they close the app, and
 * until this existed the platform had none: a withdrawal could be paid and the
 * person would learn about it only by opening the app and looking. The details
 * live here rather than in environment variables so changing mailbox does not
 * need a redeploy.
 *
 * The password is write-only. It is never sent back — the panel is told only
 * whether one is stored — so leaving the field blank keeps what is saved.
 */
/* ------------------------------------------------- real-estate gateway */
type EstateView = {
  pull: { registeredAt?: string | null; nominated?: string | null; lastAt?: string | null; lastResult?: string | null; found?: number } | null;
  utilityTopup: {
    on: boolean;
    recent: Array<{ id: string; kind: 'estate' | 'trader'; amount: number; status: string; note: string | null; created_at: string }>;
  } | null;
  balance: { status: 'asked' | 'ok' | 'failed'; at: string; message?: string; accounts?: Array<{ name: string; available: number }> } | null;
  publicBase: string;
  publicBaseOk: boolean;
  enabled: boolean;
  key: { hint: string | null; createdAt: string | null } | null;
  connectedAt: string | null;
  marketsync: string | null;
  paybill: { registeredAt: string | null; result: string | null; confirmUrl: string; validateUrl: string };
  gatewayUrl: string;
  totals: { received: number; relaying: number; paidOut: number; inFlight: number; available: number; unclaimed: number; charges?: number };
  recent: Array<{ id: string; direction: 'in' | 'out'; kind: string; status: string; amount: number; receipt: string | null; account: string | null; note: string | null; createdAt: string }>;
};

/**
 * FPESA MarketSync's rent goes through this paybill but is never trading
 * money: it has its own ledger, and payouts are refused beyond what rent
 * brought in. This is where it is connected and watched.
 */
function EstatePanel(): JSX.Element {
  const [d, setD] = useState<EstateView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [rc, setRc] = useState({ receipt: '', account: '' });
  const [nominated, setNominated] = useState('');

  const load = useCallback(async () => {
    try { setD(await call<EstateView>('/admin/estate')); setError(null); }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not load the gateway.'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (what: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(what); setError(null); setNotice(null);
    try { await fn(); await load(); }
    catch (err) { setError(err instanceof Error ? err.message : 'That did not work.'); }
    finally { setBusy(null); }
  };

  if (!d) return <section><h2>Real estate (FPESA MarketSync)</h2>{error ? <div className="err">{error}</div> : <div className="muted">Loading…</div>}</section>;
  const t = d.totals;
  const statusLabel: Record<string, string> = {
    relaying: 'Sending to MarketSync', claimed: 'Rent', not_ours: 'Not MarketSync\'s', prompted: 'Prompt sent',
    declined: 'Prompt not paid', merged: 'Counted once', reserved: 'Starting', pending: 'With Safaricom',
    sent: 'Paid out', failed: 'Not sent', unknown: 'Check statement',
    verifying: 'Checking with Safaricom', rejected: 'Not confirmed',
  };

  return (
    <section>
      <h2>Real estate (FPESA MarketSync)</h2>
      <p className="note nomargin">
        Rent for FPESA MarketSync is paid into this paybill and its bank payouts leave from it, but it
        is kept apart: it never touches trader balances or the book, and a payout is refused if rent
        already received does not cover it.
      </p>
      {!d.publicBaseOk && <div className="err">The trading site address <b>{d.publicBase}</b> does not answer, so the addresses below would not work. Check UPSTREAM_URL on the console deployment before registering anything.</div>}
      {!d.enabled && <div className="warn">The gateway is <b>off</b>. MarketSync can connect, but prompts and payouts are refused and paybill rent waits here until it is switched on.</div>}
      {error && <div className="err">{error}</div>}
      {notice && <div className="ok">{notice}</div>}

      <div className="grid">
        <Stat k="Rent on hand" v={'KSh ' + kes.format(t.available)} tone={t.available > 0 ? 'up' : undefined} />
        <Stat k="Rent received" v={'KSh ' + kes.format(t.received)} />
        <Stat k="Paid out" v={'KSh ' + kes.format(t.paidOut)} />
        <Stat k="In flight" v={'KSh ' + kes.format(t.inFlight)} />
        <Stat k="Safaricom charges" v={'KSh ' + kes.format(t.charges ?? 0)} />
      </div>
      <div className="adjust" style={{ marginTop: 12 }}>
        <div className="row" style={{ alignItems: 'center' }}>
          <div style={{ flex: '1 1 260px' }}>
            <b>Paybill accounts at Safaricom</b>
            <p className="note nomargin">Bank payouts (B2B) are paid from the <b>Working</b> account; phone payouts (B2C) from the <b>Utility</b> account, where paybill payments land.</p>
          </div>
          <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('balance', async () => {
            await call('/admin/estate/balance', {});
            setNotice('Asked Safaricom — the answer takes a few seconds.');
            setTimeout(() => void load(), 5000);
          })}>{busy === 'balance' ? 'Asking…' : 'Check balance'}</button>
        </div>
        {d.balance?.status === 'ok' && (
          <div className="grid">
            {(d.balance.accounts ?? []).map((a) => <Stat key={a.name} k={a.name} v={'KSh ' + kes.format(a.available)} />)}
          </div>
        )}
        {d.balance?.status === 'asked' && <p className="note nomargin">Waiting for Safaricom… ({ago(d.balance.at)} ago)</p>}
        {d.balance?.status === 'failed' && <p className="preview bad">{d.balance.message}</p>}
        {d.balance?.status === 'ok' && <p className="note nomargin">Checked {ago(d.balance.at)} ago.</p>}

        <p className="note nomargin" style={{ marginTop: 10 }}>
          Money reaches Working only by Safaricom&apos;s automatic transfer (they set it up on request), or by hand in
          the M-Pesa portal. Until then bank payouts wait and are tried again.
        </p>
        {d.utilityTopup && (
          <>
            <div className="row" style={{ alignItems: 'center', marginTop: 12 }}>
              <div style={{ flex: '1 1 260px' }}>
                <b>Keep phone payouts working: {d.utilityTopup.on ? 'on' : 'off'}</b>
                <p className="note nomargin">
                  When a trader withdrawal or an M-Pesa payout is refused because Utility is short, what it needs is
                  moved back from Working and the payout is sent again, once.
                </p>
              </div>
              <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('utility', async () => {
                await call('/admin/estate/utility-topup', { on: !d.utilityTopup?.on });
                setNotice(d.utilityTopup?.on ? 'Automatic top-up switched off.' : 'Automatic top-up switched on.');
              })}>{busy === 'utility' ? 'Saving…' : d.utilityTopup.on ? 'Switch off' : 'Switch on'}</button>
            </div>
            {d.utilityTopup.recent.map((x) => (
              <p key={x.id} className={x.status === 'failed' || x.status === 'unknown' ? 'preview bad' : 'preview'}>
                {ago(x.created_at)} ago · {x.kind === 'trader' ? 'Trader withdrawal' : 'MarketSync payout'} · KSh {kes.format(x.amount)}: {x.note ?? 'Waiting for Safaricom'}
              </p>
            ))}
          </>
        )}
      </div>

      {t.unclaimed > 0 && <p className="preview bad">KSh {kes.format(t.unclaimed)} came into the paybill with an account that is neither a trading reference nor MarketSync rent. It is listed below.</p>}

      <div className="adjust" style={{ marginTop: 14 }}>
        <div className="row">
          <label>Gateway address (paste in MarketSync)<input readOnly value={d.gatewayUrl} onFocus={(e) => e.currentTarget.select()} /></label>
          <label>Connect key<input readOnly value={newKey ?? (d.key ? '•••• ' + (d.key.hint ?? '') : 'none yet')} onFocus={(e) => e.currentTarget.select()} /></label>
        </div>
        {newKey && <div className="warn">Copy this key now and paste it in the MarketSync admin console (M-Pesa → Through FPESA Markets). It is not shown again.</div>}
        <p className="note nomargin">
          {d.connectedAt ? <>MarketSync connected {ago(d.connectedAt)} ago from <b>{d.marketsync}</b>.</> : 'MarketSync has not connected yet.'}
        </p>
        <div className="row">
          <button className="btn sm" disabled={!!busy} onClick={() => void act('key', async () => {
            if (d.key && !window.confirm('Make a new key? MarketSync stops working until the new one is pasted there.')) return;
            const k = await call<{ key: string }>('/admin/estate/key', {});
            setNewKey(k.key);
          })}>{busy === 'key' ? 'Making…' : d.key ? 'Make a new key' : 'Make the connect key'}</button>
          <button className={'btn sm' + (d.enabled ? ' ghost' : '')} disabled={!!busy} onClick={() => void act('enable', async () => {
            if (!d.enabled && !window.confirm('Switch the gateway on? MarketSync can then send M-Pesa prompts and bank payouts from this paybill (payouts only up to the rent received).')) return;
            await call('/admin/estate/enable', { on: !d.enabled });
            setNotice(d.enabled ? 'Gateway switched off.' : 'Gateway switched on.');
          })}>{busy === 'enable' ? 'Saving…' : d.enabled ? 'Switch off' : 'Switch on'}</button>
        </div>

        <h3 style={{ marginTop: 18 }}>Paybill payments (C2B)</h3>
        <p className="note nomargin">
          For tenants paying through the paybill menu, Safaricom must send each payment here. Trading
          references stay with trading; everything else is offered to MarketSync.
        </p>
        <div className="row">
          <label>Confirmation URL<input readOnly value={d.paybill.confirmUrl} onFocus={(e) => e.currentTarget.select()} /></label>
          <label>Validation URL<input readOnly value={d.paybill.validateUrl} onFocus={(e) => e.currentTarget.select()} /></label>
        </div>
        {d.paybill.result && <p className={d.paybill.registeredAt ? 'preview' : 'preview bad'}>{d.paybill.result}</p>}
        <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('register', async () => {
          const r = await call<{ ok: boolean; message: string }>('/admin/estate/register', {});
          if (r.ok) setNotice(r.message); else setError(r.message);
        })}>{busy === 'register' ? 'Asking Safaricom…' : 'Register these with Safaricom'}</button>

        <h3 style={{ marginTop: 18 }}>Backup: ask Safaricom for payments (Pull)</h3>
        <p className="note nomargin">
          If Safaricom does not send paybill notices, the gateway can ask instead: every minute it fetches the
          paybill&apos;s latest payments and records any it has not seen (trading ones stay with trading).
          It needs the paybill&apos;s nominated M-Pesa number, and Safaricom may need to enable Pull for your app.
        </p>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <label>Nominated M-Pesa number<input inputMode="tel" value={nominated} onChange={(e) => setNominated(e.target.value.replace(/[^0-9+]/g, '').slice(0, 13))} placeholder={d.pull?.nominated ?? 'e.g. 0712345678'} /></label>
          <button className="btn sm" disabled={!!busy || nominated.replace(/\D/g, '').length < 9} onClick={() => void act('pull', async () => {
            const r = await call<{ registeredAt?: string | null; lastResult?: string }>('/admin/estate/pull/register', { nominated });
            if (r.registeredAt) setNotice(r.lastResult ?? 'Registered'); else setError(r.lastResult ?? 'Not registered');
          })}>{busy === 'pull' ? 'Asking…' : d.pull?.registeredAt ? 'Register again' : 'Turn on'}</button>
          {d.pull?.registeredAt && <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('pullrun', async () => {
            const r = await call<{ tried: number; found: number }>('/admin/estate/pull/run', {});
            setNotice('Checked ' + r.tried + ' payments, ' + r.found + ' new.');
          })}>{busy === 'pullrun' ? 'Checking…' : 'Check now'}</button>}
        </div>
        {d.pull?.lastResult && <p className={d.pull.registeredAt ? 'preview' : 'preview bad'}>{d.pull.registeredAt ? 'On' : 'Off'}{d.pull.lastAt ? ' · ' + ago(d.pull.lastAt) + ' ago' : ''}: {d.pull.lastResult}</p>}

        <h3 style={{ marginTop: 18 }}>Recover a payment by receipt</h3>
        <p className="note nomargin">
          A tenant paid but nothing arrived? Enter the receipt from their M-Pesa SMS and the account they used.
          FPESA Markets asks Safaricom about that receipt; only if Safaricom confirms it was paid into this paybill
          is it recorded as rent and sent to MarketSync, with Safaricom&apos;s amount.
        </p>
        <div className="row">
          <label>M-Pesa receipt<input value={rc.receipt} onChange={(e) => setRc({ ...rc, receipt: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })} placeholder="e.g. SLK7Q2M4XP" /></label>
          <label>Account the tenant used<input value={rc.account} onChange={(e) => setRc({ ...rc, account: e.target.value.toUpperCase() })} placeholder="e.g. KA27A20" /></label>
        </div>
        <button className="btn sm" disabled={!!busy || rc.receipt.length < 8 || !rc.account.trim()} onClick={() => void act('claim', async () => {
          const r = await call<{ status: string; note?: string }>('/admin/estate/claim', rc);
          setNotice(r.note ?? 'Asked Safaricom. The answer takes a few seconds — refresh the list below.');
          setRc({ receipt: '', account: '' });
          setTimeout(() => void load(), 6000);
        })}>{busy === 'claim' ? 'Asking Safaricom…' : 'Check with Safaricom'}</button>
      </div>

      {d.recent.length > 0 && (
        <div className="scroll" style={{ marginTop: 12 }}>
          <table>
            <thead><tr><th>When</th><th></th><th>Amount</th><th>Account</th><th>Status</th><th>Note</th><th></th></tr></thead>
            <tbody>
              {d.recent.map((r) => (
                <tr key={r.id}>
                  <td>{new Date(r.createdAt).toLocaleString('en-KE')}</td>
                  <td>{r.direction === 'in' ? (r.kind === 'stk' ? 'Prompt' : 'Paybill') : 'Payout'}</td>
                  <td>{kes.format(r.amount)}</td>
                  <td>{r.account ?? '—'}{r.receipt ? ' · ' + r.receipt : ''}</td>
                  <td>{statusLabel[r.status] ?? r.status}</td>
                  <td>{r.note ?? ''}</td>
                  <td>
                    {r.direction === 'out' && (r.status === 'unknown' || r.status === 'pending') && (
                      <>
                        <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('r' + r.id, async () => {
                          if (!window.confirm('Mark this payout as paid? Only if it is on the M-Pesa statement.')) return;
                          await call('/admin/estate/resolve', { id: r.id, outcome: 'sent', note: 'Seen on the statement' });
                        })}>Paid</button>{' '}
                        <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('r' + r.id, async () => {
                          if (!window.confirm('Mark this payout as not sent? Only if it is NOT on the M-Pesa statement.')) return;
                          await call('/admin/estate/resolve', { id: r.id, outcome: 'failed', note: 'Not on the statement' });
                        })}>Not sent</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function MailPanel(): JSX.Element {
  const [d, setD] = useState<MailView | null>(null);
  const [missing, setMissing] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const [host, setHost] = useState('');
  const [port, setPort] = useState('587');
  const [secure, setSecure] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [fromName, setFromName] = useState('Fpesa');
  const [fromEmail, setFromEmail] = useState('');
  const [replyTo, setReplyTo] = useState('');
  const [testTo, setTestTo] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await call<{ mail: MailView; missing: string[] }>('/admin/mail');
      setD(next.mail);
      setMissing(next.missing);
      setHost(next.mail.host ?? '');
      setPort(String(next.mail.port));
      setSecure(next.mail.secure);
      setUsername(next.mail.username ?? '');
      setFromName(next.mail.fromName);
      setFromEmail(next.mail.fromEmail ?? '');
      setReplyTo(next.mail.replyTo ?? '');
      if (!next.mail.ready) setOpen(true);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the mail settings.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = async (patch: Record<string, unknown>, what: string): Promise<void> => {
    setBusy(what);
    setNotice(null);
    setError(null);
    try {
      const next = await call<{ mail: MailView; missing: string[] }>('/admin/mail', patch);
      setD(next.mail);
      setMissing(next.missing);
      setPassword('');
      setNotice('Saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setBusy(null);
    }
  };

  const sendTestMail = async (): Promise<void> => {
    setBusy('test');
    setNotice(null);
    setError(null);
    try {
      await call<{ sent: boolean }>('/admin/mail/test', { to: testTo.trim() });
      setNotice('Test sent to ' + testTo.trim() + '. Check that mailbox.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The test could not be sent.');
    } finally {
      setBusy(null);
    }
  };

  if (!d) return <section className="card"><h2>Email</h2><div className="muted">Loading…</div></section>;

  return (
    <section className="card">
      <h2>Email</h2>
      <p className="muted">
        Sent when someone opens an account and when a withdrawal has actually been paid.
      </p>

      <div className="rows">
        <div className="row">
          <span>Status</span>
          <strong className={d.enabled && d.ready ? 'ok' : 'warn'}>
            {!d.enabled ? 'Switched off' : d.ready ? 'Live' : 'Incomplete'}
          </strong>
        </div>
        <div className="row">
          <span>From</span>
          <strong>{d.fromEmail ? d.fromName + ' <' + d.fromEmail + '>' : '—'}</strong>
        </div>
        <div className="row">
          <span>Server</span>
          <strong>{d.host ? d.host + ':' + d.port : '—'}</strong>
        </div>
        <div className="row">
          <span>Password</span>
          <strong>{d.hasPassword ? 'Stored' : 'Not set'}</strong>
        </div>
      </div>

      {!d.ready && missing.length > 0 && (
        <p className="warn">Still missing: {missing.join(', ')}.</p>
      )}

      {error && <p className="err">{error}</p>}
      {notice && <p className="ok">{notice}</p>}

      <button className="btn ghost" onClick={() => setOpen((v) => !v)}>
        {open ? 'Hide mailbox settings' : 'Mailbox settings'}
      </button>

      {open && (
        <div className="adjust">
          <h3 className="sub">Mailbox</h3>
          <label>
            Server address
            <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="smtp.yourhost.com" />
          </label>
          <label>
            Port
            <input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" />
          </label>
          <label className="check">
            <input type="checkbox" checked={secure} onChange={(e) => setSecure(e.target.checked)} />
            {/* 465 is implicit TLS; 587 starts plain and upgrades. Ticking this
                on 587 is the usual cause of a mailbox that will not connect. */}
            Connect over TLS directly (tick this only for port 465)
          </label>
          <label>
            Mailbox username
            <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="info@yourdomain.com" autoComplete="off" />
          </label>
          <label>
            Mailbox password
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={d.hasPassword ? 'Stored — leave blank to keep it' : 'Password for that mailbox'}
              autoComplete="new-password"
            />
          </label>

          <h3 className="sub">What traders see</h3>
          <label>
            Sender name
            <input value={fromName} onChange={(e) => setFromName(e.target.value)} placeholder="Fpesa" />
          </label>
          <label>
            From address
            <input value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} placeholder="info@yourdomain.com" />
          </label>
          <label>
            Reply-to address (optional)
            <input value={replyTo} onChange={(e) => setReplyTo(e.target.value)} placeholder="support@yourdomain.com" />
          </label>

          <button
            className="btn"
            disabled={busy !== null}
            onClick={() =>
              void save(
                {
                  host,
                  port: Number(port),
                  secure,
                  username,
                  // Only sent when something was typed, so saving a port
                  // change does not clear a working password.
                  ...(password ? { password } : {}),
                  fromName,
                  fromEmail,
                  replyTo,
                },
                'save'
              )
            }
          >
            {busy === 'save' ? 'Saving…' : 'Save mailbox'}
          </button>

          <h3 className="sub">Test</h3>
          <p className="muted">
            Proves the mailbox works without involving a trader.
          </p>
          <label>
            Send a test to
            <input value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="you@example.com" />
          </label>
          <button className="btn ghost" disabled={busy !== null || !testTo.trim()} onClick={() => void sendTestMail()}>
            {busy === 'test' ? 'Sending…' : 'Send test'}
          </button>

          <h3 className="sub">Switch</h3>
          <p className="muted">
            {d.enabled
              ? 'Mail is on. Switching it off stops sign-up and withdrawal mail; nothing else changes.'
              : 'Mail is off. Nothing is sent until this is on and the mailbox is complete.'}
          </p>
          <button
            className={'btn' + (d.enabled ? ' ghost' : '')}
            disabled={busy !== null}
            onClick={() => void save({ enabled: !d.enabled }, 'toggle')}
          >
            {busy === 'toggle' ? 'Working…' : d.enabled ? 'Switch email off' : 'Switch email on'}
          </button>
        </div>
      )}

      <MailTemplates />
    </section>
  );
}

type TemplateView = {
  key: 'welcome' | 'withdrawal_paid';
  subject: string;
  heading: string;
  body: string;
  updatedAt: string | null;
  placeholders: { token: string; means: string }[];
  isDefault: boolean;
};

const TEMPLATE_TITLE: Record<TemplateView['key'], { name: string; when: string }> = {
  welcome: { name: 'Account opened', when: 'Sent once, right after someone registers with an email address.' },
  withdrawal_paid: {
    name: 'Withdrawal paid',
    when: 'Sent when M-Pesa confirms the money has left — never on the request itself.',
  },
};

/**
 * What each message says, and the editor for it.
 *
 * The amount, destination and receipt number on a payout are not editable and
 * are not shown here as text: they are rendered from the transaction when the
 * message is sent. That is deliberate — the wording belongs to the operator,
 * but a receipt has to agree with the ledger, and wording that could
 * contradict it would be a receipt for money that moved differently.
 */
function MailTemplates(): JSX.Element {
  const [list, setList] = useState<TemplateView[] | null>(null);
  const [openKey, setOpenKey] = useState<TemplateView['key'] | null>(null);
  const [draft, setDraft] = useState<{ subject: string; heading: string; body: string }>({
    subject: '', heading: '', body: '',
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await call<{ templates: TemplateView[] }>('/admin/mail/templates');
      setList(next.templates);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the messages.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const edit = (t: TemplateView): void => {
    setOpenKey(t.key === openKey ? null : t.key);
    setDraft({ subject: t.subject, heading: t.heading, body: t.body });
    setNotice(null);
    setError(null);
  };

  const put = async (key: TemplateView['key'], payload: Record<string, unknown>, what: string): Promise<void> => {
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      await call<{ template: TemplateView }>('/admin/mail/templates/' + key, payload);
      await load();
      setNotice(what === 'reset' ? 'Put back the way it shipped.' : 'Saved.');
      if (what === 'reset') setOpenKey(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the message.');
    } finally {
      setBusy(null);
    }
  };

  if (!list) return <></>;

  return (
    <div className="tpl-list">
      <h3 className="sub">The messages it sends</h3>

      {error && <p className="err">{error}</p>}
      {notice && <p className="ok">{notice}</p>}

      {list.map((t) => {
        const meta = TEMPLATE_TITLE[t.key];
        const isOpen = openKey === t.key;
        return (
          <article className="tpl" key={t.key}>
            <header className="tpl-head">
              <div>
                <strong>{meta.name}</strong>
                {!t.isDefault && <span className="tpl-tag">edited</span>}
                <div className="muted">{meta.when}</div>
              </div>
              <button className="btn ghost" onClick={() => edit(t)}>
                {isOpen ? 'Close' : 'Edit'}
              </button>
            </header>

            {!isOpen && (
              <div className="tpl-preview">
                <div className="tpl-subject">{t.subject}</div>
                <div className="tpl-heading">{t.heading}</div>
                <div className="tpl-body">{t.body}</div>
                {t.key === 'withdrawal_paid' && (
                  <div className="tpl-fixed">
                    Plus a table of the amount, the number it went to and the M-Pesa receipt,
                    taken from the transaction.
                  </div>
                )}
              </div>
            )}

            {isOpen && (
              <div className="adjust">
                <label>
                  Subject line
                  <input
                    value={draft.subject}
                    onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
                  />
                </label>
                <label>
                  Heading
                  <input
                    value={draft.heading}
                    onChange={(e) => setDraft({ ...draft, heading: e.target.value })}
                  />
                </label>
                <label>
                  Message
                  <textarea
                    rows={9}
                    value={draft.body}
                    onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                  />
                </label>

                {t.placeholders.length > 0 && (
                  <div className="tpl-tokens">
                    <span className="muted">You can use:</span>
                    {t.placeholders.map((ph) => (
                      <button
                        type="button"
                        key={ph.token}
                        className="tok"
                        title={ph.means}
                        onClick={() => setDraft({ ...draft, body: draft.body + ph.token })}
                      >
                        {ph.token}
                      </button>
                    ))}
                  </div>
                )}

                <p className="muted">
                  Every message keeps the Fpesa header and the line about losing your stake —
                  those are added when it is sent, so an edit here cannot drop them.
                </p>

                <div className="tpl-actions">
                  <button
                    className="btn"
                    disabled={busy !== null}
                    onClick={() => void put(t.key, draft, 'save-' + t.key)}
                  >
                    {busy === 'save-' + t.key ? 'Saving…' : 'Save message'}
                  </button>
                  {!t.isDefault && (
                    <button
                      className="btn ghost"
                      disabled={busy !== null}
                      onClick={() => void put(t.key, { reset: true }, 'reset')}
                    >
                      Reset to original
                    </button>
                  )}
                </div>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
