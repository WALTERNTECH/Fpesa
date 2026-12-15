import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { env } from '../env.js';

/**
 * Sealing for credentials that are stored in the database rather than the
 * environment.
 *
 * The M-Pesa consumer secret, passkey and initiator password are now entered in
 * the operations console, which means they live in a table. Stored in plain
 * text they would be readable by anything holding a database credential —
 * including a backup, a logged query, or a support session — and a reader could
 * take payments as us. Sealed, the table on its own is useless: using the
 * credentials also needs the application secret, which lives only in the host's
 * environment.
 *
 * AES-256-GCM, a fresh 12-byte IV per value, and the authentication tag stored
 * alongside, so a tampered ciphertext fails to open rather than decrypting to
 * something arbitrary.
 *
 * ## Where the key comes from
 *
 * `CREDENTIALS_KEY` if it is set. Otherwise a key derived from `JWT_SECRET`,
 * which every deployment already has and already treats as secret. The fallback
 * exists so connecting a shortcode does not require adding an environment
 * variable first — the whole point of moving this into the console was that an
 * operator should not need the host dashboard.
 *
 * The consequence is worth stating plainly: **rotating JWT_SECRET without
 * setting CREDENTIALS_KEY makes the stored credentials unreadable.** Nothing is
 * lost but the credentials themselves, and the console says so and asks for
 * them again rather than failing payments silently.
 */

const INFO = Buffer.from('fpesa:payment-credentials:v1');

let cached: Buffer | null = null;

function key(): Buffer {
  if (cached) return cached;
  const material = env.credentialsKey || env.jwtSecret;
  if (!material) {
    throw new Error('No CREDENTIALS_KEY or JWT_SECRET: cannot seal credentials.');
  }
  // A fixed salt is correct here: the input is already a high-entropy secret,
  // not a password, so the salt's job is domain separation rather than slowing
  // a guesser down. Deriving rather than using JWT_SECRET directly keeps the
  // signing key and the sealing key from being the same bytes.
  cached = Buffer.from(hkdfSync('sha256', material, INFO, INFO, 32));
  return cached;
}

/** Discards the derived key. Only needed by tests that change the secret. */
export function resetSealKey(): void {
  cached = null;
}

/** `v1.<iv>.<tag>.<ciphertext>`, all base64url. */
export function seal(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    body.toString('base64url'),
  ].join('.');
}

/**
 * Opens a sealed value, or returns null if it cannot be opened.
 *
 * Null rather than a throw because the realistic cause is a rotated secret, and
 * the right response to that is to tell the operator their credentials need
 * re-entering — not to crash the process that is currently serving traders.
 */
export function open(sealed: string | null | undefined): string | null {
  if (!sealed) return null;
  const [version, iv, tag, body] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !body) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(body, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

/** True if the value looks like something `open` could attempt. */
export function isSealed(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith('v1.') && value.split('.').length === 4;
}
