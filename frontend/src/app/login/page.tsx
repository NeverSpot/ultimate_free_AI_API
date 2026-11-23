'use client';

import { FormEvent, Suspense, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  api,
  oauthStartUrl,
  type LoginResponse,
  type OAuthProvidersResponse,
  type RegisterResponse,
  type RegisterStartedResponse,
} from '@/lib/api';
import { useSession } from '@/components/session-provider';
import {
  ALERT_ERROR,
  BUTTON,
  BUTTON_QUIET,
  FIELD,
  describeState,
} from '@/components/site/controls';

/** The API redirects back with a short code; the UI owns the human wording. */
const OAUTH_ERRORS: Record<string, string> = {
  oauth_cancelled: 'Sign-in was cancelled.',
  oauth_state_mismatch: 'That sign-in link expired. Please try again.',
  email_unverified: 'Your provider has not verified that email address.',
  email_unavailable: 'That account has no verified email address to sign in with.',
  oauth_not_configured: 'That sign-in method is not available right now.',
  oauth_failed: 'Could not complete sign-in. Please try again.',
};

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
      <path d="M12 .5A11.5 11.5 0 0 0 .5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.55v-1.94c-3.2.7-3.88-1.54-3.88-1.54-.53-1.34-1.29-1.7-1.29-1.7-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.28-5.23-5.7 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.12 3.05.74.81 1.18 1.84 1.18 3.1 0 4.43-2.69 5.4-5.25 5.69.41.36.78 1.06.78 2.14v3.17c0 .3.2.66.8.55A11.5 11.5 0 0 0 23.5 12A11.5 11.5 0 0 0 12 .5z" />
    </svg>
  );
}

function GoogleIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.53 5.53 0 0 1-2.4 3.63v3.01h3.87c2.26-2.09 3.55-5.17 3.55-8.88z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.94-2.91l-3.87-3.01c-1.08.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09A11.99 11.99 0 0 0 12 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.27 14.27a7.2 7.2 0 0 1 0-4.54V6.64H1.29a12 12 0 0 0 0 10.72l3.98-3.09z"
      />
      <path
        fill="#EA4335"
        d="M12 4.77c1.76 0 3.35.61 4.6 1.8l3.43-3.43C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.69 1.29 6.64l3.98 3.09C6.22 6.88 8.87 4.77 12 4.77z"
      />
    </svg>
  );
}

type TabKey = 'signin' | 'register';

/** Every field that can carry a message of its own, keyed by the state it reads. */
type FieldKey =
  | 'signInUsername'
  | 'signInPassword'
  | 'registerUsername'
  | 'registerEmail'
  | 'registerPassword'
  | 'otpCode';

/** One id pair per field: the control, and the error node aria-describedby names. */
const FIELD_IDS: Record<FieldKey, { input: string; error: string }> = {
  signInUsername: { input: 'signin-username', error: 'signin-username-error' },
  signInPassword: { input: 'signin-password', error: 'signin-password-error' },
  registerUsername: { input: 'register-username', error: 'register-username-error' },
  registerEmail: { input: 'register-email', error: 'register-email-error' },
  registerPassword: { input: 'register-password', error: 'register-password-error' },
  otpCode: { input: 'register-code', error: 'register-code-error' },
};

const TABS: ReadonlyArray<{ key: TabKey; label: string }> = [
  { key: 'signin', label: 'Sign In' },
  { key: 'register', label: 'Create Account' },
];

/**
 * The message a field owns, printed under that field. The element carrying the
 * id is always in the document, so aria-describedby has a target and the live
 * region exists before the text arrives: inserting the message is the change
 * that gets announced, not the insertion of the region itself.
 */
function FieldError({ id, message }: { id: string; message?: string }) {
  return (
    <div id={id} aria-live="polite">
      {message ? <p className={`${ALERT_ERROR} mt-1 px-3 py-2`}>{message}</p> : null}
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex flex-1 items-center justify-center px-4 py-20">
          <div className="h-9 w-72 motion-safe:animate-pulse rounded-xl bg-slate-800/60" />
        </div>
      }
    >
      <LoginPageInner />
    </Suspense>
  );
}

function LoginPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab: TabKey = searchParams.get('tab') === 'register' ? 'register' : 'signin';
  const setTab = (next: TabKey) =>
    router.replace(next === 'register' ? '/login?tab=register' : '/login');

  // One ref per tab: arrow-key movement lands the focus before the URL change
  // finishes painting.
  const tabRefs = useRef<Partial<Record<TabKey, HTMLButtonElement | null>>>({});

  // The cookie is httpOnly, so this page probes the shared session to learn
  // whether the visitor is already signed in and bounce them to /keys. The
  // cookie itself is Path=/, so the Next server can read it for the /keys guard.
  const { user: sessionUser, loading: sessionLoading, refresh: refreshSession } = useSession();

  // Sign-in state
  const [signInUsername, setSignInUsername] = useState('');
  const [signInPassword, setSignInPassword] = useState('');

  // Register state. `verify` is a real step, not a modal: the account does not
  // exist until the code from the email is accepted.
  const [registerStep, setRegisterStep] = useState<'details' | 'verify'>('details');
  const [registerUsername, setRegisterUsername] = useState('');
  const [registerEmail, setRegisterEmail] = useState('');
  const [registerPassword, setRegisterPassword] = useState('');
  const [pendingEmail, setPendingEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [devCode, setDevCode] = useState<string | null>(null);
  const [resendIn, setResendIn] = useState(0);

  // Which providers the API actually has credentials for.
  const [providers, setProviders] = useState<Array<'google' | 'github'>>([]);

  // Status. `error` is for network-level failures only; `busy` names the action
  // in flight so only that button wears the loading label.
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<null | 'signin' | 'register' | 'verify' | 'resend'>(null);
  const loading = busy !== null;

  // Validation messages, one slot per field. `focusRequest` carries the field
  // that a failed submit wants focused once the messages are on screen.
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldKey, string>>>({});
  const [focusRequest, setFocusRequest] = useState(0);
  const focusTarget = useRef<FieldKey | null>(null);

  const oauthError = searchParams.get('error');

  // Signed-in visitors never see the auth form. `replace` (not `push`) keeps
  // /login out of the back-button history, so Back cannot land here again.
  useEffect(() => {
    if (!sessionLoading && sessionUser) {
      router.replace('/keys');
    }
  }, [sessionLoading, sessionUser, router]);

  useEffect(() => {
    api
      .get<OAuthProvidersResponse>('/auth/providers')
      .then((data) => setProviders(data.providers))
      .catch(() => setProviders([]));
  }, []);

  // Focusing from the submit handler would run before React commits the
  // message node and the input's aria-describedby, so the field would take
  // focus with nothing to read. The effect runs after that commit.
  useEffect(() => {
    if (!focusRequest) return;
    const key = focusTarget.current;
    focusTarget.current = null;
    if (key) document.getElementById(FIELD_IDS[key].input)?.focus();
  }, [focusRequest]);

  // Resend countdown. The interval lives in the effect, so it stops on unmount.
  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = setTimeout(() => setResendIn((seconds) => Math.max(0, seconds - 1)), 1000);
    return () => clearTimeout(timer);
  }, [resendIn]);

  function startOAuth(provider: 'google' | 'github') {
    // Full-page navigation: the OAuth state cookie must travel with it.
    window.location.href = oauthStartUrl(provider);
  }

  function clearFieldError(key: FieldKey) {
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  /** Print the message under its own field and queue the cursor for that field. */
  function failField(key: FieldKey, message: string) {
    const next: Partial<Record<FieldKey, string>> = {};
    next[key] = message;
    setFieldErrors(next);
    focusTarget.current = key;
    setFocusRequest((n) => n + 1);
  }

  function selectTab(next: TabKey, moveFocus = false) {
    if (next === 'signin') setRegisterStep('details');
    setError('');
    setFieldErrors({});
    setTab(next);
    if (moveFocus) tabRefs.current[next]?.focus();
  }

  // The strip is one tab stop: the arrows move between the two tabs, Home and
  // End jump to the ends. Tab itself leaves the strip for the panel.
  function onTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, key: TabKey) {
    const next: TabKey | null =
      e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'End'
        ? 'register'
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'Home'
          ? 'signin'
          : null;
    if (!next) return;
    if (next === key && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    selectTab(next, true);
  }

  async function onSignInSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError('');
    setFieldErrors({});

    const username = signInUsername.trim();
    if (!username) {
      failField('signInUsername', 'Username is required');
      return;
    }
    if (!signInPassword) {
      failField('signInPassword', 'Password is required');
      return;
    }

    setBusy('signin');

    try {
      await api.post<LoginResponse>('/auth/login', {
        username,
        password: signInPassword,
      });

      // The cookie is set by the response; re-probe /user/me so every consumer
      // (header, landing CTAs, this page) sees the signed-in user before /keys.
      await refreshSession();
      router.push('/keys');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed');
    } finally {
      setBusy(null);
    }
  }

  async function onRegisterSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError('');
    setFieldErrors({});

    const username = registerUsername.trim();
    const email = registerEmail.trim().toLowerCase();
    const password = registerPassword;

    if (!username) {
      failField('registerUsername', 'Username is required');
      return;
    }
    if (!email || !email.includes('@')) {
      failField('registerEmail', 'Valid email address is required');
      return;
    }
    if (password.length < 8) {
      failField('registerPassword', 'Password must be at least 8 characters long');
      return;
    }

    setBusy('register');

    try {
      const data = await api.post<RegisterStartedResponse>('/auth/register', {
        username,
        email,
        password,
      });

      // Nothing exists server-side yet: hold the address and show the code form.
      setPendingEmail(data.email);
      setOtpCode('');
      setDevCode(data.dev_code ?? null);
      setResendIn(60);
      setRegisterStep('verify');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      setBusy(null);
    }
  }

  async function onVerifySubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError('');
    setFieldErrors({});

    const code = otpCode.replace(/\D/g, '');
    if (code.length !== 6) {
      failField('otpCode', 'Enter the 6-digit code from the email');
      return;
    }

    setBusy('verify');

    try {
      await api.post<RegisterResponse>('/auth/register/verify', {
        email: pendingEmail,
        code,
      });

      // The verify response sets the session cookie. Refresh the shared session
      // so /keys renders for this user immediately; the gateway key is fetched
      // there on demand and never written to storage.
      await refreshSession();
      setRegisterStep('details');
      setRegisterPassword('');
      router.push('/keys');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setBusy(null);
    }
  }

  async function onResend() {
    if (resendIn > 0) return;
    setError('');
    setBusy('resend');

    try {
      const data = await api.post<RegisterStartedResponse>('/auth/register/resend', {
        email: pendingEmail,
      });
      setDevCode(data.dev_code ?? null);
      setResendIn(60);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resend the code');
    } finally {
      setBusy(null);
    }
  }

  // Hold the placeholder while the probe runs and the redirect is in flight,
  // so a signed-in visitor never sees the form flash before /keys loads.
  if (sessionLoading || sessionUser) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-20">
        <div className="h-9 w-72 motion-safe:animate-pulse rounded-xl bg-slate-800/60" />
      </div>
    );
  }

  const visibleError =
    error || (oauthError ? (OAUTH_ERRORS[oauthError] ?? OAUTH_ERRORS.oauth_failed) : '');

  // On the verify step no tab is selected: the step belongs to the register tab
  // but has moved past what that label promises, so the h1 carries the state.
  // Only the tab whose panel is mounted names it with aria-controls: a reference
  // to a panel that is not in the document is an invalid IDREF.
  const isSelected = (key: TabKey) =>
    tab === key && !(key === 'register' && registerStep === 'verify');

  return (
    <div className="flex flex-1 items-center justify-center px-4 py-20">
      <div className="w-full max-w-md rounded-2xl border border-copper/25 bg-slate-900 p-6">
        <div
          role="tablist"
          aria-label="Account access"
          className="mb-6 flex border-b border-slate-800"
        >
          {TABS.map((item) => {
            const selected = isSelected(item.key);
            return (
              <button
                key={item.key}
                ref={(node) => {
                  tabRefs.current[item.key] = node;
                }}
                type="button"
                role="tab"
                id={`login-tab-${item.key}`}
                aria-selected={selected}
                aria-controls={tab === item.key ? `login-panel-${item.key}` : undefined}
                tabIndex={tab === item.key ? 0 : -1}
                onClick={() => selectTab(item.key)}
                onKeyDown={(event) => onTabKeyDown(event, item.key)}
                className={`relative flex-1 pb-3 text-center text-sm font-medium transition-colors ${
                  selected ? 'text-slate-100' : 'text-slate-400 hover:text-copper-lift'
                }`}
              >
                {item.label}
                <span
                  aria-hidden="true"
                  style={{ transform: selected ? 'scaleX(1)' : 'scaleX(0)' }}
                  className="absolute inset-x-0 -bottom-px h-0.5 origin-left bg-copper transition-transform duration-200 ease-out motion-reduce:transition-none"
                />
              </button>
            );
          })}
        </div>

        {providers.length > 0 && (
          <div className="mb-6 flex flex-col gap-2">
            {providers.includes('google') && (
              <button
                type="button"
                onClick={() => startOAuth('google')}
                className={`${BUTTON_QUIET} w-full`}
              >
                <GoogleIcon />
                Continue with Google
              </button>
            )}
            {providers.includes('github') && (
              <button
                type="button"
                onClick={() => startOAuth('github')}
                className={`${BUTTON_QUIET} w-full`}
              >
                <GitHubIcon />
                Continue with GitHub
              </button>
            )}
            <div className="my-2 flex items-center gap-3 text-xs text-slate-500">
              <span className="h-px flex-1 bg-slate-800" />
              or use email
              <span className="h-px flex-1 bg-slate-800" />
            </div>
          </div>
        )}

        {visibleError && (
          <p role="alert" className={`${ALERT_ERROR} mb-4`}>
            {visibleError}
          </p>
        )}

        {tab === 'signin' ? (
          <div role="tabpanel" id="login-panel-signin" aria-labelledby="login-tab-signin">
            <h1 className="text-xl font-semibold text-slate-100">Sign in</h1>
            <p className="mt-1 text-sm text-slate-400">
              Enter your username and password to access your keys.
            </p>

            <form onSubmit={onSignInSubmit} noValidate className="mt-6 flex flex-col gap-4">
              <div>
                <label htmlFor="signin-username" className="mb-1 block text-sm text-slate-300">
                  Username
                </label>
                <input
                  id="signin-username"
                  type="text"
                  required
                  value={signInUsername}
                  onChange={(e) => {
                    setSignInUsername(e.target.value);
                    clearFieldError('signInUsername');
                  }}
                  className={FIELD}
                  autoComplete="username"
                  aria-invalid={fieldErrors.signInUsername ? true : undefined}
                  aria-describedby={
                    fieldErrors.signInUsername ? FIELD_IDS.signInUsername.error : undefined
                  }
                />
                <FieldError
                  id={FIELD_IDS.signInUsername.error}
                  message={fieldErrors.signInUsername}
                />
              </div>

              <div>
                <label htmlFor="signin-password" className="mb-1 block text-sm text-slate-300">
                  Password
                </label>
                <input
                  id="signin-password"
                  type="password"
                  required
                  value={signInPassword}
                  onChange={(e) => {
                    setSignInPassword(e.target.value);
                    clearFieldError('signInPassword');
                  }}
                  className={FIELD}
                  autoComplete="current-password"
                  aria-invalid={fieldErrors.signInPassword ? true : undefined}
                  aria-describedby={
                    fieldErrors.signInPassword ? FIELD_IDS.signInPassword.error : undefined
                  }
                />
                <FieldError
                  id={FIELD_IDS.signInPassword.error}
                  message={fieldErrors.signInPassword}
                />
              </div>

              <button
                type="submit"
                disabled={loading}
                aria-busy={busy === 'signin'}
                className={`${BUTTON} mt-2 w-full`}
              >
                {busy === 'signin' ? describeState('loading', 'Signing in') : 'Sign In'}
              </button>

              <p className="text-center text-sm">
                <Link href="/forgot-password" className="text-copper hover:text-copper-lift">
                  Forgot password?
                </Link>
              </p>
            </form>
          </div>
        ) : (
          <div role="tabpanel" id="login-panel-register" aria-labelledby="login-tab-register">
            {registerStep === 'verify' ? (
              <div>
                <h1 className="text-xl font-semibold text-slate-100">Check your email</h1>
                <p aria-live="polite" className="mt-1 text-sm text-slate-400">
                  We sent a 6-digit code to{' '}
                  <span className="text-slate-200">{pendingEmail}</span>. The code expires in 10
                  minutes.
                </p>

                {devCode && (
                  <p
                    aria-live="polite"
                    className="mt-3 rounded-lg border border-amber-500/30 bg-amber-950/40 p-2 text-xs text-amber-300"
                  >
                    Development mode: your code is <span className="font-mono">{devCode}</span>
                  </p>
                )}

                <form onSubmit={onVerifySubmit} noValidate className="mt-6 flex flex-col gap-4">
                  <div>
                    <label htmlFor="register-code" className="mb-1 block text-sm text-slate-300">
                      Verification code
                    </label>
                    <input
                      id="register-code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      value={otpCode}
                      onChange={(e) => {
                        setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                        clearFieldError('otpCode');
                      }}
                      className={`${FIELD} text-center font-mono text-xl tracking-[0.5em]`}
                      placeholder="000000"
                      aria-invalid={fieldErrors.otpCode ? true : undefined}
                      aria-describedby={fieldErrors.otpCode ? FIELD_IDS.otpCode.error : undefined}
                    />
                    <FieldError id={FIELD_IDS.otpCode.error} message={fieldErrors.otpCode} />
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    aria-busy={busy === 'verify'}
                    className={`${BUTTON} w-full`}
                  >
                    {busy === 'verify'
                      ? describeState('loading', 'Verifying')
                      : 'Verify and create account'}
                  </button>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setRegisterStep('details');
                        setError('');
                        setFieldErrors({});
                      }}
                      className={BUTTON_QUIET}
                    >
                      Use a different email
                    </button>
                    <button
                      type="button"
                      onClick={onResend}
                      disabled={resendIn > 0 || loading}
                      className={BUTTON_QUIET}
                    >
                      {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              <div>
                <h1 className="text-xl font-semibold text-slate-100">Create an account</h1>
                <p className="mt-1 text-sm text-slate-400">
                  Register to get your personal gateway API key.
                </p>

                <form onSubmit={onRegisterSubmit} noValidate className="mt-6 flex flex-col gap-4">
                  <div>
                    <label htmlFor="register-username" className="mb-1 block text-sm text-slate-300">
                      Username
                    </label>
                    <input
                      id="register-username"
                      type="text"
                      required
                      value={registerUsername}
                      onChange={(e) => {
                        setRegisterUsername(e.target.value);
                        clearFieldError('registerUsername');
                      }}
                      className={FIELD}
                      autoComplete="username"
                      aria-invalid={fieldErrors.registerUsername ? true : undefined}
                      aria-describedby={
                        fieldErrors.registerUsername
                          ? FIELD_IDS.registerUsername.error
                          : undefined
                      }
                    />
                    <FieldError
                      id={FIELD_IDS.registerUsername.error}
                      message={fieldErrors.registerUsername}
                    />
                  </div>

                  <div>
                    <label htmlFor="register-email" className="mb-1 block text-sm text-slate-300">
                      Email
                    </label>
                    <input
                      id="register-email"
                      type="email"
                      required
                      value={registerEmail}
                      onChange={(e) => {
                        setRegisterEmail(e.target.value);
                        clearFieldError('registerEmail');
                      }}
                      className={FIELD}
                      autoComplete="email"
                      aria-invalid={fieldErrors.registerEmail ? true : undefined}
                      aria-describedby={
                        fieldErrors.registerEmail ? FIELD_IDS.registerEmail.error : undefined
                      }
                    />
                    <FieldError
                      id={FIELD_IDS.registerEmail.error}
                      message={fieldErrors.registerEmail}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="register-password"
                      className="mb-1 block text-sm text-slate-300"
                    >
                      Password (min. 8 characters)
                    </label>
                    <input
                      id="register-password"
                      type="password"
                      required
                      minLength={8}
                      value={registerPassword}
                      onChange={(e) => {
                        setRegisterPassword(e.target.value);
                        clearFieldError('registerPassword');
                      }}
                      className={FIELD}
                      autoComplete="new-password"
                      aria-invalid={fieldErrors.registerPassword ? true : undefined}
                      aria-describedby={
                        fieldErrors.registerPassword
                          ? FIELD_IDS.registerPassword.error
                          : undefined
                      }
                    />
                    <FieldError
                      id={FIELD_IDS.registerPassword.error}
                      message={fieldErrors.registerPassword}
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    aria-busy={busy === 'register'}
                    className={`${BUTTON} mt-2 w-full`}
                  >
                    {busy === 'register'
                      ? describeState('loading', 'Sending code')
                      : 'Create Account'}
                  </button>
                  <p className="text-center text-xs text-slate-500">
                    We will email a 6-digit code to confirm the address before the account is
                    created.
                  </p>
                </form>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
