import { randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '../env.js';
import { db, pgErrorCode } from '../lib/db.js';
import { hub } from '../realtime/hub.js';
import { maskUsername } from './trading.js';
import {
  PaymentError,
  callbackUrl as buildCallbackUrl,
  canVerify,
  getStatus,
  initiateB2CPayout,
  initiateStkPush,
  newPayoutId,
  setMockSettlementHandler,
  type ProviderStatus,
  type TxKind,
} from './payments.js';
import { paymentConfig } from './payment-config.js';
import { solvency } from './solvency.js';
import { sendWithdrawalPaid } from './mailer.js';
import { utilityTopup } from './utility-topup-wiring.js';
import { splitPayout } from './payout-charge.js';

export type TxRow = {
  id: string;
  user_id: string;
  kind: 'DEPOSIT' | 'WITHDRAWAL';
  amount: string | number;
  status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'EXPIRED';
  phone: string;
  provider_txn_id: string | null;
  reference: string;
  mpesa_receipt: string | null;
  result_desc: string | null;
  /** Safaricom's charge, taken out of a withdrawal before it is sent */
  payout_charge?: string | number | null;
  created_at: string;
  updated_at: string;
};

export type PublicTx = {
  id: string;
  kind: 'DEPOSIT' | 'WITHDRAWAL';
  amount: number;
  status: TxRow['status'];
  phone: string;
  reference: string;
  mpesaReceipt: string | null;
  message: string | null;
  /** M-Pesa's charge on a withdrawal; amount less this is what reaches the phone */
  charge: number;
  createdAt: string;
  updatedAt: string;
};

export function toPublicTx(row: TxRow): PublicTx {
  return {
    id: row.id,
    kind: row.kind,
    amount: Number(row.amount),
    status: row.status,
    phone: row.phone,
    reference: row.reference,
    mpesaReceipt: row.mpesa_receipt,
    message: row.result_desc,
    charge: Number(row.payout_charge ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class WalletError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

/**
 * Eleven characters, deliberately.
 *
 * M-Pesa caps the account reference at twelve, and an over-long value is
 * rejected by Safaricom rather than by the provider — which surfaces as a
 * mysterious failed payment instead of a validation error. The old
 * "FP-D-XXXXXXXXXXXX" form was seventeen.
 */
function reference(kind: 'D' | 'W' | 'F'): string {
  return kind + randomBytes(5).toString('hex').toUpperCase();
}

/**
 * Where the provider sends the result.
 *
 * Safaricom is told this address on every single request rather than having it
 * registered once in their portal, which is what makes a shortcode connectable
 * from the console with no step at Safaricom's end — and what makes moving the
 * platform between hosts a change to PUBLIC_URL rather than a support ticket.
 *
 * The secret segment comes from the stored configuration, so rotating it in the
 * console takes effect on the next payment.
 */
function callbackUrl(): string {
  const url = buildCallbackUrl();
  if (!url) {
    throw new WalletError(
      'CALLBACK_UNCONFIGURED',
      'Payments are not fully configured yet. Please contact support.',
      503
    );
  }
  return url;
}

/**
 * Refuses the request before anyone is charged if the shortcode is not ready.
 *
 * Checked here rather than left to the adapter because the failure modes read
 * very differently: "mobile money is not switched on yet" is a true and
 * actionable thing to say, whereas a Safaricom validation error arriving after a
 * prompt was attempted looks to the trader like their own details were wrong.
 */
function assertCollectable(): void {
  if (env.paymentsMock) return;
  if (!paymentConfig.canCollect()) {
    const cfg = paymentConfig.get();
    console.warn(
      '[wallet] deposit refused: ' +
        (cfg.unreadable
          ? 'stored credentials cannot be decrypted'
          : !cfg.enabled
            ? 'M-Pesa is saved but switched off in the console'
            : 'missing ' + paymentConfig.missing().join(', '))
    );
    throw new WalletError(
      'PAYMENTS_UNCONFIGURED',
      'Deposits are not available right now. Please try again shortly.',
      503
    );
  }
}

function assertPayable(): void {
  if (env.paymentsMock) return;
  if (!paymentConfig.canPayout()) {
    console.warn('[wallet] withdrawal refused: missing ' + paymentConfig.missing().join(', '));
    throw new WalletError(
      'PAYMENTS_UNCONFIGURED',
      'Withdrawals are not available right now. Nothing has been taken from your balance.',
      503
    );
  }
}

/** Both are configurable; 0 removes our own ceiling. See env.ts. */
const MAX_DEPOSIT = env.maxDeposit;
const MAX_WITHDRAWAL = env.maxWithdrawal;

// --------------------------------------------------------------- deposits
export async function startDeposit(user: {
  id: string;
  phone: string;
  username: string;
}, amount: number, payFrom?: string): Promise<PublicTx> {
  // The prompt can go to any M-Pesa number — someone paying from a second line
  // or a family member's phone is ordinary. The number used is recorded on the
  // transaction, so the statement shows where the money actually came from
  // rather than where it was assumed to come from.
  const phone = payFrom || user.phone;
  const value = Math.round(amount);
  if (!Number.isFinite(value) || value < env.minDeposit) {
    throw new WalletError(
      'AMOUNT_TOO_LOW',
      'Minimum deposit is KSh ' + env.minDeposit + '.'
    );
  }
  if (MAX_DEPOSIT > 0 && value > MAX_DEPOSIT) {
    throw new WalletError(
      'AMOUNT_TOO_HIGH',
      'Maximum single deposit is KSh ' + MAX_DEPOSIT.toLocaleString('en-KE') + '.'
    );
  }

  const ref = reference('D');
  // Fail before charging anyone if the shortcode or the callback address is
  // not configured. Safaricom is sent the callback on every STK request, and a
  // deposit with no route back for the result is worthless whatever the
  // provider.
  assertCollectable();
  callbackUrl();

  const { data, error } = await db
    .from('transactions')
    .insert({
      user_id: user.id,
      kind: 'DEPOSIT',
      amount: value,
      phone,
      reference: ref,
      status: 'PENDING',
    })
    .select('*')
    .single();

  if (error || !data) {
    console.error('[wallet] could not record deposit:', error?.message);
    throw new WalletError('DEPOSIT_FAILED', 'Could not start the deposit.', 500);
  }
  const row = data as TxRow;

  try {
    const provider = await initiateStkPush({
      phone,
      amount: value,
      reference: ref,
      callbackUrl: callbackUrl(),
    });
    await db
      .from('transactions')
      .update({ provider_txn_id: provider.providerId, updated_at: new Date().toISOString() })
      .eq('id', row.id);
    return toPublicTx({ ...row, provider_txn_id: provider.providerId });
  } catch (err) {
    // The STK request never reached M-Pesa, so close the record out rather
    // than leaving a phantom PENDING deposit on the user's history.
    await db
      .from('transactions')
      .update({
        status: 'FAILED',
        result_desc: err instanceof Error ? err.message : 'Request failed',
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id);
    if (err instanceof PaymentError) throw new WalletError(err.code, err.message, err.status);
    throw new WalletError('DEPOSIT_FAILED', 'Could not send the M-Pesa prompt.', 502);
  }
}

/**
 * Fund the house float with real money.
 *
 * The float is what the solvency guard measures a live position against, and
 * until now it was a typed number — a statement about the payout account that
 * nothing checked. This is the same statement with an M-Pesa receipt behind
 * it: the operator pays the paybill from their own phone, and the float rises
 * by exactly what arrived.
 *
 * It is not a trader deposit and must never be mistaken for one. It credits no
 * balance, carries no turnover requirement, and stays out of the public feed.
 * The book counts only DEPOSIT rows as trader cash, so this money is counted
 * once, as operator float.
 */
export async function startFloatTopUp(
  admin: { id: string; phone: string },
  amount: number,
  payFrom?: string
): Promise<PublicTx> {
  const phone = payFrom || admin.phone;
  const value = Math.round(amount);
  if (!Number.isFinite(value) || value < env.minDeposit) {
    throw new WalletError('AMOUNT_TOO_LOW', 'Minimum top-up is KSh ' + env.minDeposit + '.');
  }
  if (MAX_DEPOSIT > 0 && value > MAX_DEPOSIT) {
    throw new WalletError(
      'AMOUNT_TOO_HIGH',
      'Maximum single top-up is KSh ' + MAX_DEPOSIT.toLocaleString('en-KE') + '.'
    );
  }

  const ref = reference('F');
  assertCollectable();
  callbackUrl();

  const { data, error } = await db
    .from('transactions')
    .insert({
      user_id: admin.id,
      kind: 'FLOAT_TOPUP',
      amount: value,
      phone,
      reference: ref,
      status: 'PENDING',
    })
    .select('*')
    .single();

  if (error || !data) {
    console.error('[wallet] could not record float top-up:', error?.message);
    throw new WalletError('TOPUP_FAILED', 'Could not start the top-up.', 500);
  }
  const row = data as TxRow;

  try {
    const provider = await initiateStkPush({
      phone,
      amount: value,
      reference: ref,
      callbackUrl: callbackUrl(),
    });
    await db
      .from('transactions')
      .update({ provider_txn_id: provider.providerId, updated_at: new Date().toISOString() })
      .eq('id', row.id);
    return toPublicTx({ ...row, provider_txn_id: provider.providerId });
  } catch (err) {
    await db
      .from('transactions')
      .update({
        status: 'FAILED',
        result_desc: err instanceof Error ? err.message : 'Request failed',
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id);
    if (err instanceof PaymentError) throw new WalletError(err.code, err.message, err.status);
    throw new WalletError('TOPUP_FAILED', 'Could not send the M-Pesa prompt.', 502);
  }
}

// ------------------------------------------------------------ withdrawals
export async function startWithdrawal(user: {
  id: string;
  phone: string;
  username: string;
}, amount: number, payTo?: string): Promise<PublicTx> {
  /**
   * Payouts may be sent to a number other than the registered one.
   *
   * Worth being clear-eyed about: this is the control that normally stops a
   * stolen session draining an account to a stranger's phone, and sending
   * elsewhere is also the classic laundering route. It is allowed because the
   * operator asked for it, and every payout records the destination, so an
   * account paying out to a number that is not its own is at least visible
   * afterwards rather than invisible.
   */
  const phone = payTo || user.phone;
  const value = Math.round(amount);
  if (!Number.isFinite(value) || value < env.minWithdrawal) {
    throw new WalletError(
      'AMOUNT_TOO_LOW',
      'Minimum withdrawal is KSh ' + env.minWithdrawal + '.'
    );
  }
  if (MAX_WITHDRAWAL > 0 && value > MAX_WITHDRAWAL) {
    throw new WalletError(
      'AMOUNT_TOO_HIGH',
      'Maximum single withdrawal is KSh ' + MAX_WITHDRAWAL.toLocaleString('en-KE') + '.'
    );
  }

  const ref = reference('W');
  assertPayable();
  const url = callbackUrl();

  // Reserve first: the balance is debited inside the same transaction that
  // creates the payout record, so the funds cannot be traded while in flight.
  const { data, error } = await db.rpc('fpesa_reserve_withdrawal', {
    p_user: user.id,
    p_amount: value,
    p_phone: phone,
    p_reference: ref,
  });

  if (error) {
    const code = pgErrorCode(error.message);
    if (code === 'INSUFFICIENT_FUNDS') {
      throw new WalletError('INSUFFICIENT_FUNDS', 'Your balance is lower than that amount.');
    }
    if (code === 'WITHDRAWAL_IN_FLIGHT') {
      throw new WalletError(
        'WITHDRAWAL_IN_FLIGHT',
        'You already have a withdrawal being processed. Wait for it to finish.'
      );
    }
    if (code === 'TEST_ACCOUNT_LIMIT') {
      // A flagged account's balance is mostly forced test outcomes, so what it
      // may take out is what it actually paid in, net of what it has already
      // been paid. The figure is quoted rather than just refused, because the
      // point of testing this is seeing where the ceiling falls.
      const cap = Number(/TEST_ACCOUNT_LIMIT:([0-9.]+)/.exec(error.message)?.[1] ?? 0);
      throw new WalletError(
        'TEST_ACCOUNT_LIMIT',
        cap > 0
          ? 'This account is flagged for testing, so it can withdraw what it has paid in: KSh ' +
            cap.toLocaleString('en-KE', { minimumFractionDigits: 2 }) + '.'
          : 'This account is flagged for testing, and its deposits have already been paid back out, ' +
            'so there is nothing left for it to withdraw.'
      );
    }
    if (code === 'TURNOVER_NOT_MET') {
      // The function appends the shortfall to the code, so the trader is told
      // exactly how much trading is left rather than just being refused.
      const short = Number(/TURNOVER_NOT_MET:([0-9.]+)/.exec(error.message)?.[1] ?? 0);
      throw new WalletError(
        'TURNOVER_NOT_MET',
        'You have KSh ' + short.toLocaleString('en-KE', { minimumFractionDigits: 2 }) +
          ' of trading left before this deposit can be withdrawn.'
      );
    }
    console.error('[wallet] reserve failed:', error.message);
    throw new WalletError('WITHDRAWAL_FAILED', 'Could not start the withdrawal.', 500);
  }

  const reserved = data as { transaction: TxRow; balance: string | number };
  const row = reserved.transaction;

  try {
    if (phone !== user.phone) {
      console.log(
        '[wallet] payout for ' + user.username + ' going to ' + phone +
        ', not the registered ' + user.phone
      );
    }
    // Recorded before the request leaves, not after it returns.
    //
    // On the direct integration this id is the only thing that will
    // authenticate the result callback, and Safaricom can answer faster than a
    // database write completes. Writing it afterwards left a window in which a
    // genuine result arrived looking forged, was ignored, and stranded a payout
    // that had actually gone out. Reserving it first closes that.
    const payoutId = newPayoutId(ref);

    // On the direct integration Safaricom's charge comes out of the withdrawal,
    // the same way it comes out of a rent payout: sent on top, it left every
    // payout short by exactly the charge. Stored with the row, because a second
    // send has to be for the same figure and the trader is shown it.
    const { net, charge } = paymentConfig.get().provider === 'daraja' ? splitPayout(value) : { net: value, charge: 0 };
    if (payoutId || charge) {
      const { error: noted } = await db
        .from('transactions')
        .update({ ...(payoutId ? { provider_txn_id: payoutId } : {}), payout_charge: charge, updated_at: new Date().toISOString() })
        .eq('id', row.id);
      // Nothing has been sent yet, so the balance goes straight back
      if (noted) throw new Error('could not record the payout: ' + noted.message);
      row.payout_charge = charge;
    }

    const provider = await initiateB2CPayout({
      phone,
      amount: net,
      reference: ref,
      description: 'Fpesa withdrawal',
      callbackUrl: url,
      name: user.username,
      payoutId: payoutId || undefined,
    });

    // IntaSend issues its own id, so the row is stamped on the way back
    // instead. On Daraja the two are the same value and this is a no-op.
    if (provider.providerId && provider.providerId !== payoutId) {
      await db
        .from('transactions')
        .update({ provider_txn_id: provider.providerId, updated_at: new Date().toISOString() })
        .eq('id', row.id);
    }

    hub.toUser(user.id, { type: 'balance', realBalance: Number(reserved.balance) });
    return toPublicTx({ ...row, provider_txn_id: provider.providerId });
  } catch (err) {
    // The provider's own reason is recorded rather than a generic line. Five
    // payouts once failed here with "Payout could not be sent" against a funded
    // wallet, and the record gave no way to tell that the thing actually empty
    // was a separate fee balance. The reason is the whole value of the row when
    // someone comes to ask why.
    const reason =
      err instanceof PaymentError && err.detail
        ? err.detail.slice(0, 500)
        : err instanceof Error && err.message
          ? 'Payout could not be sent: ' + err.message.slice(0, 400)
          : 'Payout could not be sent';

    // The request went out and Safaricom never answered, so nobody knows
    // whether the money left the paybill. Refunding here is how a platform pays
    // twice for one withdrawal: the trader gets their balance back and the
    // payment lands on their phone as well. So the transaction is held exactly
    // as it is — reserved, pending, visible in the console's awaiting-result
    // list — and a person settles it against the M-Pesa statement.
    if (err instanceof PaymentError && err.code === 'PAYOUT_INDETERMINATE') {
      await db
        .from('transactions')
        .update({ result_desc: reason, updated_at: new Date().toISOString() })
        .eq('id', row.id);
      console.error('[wallet] payout ' + ref + ' is INDETERMINATE and is NOT being refunded. ' + reason);
      throw new WalletError(err.code, err.message, err.status);
    }

    // Everything else means the payout never left our side — the provider
    // declined it, or we could not authenticate, or it was never configured.
    // Hand the money straight back.
    await finaliseTransaction(ref, 'FAILED', null, null, reason);
    if (err instanceof PaymentError) throw new WalletError(err.code, err.message, err.status);
    throw new WalletError('WITHDRAWAL_FAILED', 'Could not send the payout.', 502);
  }
}

// ------------------------------------------------------- settle either kind
export async function finaliseTransaction(
  ref: string,
  status: ProviderStatus,
  receipt: string | null,
  resultCode: string | null,
  resultDesc: string | null,
  providerId: string | null = null
): Promise<void> {
  if (status === 'PENDING') return;

  const { data: existing } = await db
    .from('transactions')
    .select('id, kind, user_id, amount, status, payout_charge')
    .eq('reference', ref)
    .maybeSingle();
  if (!existing) {
    console.warn('[wallet] callback for unknown reference ' + ref);
    return;
  }
  const tx = existing as { id: string; kind: 'DEPOSIT' | 'WITHDRAWAL' | 'FLOAT_TOPUP'; user_id: string; amount: string | number; status: string; payout_charge?: string | number | null };
  if (tx.status !== 'PENDING') return;

  // A float top-up moves the operator's own money, not a trader balance, so it
  // settles on its own path: no credit, no feed entry, and the cached book is
  // dropped so the new capacity is visible on the next quote rather than when
  // the cache happens to expire.
  if (tx.kind === 'FLOAT_TOPUP') {
    const { error: topupErr } = await db.rpc('fpesa_apply_float_topup', {
      p_reference: ref,
      p_status: status,
      p_receipt: receipt,
      p_result_code: resultCode,
      p_result_desc: resultDesc,
      p_provider_id: providerId,
    });
    if (topupErr) {
      console.error('[wallet] fpesa_apply_float_topup failed for ' + ref + ':', topupErr.message);
      return;
    }
    if (status === 'SUCCESS') solvency.invalidate();
    return;
  }

  const fn = tx.kind === 'DEPOSIT' ? 'fpesa_apply_deposit' : 'fpesa_settle_withdrawal';
  const args: Record<string, unknown> =
    tx.kind === 'DEPOSIT'
      ? {
          p_reference: ref,
          p_status: status,
          p_receipt: receipt,
          p_result_code: resultCode,
          p_result_desc: resultDesc,
          p_provider_id: providerId,
          p_turnover_multiple: env.turnoverMultiple,
        }
      : {
          p_reference: ref,
          p_status: status,
          p_receipt: receipt,
          p_result_code: resultCode,
          p_result_desc: resultDesc,
        };

  const { data, error } = await db.rpc(fn, args);
  if (error) {
    console.error('[wallet] ' + fn + ' failed for ' + ref + ':', error.message);
    return;
  }

  const result = data as { balance: string | number; duplicate?: boolean };
  if (result.duplicate) return;

  const balance = Number(result.balance);
  hub.toUser(tx.user_id, { type: 'balance', realBalance: balance });

  if (status === 'SUCCESS') {
    const { data: u } = await db
      .from('users')
      .select('username, email, phone')
      .eq('id', tx.user_id)
      .maybeSingle();
    const who = u as { username?: string; email?: string | null; phone?: string } | null;
    const username = who?.username;
    if (username) {
      hub.broadcast({
        type: 'feed',
        kind: tx.kind,
        username: maskUsername(username),
        amount: Number(tx.amount),
        createdAt: new Date().toISOString(),
      });
    }

    // A receipt only for money that has actually left, and only once the
    // provider has confirmed it. Sending on the request instead would hand
    // the trader a document for a payout that can still fail — and a receipt
    // is the thing people keep and quote back.
    //
    // It cannot affect the payout: the money is gone either way, and a
    // mailbox that is down must not turn a settled withdrawal into an error
    // the caller retries.
    if (tx.kind === 'WITHDRAWAL' && who?.email) {
      const receiptResult = await sendWithdrawalPaid(who.email, {
        // What reached the phone, so it matches the trader's M-Pesa message
        amount: 'KSh ' + (Number(tx.amount) - Number(tx.payout_charge ?? 0)).toLocaleString('en-KE', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
        phone: who.phone ?? '',
        receipt,
        reference: ref,
      });
      if (!receiptResult.sent) {
        console.error('[wallet] withdrawal receipt not sent for ' + ref + ':', receiptResult.reason);
      }
    }
  }
}

/**
 * Applies a provider callback.
 *
 * ## Two different proofs, because the two flows differ
 *
 * **Collections** can be re-read from Safaricom at any time, so the body is
 * treated purely as a hint: the status is confirmed against their API before any
 * balance changes, and a claimed success that cannot be confirmed is not
 * credited. A forged callback is therefore useless even if the URL leaks.
 *
 * **Payouts** cannot be re-read — Safaricom delivers a B2C result once and
 * offers no query for it — so there is nothing to confirm against. What stands
 * in for it is the originator id: a `<reference>-<128 bits>` value generated per
 * payout, sent only to Safaricom, and stored on the transaction. A callback
 * quoting it back could only have come from the party we sent it to. A payout
 * callback whose id does not match the stored one is ignored outright, because
 * acting on it would either pay a trader twice or refund money that has already
 * left the paybill.
 *
 * The id is compared with `timingSafeEqual` — a plain `===` on a secret leaks
 * its prefix to anyone willing to measure, and the whole value of the id is that
 * it cannot be arrived at by guessing.
 */
export async function handleProviderCallback(payload: {
  kind: TxKind;
  reference: string;
  providerId: string | null;
  status: ProviderStatus;
  receipt: string | null;
  resultCode: string | null;
  resultDesc: string | null;
}): Promise<void> {
  let status = payload.status;
  let receipt = payload.receipt;
  let resultCode = payload.resultCode;
  let resultDesc = payload.resultDesc;

  // Safaricom's collection callback carries no account reference, so recover it
  // from the id we stored when the prompt was sent.
  let ref = payload.reference;
  if (!ref && payload.providerId) {
    const { data } = await db
      .from('transactions')
      .select('reference')
      .eq('provider_txn_id', payload.providerId)
      .maybeSingle();
    ref = (data as { reference?: string } | null)?.reference ?? '';
    if (!ref) {
      console.warn(
        '[wallet] callback for an id we never issued: ' + payload.providerId.slice(0, 40)
      );
      return;
    }
  }

  if (!env.paymentsMock && payload.providerId) {
    if (canVerify(payload.kind)) {
      const confirmed = await getStatus(payload.kind, payload.providerId);
      if (confirmed) {
        status = confirmed.status;
        receipt = confirmed.receipt ?? receipt;
        resultCode = confirmed.resultCode ?? resultCode;
        resultDesc = confirmed.resultDesc ?? resultDesc;
      } else if (status === 'SUCCESS') {
        // Could not verify a claimed success — do not credit on the webhook
        // alone. The sweep settles it once the provider answers.
        console.warn('[wallet] unverified SUCCESS callback for ' + ref + '; deferring');
        return;
      }
    } else if (!(await originatorMatches(ref, payload.providerId))) {
      console.warn(
        '[wallet] payout callback for ' + ref + ' did not quote the id we issued; ignoring'
      );
      return;
    }
  }

  // A withdrawal refused only because the paybill's Utility account is short:
  // the money is moved back from Working and the payout sent once more. The
  // trader's balance stays reserved meanwhile, and is handed back if the move
  // does not work. The row is read again so a payout an operator has already
  // settled is left alone.
  if (payload.kind === 'WITHDRAWAL' && status === 'FAILED' && resultCode === '1' && paymentConfig.get().provider === 'daraja') {
    const row = await pendingWithdrawal(ref);
    const taken = row !== null && (await utilityTopup.take('trader', ref, Number(row.amount), { resultCode, resultDesc }).catch((err) => {
      console.error('[wallet] top-up for ' + ref + ' failed:', err);
      return false;
    }));
    if (taken) return;
  }

  await finaliseTransaction(ref, status, receipt, resultCode, resultDesc, payload.providerId);
}

async function pendingWithdrawal(ref: string): Promise<TxRow | null> {
  const { data } = await db.from('transactions').select('*').eq('reference', ref).eq('kind', 'WITHDRAWAL').eq('status', 'PENDING').maybeSingle();
  return (data as TxRow | null) ?? null;
}

/**
 * Sends a withdrawal again after Utility was topped up. The first attempt is
 * known to have failed, so this is the only one in flight.
 */
export async function resendWithdrawal(ref: string): Promise<void> {
  const row = await pendingWithdrawal(ref);
  if (!row) return; // settled by an operator meanwhile
  // A new id, stored before the request leaves: only its result counts now, and
  // a repeat of the first refusal no longer matches.
  const payoutId = newPayoutId(ref);
  const { data: claimed, error } = await db
    .from('transactions')
    .update({ provider_txn_id: payoutId, updated_at: new Date().toISOString() })
    .eq('id', row.id)
    .eq('status', 'PENDING')
    .select('id');
  if (error || !(claimed ?? []).length) throw new Error('could not record the new payout id for ' + ref);
  try {
    await initiateB2CPayout({
      phone: row.phone,
      amount: Number(row.amount) - Number(row.payout_charge ?? 0),
      reference: ref,
      description: 'Fpesa withdrawal',
      callbackUrl: callbackUrl(),
      name: 'withdrawal',
      payoutId,
    });
  } catch (err) {
    const reason = err instanceof PaymentError && err.detail ? err.detail.slice(0, 500) : String((err as Error).message).slice(0, 400);
    if (err instanceof PaymentError && err.code === 'PAYOUT_INDETERMINATE') {
      // Same rule as the first send: nobody knows, so nobody refunds.
      await db.from('transactions').update({ result_desc: reason, updated_at: new Date().toISOString() }).eq('id', row.id);
      console.error('[wallet] payout ' + ref + ' (second send) is INDETERMINATE and is NOT being refunded. ' + reason);
      return;
    }
    await finaliseTransaction(ref, 'FAILED', null, null, reason);
  }
}

/** The top-up did not work: the first refusal stands and the balance goes back. */
export async function refuseWithdrawal(ref: string, result: unknown): Promise<void> {
  const r = (result ?? {}) as { resultCode?: string | null; resultDesc?: string | null };
  await finaliseTransaction(ref, 'FAILED', null, r.resultCode ?? null, r.resultDesc ?? null);
}

/**
 * Whether a payout callback quoted back the id we gave Safaricom.
 *
 * Compared in constant time, and only ever against the id recorded on that one
 * transaction — so this answers "did the party we sent this to send it back",
 * which for a flow with no status API is the whole of the authentication.
 */
async function originatorMatches(ref: string, providerId: string): Promise<boolean> {
  const { data } = await db
    .from('transactions')
    .select('provider_txn_id')
    .eq('reference', ref)
    .maybeSingle();
  const stored = (data as { provider_txn_id?: string | null } | null)?.provider_txn_id ?? '';
  if (!stored || stored.length !== providerId.length) return false;
  return timingSafeEqual(Buffer.from(stored), Buffer.from(providerId));
}

/** Payouts with no result, reported once each so the log is not a drumbeat. */
const shouted = new Set<string>();

/**
 * Webhooks get lost. Every minute, any deposit or payout still pending after
 * two minutes is reconciled directly against the provider.
 *
 * ## Why a stuck payout is not simply expired
 *
 * Expiring a deposit costs nothing — the money either arrived or it did not, and
 * Safaricom will say which. Expiring a *payout* refunds the trader's balance,
 * and on the direct integration there is no way to ask whether the money
 * already left the paybill. A blind refund after fifteen minutes would, on the
 * day Safaricom is slow or our callback URL was briefly wrong, hand back money
 * that had in fact been paid out — the platform paying twice for one
 * withdrawal, repeatedly, with nothing in the record to show it.
 *
 * So an unverifiable payout is never settled by a timer. It stays pending, it
 * is reported, and it appears in the console for an operator to resolve against
 * the Safaricom statement. That is slower and it is correct; the trader's money
 * is held, not lost, and the console says exactly how many are waiting.
 *
 * Where the provider can answer — IntaSend, or a collection on any provider —
 * nothing changes: it is reconciled and expired as before.
 */
/**
 * One pass of the reconciliation sweep.
 *
 * Split out of startReconciliation so a scheduled request can run it. On a
 * host with no process between requests there is no interval to hang it on,
 * and this is the one piece of the platform that genuinely must keep running
 * whether or not anybody is looking: it is what notices money that arrived
 * without a callback, and money that left without one.
 */
export async function reconcileOnce(): Promise<void> {
  await sweepPending();
}

async function sweepPending(): Promise<void> {
    const cutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const { data } = await db
      .from('transactions')
      .select('id, reference, provider_txn_id, created_at, kind')
      .eq('status', 'PENDING')
      .lt('created_at', cutoff)
      .limit(25);

    for (const row of (data ?? []) as Array<{
      reference: string;
      provider_txn_id: string | null;
      created_at: string;
      kind: TxKind;
    }>) {
      const ageMs = Date.now() - Date.parse(row.created_at);
      const verifiable = canVerify(row.kind);

      if (row.provider_txn_id && verifiable) {
        const confirmed = await getStatus(row.kind, row.provider_txn_id);
        if (confirmed && confirmed.status !== 'PENDING') {
          await finaliseTransaction(
            row.reference,
            confirmed.status,
            confirmed.receipt,
            confirmed.resultCode,
            confirmed.resultDesc
          );
          shouted.delete(row.reference);
          continue;
        }
      }

      if (ageMs <= 15 * 60 * 1000) continue;

      if (verifiable) {
        await finaliseTransaction(row.reference, 'EXPIRED', null, null, 'Timed out with no response');
        shouted.delete(row.reference);
      } else if (!shouted.has(row.reference)) {
        shouted.add(row.reference);
        console.error(
          '[wallet] payout ' + row.reference + ' has had no result from Safaricom for ' +
          Math.round(ageMs / 60000) + ' minutes. It is NOT being refunded automatically, ' +
          'because the money may already have left the paybill. Check the M-Pesa ' +
          'statement and resolve it in the console under Payments.'
        );
      }
    }
}

export function startReconciliation(): void {
  const sweep = sweepPending;
  setInterval(() => void sweep().catch((e) => console.error('[wallet] sweep:', e)), 60_000);
  void sweep().catch(() => undefined);

  // In mock mode the simulator drives settlement directly.
  setMockSettlementHandler((_kind, ref, status, receipt) => {
    void finaliseTransaction(ref, status, receipt, '0', 'Mock settlement');
  });
}
