import { darajaInternals, initiateB2CPayout, msisdn } from './daraja.js';
import { paymentConfig } from './payment-config.js';
import { PaymentError } from './payment-types.js';
import { MpesaUnclear, type EstateMpesa } from './estate-gateway.js';

/**
 * Safaricom calls for the real-estate gateway, made with FPESA Markets' own
 * shortcode and credentials (the ones saved under Payments).
 *
 * Readiness here does not depend on the trading "enabled" switch: that switch
 * opens deposits to traders. The gateway has its own switch in the console.
 */

const { accessToken, post, timestamp, stkPassword, securityCredential } = darajaInternals;

function hasKeys(): boolean {
  const c = paymentConfig.get();
  return c.provider === 'daraja' && !c.unreadable && Boolean(c.shortcode && c.consumerKey && c.consumerSecret);
}

/** A timeout, a dropped line or a 5xx: Safaricom may have acted. */
function unclear(err: unknown): boolean {
  if (!(err instanceof PaymentError)) return false;
  if (err.code === 'PAYMENTS_TIMEOUT' || err.code === 'PAYMENTS_UNREACHABLE') return true;
  return /-> 5\d\d /.test(err.detail ?? '');
}

/** The paybill's one internal transfer the API has: Working -> Utility. */
export async function moveToUtility(p: { amount: number; resultUrl: string; timeoutUrl: string }): Promise<Record<string, unknown>> {
  const c = paymentConfig.get();
  await accessToken();
  return post<Record<string, unknown>>('/mpesa/b2b/v1/paymentrequest', {
    Initiator: c.initiatorName,
    SecurityCredential: securityCredential(),
    CommandID: 'BusinessTransferFromMMFToUtility',
    SenderIdentifierType: '4',
    RecieverIdentifierType: '4',
    Amount: Math.round(p.amount),
    PartyA: c.shortcode,
    PartyB: c.shortcode,
    AccountReference: 'PAYOUTS',
    Remarks: 'Working to Utility for payouts',
    QueueTimeOutURL: p.timeoutUrl,
    ResultURL: p.resultUrl,
  });
}

export const estateMpesa: EstateMpesa = {
  status() {
    const c = paymentConfig.get();
    return {
      shortcode: c.shortcode,
      environment: c.environment,
      collect: hasKeys() && Boolean(c.passkey) && c.shortcodeType === 'paybill',
      payout: hasKeys() && Boolean(c.initiatorName) && Boolean(c.securityCredential || (c.initiatorPassword && c.certificate)),
    };
  },

  async stkPush(p) {
    const c = paymentConfig.get();
    const ts = timestamp();
    const phone = msisdn(p.phone);
    return post<Record<string, unknown>>('/mpesa/stkpush/v1/processrequest', {
      BusinessShortCode: c.shortcode,
      Password: stkPassword(ts),
      Timestamp: ts,
      TransactionType: 'CustomerPayBillOnline',
      Amount: Math.round(p.amount),
      PartyA: phone,
      PartyB: c.shortcode,
      PhoneNumber: phone,
      CallBackURL: p.callbackUrl,
      AccountReference: p.account.slice(0, 12),
      TransactionDesc: p.description.slice(0, 13) || 'Rent',
    });
  },

  async stkQuery(checkoutRequestId) {
    const c = paymentConfig.get();
    const ts = timestamp();
    return post<Record<string, unknown>>('/mpesa/stkpushquery/v1/query', {
      BusinessShortCode: c.shortcode, Password: stkPassword(ts), Timestamp: ts, CheckoutRequestID: checkoutRequestId,
    });
  },

  async b2b(p) {
    const c = paymentConfig.get();
    // Signing in and building the credential come first, so a failure there is
    // known to have sent nothing.
    await accessToken();
    const credential = securityCredential();
    try {
      return await post<Record<string, unknown>>('/mpesa/b2b/v1/paymentrequest', {
        Initiator: c.initiatorName,
        SecurityCredential: credential,
        CommandID: 'BusinessPayBill',
        SenderIdentifierType: '4',
        RecieverIdentifierType: '4',
        Amount: Math.round(p.amount),
        PartyA: c.shortcode,
        PartyB: p.paybill,
        AccountReference: p.account.slice(0, 13),
        Remarks: p.remarks.slice(0, 100) || 'Payout',
        QueueTimeOutURL: p.timeoutUrl,
        ResultURL: p.resultUrl,
      });
    } catch (err) {
      if (unclear(err)) throw new MpesaUnclear((err as PaymentError).detail ?? (err as Error).message);
      throw err;
    }
  },

  async b2c(p) {
    // FPESA Markets' own withdrawal path: same initiator, same credential, and
    // an originator id with a secret half that the result must quote back.
    try {
      const t = await initiateB2CPayout({
        phone: p.phone, amount: p.amount, reference: p.reference, description: p.remarks,
        callbackUrl: p.resultUrl, name: 'FPESA MarketSync payout',
      });
      return { ResponseCode: '0', ResponseDescription: t.resultDesc ?? 'Accepted', ConversationID: t.providerId, OriginatorConversationID: t.providerId };
    } catch (err) {
      if (err instanceof PaymentError && err.code === 'PAYOUT_INDETERMINATE') throw new MpesaUnclear(err.detail ?? err.message);
      throw err;
    }
  },

  async registerC2B(p) {
    const c = paymentConfig.get();
    const body = { ShortCode: c.shortcode, ResponseType: 'Completed', ConfirmationURL: p.confirmUrl, ValidationURL: p.validateUrl };
    const text = (e: unknown) => String((e as PaymentError)?.detail ?? (e as Error)?.message ?? '');
    const already = (e: unknown) => /already\s+registered|duplicate/i.test(text(e));
    // Success only when Safaricom says ResponseCode 0 — an HTTP 200 alone has
    // been seen to carry a refusal. The raw reply is kept for the console.
    const accepted = (r: Record<string, unknown>) => String(r.ResponseCode ?? r.responseCode ?? '') === '0' || /success/i.test(String(r.ResponseDescription ?? ''));
    try {
      const r = await post<Record<string, unknown>>('/mpesa/c2b/v2/registerurl', body);
      const raw = JSON.stringify(r);
      if (accepted(r)) return { ok: true, already: false, message: 'registered', raw };
      return { ok: false, already: /already|duplicate/i.test(raw), message: String(r.ResponseDescription ?? r.errorMessage ?? 'not accepted'), raw };
    } catch (err) {
      if (already(err)) return { ok: false, already: true, message: 'already registered', raw: text(err) };
      try {
        const r = await post<Record<string, unknown>>('/mpesa/c2b/v1/registerurl', body);
        const raw = JSON.stringify(r);
        if (accepted(r)) return { ok: true, already: false, message: 'registered (v1)', raw };
        return { ok: false, already: /already|duplicate/i.test(raw), message: String(r.ResponseDescription ?? r.errorMessage ?? 'not accepted'), raw };
      } catch (err2) {
        if (already(err2)) return { ok: false, already: true, message: 'already registered', raw: text(err2) };
        return { ok: false, already: false, message: text(err2).slice(0, 300), raw: 'v2: ' + text(err).slice(0, 200) + ' | v1: ' + text(err2).slice(0, 200) };
      }
    }
  },

  async pullRegister(p) {
    const c = paymentConfig.get();
    return post<Record<string, unknown>>('/pulltransactions/v1/register', {
      ShortCode: c.shortcode, RequestType: 'Pull', NominatedNumber: p.nominatedNumber, CallBackURL: p.callbackUrl,
    });
  },

  async pullQuery(p) {
    const c = paymentConfig.get();
    return post<Record<string, unknown>>('/pulltransactions/v1/query', {
      ShortCode: c.shortcode, StartDate: p.start, EndDate: p.end, OffSetValue: String(p.offset),
    });
  },

  async balance(p) {
    const c = paymentConfig.get();
    await accessToken();
    return post<Record<string, unknown>>('/mpesa/accountbalance/v1/query', {
      Initiator: c.initiatorName,
      SecurityCredential: securityCredential(),
      CommandID: 'AccountBalance',
      PartyA: c.shortcode,
      IdentifierType: '4',
      Remarks: 'Balance check',
      QueueTimeOutURL: p.timeoutUrl,
      ResultURL: p.resultUrl,
    });
  },

  async transactionStatus(p) {
    const c = paymentConfig.get();
    await accessToken();
    const credential = securityCredential();
    try {
      return await post<Record<string, unknown>>('/mpesa/transactionstatus/v1/query', {
        Initiator: c.initiatorName,
        SecurityCredential: credential,
        CommandID: 'TransactionStatusQuery',
        TransactionID: p.receipt,
        OriginalConversationID: '',
        PartyA: c.shortcode,
        IdentifierType: '4',
        ResultURL: p.resultUrl,
        QueueTimeOutURL: p.timeoutUrl,
        Remarks: 'Receipt check',
        Occasion: 'Receipt check',
      });
    } catch (err) {
      if (unclear(err)) throw new MpesaUnclear((err as PaymentError).detail ?? (err as Error).message);
      throw err;
    }
  },
};
