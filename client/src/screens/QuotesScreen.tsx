import { useApp } from '../store/app';
import type { Screen } from '../lib/screens';

type Props = { onGo: (s: Screen) => void };

/**
 * The market list.
 *
 * One row per index, the way a quotes window works: symbol and name on the
 * left, the live price and the day's move on the right. Tapping a row selects
 * that market and opens its chart, because selecting a market you cannot then
 * see is not a thing anyone wants to do.
 *
 * The five differ in one property — how fast price moves — and the odds are
 * identical across them by construction, each multiplier scaling inversely
 * with its volatility. So the list shows tempo, and says so, rather than
 * letting a bigger number imply a better market.
 */
export function QuotesScreen({ onGo }: Props): JSX.Element {
  const { instruments, config, symbol, setSymbol, price, connected } = useApp();

  const markets = instruments.length
    ? instruments
    : config.instruments.map((i) => ({ ...i, price: 0, change: 0, changePct: 0, dayOpen: 0 }));

  return (
    <div className="screen quotes">
      <div className="q-head">
        <span>Symbol</span>
        <span className="r">Price</span>
      </div>

      <ul className="q-list">
        {markets.map((m) => {
          const active = m.symbol === symbol;
          // The selected market streams over the socket; the rest are polled,
          // so for the one on screen the socket value is the fresher of the two.
          const shown = active && price > 0 ? price : m.price;
          const up = m.changePct >= 0;
          return (
            <li key={m.symbol}>
              <button
                className={'q-row' + (active ? ' on' : '')}
                onClick={() => {
                  setSymbol(m.symbol);
                  onGo('charts');
                }}
              >
                <span className="q-id">
                  <span className="q-sym">{m.symbol}</span>
                  <span className="q-name">{m.name ?? 'Volatility ' + m.volatility}</span>
                </span>
                <span className="q-px">
                  <span className={'q-last tnum' + (up ? ' up' : ' down')}>
                    {shown > 0 ? shown.toFixed(m.precision) : '—'}
                  </span>
                  <span className={'q-chg tnum ' + (up ? 'up' : 'down')}>
                    {up ? '+' : '−'}
                    {Math.abs(m.changePct).toFixed(2)}%
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      <p className="q-note">
        <span className={'feed-dot' + (connected ? '' : ' stale')} />
        {connected
          ? 'These differ in pace, not in odds — every market pays the same for the same ticket.'
          : 'Reconnecting to the market feed…'}
      </p>
    </div>
  );
}
