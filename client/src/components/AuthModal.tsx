import { useState, type FormEvent } from 'react';
import { useApp } from '../store/app';
import { ApiError } from '../lib/api';
import { usd } from '../lib/format';
import { Modal } from './Modal';

type Mode = 'login' | 'register';

export function AuthModal({ mode }: { mode: Mode }): JSX.Element {
  const { closeModal, openModal, login, register, config, toUsd } = useApp();

  const [username, setUsername] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isRegister = mode === 'register';

  // Mirrors the server rule so the user is told before a round trip.
  const phoneLooksValid = (value: string): boolean => {
    const digits = value.replace(/[^0-9]/g, '');
    const local = digits.startsWith('254')
      ? digits.slice(3)
      : digits.startsWith('0')
        ? digits.slice(1)
        : digits;
    return /^(7|1)[0-9]{8}$/.test(local);
  };

  const mismatch =
    isRegister && confirmPassword.length > 0 && password !== confirmPassword;

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy) return;
    setError(null);

    if (isRegister) {
      if (!phoneLooksValid(phone)) {
        setError('Enter a valid Safaricom number, for example 0712 345 678.');
        return;
      }
      if (password !== confirmPassword) {
        setError('The two passwords do not match.');
        return;
      }
    }

    setBusy(true);
    try {
      if (isRegister) {
        await register({ username, phone, email: email.trim(), password, confirmPassword });
      } else {
        await login(username, password);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={isRegister ? 'Create account' : 'Log in'}
      subtitle={
        isRegister
          ? 'Demo account credited with ' + usd(toUsd(config.demoStartingBalance)) + '.'
          : undefined
      }
      onClose={closeModal}
    >
      <form onSubmit={(e) => void submit(e)} noValidate>
        {error && <div className="form-error">{error}</div>}

        <div className="form-field">
          <label htmlFor="auth-username">
            {isRegister ? 'Username' : 'Username or phone number'}
          </label>
          <input
            id="auth-username"
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete={isRegister ? 'username' : 'username'}
            placeholder={isRegister ? 'e.g. juma_trades' : 'Username or 0712 345 678'}
            maxLength={20}
            required
          />
        </div>

        {isRegister && (
          <div className="form-field">
            <label htmlFor="auth-phone">M-Pesa phone number</label>
            <div className="input-prefix">
              <span className="pfx">+254</span>
              <input
                id="auth-phone"
                className={
                  'input' + (phone.length > 8 && !phoneLooksValid(phone) ? ' invalid' : '')
                }
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                inputMode="tel"
                autoComplete="tel"
                placeholder="712 345 678"
                required
              />
            </div>
            <div className="field-error" style={{ color: 'var(--subtle)' }}>
              Deposits and withdrawals both use this number.
            </div>
          </div>
        )}

        {/* Optional, and labelled as such rather than quietly required. It is
            where the withdrawal receipt goes, which is the reason to give it —
            so that is what the hint says, instead of asking for an address and
            not saying why. */}
        {isRegister && (
          <div className="form-field">
            <label htmlFor="auth-email">Email address <span className="opt">optional</span></label>
            <input
              id="auth-email"
              className="input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              inputMode="email"
              autoComplete="email"
              placeholder="you@example.com"
            />
            <div className="field-error" style={{ color: 'var(--subtle)' }}>
              Where your withdrawal receipts are sent.
            </div>
          </div>
        )}

        <div className="form-field">
          <label htmlFor="auth-password">Password</label>
          <input
            id="auth-password"
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={isRegister ? 'new-password' : 'current-password'}
            placeholder={isRegister ? 'At least 6 characters' : 'Your password'}
            minLength={6}
            required
          />
        </div>

        {isRegister && (
          <div className="form-field">
            <label htmlFor="auth-confirm">Confirm password</label>
            <input
              id="auth-confirm"
              className={'input' + (mismatch ? ' invalid' : '')}
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              autoComplete="new-password"
              placeholder="Re-enter your password"
              required
            />
            {mismatch && <div className="field-error">Passwords do not match.</div>}
          </div>
        )}

        <button
          className="btn btn-primary btn-lg btn-block"
          type="submit"
          disabled={busy}
          style={{ marginTop: 6 }}
        >
          {busy
            ? isRegister
              ? 'Creating account…'
              : 'Logging in…'
            : isRegister
              ? 'Create account'
              : 'Log in'}
        </button>
      </form>

      <p className="form-note">
        {isRegister ? 'Already registered? ' : 'No account? '}
        <button type="button" onClick={() => openModal(isRegister ? 'login' : 'register')}>
          {isRegister ? 'Log in' : 'Create one'}
        </button>
      </p>
    </Modal>
  );
}
