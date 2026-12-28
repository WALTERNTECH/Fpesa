import { useMemo } from 'react';
import { useApp } from '../store/app';
import { usd, durationLabel } from '../lib/format';

/**
 * The ticket, laid out the way a fixed-payout platform lays one out.
 *
 * The order is the order a trade is decided in — what you are trading, for how
 * long, for how much — and then the two buttons, which are the last thing on
 * the screen and the biggest. Each carries the payout above it and the chance
 * inside it, so the figures that decide the trade sit on the control that
 * places it rather than in a row somewhere above.
 *
 * Nothing is rendered after the buttons. Anything below a trade button is
 * either never read or read by someone who has already tapped.
 */
export function TradeTicket(): JSX.Element {
  const {
    user, config, accountMode, openModal,
    stake, setStake, duration, setDuration,
    tradeBusy, tradeError, setTradeError, stakeIssue, canTrade, submitTrade, desk,
    stakeCeiling, toUsd,
    digit, setDigit, digitsQuote, digitMarket, setDigitMarket, multiplier,
  } = useApp();

  const isRiseFall = digitMarket === 'RISE_FALL';
  const isDigits = config.digitsEnabled && !isRiseFall;
  const isEvenOdd = digitMarket === 'EVEN_ODD';

  const stakeAmount = Number(stake);
  const validStake = Number.isFinite(stakeAmount) ? stakeAmount : 0;
  const ceilingUsd = Math.floor(toUsd(stakeCeiling));

  const stepStake = (by: number): void => {
    const next = Math.min(Math.max(validStake + by, config.minStakeUsd), ceilingUsd);
    setStake(String(Math.round(next * 100) / 100));
    setTradeError(null);
  };

  const left = isEvenOdd
    ? digitsQuote?.even ?? null
    : digitsQuote?.over.find((t) => t.digit === digit) ?? null;
  const right = isEvenOdd
    ? digitsQuote?.odd ?? null
    : digitsQuote?.under.find((t) => t.digit === digit) ?? null;

  const deskClosed = accountMode === 'real' && !desk.open;
  const inlineError = tradeError ?? stakeIssue;
  const blocked = tradeBusy !== null || deskClosed || (Boolean(user) && !canTrade);

  const typeLabel = useMemo(
    () => (!isDigits ? 'Rise / Fall' : isEvenOdd ? 'Even / Odd' : 'Over / Under'),
    [isDigits, isEvenOdd]
  );

  /** Payout on a win: the stake back plus the profit. */
  const payout = (rate: number | undefined): string =>
    rate === undefined ? '—' : usd(validStake + validStake * rate);

  return (
    <section className="ticket">
      {/* What you are trading. */}
      {config.digitsEnabled ? (
        <div className="tk-type three" role="group" aria-label="Trade type">
          <button
            aria-pressed={digitMarket === 'EVEN_ODD'}
            onClick={() => setDigitMarket('EVEN_ODD')}
          >
            Even / Odd
          </button>
          <button
            aria-pressed={digitMarket === 'OVER_UNDER'}
            onClick={() => setDigitMarket('OVER_UNDER')}
          >
            Over / Under
          </button>
          <button aria-pressed={isRiseFall} onClick={() => setDigitMarket('RISE_FALL')}>
            Rise / Fall
          </button>
        </div>
      ) : (
        <div className="tk-type one"><span>{typeLabel}</span></div>
      )}

      {/* For how long. */}
      <div className="tk-field">
        <span className="tk-k">Duration</span>
        <div className="tk-chips" role="group" aria-label="Duration">
          {config.durations.map((seconds) => (
            <button
              key={seconds}
              type="button"
              aria-pressed={duration === seconds}
              onClick={() => setDuration(seconds)}
            >
              {durationLabel(seconds)}
            </button>
          ))}
        </div>
      </div>

      {/* Which digit, when the ticket turns on one. */}
      {isDigits && !isEvenOdd && (
        <div className="tk-field">
          <span className="tk-k">Last digit</span>
          <div className="tk-digits" role="group" aria-label="Digit">
            {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => (
              <button key={d} type="button" aria-pressed={digit === d} onClick={() => setDigit(d)}>
                {d}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* For how much. */}
      <div className="tk-field">
        <span className="tk-k">Stake</span>
        <div className={'tk-stake' + (stakeIssue ? ' invalid' : '')}>
          <button
            type="button"
            aria-label="Decrease stake"
            disabled={validStake <= config.minStakeUsd}
            onClick={() => stepStake(-1)}
          >
            −
          </button>
          <div className="tk-amount">
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={stake}
              onChange={(e) => {
                setStake(e.target.value.replace(/[^0-9.]/g, ''));
                setTradeError(null);
              }}
              aria-label="Stake in US dollars"
            />
            <span className="cur">USD</span>
          </div>
          <button
            type="button"
            aria-label="Increase stake"
            disabled={validStake >= ceilingUsd}
            onClick={() => stepStake(1)}
          >
            +
          </button>
        </div>
      </div>

      {deskClosed && <p className="tk-error">{desk.reason ?? 'Live trading is paused.'}</p>}
      {inlineError && <p className="tk-error">{inlineError}</p>}

      {/* The buttons. */}
      {!user ? (
        <button className="btn btn-primary btn-block" onClick={() => openModal('login')}>
          Log in to trade
        </button>
      ) : isDigits ? (
        <div className="tk-actions">
          <div className="tk-side">
            <span className="tk-payout">Payout {payout(left?.payoutRate)}</span>
            <button
              className={'tk-go up' + (tradeBusy === (isEvenOdd ? 'EVEN' : 'OVER') ? ' placing' : '')}
              disabled={blocked || !left}
              onClick={() => void submitTrade('BUY', isEvenOdd ? 'EVEN' : 'OVER')}
            >
              <span className="n">{isEvenOdd ? 'Even' : 'Over ' + digit}</span>
              <span className="p tnum">
                {tradeBusy === (isEvenOdd ? 'EVEN' : 'OVER')
                  ? 'Placing…'
                  : left
                    ? left.winChancePct.toFixed(0) + '%'
                    : '—'}
              </span>
            </button>
          </div>

          <div className="tk-side">
            <span className="tk-payout">Payout {payout(right?.payoutRate)}</span>
            <button
              className={'tk-go down' + (tradeBusy === (isEvenOdd ? 'ODD' : 'UNDER') ? ' placing' : '')}
              disabled={blocked || !right}
              onClick={() => void submitTrade('BUY', isEvenOdd ? 'ODD' : 'UNDER')}
            >
              <span className="n">{isEvenOdd ? 'Odd' : 'Under ' + digit}</span>
              <span className="p tnum">
                {tradeBusy === (isEvenOdd ? 'ODD' : 'UNDER')
                  ? 'Placing…'
                  : right
                    ? right.winChancePct.toFixed(0) + '%'
                    : '—'}
              </span>
            </button>
          </div>
        </div>
      ) : (
        <div className="tk-actions">
          <div className="tk-side">
            <span className="tk-payout">Target {usd(validStake * config.maxProfitMultiple)}</span>
            <button
              className={'tk-go up' + (tradeBusy === 'BUY' ? ' placing' : '')}
              disabled={blocked}
              onClick={() => void submitTrade('BUY')}
            >
              <span className="n">Rise</span>
              <span className="p tnum">
                {tradeBusy === 'BUY' ? 'Placing…' : '×' + Math.round(multiplier)}
              </span>
            </button>
          </div>
          <div className="tk-side">
            <span className="tk-payout">Target {usd(validStake * config.maxProfitMultiple)}</span>
            <button
              className={'tk-go down' + (tradeBusy === 'SELL' ? ' placing' : '')}
              disabled={blocked}
              onClick={() => void submitTrade('SELL')}
            >
              <span className="n">Fall</span>
              <span className="p tnum">
                {tradeBusy === 'SELL' ? 'Placing…' : '×' + Math.round(multiplier)}
              </span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
