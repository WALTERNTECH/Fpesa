import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api, ApiError } from '../lib/api';
import { marketSocket, type ServerMessage } from '../lib/ws';
import type {
  AccountMode,
  Direction,
  PlatformConfig,
  Quote,
  Trade,
  User,
  DeskState,
  Run,
  Instrument,
  MarketSummary,
  ScanResult,
  TradeType,
  DigitalQuote,
  DigitalWinRate,
  DigitsQuote,
  DigitTicket,
  DigitMarket,
  ScanReport,
  TradeBusy,
} from '../lib/types';

export type Toast = {
  id: number;
  tone: 'info' | 'win' | 'lose';
  icon: string;
  title: string;
  detail?: string;
};

type ModalKind = 'login' | 'register' | 'deposit' | 'withdraw' | 'auto' | 'history' | null;

type AppValue = {
  ready: boolean;
  config: PlatformConfig;
  user: User | null;
  quote: Quote | null;
  connected: boolean;
  online: number;

  /* Markets. The selected instrument drives the chart, the ticket and the
     socket subscription; everything else in the app reads it from here so the
     chart and the trade panel can never disagree about what is being traded. */
  instruments: MarketSummary[];
  symbol: string;
  setSymbol: (symbol: string) => void;
  instrument: Instrument | null;
  multiplier: number;

  accountMode: AccountMode;
  setAccountMode: (mode: AccountMode) => void;
  /** The trader's balance, in shillings — the unit the ledger is kept in. */
  balance: number;

  /* The trading screen reads in dollars. The ledger, settlement, the solvency
     guard and the operator's book are all shillings; these convert at the rate
     the server published, and they live here so no two components can disagree
     about what a figure is worth. */
  rate: number;
  toUsd: (kes: number) => number;
  toKes: (dollars: number) => number;

  openTrades: Trade[];

  /* The trade ticket lives here rather than in the panel, because on a phone
     the Buy/Sell buttons render in a bar pinned beside the chart while the
     amount and duration inputs sit further down. Both read the same ticket. */
  stake: string;
  setStake: (value: string) => void;
  duration: number;
  setDuration: (seconds: number) => void;
  /* Which product the ticket is writing. Stays SCALED while digitals are off. */
  tradeType: TradeType;
  setTradeType: (kind: TradeType) => void;
  /** The chosen win rate, which fixes both the barrier and the payout. */
  winRate: number;
  setWinRate: (rate: number) => void;
  /** Live digital pricing for this market and duration. Null when unavailable. */
  digitalQuote: DigitalQuote | null;
  /** The chosen win rate's row of that quote, or null until it arrives. */
  digitalTerms: DigitalWinRate | null;
  /** The digit an Over/Under ticket is settled against. */
  digit: number;
  setDigit: (digit: number) => void;
  /** Every Over/Under ticket on offer, priced. Null while unavailable. */
  digitsQuote: DigitsQuote | null;
  /** The picked ticket's row of that quote, or null until it arrives. */
  digitTerms: DigitTicket | null;
  /**
   * Last digit of every recent tick, oldest first. This is the thing an
   * Over/Under trader is actually reading — the price level is incidental —
   * so it is kept here rather than derived in one component.
   */
  /** Which digit market the ticket is on. */
  digitMarket: DigitMarket;
  setDigitMarket: (m: DigitMarket) => void;
  /** Fpesa Auto's last measurement, and whether one is running. */
  scan: ScanReport | null;
  scanBusy: boolean;
  runScan: () => Promise<void>;
  scanError: string | null;
  /**
   * The ticket currently being placed, or null.
   *
   * Not the direction: Even and Odd are both BUY, and so are Over and Under,
   * so a direction marked every button on the pair as busy at once. A trader
   * who picked Even saw Even AND Odd both say "Placing…" and reasonably read
   * it as both having been placed.
   */
  /**
   * Trades that settled in the last few seconds, as the server settled them.
   *
   * The running figure on an open position is computed here, from the last
   * tick this client happened to receive. Settlement is computed on the
   * server, from the price at the expiry tick, which this client may never
   * see — ticks are polled, and a scaled position multiplies the gap between
   * two prices by its multiplier. So the last number shown while a position
   * ran is not the number it closed at, and freezing it was asserting a
   * result this client had no way to know.
   *
   * These carry the settled profit, so the position can close on the figure
   * it actually closed on.
   */
  justSettled: Trade[];
  tradeBusy: TradeBusy | null;
  tradeError: string | null;
  setTradeError: (message: string | null) => void;
  stakeIssue: string | null;
  /** The ceiling that actually applies right now, for the selected account. */
  stakeCeiling: number;
  canTrade: boolean;
  desk: DeskState;

  /* Auto-run: the same ticket repeated, sequenced on the server. */
  autoRunCount: number;
  run: Run | null;
  autoBusy: boolean;
  /** What the pre-trade scan measured, for the placing overlay. */
  autoScan: ScanResult | null;
  autoStage: 'scanning' | 'chosen' | 'placing';
  startAuto: () => Promise<void>;
  submitTrade: (
    direction: Direction,
    pick?: 'OVER' | 'UNDER' | 'EVEN' | 'ODD'
  ) => Promise<void>;

  modal: ModalKind;
  openModal: (kind: ModalKind) => void;
  closeModal: () => void;

  login: (username: string, password: string) => Promise<void>;
  register: (input: {
    username: string;
    phone: string;
    email?: string;
    password: string;
    confirmPassword: string;
  }) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  resetDemo: () => Promise<void>;

  toasts: Toast[];
  pushToast: (toast: Omit<Toast, 'id'>) => void;
};

const DEFAULT_CONFIG: PlatformConfig = {
  minStake: 50,
  minStakeUsd: 1,
  maxStake: 1000000,
  maxStakeLive: 0,
  payoutRate: 0.87,
  durations: [5, 10, 15, 30, 60],
  multipliers: { '5': 2000, '10': 1400, '15': 1150, '30': 800, '60': 575 },
  maxProfitMultiple: 3,
  houseEdge: 0.11,
  // Off until the server says otherwise, so a failed config fetch can never
  // offer a product the backend would refuse.
  digitalEnabled: false,
  digitsEnabled: false,
  testMode: false,
  turnoverMultiple: 11.7,
  symbol: 'FPX100',
  symbolName: 'Volatility 100 Index',
  instruments: [],
  provablyFair: true,
  desk: { open: true, reason: null, ratio: 0, cap: 0.3, reopenAt: 0.24, minBase: 20000, armed: false },
  minDeposit: 50,
  depositCurrency: 'USD',
  minDepositUsd: 1,
  usdKes: 129,
  maxDeposit: 0,
  minWithdrawal: 50,
  minWithdrawalUsd: 1,
  withdrawalCurrency: 'USD',
  maxWithdrawal: 250000,
  supportTelegram: 'https://t.me/KRYPTONinv',
  demoStartingBalance: 1290000,
};

const AppContext = createContext<AppValue | null>(null);

/**
 * The values that change four times a second, kept out of the main context.
 *
 * A tick arrives every 250ms. While the price lived on the app context, every
 * tick changed that object and re-rendered every consumer of it — the quotes
 * list, the ticket, the drawer, and the statement, which maps every row it is
 * showing. Four times a second, for a number most of them do not display.
 * That is what made the app feel like it was hanging.
 *
 * Splitting them means a tick re-renders only what actually shows a tick.
 */
export type TickValue = {
  price: number;
  tickDir: 'up' | 'down' | null;
  digitHistory: number[];
};

const TickContext = createContext<TickValue | null>(null);

export function useTick(): TickValue {
  const ctx = useContext(TickContext);
  if (!ctx) throw new Error('useTick must be used inside AppProvider');
  return ctx;
}

export function useApp(): AppValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside <AppProvider>');
  return ctx;
}

function dismissBootScreen(): void {
  const boot = document.getElementById('boot');
  if (!boot) return;
  boot.classList.add('is-done');
  window.setTimeout(() => boot.remove(), 500);
}

export function AppProvider({ children }: { children: ReactNode }): JSX.Element {
  const [ready, setReady] = useState(false);
  const [config, setConfig] = useState<PlatformConfig>(DEFAULT_CONFIG);
  const [user, setUser] = useState<User | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [price, setPrice] = useState(0);
  const [tickDir, setTickDir] = useState<'up' | 'down' | null>(null);
  const [connected, setConnected] = useState(false);
  const [online, setOnline] = useState(0);
  // The live account is the product; demo is the practice mode you switch into.
  // Landing on demo made the first thing a funded trader saw a balance that was
  // not theirs.
  const [accountMode, setAccountMode] = useState<AccountMode>('real');
  const [openTrades, setOpenTrades] = useState<Trade[]>([]);
  // Mirrors openTrades for the reconcile above, which needs the previous list
  // without taking a dependency on it and re-running on every tick.
  const openTradesRef = useRef<Trade[]>([]);
  /** Trades whose result has already been shown, so it is never shown twice. */
  const announced = useRef<Set<string>>(new Set());
  const [modal, setModal] = useState<ModalKind>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [stake, setStake] = useState<string>(String(DEFAULT_CONFIG.minStakeUsd));
  /**
   * The ticket's duration, remembered across reloads.
   *
   * It used to reset to ten seconds on every boot. That is a sensible default
   * for a first visit and a trap after one: the app now reloads itself when a
   * new build ships, and silently moving a trader's chosen duration back to
   * the shortest one while they are mid-session is how a five-minute position
   * becomes a ten-second one.
   */
  const [duration, setDurationState] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('fpesa.duration'));
      return Number.isFinite(saved) && saved > 0 ? saved : 10;
    } catch {
      return 10;
    }
  });
  const setDuration = useCallback((seconds: number) => {
    setDurationState(seconds);
    try {
      window.localStorage.setItem('fpesa.duration', String(seconds));
    } catch {
      // Private mode: the choice simply does not outlive the session.
    }
  }, []);
  const [tradeType, setTradeType] = useState<TradeType>('SCALED');
  const [winRate, setWinRate] = useState<number>(0.7);
  const [digitalQuote, setDigitalQuote] = useState<DigitalQuote | null>(null);
  const [digit, setDigit] = useState<number>(5);
  const [digitsQuote, setDigitsQuote] = useState<DigitsQuote | null>(null);
  const [digitHistory, setDigitHistory] = useState<number[]>([]);
  const [digitMarket, setDigitMarket] = useState<DigitMarket>('EVEN_ODD');
  const [scan, setScan] = useState<ScanReport | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [tradeBusy, setTradeBusy] = useState<TradeBusy | null>(null);
  const [justSettled, setJustSettled] = useState<Trade[]>([]);
  const [tradeError, setTradeError] = useState<string | null>(null);
  const [desk, setDesk] = useState<DeskState>(DEFAULT_CONFIG.desk);
  const [run, setRun] = useState<Run | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoScan, setAutoScan] = useState<ScanResult | null>(null);
  const [autoStage, setAutoStage] = useState<'scanning' | 'chosen' | 'placing'>('scanning');
  const [instruments, setInstruments] = useState<MarketSummary[]>([]);
  const [symbol, setSymbolState] = useState<string>(DEFAULT_CONFIG.symbol);
  const autoRunCount = 3;

  const lastPrice = useRef(0);
  // Read inside the socket handler, which is registered once and must not be
  // torn down and rebuilt on every market switch.
  const symbolRef = useRef(DEFAULT_CONFIG.symbol);
  /* Read inside the socket handler, which is registered once. The digit is the
     last decimal at the instrument's own precision, so a 3-decimal market and a
     2-decimal one do not read the same tick the same way. */
  const precisionRef = useRef(2);
  const digitsBuf = useRef<number[]>([]);
  const toastId = useRef(0);
  const flashTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
    };
  }, []);

  const pushToast = useCallback((toast: Omit<Toast, 'id'>) => {
    const id = ++toastId.current;
    setToasts((prev) => [...prev, { ...toast, id }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5200);
  }, []);

  // ------------------------------------------------------------- bootstrap
  useEffect(() => {
    let cancelled = false;

    (async () => {
      // The market to open on: whatever they were last looking at, as long as
      // it is still offered. Falls back to the server's default.
      const remembered = (() => {
        try {
          return window.localStorage.getItem('fpesa.symbol');
        } catch {
          return null;
        }
      })();

      const [cfg, me, q, mk] = await Promise.allSettled([
        api.get<PlatformConfig>('/market/config'),
        api.get<{ user: User | null }>('/auth/me'),
        api.get<Quote>('/market/quote' + (remembered ? '?symbol=' + remembered : '')),
        api.get<{ instruments: MarketSummary[] }>('/market/instruments'),
      ]);
      if (cancelled) return;

      let opening = DEFAULT_CONFIG.symbol;
      if (cfg.status === 'fulfilled') {
        setConfig(cfg.value);
        // Over/Under is the product now, so the ticket opens on it rather than
        // making every trader find it. The others stay reachable on the switch
        // for as long as they are enabled.
        if (cfg.value.digitsEnabled) setTradeType('DIGITS_OVER');
        if (cfg.value.desk) setDesk(cfg.value.desk);
        setStake(String(cfg.value.minStakeUsd));
        // Keep what the trader last chose, as long as it is still offered.
        // Only fall back when it is not.
        setDurationState((prev) =>
          cfg.value.durations.includes(prev)
            ? prev
            : cfg.value.durations.includes(10)
              ? 10
              : (cfg.value.durations[0] ?? prev)
        );
        opening = cfg.value.symbol;
        if (remembered && cfg.value.instruments.some((i) => i.symbol === remembered)) {
          opening = remembered;
        }
        setSymbolState(opening);
        marketSocket.watch(opening);
      }
      if (mk.status === 'fulfilled') setInstruments(mk.value.instruments);
      if (me.status === 'fulfilled' && me.value.user) {
        setUser(me.value.user);
      }
      if (q.status === 'fulfilled') {
        setQuote(q.value);
        setPrice(q.value.price);
        lastPrice.current = q.value.price;
      }

      setReady(true);
      dismissBootScreen();
    })();

    marketSocket.connect();
    return () => {
      cancelled = true;
      marketSocket.disconnect();
    };
  }, []);

  // Reconnect promptly when the tab comes back rather than waiting out backoff.
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') marketSocket.resume();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, []);

  useEffect(() => {
    symbolRef.current = symbol;
  }, [symbol]);

  // The switcher shows a live price against every market, but only the selected
  // one streams over the socket. A slow poll keeps the rest honest without
  // subscribing to five tick streams.
  useEffect(() => {
    let stop = false;
    const pull = async (): Promise<void> => {
      try {
        const res = await api.get<{ instruments: MarketSummary[] }>('/market/instruments');
        if (!stop) setInstruments(res.instruments);
      } catch {
        // Keep the last known prices.
      }
    };
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void pull();
    }, 10_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => marketSocket.onStatus(setConnected), []);

  // Guarded: a zero rate would turn every figure on the screen into Infinity.
  // Declared up here because the settlement toast below converts with it, and
  // a dependency array is evaluated during render — referencing these further
  // down the body would throw before the component ever mounted.
  const rate = config.usdKes > 0 ? config.usdKes : 129;
  const toUsd = useCallback(
    (kes: number) => (Number.isFinite(kes) ? kes / rate : 0),
    [rate]
  );
  const toKes = useCallback(
    (dollars: number) => (Number.isFinite(dollars) ? Math.round(dollars * rate * 100) / 100 : 0),
    [rate]
  );

  /**
   * Says how a position ended.
   *
   * Shared by the socket path and the recovery path below: a trader whose
   * position disappears with no word on whether it won is worse off than one
   * who was never shown it closing at all, and two copies of this would drift.
   */
  const announceSettled = useCallback(
    (trade: Trade): void => {
      // Said once per trade, whichever path gets there first. The socket
      // removes a settled position from state a render before the mirror ref
      // catches up, and a reconcile landing in that gap would otherwise
      // announce the same result a second time.
      if (announced.current.has(trade.id)) return;
      announced.current.add(trade.id);
      // Bounded: a long session should not accumulate ids without limit.
      if (announced.current.size > 500) {
        announced.current = new Set([...announced.current].slice(-250));
      }

      // Hold it briefly so the position it belongs to can close on the real
      // figure instead of vanishing on an estimate.
      setJustSettled((prev) => [...prev.filter((t) => t.id !== trade.id), trade]);
      window.setTimeout(() => {
        setJustSettled((prev) => prev.filter((t) => t.id !== trade.id));
      }, 6000);

      const profit = trade.profit ?? 0;
      const closedAt = trade.exitPrice?.toFixed(2) ?? '';
      // Why it closed matters as much as the number: a stop-out means the
      // move ran through the whole stake, not that the timer simply ran out.
      const why =
        trade.closeReason === 'STOP_OUT'
          ? 'Stopped out at ' + closedAt
          : trade.closeReason === 'TAKE_PROFIT'
            ? 'Max profit hit at ' + closedAt
            : trade.direction + ' · closed at ' + closedAt;

      if (trade.status === 'WON') {
        pushToast({
          tone: 'win',
          icon: '▲',
          title: 'Closed  +$' + toUsd(profit).toFixed(2),
          detail: why,
        });
      } else if (trade.status === 'LOST') {
        pushToast({
          tone: 'lose',
          icon: '▼',
          title: 'Closed  −$' + toUsd(Math.abs(profit)).toFixed(2),
          detail: why,
        });
      } else if (trade.status === 'TIE') {
        pushToast({
          tone: 'info',
          icon: '=',
          title: 'Closed flat — stake returned',
          detail: why,
        });
      }
    },
    [pushToast, toUsd]
  );

  // --------------------------------------------------------- socket routing
  useEffect(() => {
    return marketSocket.on((msg: ServerMessage) => {
      if (msg.type === 'tick') {
        // A switch leaves the previous market's last tick in flight. Painting
        // it would put another instrument's price on this chart for a frame.
        if (msg.symbol !== symbolRef.current) return;
        setPrice(msg.price);
        {
          const p = Math.pow(10, precisionRef.current);
          const d = Math.abs(Math.round(msg.price * p)) % 10;
          const buf = digitsBuf.current;
          buf.push(d);
          // A rolling window: enough for a stable distribution, bounded so a
          // long session cannot grow it without limit.
          if (buf.length > 1000) buf.splice(0, buf.length - 1000);
          setDigitHistory(buf.slice());
        }
        if (msg.price !== lastPrice.current) {
          setTickDir(msg.price > lastPrice.current ? 'up' : 'down');
          lastPrice.current = msg.price;
          // Flash the direction, then settle back to the resting colour.
          // Leaving it applied would paint the price by the last random tick
          // rather than by where the market actually is.
          if (flashTimer.current) window.clearTimeout(flashTimer.current);
          flashTimer.current = window.setTimeout(() => setTickDir(null), 450);
        }
        return;
      }
      if (msg.type === 'run') {
        const r = msg.run as Run;
        setRun(r);
        const leg = msg.trade as Trade | undefined;
        if (leg) setOpenTrades((prev) => [...prev, leg]);
        // The next leg's debit lands here. Which balance it came out of is on
        // the trade itself, so there is no need to guess from current UI state.
        if (leg && typeof msg.balance === 'number') {
          const bal = msg.balance;
          setUser((prev) => {
            if (!prev) return prev;
            return leg.accountMode === 'demo'
              ? { ...prev, demoBalance: bal }
              : { ...prev, realBalance: bal };
          });
        }
        if (r.status !== 'RUNNING') {
          const up = r.netProfit >= 0;
          pushToast({
            tone: up ? 'win' : 'lose',
            icon: up ? '▲' : '▼',
            title:
              r.completedCount + ' of ' + r.totalCount + ' trades  ' +
              (up ? '+' : '−') + '$' + toUsd(Math.abs(r.netProfit)).toFixed(2),
            detail: r.status === 'ABORTED'
              ? (r.abortReason ?? 'Run stopped early.')
              : 'Auto-run complete.',
          });
        }
        return;
      }
      if (msg.type === 'desk') {
        // The desk reopens on its own as the book recovers, so reflect it live
        // rather than making the trader discover it by tapping Buy.
        setDesk({
          open: msg.open,
          reason: msg.reason,
          ratio: msg.ratio,
          cap: msg.cap,
          reopenAt: msg.reopenAt,
          minBase: msg.minBase,
          armed: msg.armed,
        });
        return;
      }
      if (msg.type === 'presence') {
        setOnline(msg.online);
        return;
      }
      if (msg.type === 'balance') {
        setUser((prev) =>
          prev
            ? {
                ...prev,
                demoBalance: msg.demoBalance ?? prev.demoBalance,
                realBalance: msg.realBalance ?? prev.realBalance,
              }
            : prev
        );
        return;
      }
      if (msg.type === 'trade') {
        const trade = msg.trade as Trade;
        setOpenTrades((prev) => prev.filter((t) => t.id !== trade.id));
        setUser((prev) => {
          if (!prev) return prev;
          return trade.accountMode === 'demo'
            ? { ...prev, demoBalance: msg.balance }
            : { ...prev, realBalance: msg.balance };
        });

        announceSettled(trade);
      }
    });
  }, [pushToast, announceSettled]);

  // Rehydrate live positions after a refresh so countdowns survive reloads.
  const loadOpenTrades = useCallback(async () => {
    if (!user) {
      setOpenTrades([]);
      openTradesRef.current = [];
      return;
    }
    try {
      const res = await api.get<{ trades: Trade[] }>('/trades/open');

      // Anything that was on screen and is no longer open settled while this
      // client was not listening. It has already been decided and paid; all
      // that is missing is the trader being told, so go and ask what happened
      // rather than letting the position disappear without a word.
      const stillOpen = new Set(res.trades.map((t) => t.id));
      const vanished = openTradesRef.current
        .filter((t) => !stillOpen.has(t.id))
        .map((t) => t.id);

      openTradesRef.current = res.trades;
      setOpenTrades(res.trades);

      if (vanished.length > 0) {
        try {
          const done = await api.get<{ trades: Trade[] }>(
            '/trades/results?ids=' + vanished.map(encodeURIComponent).join(',')
          );
          for (const trade of done.trades) announceSettled(trade);
        } catch {
          // The position is cleared either way; only the notice is lost.
        }
      }
    } catch {
      // Non-fatal: the panel simply starts empty.
    }
  }, [user, announceSettled]);

  useEffect(() => {
    openTradesRef.current = openTrades;
  }, [openTrades]);

  useEffect(() => {
    void loadOpenTrades();
  }, [loadOpenTrades]);

  // ---------------------------------------------------------------- actions
  const refreshUser = useCallback(async () => {
    try {
      const res = await api.get<{ user: User | null }>('/auth/me');
      setUser(res.user);
    } catch {
      // Keep the current user on a transient failure.
    }
  }, []);

  /**
   * Re-reads open positions and the balance whenever the socket comes back.
   *
   * A settlement reaches this client as one socket message and nothing repeats
   * it. If the socket is down at that moment — a deploy, a sleeping phone, a
   * dropped connection — the message goes to a socket nobody is holding and
   * the position stays on screen for good: countdown sitting at zero, and a
   * profit figure still moving, because ticks resume on reconnect and missed
   * settlements do not. The trade is closed and paid on the server; only the
   * screen disagrees, which is the worst way for it to be wrong.
   *
   * So the server is asked again on every reconnect instead of being trusted
   * to have been heard the first time.
   */
  const wasConnected = useRef(false);
  useEffect(() => {
    const reconnected = connected && !wasConnected.current;
    wasConnected.current = connected;
    if (!reconnected) return;
    void loadOpenTrades();
    void refreshUser();
  }, [connected, loadOpenTrades, refreshUser]);

  /**
   * The same repair for a settlement lost while the socket stayed up.
   *
   * A position past its expiry that is still here means the message never
   * landed. Settlement normally completes inside a couple of hundred
   * milliseconds, so three seconds of slack never fires on a healthy close.
   */
  useEffect(() => {
    if (openTrades.length === 0) return;
    const id = window.setInterval(() => {
      const overdue = openTrades.some((t) => Date.now() - Date.parse(t.expiresAt) > 3000);
      if (!overdue) return;
      void loadOpenTrades();
      void refreshUser();
    }, 2000);
    return () => window.clearInterval(id);
  }, [openTrades, loadOpenTrades, refreshUser]);

  const login = useCallback(
    async (username: string, password: string) => {
      const res = await api.post<{ user: User }>('/auth/login', { username, password });
      setUser(res.user);
      setAccountMode('real');
      setModal(null);
      pushToast({ tone: 'info', icon: '✓', title: 'Welcome back, ' + res.user.username });
      marketSocket.resume();
    },
    [pushToast]
  );

  const register = useCallback(
    async (input: {
      username: string;
      phone: string;
      password: string;
      confirmPassword: string;
    }) => {
      const res = await api.post<{ user: User; demoCredited: number }>('/auth/register', input);
      setUser(res.user);
      // A brand-new account has nothing live to trade, so start them in demo.
      setAccountMode('demo');
      setModal(null);
      pushToast({
        tone: 'win',
        icon: '🎁',
        title: 'Demo account funded',
        detail: 'KSh ' + res.demoCredited.toLocaleString('en-KE') + ' added to practise with.',
      });
      marketSocket.resume();
    },
    [pushToast]
  );

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      setUser(null);
      setOpenTrades([]);
      setAccountMode('demo');
    }
  }, []);

  const resetDemo = useCallback(async () => {
    const res = await api.post<{ demoBalance: number }>('/auth/demo/reset');
    setUser((prev) => (prev ? { ...prev, demoBalance: res.demoBalance } : prev));
    pushToast({ tone: 'info', icon: '↺', title: 'Demo balance reset' });
  }, [pushToast]);

  const balance = user ? (accountMode === 'demo' ? user.demoBalance : user.realBalance) : 0;


  /**
   * The active instrument. Multipliers differ per market — they scale inversely
   * with volatility so the odds stay identical — so the panel must read this
   * one rather than the platform-wide default.
   */
  const instrument = useMemo<Instrument | null>(() => {
    return (
      instruments.find((i) => i.symbol === symbol) ??
      config.instruments.find((i) => i.symbol === symbol) ??
      null
    );
  }, [instruments, config.instruments, symbol]);

  const multiplier =
    instrument?.multipliers?.[String(duration)] ?? config.multipliers[String(duration)] ?? 1000;

  /* The socket handler is registered once, so it reads precision from a ref
     rather than from a closure over this render. */
  useEffect(() => {
    precisionRef.current = instrument?.precision ?? 2;
  }, [instrument?.precision]);

  // Validated once here so the panel and the sticky bar cannot disagree about
  // whether the current ticket is placeable.
  const stakeAmount = Number(stake);

  /**
   * Live trades are capped by what the book could pay if they won, which moves
   * with deposits, withdrawals and open positions. Demo money is owed to nobody,
   * so it keeps the full configured range.
   */
  const stakeCeiling =
    accountMode === 'real'
      ? Math.max(0, Math.min(config.maxStake, config.maxStakeLive))
      : config.maxStake;

  // The ticket is typed in dollars while every limit is held in shillings, so
  // the comparison happens in shillings and only the message converts back.
  const stakeKes = toKes(stakeAmount);

  const stakeIssue = ((): string | null => {
    if (stake.trim() === '') return null;
    if (!Number.isFinite(stakeAmount)) return 'Enter a valid amount.';
    if (stakeAmount < config.minStakeUsd) {
      return 'Minimum trade is $' + config.minStakeUsd + '.';
    }
    if (stakeKes > stakeCeiling) {
      return accountMode === 'real' && stakeCeiling < config.maxStake
        ? stakeCeiling < config.minStake
          ? 'Live trading is at capacity for the moment. Demo is open.'
          : 'Largest live trade right now is $' + (stakeCeiling / rate).toFixed(2) + '.'
        : 'Maximum trade is $' + (config.maxStake / rate).toFixed(2) + '.';
    }
    if (user && stakeKes > balance) {
      return accountMode === 'demo'
        ? 'Demo balance is too low.'
        : 'Balance too low — deposit to continue.';
    }
    return null;
  })();

  const canTrade =
    Number.isFinite(stakeAmount) &&
    stakeAmount >= config.minStakeUsd &&
    stakeKes <= stakeCeiling &&
    (!user || stakeKes <= balance) &&
    price > 0;

  /* The digital ticket has to show the barrier and the payout before the trader
     commits, the way the scaled ticket shows its stop-out and spread. Both come
     from the server so the figures on screen are the ones it will price against;
     the barrier moves with spot, so this re-reads while the ticket is open. */
  const digitalOn = config.digitalEnabled && tradeType === 'DIGITAL';
  useEffect(() => {
    if (!digitalOn) {
      setDigitalQuote(null);
      return;
    }
    let live = true;
    const load = async (): Promise<void> => {
      try {
        const q = await api.get<DigitalQuote>(
          '/trades/digital/quote?symbol=' + symbol + '&durationSec=' + duration
        );
        if (live) setDigitalQuote(q);
      } catch {
        // Leave the last quote up rather than blanking the terms on one bad
        // fetch; placing re-prices server-side regardless of what is shown.
        if (live) setDigitalQuote((prev) => prev);
      }
    };
    void load();
    const id = window.setInterval(() => void load(), 3000);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, [digitalOn, symbol, duration, user?.promoEdge]);

  // Rise/Fall is a scaled position, so the digit products must stand down
  // for it even while they are switched on platform-wide. Without this the
  // ticket could show the product and never be able to place it.
  const digitsOn = config.digitsEnabled && digitMarket !== 'RISE_FALL';
  useEffect(() => {
    if (!digitsOn) {
      setDigitsQuote(null);
      return;
    }
    let live = true;
    void api
      .get<DigitsQuote>('/trades/digits/quote')
      .then((q) => { if (live) setDigitsQuote(q); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [digitsOn, user?.promoEdge]);

  /* Fpesa Auto. Deliberately a measurement rather than a prediction — see the
     server's digit-scan service for why there is nothing here to predict. */
  const runScan = useCallback(async () => {
    setScanBusy(true);
    setScanError(null);
    try {
      setScan(await api.get<ScanReport>('/trades/digits/scan'));
    } catch (err) {
      // The previous reading stays up, but the reason is kept rather than
      // dropped: every failure used to surface as "not enough ticks yet",
      // which was the one explanation that was usually wrong.
      setScanError(err instanceof Error ? err.message : 'The scan could not run.');
    } finally {
      setScanBusy(false);
    }
  }, []);

  const digitTerms = (() => {
    if (!digitsQuote) return null;
    const side = tradeType === 'DIGITS_OVER' ? digitsQuote.over : digitsQuote.under;
    return side.find((t) => t.digit === digit) ?? null;
  })();

  // A digital quote is only meaningful for the market and duration it was
  // priced for; a stale one from the previous selection must not be shown.
  const digitalTerms =
    digitalQuote && digitalQuote.symbol === symbol && digitalQuote.durationSec === duration
      ? digitalQuote.winRates.find((r) => r.winRate === winRate) ?? null
      : null;

  const submitTrade = useCallback(
    async (direction: Direction, pick?: 'OVER' | 'UNDER' | 'EVEN' | 'ODD') => {
      if (!user) {
        setModal('login');
        return;
      }
      const amount = toKes(Number(stake));
      if (!Number.isFinite(amount) || tradeBusy) return;

      // The pick identifies the button; the direction only identifies the pair.
      setTradeBusy(pick ?? direction);
      setTradeError(null);
      try {
        const res = await api.post<{ trade: Trade; balance: number }>('/trades', {
          direction, stake: amount, durationSec: duration, accountMode,
          symbol: symbolRef.current,
          // Only sent when the product is actually on offer, so a stale client
          // cannot ask for a digital the server has since switched off.
          ...(digitalOn ? { tradeType: 'DIGITAL', winRate } : {}),
          // The pick rides on the call so Over and Under can be two buttons
          // rather than a toggle the trader has to set first.
          ...(digitsOn || pick
            ? { tradeType: pick ? 'DIGITS_' + pick : tradeType, digit }
            : {}),
        });
        setOpenTrades((prev) => [...prev, res.trade]);
        setUser((prev) => {
          if (!prev) return prev;
          return accountMode === 'demo'
            ? { ...prev, demoBalance: res.balance }
            : { ...prev, realBalance: res.balance };
        });
      } catch (err) {
        setTradeError(err instanceof ApiError ? err.message : 'Could not place the trade.');
      } finally {
        setTradeBusy(null);
      }
    },
    [user, stake, duration, accountMode, tradeBusy, digitalOn, winRate, digitsOn, tradeType, digit]
  );

  /** One tap: opens the whole batch, with the server choosing each leg's side. */
  const startAuto = useCallback(async () => {
    if (!user) {
      setModal('login');
      return;
    }
    const amount = toKes(Number(stake));
    if (!Number.isFinite(amount) || autoBusy) return;

    setAutoBusy(true);
    setAutoScan(null);
    setAutoStage('scanning');
    setTradeError(null);
    const startedAt = Date.now();
    try {
      // Measure first. The server picks the market again for itself when the run
      // is posted — it never takes the client's word for it — but showing what
      // was measured is the difference between a real reading and a spinner
      // that only looks like one.
      try {
        const scan = await api.get<ScanResult>('/market/scan?durationSec=' + duration);
        setAutoScan(scan);
        setAutoStage(scan.best ? 'chosen' : 'placing');
        if (scan.best) await new Promise((r) => setTimeout(r, 550));
      } catch {
        // A failed scan must not stop the trade; the server falls back to the
        // market already selected.
      }
      setAutoStage('placing');

      const res = await api.post<{ trade: Trade; balance: number; run: Run }>('/trades/run', {
        direction: 'AUTO',
        stake: amount,
        durationSec: duration,
        accountMode,
        count: autoRunCount,
        // 'AUTO' hands the choice of instrument to the server's own scan.
        symbol: 'AUTO',
      });
      setRun(res.run);
      setOpenTrades((prev) => [...prev, res.trade]);
      // The batch may have gone to a different market than the one on screen;
      // follow it, or the trader watches a chart their money is not on.
      if (res.run.symbol && res.run.symbol !== symbolRef.current) {
        setSymbol(res.run.symbol);
      }
      setUser((prev) => {
        if (!prev) return prev;
        return accountMode === 'demo'
          ? { ...prev, demoBalance: res.balance }
          : { ...prev, realBalance: res.balance };
      });
    } catch (err) {
      setTradeError(err instanceof ApiError ? err.message : 'Could not start the auto-trade.');
    } finally {
      // A floor on how long the overlay is shown, not padding on how long the
      // work takes: the position is already open behind it. Without this a fast
      // response makes the whole thing appear and vanish inside a frame, which
      // reads as a glitch rather than as confirmation.
      const elapsed = Date.now() - startedAt;
      if (elapsed < 750) await new Promise((r) => setTimeout(r, 750 - elapsed));
      setAutoBusy(false);
    }
  }, [user, stake, duration, accountMode, autoBusy, autoRunCount]);

  /**
   * Switches market. The socket subscription, the chart and the ticket all
   * follow from this one value, and the new price is fetched immediately rather
   * than waiting for the next tick so the panel never quotes the old market.
   */
  const setSymbol = useCallback(
    (next: string) => {
      if (next === symbolRef.current) return;
      symbolRef.current = next;
      setSymbolState(next);
      // Another market's digits say nothing about this one.
      digitsBuf.current = [];
      setDigitHistory([]);
      setTradeError(null);
      marketSocket.watch(next);
      try {
        window.localStorage.setItem('fpesa.symbol', next);
      } catch {
        // Private browsing: the choice simply does not persist.
      }

      // Show the switcher's last known price straight away, then confirm it.
      const known = instruments.find((i) => i.symbol === next);
      if (known) {
        setPrice(known.price);
        lastPrice.current = known.price;
      }
      setTickDir(null);

      void api
        .get<Quote>('/market/quote?symbol=' + next)
        .then((q) => {
          if (symbolRef.current !== next) return;
          setQuote(q);
          setPrice(q.price);
          lastPrice.current = q.price;
        })
        .catch(() => undefined);
    },
    [instruments]
  );

  const openModal = useCallback((kind: ModalKind) => setModal(kind), []);
  const closeModal = useCallback(() => setModal(null), []);

  const value = useMemo<AppValue>(
    () => ({
      ready,
      config,
      user,
      quote,
      connected,
      online,
      instruments,
      symbol,
      setSymbol,
      instrument,
      multiplier,
      accountMode,
      setAccountMode,
      balance,
      rate,
      toUsd,
      toKes,
      openTrades,
      stake,
      setStake,
      duration,
      setDuration,
      tradeType,
      setTradeType,
      winRate,
      setWinRate,
      digitalQuote,
      digitalTerms,
      digit,
      setDigit,
      digitsQuote,
      digitTerms,
      digitMarket,
      setDigitMarket,
      scan,
      scanBusy,
      runScan,
      scanError,
      justSettled,
      tradeBusy,
      tradeError,
      setTradeError,
      stakeIssue,
      stakeCeiling,
      canTrade,
      submitTrade,
      desk,
      autoRunCount,
      run,
      autoBusy,
      autoScan,
      autoStage,
      startAuto,
      modal,
      openModal,
      closeModal,
      login,
      register,
      logout,
      refreshUser,
      resetDemo,
      toasts,
      pushToast,
    }),
    [
      ready, config, user, quote, connected, online, accountMode,
      instruments, symbol, setSymbol, instrument, multiplier,
      balance, rate, toUsd, toKes,
      openTrades, justSettled, stake, duration, tradeBusy, tradeError, stakeIssue,
      tradeType, winRate, digitalQuote, digitalTerms, digit, digitsQuote, digitTerms, digitMarket, scan, scanBusy, runScan,
      canTrade, stakeCeiling, submitTrade, desk, autoRunCount, run, autoBusy,
      autoScan, autoStage, startAuto, modal, openModal, closeModal, login, register,
      logout, refreshUser, resetDemo, toasts, pushToast,
    ]
  );

  const tick = useMemo<TickValue>(
    () => ({ price, tickDir, digitHistory }),
    [price, tickDir, digitHistory]
  );

  // Nested, and children is the same element on every render, so a tick
  // re-renders nothing but the components reading from TickContext.
  return (
    <AppContext.Provider value={value}>
      <TickContext.Provider value={tick}>{children}</TickContext.Provider>
    </AppContext.Provider>
  );
}

export { ApiError };
