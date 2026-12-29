import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useApp } from '../store/app';
import { api, ApiError } from '../lib/api';
import { ksh, usd, displayPhone } from '../lib/format';
import { Modal } from './Modal';
import type { Transaction } from '../lib/types';

type Kind = 'deposit' | 'withdraw';
type Stage = 'form' | 'waiting' | 'done';

/** Same sum as the server's payout-charge.ts, for the quote only. The server's figure is what is sent. */
function afterCharge(gross: number, bands: Array<{ upTo: number; charge: number }>): number {
  let net = bands.length ? 0 : gross;
  bands.forEach((b, i) => {
    net = Math.max(net, Math.min(i === bands.length - 1 ? Infinity : b.upTo, gross - b.charge));
  });
  return net;
}

const QUICK = [100, 500, 1000, 2500, 5000, 10000];

export function WalletModal({ kind }: { kind: Kind }): JSX.Element {
  const { closeModal, user, config, refreshUser, pushToast, toUsd } = useApp();

  // Turnover is a lifetime running total, so remaining is simply the gap.
  const turnoverRequired = user?.turnoverRequired ?? 0;
  const turnoverProgress = user?.turnoverProgress ?? 0;
  const turnoverRemaining = Math.max(turnoverRequired - turnoverProgress, 0);
  const turnoverPct = turnoverRequired > 0
    ? Math.min(turnoverProgress / turnoverRequired, 1)
    : 1;
  const isDeposit = kind === 'deposit';

  const [amount, setAmount] = useState('');
  // Defaults to the registered number, because that is what most people want,
  // but the prompt or the payout can go anywhere valid.
  const [phone, setPhone] = useState(user?.phone ?? '');
  const [stage, setStage] = useState<Stage>('form');
  const [error, setError] = useState<string | null>(null);
  const [txn, setTxn] = useState<Transaction | null>(null);
  const pollRef = useRef<number | null>(null);
  const deadlineRef = useRef(0);

  // Both directions are quoted in dollars: that is the unit a trading account
  // is thought about in, and an account that takes dollars in should not ask
  // for shillings on the way out. The ledger stays in shillings throughout,
  // and the shilling figure M-Pesa moves is worked out server-side.
  const inUsd = isDeposit
    ? config.depositCurrency === 'USD'
    : config.withdrawalCurrency === 'USD';
  const minimum = isDeposit
    ? (inUsd ? config.minDepositUsd : config.minDeposit)
    : (inUsd ? config.minWithdrawalUsd : config.minWithdrawal);
  const rate = config.usdKes || 129;
  const value = Number(amount);
  // The balance is held in shillings, so it has to be brought into whatever
  // unit the trader is typing in before the two are compared.
  const availableKes = user?.realBalance ?? 0;
  const available = inUsd ? toUsd(availableKes) : availableKes;

  /**
   * Whether the trader is asking for everything they have.
   *
   * Dollars on this screen are a display of a shilling balance, and the two
   * do not divide evenly: KSh 130.00 is $0.99892, which the screen rounds to
   * $1.00. Typing 1 was then "more than you have" measured against a figure
   * the same screen called $1.00 — and no amount could ever clear the
   * balance, because what was left over was smaller than the smallest cent
   * that can be typed. The money was locked in by rounding.
   *
   * So the comparison is made at the precision shown, and an ask that covers
   * the whole balance moves the balance itself, in shillings, instead of
   * converting a rounded dollar figure back into one.
   */
  const cents = (n: number): number => Math.round(n * 100);
  const wantsAll = !isDeposit && amount !== '' && cents(value) >= cents(available);

  /**
   * Formats an amount the ledger holds in shillings, in whichever unit the
   * account is denominated in. Amounts M-Pesa actually moves stay in shillings
   * regardless, because that is the figure the trader sees on their phone.
   */
  const money = (kes: number): string => (inUsd ? usd(toUsd(kes)) : ksh(kes, true));

  const validationError = (): string | null => {
    if (amount === '') return null;
    if (!Number.isFinite(value) || value <= 0) return 'Enter a valid amount.';
    if (value < minimum) {
      return inUsd
        ? 'Minimum is $' + minimum + '.'
        : 'Minimum is ' + ksh(minimum, true) + '.';
    }
    if (!isDeposit && cents(value) > cents(available)) {
      return 'You only have ' +
        (inUsd ? usd(available) : ksh(available)) + ' available.';
    }
    return null;
  };

  const stopPolling = (): void => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => stopPolling, []);

  /**
   * Watch the transaction until the provider resolves it, or we stop waiting.
   *
   * The wait used to be two minutes. A real deposit resolved at two minutes
   * and nineteen seconds: the money left the phone, the server credited the
   * balance, and this screen had already stopped looking — so it sat on a
   * spinner and the balance behind it was never re-read. Five minutes is past
   * what an STK prompt takes even when the trader is slow to enter their PIN.
   */
  const startPolling = (id: string): void => {
    deadlineRef.current = Date.now() + 5 * 60 * 1000;
    pollRef.current = window.setInterval(() => {
      void (async () => {
        try {
          const res = await api.get<{ transaction: Transaction }>('/wallet/transactions/' + id);
          const tx = res.transaction;
          setTxn(tx);

          if (tx.status !== 'PENDING') {
            stopPolling();
            setStage('done');
            await refreshUser();
            if (tx.status === 'SUCCESS') {
              pushToast({
                tone: 'win',
                icon: '✓',
                title: (isDeposit ? 'Deposit' : 'Withdrawal') + ' complete',
                detail: ksh(tx.amount - (tx.charge ?? 0)) + (tx.mpesaReceipt ? ' · ' + tx.mpesaReceipt : ''),
              });
            }
            return;
          }

          if (Date.now() > deadlineRef.current) {
            stopPolling();
            setStage('done');
            // Giving up watching is not the same as the payment failing, and
            // this is exactly the case where it has quietly succeeded. Read
            // the balance before leaving, so a deposit that landed late shows
            // up instead of being invisible until the next reload.
            await refreshUser();
          }
        } catch {
          // Keep polling; a dropped request is not a failed transaction.
        }
      })();
    }, 2500);
  };

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const problem = validationError();
    if (problem || amount === '') {
      setError(problem ?? 'Enter an amount.');
      return;
    }

    setError(null);
    setStage('waiting');
    try {
      // Clearing the account sends the shilling balance itself. Converting
      // $1.00 back at the quoted rate asks for KSh 130.14 against a balance
      // of KSh 130.00, which the server refuses — correctly, and for an
      // amount the trader never asked for.
      // The currency is always stated. The server reads an absent one as
      // USD, so the old shilling path — which simply left it out — would
      // have had a KSh amount charged as dollars the moment the operator
      // switched the withdrawal currency to KES.
      const body = wantsAll
        ? { amount: availableKes, phone, currency: 'KES' }
        : { amount: value, phone, currency: inUsd ? 'USD' : 'KES' };
      const res = await api.post<{ transaction: Transaction }>(
        isDeposit ? '/wallet/deposit' : '/wallet/withdraw',
        body
      );
      setTxn(res.transaction);
      startPolling(res.transaction.id);
      if (!isDeposit) await refreshUser();
    } catch (err) {
      setStage('form');
      setError(err instanceof ApiError ? err.message : 'Could not complete the request.');
    }
  };

  /**
   * What actually moves over M-Pesa, in shillings.
   *
   * `value` is what was typed, and that is now dollars on both screens — so
   * showing it with a KSh label read "KSh 1.00" for a $1 transfer that really
   * moves 129. Once the transaction exists its amount is authoritative,
   * because the server converted at its own rate; before it comes back the
   * quote is the best available.
   */
  const chargedKes = txn
    ? txn.amount
    : wantsAll
      ? availableKes
      : inUsd
        ? Math.round(value * rate)
        : value;
  // On a withdrawal M-Pesa's charge comes out first, so the phone receives less
  const receivedKes = isDeposit
    ? chargedKes
    : txn
      ? txn.amount - (txn.charge ?? 0)
      : afterCharge(Math.round(chargedKes), config.withdrawalCharges ?? []);
  const chargeKes = Math.round(chargedKes) - receivedKes;

  const title = isDeposit ? 'Deposit via M-Pesa' : 'Withdraw to M-Pesa';
  const inlineError = error ?? validationError();

  // No subtitle: the number field carries its own label, so a line restating
  // where the prompt goes only pushed the amount box further down the screen.
  return (
    <Modal
      title={title}
      onClose={() => {
        stopPolling();
        void refreshUser();
        closeModal();
      }}
    >
      {stage === 'form' && (
        <form onSubmit={(e) => void submit(e)} noValidate>
          {inlineError && <div className="form-error">{inlineError}</div>}

          {!isDeposit && (
            <div className="payout-row" style={{ marginBottom: 16 }}>
              <span className="k">Available to withdraw</span>
              <span className="v tnum" style={{ color: 'var(--ink)' }}>
                {inUsd ? usd(available) : ksh(available)}
              </span>
            </div>
          )}

          {/* Stated on the deposit screen too, not just when a withdrawal is
              refused — a condition attached to money is only fair if it is
              known before the money goes in. */}
          {turnoverRemaining > 0 && (
            <div className="turnover">
              <div className="turnover-head">
                <span>Trading requirement</span>
                {/* An account-level figure, so it follows the account's unit
                    rather than the unit M-Pesa happens to move. */}
                <span className="tnum">
                  {money(turnoverProgress)} / {money(turnoverRequired)}
                </span>
              </div>
              <div className="turnover-bar" aria-hidden="true">
                <i style={{ width: Math.round(turnoverPct * 100) + '%' }} />
              </div>
              <p className="turnover-note">
                {isDeposit
                  ? 'Deposits must be traded through ' + config.turnoverMultiple +
                    '× before they can be withdrawn. This deposit will add ' +
                    money(
                      (inUsd ? Math.round(Math.max(value, 0) * rate) : Math.max(value, 0)) *
                        config.turnoverMultiple
                    ) + '.'
                  : money(turnoverRemaining) + ' of trading left before you can withdraw.'}
              </p>
            </div>
          )}

          <div className="form-field">
            <label htmlFor="wallet-amount">Amount</label>
            <div className="input-prefix">
              <span className="pfx">{inUsd ? '$' : 'KSh'}</span>
              {/* type="text" with a decimal inputMode rather than type="number":
                  the number input has focus and keyboard quirks on Android that
                  can leave the field untypable, and it buys nothing here. */}
              <input
                id="wallet-amount"
                className={'input' + (inlineError ? ' invalid' : '')}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value.replace(/[^0-9.]/g, ''));
                  setError(null);
                }}
                placeholder={String(minimum)}
                required
              />
            </div>
            {inUsd ? (
              <div className="fx-line">
                <span>Minimum ${minimum} · $1 = KSh {rate.toFixed(2)}</span>
                <b className="tnum">
                  {Number.isFinite(value) && value > 0
                    ? (isDeposit ? 'M-Pesa will ask for ' : 'You will receive ') +
                      ksh(isDeposit ? Math.round(value * rate) : receivedKes, true)
                    : 'Enter an amount'}
                </b>
              </div>
            ) : (
              <div className="field-error" style={{ color: 'var(--subtle)' }}>
                Minimum {ksh(minimum, true)}.
              </div>
            )}
            {!isDeposit && value > 0 && chargeKes > 0 && (
              <div className="field-error" style={{ color: 'var(--muted)' }}>
                {inUsd ? '' : 'You will receive ' + ksh(receivedKes, true) + '. '}
                M-Pesa charge {ksh(chargeKes, true)}, taken from the {ksh(Math.round(chargedKes), true)}.
              </div>
            )}
          </div>

          <div className="form-field">
            <label htmlFor="wallet-phone">
              {isDeposit ? 'M-Pesa number to charge' : 'M-Pesa number to pay'}
            </label>
            <div className="input-prefix">
              <span className="pfx">+254</span>
              <input
                id="wallet-phone"
                className="input"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value.replace(/[^0-9+]/g, ''));
                  setError(null);
                }}
                placeholder="0712345678"
                required
              />
            </div>
            {user && phone.replace(/D/g, '') !== user.phone.replace(/D/g, '') && (
              <div className="field-error" style={{ color: 'var(--muted)' }}>
                Not your registered number ({displayPhone(user.phone)}).
              </div>
            )}
          </div>

          <div className="chip-row" style={{ marginBottom: 18 }}>
            {(inUsd ? [1, 5, 10, 25, 50, 100] : QUICK).filter((v) => v >= minimum)
              .slice(0, 4)
              .map((v) => (
                <button
                  key={v}
                  type="button"
                  className="chip"
                  onClick={() => {
                    setAmount(String(v));
                    setError(null);
                  }}
                >
                  {inUsd ? '$' + v : v >= 1000 ? v / 1000 + 'K' : v}
                </button>
              ))}
          </div>

          <button className="btn btn-primary btn-lg btn-block" type="submit">
            {isDeposit ? 'Send M-Pesa request' : 'Withdraw now'}
          </button>

          <p className="form-note">
            {isDeposit
              ? 'You will get an STK push on your phone. Enter your M-Pesa PIN to confirm.'
              : 'Payouts are sent straight to your registered M-Pesa number.'}
          </p>
        </form>
      )}

      {stage === 'waiting' && (
        <div className="stk-wait">
          <div className="stk-ring" />
          <div className="t">
            {isDeposit ? 'Verifying deposit' : 'Verifying withdrawal'}
          </div>
        </div>
      )}

      {stage === 'done' && txn && (
        <div className="stk-done">
          <div className={'stk-badge ' + (txn.status === 'SUCCESS' ? 'ok' : 'bad')}>
            {txn.status === 'SUCCESS' ? '✓' : txn.status === 'PENDING' ? '⏳' : '✕'}
          </div>
          <div className="t" style={{ fontSize: 17, fontWeight: 700, marginBottom: 6 }}>
            {txn.status === 'SUCCESS'
              ? (isDeposit ? 'Deposit received' : 'Withdrawal sent')
              : txn.status === 'PENDING'
                ? 'Still processing'
                : (isDeposit ? 'Deposit not completed' : 'Withdrawal failed')}
          </div>
          {txn.status !== 'SUCCESS' && (
            <p className="d" style={{ color: 'var(--muted)' }}>
              {txn.status === 'PENDING'
                ? 'This is taking longer than usual. We will update your balance the moment M-Pesa confirms.'
                : txn.message ??
                  (isDeposit
                    ? 'The request was cancelled or timed out. No money left your account.'
                    : 'The payout could not be sent. Your balance has been restored.')}
            </p>
          )}
          <button
            className="btn btn-primary btn-lg btn-block"
            style={{ marginTop: 20 }}
            onClick={() => {
              stopPolling();
              void refreshUser();
              closeModal();
            }}
          >
            Done
          </button>
        </div>
      )}
    </Modal>
  );
}
