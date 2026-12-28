import { useApp, useTick } from '../store/app';
import { OpenPositions } from '../components/OpenPositions';
import { PriceChart } from '../components/PriceChart';
import { TradeTicket } from '../components/TradeTicket';
import { DigitTicker } from '../components/DigitTicker';
import { IconChevron } from '../components/Icons';
import type { Screen } from '../lib/screens';

type Props = { onGo: (s: Screen) => void };

/**
 * The trading screen: the market, its chart, then the ticket.
 *
 * Everything is in the order the decision is made and nothing sits after the
 * buttons. The market card doubles as the way back to the list, because the
 * name of the thing you are trading is where anyone looks first when they
 * want to trade something else.
 */
export function ChartScreen({ onGo }: Props): JSX.Element {
  const { symbol, instrument, quote } = useApp();
  const { price, tickDir } = useTick();
  const precision = instrument?.precision ?? 2;

  const change = quote ? price - quote.dayOpen : 0;
  const changePct = quote && quote.dayOpen ? (change / quote.dayOpen) * 100 : 0;
  const up = change >= 0;

  return (
    <div className="screen chart-screen">
      <button className="mkt-card" onClick={() => onGo('quotes')}>
        <span className="mc-ident">
          <span className="mc-badge" aria-hidden="true">{instrument?.volatility ?? ''}</span>
          <span className="mc-text">
            <span className="mc-name">{instrument?.name ?? symbol}</span>
            <span className="mc-sub tnum">
              <span className={'mc-px' + (tickDir ? ' tick-' + tickDir : '')}>
                {price.toFixed(precision)}
              </span>
              <span className={up ? 'up' : 'down'}>
                {up ? '+' : '−'}
                {Math.abs(change).toFixed(precision)} ({up ? '+' : '−'}
                {Math.abs(changePct).toFixed(2)}%)
              </span>
            </span>
          </span>
        </span>
        <IconChevron size={16} />
      </button>

      <PriceChart />

      {/* The position, running, on the screen it was opened from. It used to
          live only on the Trade tab, so a trader placed a position here and
          then watched a chart with nothing on it until a result toast. */}
      <OpenPositions compact />

      {/* The digits, directly above the buttons that settle against them. */}
      <DigitTicker />

      <TradeTicket />

      <p className="risk-note">Capital at risk</p>
    </div>
  );
}
