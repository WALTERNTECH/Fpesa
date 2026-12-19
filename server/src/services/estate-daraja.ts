import { darajaInternals, msisdn } from './daraja.js';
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

  async registerC2B(p) {
    const c = paymentConfig.get();
    const body = { ShortCode: c.shortcode, ResponseType: 'Completed', ConfirmationURL: p.confirmUrl, ValidationURL: p.validateUrl };
    const already = (e: unknown) => /already\s+registered/i.test(String((e as PaymentError)?.detail ?? (e as Error)?.message ?? ''));
    try {
      await post('/mpesa/c2b/v2/registerurl', body);
      return { ok: true, already: false, message: 'registered' };
    } catch (err) {
      if (already(err)) return { ok: false, already: true, message: 'already registered' };
      try {
        await post('/mpesa/c2b/v1/registerurl', body);
        return { ok: true, already: false, message: 'registered (v1)' };
      } catch (err2) {
        if (already(err2)) return { ok: false, already: true, message: 'already registered' };
        const d = (err2 as PaymentError).detail ?? (err2 as Error).message;
        return { ok: false, already: false, message: String(d).slice(0, 300) };
      }
    }
  },
};
