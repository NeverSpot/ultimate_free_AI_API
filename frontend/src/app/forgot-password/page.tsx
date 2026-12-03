'use client';

import Link from 'next/link';
import { FormEvent, useState } from 'react';
import { api } from '@/lib/api';

/**
 * Two-step password recovery.
 *
 * Step 1 always advances to step 2 for a well-formed address, mirroring the
 * API's non-enumeration guarantee: the UI must not undo it by saying "no account
 * found". Step 2 takes the code plus the new password.
 */

type Step = 'request' | 'reset' | 'done';

export default function ForgotPasswordPage() {
  const [step, setStep] = useState<Step>('request');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [devCode, setDevCode] = useState<string | null>(null);
  const [expiresMinutes, setExpiresMinutes] = useState(10);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function onRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setLoading(true);
    try {
      const result = await api.passwordForgot(email);
      setDevCode(result.dev_code ?? null);
      setExpiresMinutes(Math.max(1, Math.round(result.expires_in_seconds / 60)));
      setStep('reset');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not send the code');
    } finally {
      setLoading(false);
    }
  }

  async function onReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    if (newPassword !== confirmPassword) {
      setError('The new passwords do not match');
      return;
    }
    setLoading(true);
    try {
      await api.passwordReset({ email, code, newPassword });
      setStep('done');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not reset the password');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex flex-1 items-center justify-center px-4 py-20">
      <div className="w-full max-w-md rounded-2xl border border-copper/25 bg-slate-900 p-6">
        {step === 'request' && (
          <>
            <h1 className="text-xl font-semibold text-slate-100">Reset your password</h1>
            <p className="mt-1 text-sm text-slate-400">
              Enter the address you signed up with. If it has an account, a 6-digit code is on its
              way.
            </p>

            <form onSubmit={onRequest} className="mt-6 flex flex-col gap-4">
              <div>
                <label htmlFor="forgot-email" className="mb-1 block text-sm text-slate-300">
                  Email
                </label>
                <input
                  id="forgot-email"
                  type="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 outline-none focus-visible:border-copper"
                  autoComplete="email"
                />
              </div>

              {error && (
                <p role="alert" className="text-sm text-red-400">
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={loading}
                className="mt-2 rounded-lg bg-copper px-4 py-2 font-medium text-ink transition hover:bg-copper-lift disabled:opacity-60"
              >
                {loading ? 'Sending...' : 'Send code'}
              </button>

              <p className="text-center text-sm">
                <Link href="/login" className="text-copper hover:text-copper-lift">
                  Back to sign in
                </Link>
              </p>
            </form>
          </>
        )}

        {step === 'reset' && (
          <>
            <h1 className="text-xl font-semibold text-slate-100">Check your email</h1>
            <p className="mt-1 text-sm text-slate-400">
              If <span className="text-slate-200">{email}</span> has an account, a code is on its
              way. It expires in {expiresMinutes} minutes and works once.
            </p>

            {devCode && (
              <p className="mt-3 rounded-lg border border-amber-500/30 bg-amber-950/40 p-2 text-xs text-amber-300">
                Development mode: your code is <span className="font-mono">{devCode}</span>. Mail
                delivery is not configured, so reset codes currently reach only the server log.
              </p>
            )}

            <form onSubmit={onReset} className="mt-6 flex flex-col gap-4">
              <div>
                <label htmlFor="reset-code" className="mb-1 block text-sm text-slate-300">
                  6-digit code
                </label>
                <input
                  id="reset-code"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 outline-none focus-visible:border-copper"
                  autoComplete="one-time-code"
                />
              </div>

              <div>
                <label htmlFor="reset-password" className="mb-1 block text-sm text-slate-300">
                  New password
                </label>
                <input
                  id="reset-password"
                  type="password"
                  required
                  minLength={8}
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 outline-none focus-visible:border-copper"
                  autoComplete="new-password"
                />
              </div>

              <div>
                <label htmlFor="reset-confirm" className="mb-1 block text-sm text-slate-300">
                  Confirm new password
                </label>
                <input
                  id="reset-confirm"
                  type="password"
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 outline-none focus-visible:border-copper"
                  autoComplete="new-password"
                />
              </div>

              {error && (
                <p role="alert" className="text-sm text-red-400">
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={loading}
                className="mt-2 rounded-lg bg-copper px-4 py-2 font-medium text-ink transition hover:bg-copper-lift disabled:opacity-60"
              >
                {loading ? 'Updating...' : 'Set new password'}
              </button>
            </form>
          </>
        )}

        {step === 'done' && (
          <>
            <h1 className="text-xl font-semibold text-slate-100">Password updated</h1>
            <p className="mt-1 text-sm text-slate-400">
              Every device has been signed out. Sign in again with your new password.
            </p>
            <Link
              href="/login"
              className="mt-5 inline-block rounded-lg bg-copper px-4 py-2 font-medium text-ink transition hover:bg-copper-lift"
            >
              Sign in
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
