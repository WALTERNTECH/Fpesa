import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { env } from '../env.js';
import { db } from '../lib/db.js';
import {
  SESSION_COOKIE,
  hashPassword,
  normalisePhone,
  requireAuth,
  signToken,
  toSessionUser,
  verifyPassword,
} from '../lib/auth.js';
import { toKes, usdKes } from '../services/fx.js';
import { settings } from '../services/settings.js';
import { sendWelcome } from '../services/mailer.js';

export const authRouter = Router();

/**
 * The demo starting balance, in the shillings the ledger actually holds.
 *
 * Converted at the live rate on every use rather than stored as a fixed
 * shilling figure, so the screen keeps saying $10,000 as the rate moves.
 */
async function demoStartingKes(): Promise<number> {
  return toKes(env.demoStartingBalanceUsd, await usdKes());
}

const attemptLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED', message: 'Too many attempts. Try again in a few minutes.' },
});

const usernameRule = z
  .string()
  .trim()
  .min(3, 'Username must be at least 3 characters.')
  .max(20, 'Username must be 20 characters or fewer.')
  .regex(/^[a-zA-Z0-9_]+$/, 'Use letters, numbers and underscores only.');

const passwordRule = z.string().min(6, 'Password must be at least 6 characters.').max(72);

const registerSchema = z
  .object({
    username: usernameRule,
    phone: z.string().trim().min(9, 'Enter your M-Pesa phone number.'),
    // Optional, and empty is a real answer. Accounts opened before this
    // existed have no address, so an email cannot be a requirement for
    // having an account — only for being reachable by mail.
    email: z.string().trim().email('Enter a valid email address.').optional().or(z.literal('')),
    password: passwordRule,
    confirmPassword: z.string(),
  })
  .refine((v) => v.password === v.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

const loginSchema = z.object({
  username: z.string().trim().min(1, 'Enter your username or phone number.'),
  password: z.string().min(1, 'Enter your password.'),
});

function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax' as const,
    maxAge: 30 * 24 * 60 * 60 * 1000,
    path: '/',
  };
}

function firstIssue(err: z.ZodError): string {
  return err.issues[0]?.message ?? 'Please check the form and try again.';
}

authRouter.post('/register', attemptLimiter, async (req, res) => {
  // No sign-ups on the operations console; operator accounts are made by hand.
  if (env.appMode === 'admin') {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION', message: firstIssue(parsed.error) });
    return;
  }
  const { username, password } = parsed.data;

  const phone = normalisePhone(parsed.data.phone);
  if (!phone) {
    res.status(400).json({
      error: 'VALIDATION',
      message: 'Enter a valid Safaricom number, e.g. 0712 345 678.',
    });
    return;
  }

  const { data: clash } = await db
    .from('users')
    .select('id, username, phone')
    .or('username.eq.' + username + ',phone.eq.' + phone)
    .limit(1)
    .maybeSingle();

  if (clash) {
    const row = clash as { username: string; phone: string };
    const takenPhone = row.phone === phone;
    res.status(409).json({
      error: takenPhone ? 'PHONE_TAKEN' : 'USERNAME_TAKEN',
      message: takenPhone
        ? 'That phone number already has an Fpesa account.'
        : 'That username is already taken.',
    });
    return;
  }

  const passwordHash = await hashPassword(password);
  const demoBalance = await demoStartingKes();
  const email = parsed.data.email?.trim().toLowerCase() || null;
  const { data, error } = await db
    .from('users')
    .insert({
      username,
      phone,
      email,
      password_hash: passwordHash,
      demo_balance: demoBalance,
      real_balance: 0,
      // An account created while the test rig is armed is a test account,
      // and carries that for the rest of its life unless somebody clears it
      // in the console.
      //
      // This is how the rig reaches accounts made for testing without it
      // having to reach everybody. The operator signs up through the app the
      // same way a trader would, so there is no step to forget and no need
      // to widen the rig to accounts that already existed — those were made
      // before any of this was switched on and are left alone.
      //
      // Read once, at insert. Turning the rig off later does not unflag what
      // was made while it was on: that account's balance may already be the
      // product of forced outcomes, and quietly promoting it to a real one
      // would put manufactured money into the solvency book.
      is_test: settings.testRigOn(),
    })
    .select('id, username, phone, demo_balance, real_balance, is_admin, is_active, turnover_required, turnover_progress')
    .single();

  if (error || !data) {
    // Unique indexes are the final word if two signups raced past the check above.
    if (error?.code === '23505') {
      res.status(409).json({
        error: 'ALREADY_EXISTS',
        message: 'Those details are already registered. Try logging in.',
      });
      return;
    }
    console.error('[auth] register failed:', error?.message);
    res.status(500).json({ error: 'REGISTER_FAILED', message: 'Could not create your account.' });
    return;
  }

  const user = toSessionUser(data as never);

  // Awaited rather than fired and forgotten: on a serverless deploy the
  // function is killed once the response is written, so an unawaited send
  // simply never happens. It is bounded and cannot fail the registration —
  // the account exists either way, and a mailbox problem is not the new
  // trader's problem.
  if (email) {
    const welcome = await sendWelcome(email, user.username);
    if (!welcome.sent) console.error('[auth] welcome mail not sent:', welcome.reason);
  }

  res.cookie(SESSION_COOKIE, signToken(user.id), sessionCookieOptions());
  res.status(201).json({ user, demoCredited: demoBalance });
});

authRouter.post('/login', attemptLimiter, async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION', message: firstIssue(parsed.error) });
    return;
  }
  const identifier = parsed.data.username;
  const asPhone = normalisePhone(identifier);

  const query = db
    .from('users')
    .select('id, username, phone, password_hash, demo_balance, real_balance, is_admin, is_active, turnover_required, turnover_progress');
  const { data } = asPhone
    ? await query.or('username.eq.' + identifier + ',phone.eq.' + asPhone).limit(1).maybeSingle()
    : await query.eq('username', identifier).maybeSingle();

  const row = data as (Record<string, unknown> & {
    password_hash: string; is_active: boolean; is_admin: boolean;
  }) | null;

  // Same response whether the account is missing or the password is wrong, so
  // the endpoint cannot be used to enumerate who has an account.
  const invalid = { error: 'INVALID_CREDENTIALS', message: 'Wrong username or password.' };
  if (!row) {
    await hashPassword('timing-equaliser');
    res.status(401).json(invalid);
    return;
  }
  const ok = await verifyPassword(parsed.data.password, row.password_hash);
  if (!ok || !row.is_active) {
    res.status(401).json(invalid);
    return;
  }

  // On the operations origin a trader account gets no session at all, rather
  // than a session that every endpoint then has to refuse. Same response as a
  // bad password, so the console cannot be used to test whether an account
  // exists or whether it is an admin.
  if (env.appMode === 'admin' && !row.is_admin) {
    res.status(401).json(invalid);
    return;
  }

  const user = toSessionUser(row as never);
  await db.from('users').update({ last_seen_at: new Date().toISOString() }).eq('id', user.id);
  res.cookie(SESSION_COOKIE, signToken(user.id), sessionCookieOptions());
  res.json({ user });
});

/**
 * Change your own sign-in details.
 *
 * There was no way to do this at all, which mattered most for the one account
 * that cannot be recovered any other way: an operator who has forgotten the
 * console password has no e-mail reset to fall back on, because the console
 * signs in with a username. Resetting it in the database only helps if the
 * owner can then set their own — otherwise they are stuck with whatever
 * somebody else chose for them.
 *
 * The current password is required even though the session already proves who
 * this is. A session can be a laptop left open; a password is the person.
 */
const credentialsSchema = z
  .object({
    currentPassword: z.string().min(1, 'Enter your current password.'),
    username: usernameRule.optional(),
    newPassword: passwordRule.optional(),
    confirmPassword: z.string().optional(),
  })
  .refine((v) => v.username !== undefined || v.newPassword !== undefined, {
    message: 'Nothing to change.',
    path: ['newPassword'],
  })
  .refine((v) => v.newPassword === undefined || v.newPassword === v.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

authRouter.post('/credentials', attemptLimiter, requireAuth, async (req, res) => {
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'INVALID', message: parsed.error.issues[0]?.message ?? 'Check the form.' });
    return;
  }
  const user = req.user!;

  const { data, error } = await db
    .from('users')
    .select('password_hash, username')
    .eq('id', user.id)
    .maybeSingle();
  if (error || !data) {
    res.status(500).json({ error: 'LOOKUP_FAILED', message: 'Could not read the account.' });
    return;
  }
  const row = data as { password_hash: string; username: string };

  const ok = await verifyPassword(parsed.data.currentPassword, row.password_hash);
  if (!ok) {
    res.status(401).json({ error: 'WRONG_PASSWORD', message: 'That is not your current password.' });
    return;
  }

  const patch: Record<string, unknown> = {};
  if (parsed.data.username && parsed.data.username !== row.username) {
    patch.username = parsed.data.username;
  }
  if (parsed.data.newPassword) {
    // Refusing to "change" a password to itself, so the reply cannot say
    // "saved" when nothing about signing in has actually changed.
    if (await verifyPassword(parsed.data.newPassword, row.password_hash)) {
      res.status(400).json({
        error: 'UNCHANGED',
        message: 'That is already your password. Choose a different one.',
      });
      return;
    }
    patch.password_hash = await hashPassword(parsed.data.newPassword);
  }

  if (!Object.keys(patch).length) {
    res.json({ ok: true, changed: [] as string[], message: 'Nothing needed changing.' });
    return;
  }

  const { error: writeError } = await db.from('users').update(patch).eq('id', user.id);
  if (writeError) {
    // The username column is unique, and a clash is the one failure worth
    // naming precisely — everything else is the database being unreachable.
    const taken = /duplicate key|unique/i.test(writeError.message);
    res.status(taken ? 409 : 500).json({
      error: taken ? 'USERNAME_TAKEN' : 'SAVE_FAILED',
      message: taken ? 'That username is already taken.' : 'Could not save the change.',
    });
    return;
  }

  const changed = Object.keys(patch).map((k) => (k === 'password_hash' ? 'password' : k));

  // No new cookie needed: the session token carries only the user id, so a
  // renamed account keeps the session it already had.

  res.json({ ok: true, changed, username: (patch.username as string) ?? row.username });
});

authRouter.post('/logout', (_req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

authRouter.get('/me', (req, res) => {
  if (!req.user) {
    res.json({ user: null });
    return;
  }
  res.json({ user: req.user });
});

authRouter.post('/demo/reset', requireAuth, async (req, res) => {
  const { data, error } = await db
    .from('users')
    .update({ demo_balance: await demoStartingKes() })
    .eq('id', req.user!.id)
    .select('demo_balance')
    .single();
  if (error) {
    res.status(500).json({ error: 'RESET_FAILED', message: 'Could not reset the demo balance.' });
    return;
  }
  res.json({ demoBalance: Number((data as { demo_balance: string | number }).demo_balance) });
});
