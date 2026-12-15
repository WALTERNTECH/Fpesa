export type ServerMessage =
  | { type: 'tick'; symbol: string; price: number; ts: number }
  | { type: 'chat'; id: string; username: string; body: string; createdAt: string }
  | { type: 'feed'; kind: string; username: string; amount: number; createdAt: string }
  | { type: 'leaderboard'; rows: unknown[] }
  | { type: 'trade'; trade: unknown; balance: number }
  | { type: 'run'; run: unknown; trade?: unknown; balance?: number }
  | { type: 'balance'; demoBalance?: number; realBalance?: number }
  | { type: 'presence'; online: number }
  | {
      type: 'desk';
      open: boolean;
      reason: string | null;
      ratio: number;
      cap: number;
      reopenAt: number;
      minBase: number;
      armed: boolean;
    };

type Handler = (msg: ServerMessage) => void;
type StatusHandler = (connected: boolean) => void;

type StreamResponse = {
  now: number;
  symbol: string;
  ticks?: Array<{ symbol: string; price: number; ts: number }>;
  trades?: Array<{ status: string; profit?: number | null }>;
  runs?: unknown[];
  balance?: { demoBalance: number; realBalance: number };
  desk?: {
    open: boolean; reason: string | null; ratio: number; cap: number;
    reopenAt: number; minBase: number; armed: boolean;
  };
  online?: number;
};

/**
 * One stream of prices, settlements and desk state — pulled, not pushed.
 *
 * This used to be a WebSocket. It is a poller now because the platform runs on
 * serverless functions, which have no socket to attach a server to.
 *
 * That trade is much smaller than it sounds, and only because of how the
 * market is generated. Prices are derived from a committed seed and a tick
 * index rather than accumulated, so the server can answer "what happened
 * between these two instants" exactly. A poll returns every tick since the
 * last one, with its real timestamp — the same numbers the socket pushed,
 * arriving in small batches instead of one at a time. Nothing is interpolated
 * and no tick is skipped; the only thing lost is a few hundred milliseconds
 * before a price reaches the screen, and entry prices are stamped by the
 * server at the moment of the trade, so that delay cannot move an outcome.
 *
 * The interface is deliberately unchanged from the socket's, so the rest of
 * the app neither knows nor cares which one it is talking to.
 */

/** Foreground, watching the market. Four ticks arrive per second. */
const ACTIVE_MS = 700;
/** Tab in the background: keep the session alive, stop burning battery. */
const HIDDEN_MS = 10_000;
/** How often to say "still here" for the online count. */
const PRESENCE_MS = 30_000;
/**
 * How often to ask for the account as well as the price.
 *
 * Prices are computed and cost the server almost nothing; balances and
 * positions are rows. The server sends them unprompted the instant anything
 * settles, so this is only the slow heartbeat that catches a change made
 * somewhere else — a deposit landing, another tab trading.
 */
const ACCOUNT_MS = 4_000;

class MarketStream {
  private handlers = new Set<Handler>();
  private statusHandlers = new Set<StatusHandler>();
  private timer: number | null = null;
  private closed = true;
  private inFlight = false;
  private watching: string | null = null;
  /** Server clock of the last tick taken, so nothing is fetched twice. */
  private cursor = 0;
  private lastPresence = 0;
  private lastAccount = 0;
  private failures = 0;
  private connected = false;

  connect(): void {
    if (!this.closed) return;
    this.closed = false;
    this.cursor = 0;
    this.lastAccount = 0;
    void this.poll();
  }

  disconnect(): void {
    this.closed = true;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.emitStatus(false);
  }

  /** Called when the tab regains focus — polls at once instead of waiting. */
  resume(): void {
    if (this.closed) {
      this.connect();
      return;
    }
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.failures = 0;
    void this.poll();
  }

  /** Switches which instrument's ticks this stream carries. */
  watch(symbol: string): void {
    if (this.watching === symbol) return;
    this.watching = symbol;
    // A different market has a different price; waiting out the current
    // interval would leave the old one on screen under the new name.
    this.cursor = 0;
    this.resume();
  }

  private interval(): number {
    if (document.visibilityState !== 'visible') return HIDDEN_MS;
    if (this.failures > 0) {
      // 1s, 2s, 4s … capped, so an outage is not hammered.
      return Math.min(1000 * Math.pow(2, this.failures - 1), 15_000);
    }
    return ACTIVE_MS;
  }

  private schedule(): void {
    if (this.closed || this.timer !== null) return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, this.interval());
  }

  private async poll(): Promise<void> {
    if (this.closed || this.inFlight) {
      this.schedule();
      return;
    }
    this.inFlight = true;

    const params = new URLSearchParams();
    if (this.watching) params.set('symbol', this.watching);
    if (this.cursor) params.set('since', String(this.cursor));
    // The server settles whatever of this trader's positions are due before it
    // answers, so a result never waits on the next poll. It costs one indexed
    // lookup that usually finds nothing, and it is ignored when signed out.
    params.set('settle', '1');
    const now = Date.now();
    if (now - this.lastAccount > ACCOUNT_MS) {
      params.set('full', '1');
      this.lastAccount = now;
    }
    if (now - this.lastPresence > PRESENCE_MS) {
      params.set('present', '1');
      this.lastPresence = now;
    }

    try {
      const res = await fetch('/api/market/stream?' + params.toString(), {
        credentials: 'include',
      });
      if (!res.ok) throw new Error('stream ' + res.status);
      const body = (await res.json()) as StreamResponse;
      this.failures = 0;
      this.emitStatus(true);
      this.apply(body);
    } catch {
      this.failures += 1;
      // One missed poll is a hiccup, not a disconnection. Saying so at the
      // first failure made the status light flicker on every slow request.
      if (this.failures >= 3) this.emitStatus(false);
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }

  private apply(body: StreamResponse): void {
    for (const tick of body.ticks ?? []) {
      this.emit({ type: 'tick', symbol: tick.symbol, price: tick.price, ts: tick.ts });
      if (tick.ts > this.cursor) this.cursor = tick.ts;
    }
    // Even with no ticks, move the cursor on so the next poll asks about the
    // right window rather than re-requesting a stretch it has already seen.
    if (body.now > this.cursor) this.cursor = body.now;

    const balance = body.balance;
    for (const trade of body.trades ?? []) {
      this.emit({
        type: 'trade',
        trade,
        balance: balance ? balance.realBalance : 0,
      });
    }
    for (const run of body.runs ?? []) {
      this.emit({ type: 'run', run });
    }
    if (balance) {
      this.emit({
        type: 'balance',
        demoBalance: balance.demoBalance,
        realBalance: balance.realBalance,
      });
    }
    if (body.desk) this.emit({ type: 'desk', ...body.desk });
    if (typeof body.online === 'number') {
      this.emit({ type: 'presence', online: body.online });
    }
  }

  private emit(msg: ServerMessage): void {
    for (const fn of this.handlers) {
      try {
        fn(msg);
      } catch {
        // One bad subscriber must not stop the rest of the batch.
      }
    }
  }

  private emitStatus(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    for (const fn of this.statusHandlers) fn(connected);
  }

  on(handler: Handler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => {
      this.statusHandlers.delete(handler);
    };
  }
}

/**
 * Named for what it does rather than for what it used to be, with the old name
 * kept as an alias so every call site does not have to change in the same
 * commit that changes the transport.
 */
export const marketStream = new MarketStream();
export const marketSocket = marketStream;
