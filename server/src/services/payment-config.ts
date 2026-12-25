import { db } from '../lib/db.js';
import { env } from '../env.js';
import { open, seal } from '../lib/secrets.js';

/**
 * The live M-Pesa configuration, owned by the operations console.
 *
 * ## Why this exists
 *
 * Every payment credential used to be an environment variable, so connecting a
 * shortcode meant editing the host's settings and waiting for a restart. In
 * practice that put the one setting most likely to need correcting — a paybill
 * number, a passkey pasted with a trailing space — behind the one door the
 * person running the desk often cannot open. It now lives in the database, is
 * entered in the console, and is picked up by the running process on the next
 * refresh (or immediately, via the internal notify) with nothing restarted.
 *
 * ## Why it is cached
 *
 * A deposit must not wait on a settings read, and the reconciliation sweep runs
 * every minute. The values are held in memory, refreshed on a timer, and
 * refreshed immediately when the console saves — the same shape as the house
 * edge, for the same reason.
 *
 * A failed refresh keeps the last known configuration rather than reverting to
 * nothing. Dropping to "unconfigured" because the database blinked would reject
 * every deposit for the length of the outage.
 *
 * ## Environment variables still work
 *
 * If `MPESA_*` variables are present they seed the store on first boot, so an
 * existing deployment keeps working and a fresh one can still be configured
 * entirely from the host if that is preferred. Whatever is saved in the console
 * wins from then on.
 */

const REFRESH_MS = 20_000;

export type Environment = 'sandbox' | 'production';
export type ShortcodeType = 'paybill' | 'till';

export type PaymentConfig = {
  provider: 'daraja' | 'intasend';
  environment: Environment;
  shortcode: string;
  shortcodeType: ShortcodeType;
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
  initiatorName: string;
  initiatorPassword: string;
  /** Pre-generated in Safaricom's portal. Used as-is when present. */
  securityCredential: string;
  /** Safaricom's public certificate, from which a credential can be computed. */
  certificate: string;
  webhookToken: string;
  enabled: boolean;
  /** True when a stored secret could not be unsealed — see secrets.ts. */
  unreadable: boolean;
  checkedAt: string | null;
  checkOk: boolean | null;
  checkDetail: string | null;
  updatedAt: string | null;
};

const EMPTY: PaymentConfig = {
  provider: 'daraja',
  environment: 'sandbox',
  shortcode: '',
  shortcodeType: 'paybill',
  consumerKey: '',
  consumerSecret: '',
  passkey: '',
  initiatorName: '',
  initiatorPassword: '',
  securityCredential: '',
  certificate: '',
  webhookToken: '',
  enabled: false,
  unreadable: false,
  checkedAt: null,
  checkOk: null,
  checkDetail: null,
  updatedAt: null,
};

type Row = {
  provider: string;
  environment: string;
  shortcode: string | null;
  shortcode_type: string;
  consumer_key: string | null;
  consumer_secret: string | null;
  passkey: string | null;
  initiator_name: string | null;
  initiator_password: string | null;
  security_credential: string | null;
  certificate: string | null;
  webhook_token: string | null;
  enabled: boolean;
  checked_at: string | null;
  check_ok: boolean | null;
  check_detail: string | null;
  updated_at: string | null;
};

class PaymentConfigStore {
  private current: PaymentConfig = { ...EMPTY };
  private timer: NodeJS.Timeout | null = null;
  private seeded = false;
  private loaded = false;
  private reading: Promise<void> | null = null;

  /** The live configuration. Synchronous on purpose — see the note above. */
  get(): PaymentConfig {
    return this.current;
  }

  /**
   * Whether money can actually move right now.
   *
   * Deliberately strict: enabled, plus every credential the chosen flow needs.
   * A partially configured shortcode that accepted deposit attempts would fail
   * them at Safaricom, where the error text tells the trader nothing.
   */
  canCollect(): boolean {
    const c = this.current;
    return (
      c.enabled &&
      !c.unreadable &&
      Boolean(c.shortcode && c.consumerKey && c.consumerSecret && c.passkey)
    );
  }

  /**
   * Payouts need more than collections do: B2C is authorised by an API
   * operator, not by the passkey, so the initiator name and password are
   * additionally required. Collections working while payouts do not is a
   * normal, reportable state rather than a bug — the console says which.
   */
  canPayout(): boolean {
    const c = this.current;
    return (
      this.canCollect() &&
      Boolean(c.initiatorName) &&
      Boolean(c.securityCredential || (c.initiatorPassword && c.certificate))
    );
  }

  /**
   * What collections still need. Nothing about payouts appears here.
   *
   * Keeping the two apart matters more than it looks: a shortcode that can
   * take deposits but not send payouts is a normal state to be in for weeks,
   * and listing the payout credentials as "missing" next to a "nothing is
   * live" headline reads as though they are what is stopping deposits.
   */
  missingForDeposits(): string[] {
    const c = this.current;
    const out: string[] = [];
    if (!c.shortcode) out.push('shortcode');
    if (!c.consumerKey) out.push('consumer key');
    if (!c.consumerSecret) out.push('consumer secret');
    if (!c.passkey) out.push('passkey');
    return out;
  }

  /** What payouts need on top of that. */
  missingForPayouts(): string[] {
    const c = this.current;
    const out: string[] = [];
    if (!c.initiatorName) out.push('initiator name');
    if (!c.securityCredential && !(c.initiatorPassword && c.certificate)) {
      out.push('security credential, or initiator password with certificate');
    }
    return out;
  }

  /**
   * The single next thing to do, or null when deposits are already live.
   * The switch counts: every credential can be in place and nothing happens
   * until it is on, which is not a missing credential and should not be
   * described as one.
   */
  blocker(): string | null {
    const c = this.current;
    if (!this.loaded) return 'the saved configuration could not be read from the database';
    if (c.unreadable) return 'the stored credentials cannot be read';
    const needed = this.missingForDeposits();
    if (needed.length) return 'still missing ' + needed.join(', ');
    if (!c.enabled) return 'it is switched off';
    return null;
  }

  /** Everything still outstanding, payouts marked as such. Kept for callers
   * that want one list rather than the split. */
  missing(): string[] {
    return [
      ...this.missingForDeposits(),
      ...this.missingForPayouts().map((m) => m + ' (payouts only)'),
    ];
  }

  /**
   * Whether the saved row has ever been read into this instance.
   *
   * An unread config is identical in memory to an unconfigured one, and the
   * two deserve opposite responses: one means "finish setting this up", the
   * other means "something is wrong, your credentials are fine". Telling an
   * operator their live shortcode is missing is the worse of the two errors,
   * so it is worth one boolean to never do it.
   */
  isLoaded(): boolean {
    return this.loaded;
  }

  /**
   * Waits until the credentials have been read, for callers about to talk to
   * Safaricom. The general warm-up gives up after a short budget, which is
   * right for a page and wrong here: carrying on without the keys refuses a
   * payout or a payment check that would have worked a second later.
   */
  async ready(waitMs = 8_000): Promise<boolean> {
    if (this.loaded) return true;
    this.reading ??= (async () => {
      for (let i = 0; i < 2 && !this.loaded; i++) await this.refresh();
    })().finally(() => { this.reading = null; });
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.reading, new Promise<void>((r) => { t = setTimeout(r, waitMs); })]);
    clearTimeout(t);
    return this.loaded;
  }

  async refresh(): Promise<PaymentConfig> {
    try {
      const { data, error } = await db
        .from('payment_credentials')
        .select(
          'provider, environment, shortcode, shortcode_type, consumer_key, consumer_secret, ' +
            'passkey, initiator_name, initiator_password, security_credential, certificate, ' +
            'webhook_token, enabled, checked_at, check_ok, check_detail, updated_at'
        )
        .eq('id', true)
        .maybeSingle();
      if (error) throw new Error(error.message);

      const row = data as Row | null;
      if (!row) {
        // Nothing saved yet. Seed from the environment once, so an existing
        // deployment that already had working keys keeps working.
        if (!this.seeded) {
          this.seeded = true;
          await this.seedFromEnv();
          if (env.mpesa.consumerKey) return this.refresh();
        }
        // No row is still a successful read: nothing is saved, and we know it.
        this.loaded = true;
        return this.current;
      }

      const secrets = {
        consumerKey: open(row.consumer_key),
        consumerSecret: open(row.consumer_secret),
        passkey: open(row.passkey),
        initiatorPassword: open(row.initiator_password),
        securityCredential: open(row.security_credential),
      };

      // A stored secret that will not open means the application secret has
      // changed. Say so rather than behaving as though nothing is configured:
      // the two need completely different fixes.
      const unreadable =
        (Boolean(row.consumer_key) && secrets.consumerKey === null) ||
        (Boolean(row.consumer_secret) && secrets.consumerSecret === null) ||
        (Boolean(row.passkey) && secrets.passkey === null) ||
        (Boolean(row.initiator_password) && secrets.initiatorPassword === null) ||
        (Boolean(row.security_credential) && secrets.securityCredential === null);

      if (unreadable && !this.current.unreadable) {
        console.error(
          '[payments] stored M-Pesa credentials could not be decrypted. CREDENTIALS_KEY ' +
            'or JWT_SECRET has changed since they were saved. Re-enter them in the console.'
        );
      }

      this.loaded = true;
      this.current = {
        provider: row.provider === 'intasend' ? 'intasend' : 'daraja',
        environment: row.environment === 'production' ? 'production' : 'sandbox',
        shortcode: row.shortcode ?? '',
        shortcodeType: row.shortcode_type === 'till' ? 'till' : 'paybill',
        consumerKey: secrets.consumerKey ?? '',
        consumerSecret: secrets.consumerSecret ?? '',
        passkey: secrets.passkey ?? '',
        initiatorName: row.initiator_name ?? '',
        initiatorPassword: secrets.initiatorPassword ?? '',
        securityCredential: secrets.securityCredential ?? '',
        certificate: row.certificate ?? '',
        webhookToken: row.webhook_token ?? '',
        enabled: Boolean(row.enabled),
        unreadable,
        checkedAt: row.checked_at,
        checkOk: row.check_ok,
        checkDetail: row.check_detail,
        updatedAt: row.updated_at,
      };
      this.seeded = true;
    } catch (err) {
      console.error('[payments] could not refresh credentials:', err);
    }
    return this.current;
  }

  /**
   * First-boot seeding from `MPESA_*`.
   *
   * Only ever runs when the table is empty, so it cannot overwrite something an
   * operator has set. The variables are not required and not the documented way
   * to configure this any more — they exist so that a deployment which already
   * had working keys does not stop taking payments the moment this ships.
   */
  private async seedFromEnv(): Promise<void> {
    const e = env.mpesa;
    if (!e.consumerKey && !e.shortcode) return;
    try {
      const { error } = await db.from('payment_credentials').insert({
        id: true,
        provider: 'daraja',
        environment: e.environment,
        shortcode: e.shortcode || null,
        shortcode_type: e.shortcodeType,
        consumer_key: e.consumerKey ? seal(e.consumerKey) : null,
        consumer_secret: e.consumerSecret ? seal(e.consumerSecret) : null,
        passkey: e.passkey ? seal(e.passkey) : null,
        initiator_name: e.initiatorName || null,
        initiator_password: e.initiatorPassword ? seal(e.initiatorPassword) : null,
        security_credential: e.securityCredential ? seal(e.securityCredential) : null,
        certificate: e.certificate || null,
        webhook_token: env.webhookToken || null,
        // Live immediately only if it was already live by configuration.
        enabled: Boolean(e.consumerKey && e.consumerSecret && e.passkey && e.shortcode),
      });
      if (error && !/duplicate key/i.test(error.message)) throw new Error(error.message);
      console.log('[payments] seeded M-Pesa configuration from the environment');
    } catch (err) {
      console.error('[payments] could not seed from the environment:', err);
    }
  }

  /** Stores what the last live connection check found, for the console. */
  async recordCheck(ok: boolean, detail: string): Promise<void> {
    this.current = { ...this.current, checkedAt: new Date().toISOString(), checkOk: ok, checkDetail: detail };
    const { error } = await db.rpc('fpesa_record_payment_check', { p_ok: ok, p_detail: detail });
    if (error) console.error('[payments] could not record the check:', error.message);
  }

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const paymentConfig = new PaymentConfigStore();
