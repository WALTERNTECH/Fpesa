import { db } from '../lib/db.js';
import { seal, open } from '../lib/secrets.js';

/**
 * Where outgoing mail is sent from.
 *
 * Held in the database rather than the environment so the operator can change
 * mailbox from the console without a redeploy, and loaded through the warm
 * pass for the same reason the payment credentials are: nothing started only
 * in index.ts runs on a serverless deploy, so a config that loads itself in a
 * background task is a config that is never loaded at all.
 */
export type MailSettings = {
  enabled: boolean;
  host: string | null;
  port: number;
  secure: boolean;
  username: string | null;
  password: string | null;
  fromName: string;
  fromEmail: string | null;
  replyTo: string | null;
};

export type MailSettingsPatch = Partial<Omit<MailSettings, 'password'>> & {
  password?: string | null;
};

const EMPTY: MailSettings = {
  enabled: false,
  host: null,
  port: 587,
  secure: false,
  username: null,
  password: null,
  fromName: 'Fpesa',
  fromEmail: null,
  replyTo: null,
};

type Row = {
  enabled: boolean;
  host: string | null;
  port: number;
  secure: boolean;
  username: string | null;
  password_enc: string | null;
  from_name: string;
  from_email: string | null;
  reply_to: string | null;
};

class MailConfig {
  private current: MailSettings = EMPTY;
  private loaded = false;

  /** True once a load has actually happened, so "off" can be told from "unknown". */
  isLoaded(): boolean {
    return this.loaded;
  }

  get(): MailSettings {
    return this.current;
  }

  /**
   * What the console may see.
   *
   * The password never leaves the server — only whether one is stored. An
   * endpoint that echoes it back turns a mailbox password into something any
   * console session can read.
   */
  publicView(): Omit<MailSettings, 'password'> & { hasPassword: boolean; ready: boolean } {
    const c = this.current;
    return {
      enabled: c.enabled,
      host: c.host,
      port: c.port,
      secure: c.secure,
      username: c.username,
      fromName: c.fromName,
      fromEmail: c.fromEmail,
      replyTo: c.replyTo,
      hasPassword: Boolean(c.password),
      ready: this.ready(),
    };
  }

  /** Everything a send needs is present. */
  ready(): boolean {
    const c = this.current;
    return Boolean(c.enabled && c.host && c.username && c.password && c.fromEmail);
  }

  /** What is still missing, in the words the console shows. */
  missing(): string[] {
    const c = this.current;
    const gaps: string[] = [];
    if (!c.host) gaps.push('server address');
    if (!c.username) gaps.push('mailbox username');
    if (!c.password) gaps.push('mailbox password');
    if (!c.fromEmail) gaps.push('from address');
    return gaps;
  }

  async load(): Promise<void> {
    const { data, error } = await db
      .from('mail_settings')
      .select('enabled, host, port, secure, username, password_enc, from_name, from_email, reply_to')
      .eq('id', true)
      .maybeSingle();

    if (error || !data) {
      // Leave the last good values rather than silently going quiet.
      if (!this.loaded) this.current = EMPTY;
      return;
    }

    const row = data as Row;
    let password: string | null = null;
    try {
      password = open(row.password_enc);
    } catch {
      // Same failure mode the payment credentials have: the sealing key moved
      // since this was saved, so the stored value is unreadable rather than
      // absent. Saying so beats reporting an empty mailbox.
      console.error(
        '[mail] the stored mailbox password could not be decrypted. CREDENTIALS_KEY or ' +
          'JWT_SECRET has changed since it was saved. Re-enter it in the console.'
      );
      password = null;
    }

    this.current = {
      enabled: row.enabled,
      host: row.host,
      port: row.port,
      secure: row.secure,
      username: row.username,
      password,
      fromName: row.from_name,
      fromEmail: row.from_email,
      replyTo: row.reply_to,
    };
    this.loaded = true;
  }

  async save(patch: MailSettingsPatch, adminId: string): Promise<void> {
    const update: Record<string, unknown> = { updated_at: new Date().toISOString(), updated_by: adminId };
    if (patch.enabled !== undefined) update.enabled = patch.enabled;
    if (patch.host !== undefined) update.host = patch.host?.trim() || null;
    if (patch.port !== undefined) update.port = patch.port;
    if (patch.secure !== undefined) update.secure = patch.secure;
    if (patch.username !== undefined) update.username = patch.username?.trim() || null;
    if (patch.fromName !== undefined) update.from_name = patch.fromName?.trim() || 'Fpesa';
    if (patch.fromEmail !== undefined) update.from_email = patch.fromEmail?.trim() || null;
    if (patch.replyTo !== undefined) update.reply_to = patch.replyTo?.trim() || null;

    // An absent password means "leave the stored one alone"; an empty string
    // means "clear it". Treating the two the same would wipe a working
    // mailbox every time someone changed the port.
    if (patch.password !== undefined) {
      update.password_enc = patch.password ? seal(patch.password) : null;
    }

    const { error } = await db.from('mail_settings').update(update).eq('id', true);
    if (error) throw new Error(error.message);
    await this.load();
  }
}

export const mailConfig = new MailConfig();
