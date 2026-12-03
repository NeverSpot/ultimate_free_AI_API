'use client';

import type { FormEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Check,
  CircleCheck,
  CircleDashed,
  Clock,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Play,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { Dialog } from '@/components/site/dialog';
import {
  ALERT_ERROR,
  ALERT_OK,
  BUTTON,
  BUTTON_QUIET,
  FIELD,
  describeState,
} from '@/components/site/controls';
import {
  api,
  ApiError,
  normalizeKeyList,
  type GatewayKeyResponse,
  type KeySummary,
  type KeyTestResult,
  type ListKeysResponse,
  type ProviderHealth,
  type ProvidersHealthResponse,
  type ProviderInfo,
  type RegenerateKeyResponse,
  type UsageResponse,
  type UsageSummary,
} from '@/lib/api';
import { useSession } from '@/components/session-provider';

/**
 * The keys screen has two jobs: hand the user their gateway key, and let them
 * manage the provider keys that key routes through. The gateway key panel is
 * the one strong surface; everything below it is hairline rows on the ground.
 */
interface ProviderDef {
  id: string;
  name: string;
  tier: 'free' | 'credit';
  freeNote: string;
  signupUrl: string;
  requiresEnv: string | null;
  aliases: string[];
}

const FALLBACK_PROVIDERS: ProviderDef[] = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    tier: 'free',
    freeNote: ':free models, 50 requests/day.',
    signupUrl: 'https://openrouter.ai',
    requiresEnv: null,
    aliases: [],
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    tier: 'free',
    freeNote: 'Credit-based developer access.',
    signupUrl: 'https://build.nvidia.com',
    requiresEnv: null,
    aliases: ['nvidia-nim'],
  },
  {
    id: 'tokenharbor',
    name: 'Token Harbor',
    tier: 'free',
    freeNote: 'Four :free models on a weekly allowance.',
    signupUrl: 'https://tokenharbor.ai',
    requiresEnv: null,
    aliases: [],
  },
];

function toProviderDef(info: ProviderInfo): ProviderDef {
  return {
    id: info.id,
    name: info.name,
    tier: info.tier === 'credit' ? 'credit' : 'free',
    freeNote: info.free_note,
    signupUrl: info.signup_url,
    requiresEnv: info.requires_env,
    aliases: info.aliases ?? [],
  };
}

/** True when a stored key row belongs to this provider, including its old spellings. */
function ownsProvider(provider: ProviderDef, keyProvider: string): boolean {
  return keyProvider === provider.id || provider.aliases.includes(keyProvider);
}

/** A park duration as something a person can read at a glance. */
function formatRetry(ms: number): string {
  if (ms <= 0) return 'now';
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.ceil(hours / 24)}d`;
}

function formatCount(value: number): string {
  if (value < 1_000) return String(value);
  return new Intl.NumberFormat('en', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

function formatCost(value: number): string {
  if (value <= 0) return '$0';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 2,
  }).format(value);
}

/** The four states a provider row or a stored key can be in, said in a word. */
type StatusTone = 'ready' | 'needs-key' | 'parked' | 'failing';

const STATUS_MARK: Record<StatusTone, { icon: typeof CircleCheck; tone: string }> = {
  ready: { icon: CircleCheck, tone: 'text-emerald-400' },
  'needs-key': { icon: CircleDashed, tone: 'text-slate-400' },
  parked: { icon: Clock, tone: 'text-amber-400' },
  failing: { icon: TriangleAlert, tone: 'text-red-400' },
};

/**
 * What the row says about itself. A provider with no key cannot be ready, a
 * parked key outranks the router's health, and health outranks a plain key.
 */
function providerStatus(
  providerKeys: KeySummary[],
  health: ProviderHealth | undefined,
): { tone: StatusTone; label: string } {
  if (providerKeys.length === 0) return { tone: 'needs-key', label: 'Needs a key' };

  const parked = providerKeys.find((key) => key.parked);
  if (parked) {
    return { tone: 'parked', label: `Parked, back in ${formatRetry(parked.retry_after_ms)}` };
  }

  if (health === 'degraded') return { tone: 'failing', label: 'Degraded' };
  if (health === 'unhealthy') return { tone: 'failing', label: 'Failing' };
  return { tone: 'ready', label: 'Ready' };
}

// The gateway key is held in memory only. It used to be mirrored to
// localStorage in three shapes; now the server is asked for it when the user
// reveals or copies it, and a reload forgets it.

export default function KeysPage() {
  const router = useRouter();
  const {
    user,
    loading: sessionLoading,
    error: sessionError,
    refresh: refreshSession,
  } = useSession();

  const [gatewayKey, setGatewayKey] = useState<string | null>(null);
  const [keyLoading, setKeyLoading] = useState(false);
  const [keyRevealed, setKeyRevealed] = useState(false);
  const [keyNotRecoverable, setKeyNotRecoverable] = useState(false);

  // The provider catalog, painted from the backend so a new provider needs no deploy here.
  const [providers, setProviders] = useState<ProviderDef[]>(FALLBACK_PROVIDERS);
  // A failed catalog fetch leaves the three built-in rows on screen, so the page has
  // to say the list is a fallback instead of letting it read as lost providers.
  const [catalogError, setCatalogError] = useState('');

  // Every key the user has registered. A provider may hold several, so this list is
  // what the provider rows render.
  const [keys, setKeys] = useState<KeySummary[]>([]);

  const [values, setValues] = useState<Record<string, string>>({});
  const [operationLoading, setOperationLoading] = useState<Record<string, boolean>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, KeyTestResult>>({});
  const [testErrors, setTestErrors] = useState<Record<string, string>>({});
  const [testingKey, setTestingKey] = useState<Record<string, boolean>>({});

  const [health, setHealth] = useState<Record<string, ProviderHealth>>({});
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageUnavailable, setUsageUnavailable] = useState(false);

  const [loadingKeys, setLoadingKeys] = useState(true);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  // Regenerate Key modal
  const [regenOpen, setRegenOpen] = useState(false);
  const [regenPassword, setRegenPassword] = useState('');
  const [regenLoading, setRegenLoading] = useState(false);
  const [regenError, setRegenError] = useState('');

  // Change password modal
  const [pwOpen, setPwOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwLoading, setPwLoading] = useState(false);
  const [pwError, setPwError] = useState('');

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<{
    key: KeySummary;
    providerName: string;
  } | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const successTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (successTimer.current !== undefined) clearTimeout(successTimer.current);
    };
  }, []);

  function flashSuccess(message: string): void {
    setSuccess(message);
    if (successTimer.current !== undefined) clearTimeout(successTimer.current);
    successTimer.current = setTimeout(() => setSuccess(''), 4_000);
  }

  useEffect(() => {
    if (sessionLoading || sessionError) return; // still checking /me, or /me errored
    if (!user) {
      // The server guard already covers the normal case; this catches a cookie
      // that expired after render, without leaving the dashboard in place.
      router.replace('/login');
      return;
    }

    let cancelled = false;

    api
      .get<ListKeysResponse>('/user/keys')
      .then((res) => {
        if (cancelled) return;
        setKeys(normalizeKeyList(res));
        setError('');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load provider keys');
      })
      .finally(() => {
        if (!cancelled) setLoadingKeys(false);
      });

    // Older gateways do not implement /user/usage at all. A 404 hides the strip;
    // any other failure says so without pretending the numbers are zero.
    api
      .get<UsageResponse>('/user/usage')
      .then((res) => {
        if (cancelled) return;
        setUsage(res?.usage ?? null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Older gateways do not implement /user/usage at all: a 404 hides the
        // strip; any other failure says so without pretending the numbers are zero.
        if (!(err instanceof ApiError) || err.status !== 404) setUsageUnavailable(true);
      })
      .finally(() => {
        if (!cancelled) setUsageLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sessionLoading, sessionError, user, router]);

  // Catalog and health are public data about the gateway. They only need the
  // session, not the gateway key, so the rows appear as soon as /me answers.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;

    api
      .get<{ providers?: ProviderInfo[] }>('/providers')
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.providers) ? res.providers.map(toProviderDef) : [];
        if (list.length > 0) setProviders(list);
        setCatalogError('');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Keep the fallback rows, but never silently: the rows below are the built-in
        // three, not what the gateway holds.
        setCatalogError(
          err instanceof Error && err.message.length > 0
            ? err.message
            : 'the gateway did not answer',
        );
      });

    api
      .get<ProvidersHealthResponse>('/providers/health')
      .then((res) => {
        if (cancelled) return;
        setHealth(res?.providers ?? {});
      })
      .catch(() => {
        /* health is a bonus signal; missing it must not block key management */
      });

    return () => {
      cancelled = true;
    };
  }, [user]);

  function providerName(id: string): string {
    return providers.find((provider) => ownsProvider(provider, id))?.name ?? id;
  }

  function healthFor(provider: ProviderDef): ProviderHealth | undefined {
    return health[provider.id] ?? provider.aliases.map((alias) => health[alias]).find(Boolean);
  }

  /**
   * The key is fetched only when the user reveals or copies it. Keeping it in
   * memory means a reload never restores it, and nothing writes it to disk.
   */
  async function loadGatewayKey(): Promise<string | null> {
    if (gatewayKey !== null) return gatewayKey;

    setKeyLoading(true);
    setKeyNotRecoverable(false);
    try {
      const res = await api.get<GatewayKeyResponse>('/user/gateway-key');
      const key = res?.gateway_api_key ?? null;
      if (key === null) {
        // A legacy hash-only account: the key still authenticates, but the
        // server has no copy it can show.
        setKeyNotRecoverable(true);
        return null;
      }
      setGatewayKey(key);
      return key;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not fetch the gateway key');
      return null;
    } finally {
      setKeyLoading(false);
    }
  }

  async function toggleReveal() {
    if (keyRevealed) {
      setKeyRevealed(false);
      return;
    }
    if ((await loadGatewayKey()) !== null) setKeyRevealed(true);
  }

  async function copyGatewayKey() {
    const key = gatewayKey ?? (await loadGatewayKey());
    if (key === null) return;
    try {
      await navigator.clipboard.writeText(key);
      setCopied(true);
      setTimeout(() => setCopied(false), 2_000);
    } catch {
      setError('Could not copy to clipboard');
    }
  }

  function openRegen() {
    setRegenError('');
    setRegenPassword('');
    setRegenOpen(true);
  }

  function closeRegen() {
    if (regenLoading) return;
    setRegenOpen(false);
    setRegenPassword('');
    setRegenError('');
  }

  function openPasswordChange() {
    setCurrentPassword('');
    setNextPassword('');
    setConfirmPassword('');
    setPwError('');
    setPwOpen(true);
  }

  function closePasswordChange() {
    if (pwLoading) return;
    setPwOpen(false);
    setPwError('');
  }

  async function handleChangePassword(event: FormEvent) {
    event.preventDefault();
    setPwError('');
    if (nextPassword !== confirmPassword) {
      setPwError('The new passwords do not match');
      return;
    }
    setPwLoading(true);
    try {
      await api.passwordChange({ currentPassword, newPassword: nextPassword });
      setPwOpen(false);
      flashSuccess('Password changed. Other devices have been signed out.');
    } catch (caught) {
      setPwError(caught instanceof Error ? caught.message : 'Could not change the password');
    } finally {
      setPwLoading(false);
    }
  }

  async function handleRegenerateKey(e: FormEvent) {
    e.preventDefault();
    const username = user?.username;
    if (!username) return;
    if (!regenPassword) {
      setRegenError('Password is required to regenerate your key');
      return;
    }

    setRegenLoading(true);
    setRegenError('');

    try {
      const data = await api.post<RegenerateKeyResponse>('/auth/regenerate-key', {
        username,
        password: regenPassword,
      });

      setGatewayKey(data.gateway_api_key);
      setKeyRevealed(true);
      setKeyNotRecoverable(false);
      setRegenOpen(false);
      setRegenPassword('');
      setCopied(false);
      flashSuccess('Gateway key regenerated. Update any client still using the old key.');
    } catch (err) {
      setRegenError(err instanceof Error ? err.message : 'Failed to regenerate key');
    } finally {
      setRegenLoading(false);
    }
  }

  /** Re-read the key list. The server is the source of truth for what exists. */
  async function refreshKeys(): Promise<void> {
    const res = await api.get<ListKeysResponse>('/user/keys');
    setKeys(normalizeKeyList(res));
  }

  async function submitProviderKey(providerId: string) {
    if (!user) {
      setError('Please log in to manage provider keys');
      return;
    }
    const value = (values[providerId] ?? '').trim();
    if (!value) {
      setRowErrors((s) => ({ ...s, [providerId]: 'Paste a key first.' }));
      return;
    }

    setRowErrors((s) => {
      const next = { ...s };
      delete next[providerId];
      return next;
    });
    setOperationLoading((s) => ({ ...s, [providerId]: true }));

    try {
      await api.post<KeySummary>('/user/keys', {
        provider: providerId,
        providerKey: value,
      });

      // Refetch rather than patch local state: a submission appends, so the new
      // key must appear alongside the ones already registered for this provider.
      await refreshKeys();
      setValues((s) => ({ ...s, [providerId]: '' }));
      flashSuccess(`${providerName(providerId)} key saved.`);
    } catch (err) {
      setRowErrors((s) => ({
        ...s,
        [providerId]: err instanceof Error ? err.message : 'Failed to save key',
      }));
    } finally {
      setOperationLoading((s) => ({ ...s, [providerId]: false }));
    }
  }

  async function testKey(key: KeySummary) {
    setTestingKey((s) => ({ ...s, [key.id]: true }));
    setTestErrors((s) => {
      const next = { ...s };
      delete next[key.id];
      return next;
    });
    setTestResults((s) => {
      const next = { ...s };
      delete next[key.id];
      return next;
    });

    try {
      const result = await api.post<KeyTestResult>(`/user/keys/${key.provider}/${key.id}/test`);
      setTestResults((s) => ({ ...s, [key.id]: result }));
    } catch (err) {
      setTestErrors((s) => ({
        ...s,
        [key.id]: err instanceof Error ? err.message : 'Could not run the test',
      }));
    } finally {
      setTestingKey((s) => ({ ...s, [key.id]: false }));
    }
  }

  function requestDelete(key: KeySummary) {
    setDeleteError('');
    setDeleteTarget({ key, providerName: providerName(key.provider) });
  }

  function closeDelete() {
    if (deleteLoading) return;
    setDeleteTarget(null);
    setDeleteError('');
  }

  async function confirmDelete() {
    if (!deleteTarget || !user) return;
    setDeleteLoading(true);
    setDeleteError('');

    try {
      // Per-key delete: removes exactly this key and never the provider's others. The
      // path uses the id the row was stored under, which may be an old alias.
      await api.delete(`/user/keys/${deleteTarget.key.provider}/${deleteTarget.key.id}`);
      const removedName = deleteTarget.providerName;
      setDeleteTarget(null);
      await refreshKeys();
      setTestResults((s) => {
        const next = { ...s };
        delete next[deleteTarget.key.id];
        return next;
      });
      flashSuccess(`${removedName} key removed.`);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete key');
    } finally {
      setDeleteLoading(false);
    }
  }

  function focusFirstProvider() {
    const first = providers.find((provider) => provider.tier === 'free') ?? providers[0];
    if (!first) return;
    inputRefs.current[first.id]?.focus();
  }

  const hasKeys = keys.length > 0;

  return (
    <div className="mx-auto max-w-5xl px-4 py-10">
      <header>
        <h1 className="text-3xl font-semibold tracking-tight text-slate-100">Keys</h1>
        <p className="mt-2 max-w-[62ch] text-sm leading-relaxed text-slate-400">
          Signed in as <span className="text-slate-200">{user?.username ?? '...'}</span>. Provider
          keys are encrypted before they are stored.
        </p>
      </header>

      {sessionError && (
        <div
          role="alert"
          className={`${ALERT_ERROR} mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between`}
        >
          <span>{sessionError}, so your keys could not be loaded.</span>
          <button type="button" onClick={refreshSession} className={`${BUTTON_QUIET} shrink-0`}>
            <RefreshCw size={14} aria-hidden />
            Retry
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className={`${ALERT_ERROR} mt-6`}>
          {error}
        </div>
      )}

      {success && (
        <div role="status" className={`${ALERT_OK} mt-6`}>
          {success}
        </div>
      )}

      {/* The gateway key: the one credential every client needs, and the one
          surface on this screen that carries weight. */}
      <section
        aria-labelledby="gateway-key-heading"
        className="mt-8 rounded-2xl border border-copper/25 bg-slate-900 p-4 sm:p-6"
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h2 id="gateway-key-heading" className="text-lg font-semibold text-slate-100">
              Gateway key
            </h2>
            <p className="mt-1 max-w-[52ch] text-sm leading-relaxed text-slate-400">
              Use it as the <code className="font-mono text-xs text-slate-300">api_key</code> in any
              OpenAI client.
            </p>
          </div>
          <button
            type="button"
            onClick={openRegen}
            disabled={!user}
            className={`${BUTTON_QUIET} shrink-0`}
          >
            <RefreshCw size={14} aria-hidden />
            Regenerate key
          </button>
        </div>

        <div className="mt-5 rounded-xl border border-slate-800 bg-slate-950 p-3">
          <code className="h-num block truncate font-mono text-[0.95rem] leading-6 text-slate-100">
            {keyLoading
              ? 'Fetching'
              : gatewayKey !== null && keyRevealed
                ? gatewayKey
                : '••••••••••••••••••••'}
          </code>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={toggleReveal}
              disabled={keyLoading || !user}
              aria-pressed={keyRevealed}
              className={BUTTON_QUIET}
            >
              {keyRevealed ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
              {keyRevealed ? 'Hide' : 'Reveal'}
            </button>
            <button
              type="button"
              onClick={copyGatewayKey}
              disabled={keyLoading || !user}
              className={BUTTON}
            >
              {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>

        {keyNotRecoverable && (
          <div role="alert" className={`${ALERT_ERROR} mt-4`}>
            This account predates encrypted key storage, so the server cannot show its key. Your
            existing gateway key still works. <strong>Regenerate key</strong> rotates it and
            immediately invalidates the old one. Update every client that uses it.
          </div>
        )}

        {(usageLoading || usage !== null || usageUnavailable) && (
          <UsageStrip usage={usage} unavailable={usageUnavailable} />
        )}
      </section>

      {!sessionError && (
        <>
          {catalogError !== '' && (
            <div role="alert" className={`${ALERT_ERROR} mt-6`}>
              The full provider catalog could not be loaded ({catalogError}). The built-in providers
              are shown below; the keys you already saved are unaffected.
            </div>
          )}

          {loadingKeys ? (
            <ProviderSkeleton />
          ) : (
            <>
              {!hasKeys && user && <EmptyState onStart={focusFirstProvider} />}

              {(['free', 'credit'] as const).map((tier) => {
                const rows = providers.filter((provider) => provider.tier === tier);
                if (rows.length === 0) return null;

                return (
                  <section key={tier} aria-labelledby={`tier-${tier}`} className="mt-10">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-slate-800/60 pb-3">
                      <h2 id={`tier-${tier}`} className="text-base font-semibold text-slate-100">
                        {tier === 'free' ? 'Free-tier providers' : 'Credit-based providers'}
                      </h2>
                      <p className="max-w-[54ch] text-sm text-slate-500">
                        {tier === 'free'
                          ? 'Recurring allowances, so these keys keep working every day.'
                          : 'One-time signup credit: a key stops working once the balance is spent.'}
                      </p>
                    </div>

                    <ul
                      aria-label={
                        tier === 'free'
                          ? 'Free-tier providers and their keys'
                          : 'Credit-based providers and their keys'
                      }
                    >
                      {rows.map((provider) => {
                        const providerKeys = keys.filter((key) =>
                          ownsProvider(provider, key.provider),
                        );
                        const currentValue = values[provider.id] ?? '';
                        const isOperating = operationLoading[provider.id] === true;
                        const status = providerStatus(providerKeys, healthFor(provider));
                        const rowError = rowErrors[provider.id];
                        const errorId = `provider-key-${provider.id}-error`;
                        // A provider that also needs a server env var says so first, so
                        // clipping the line can never hide the warning behind the pitch.
                        const note = provider.requiresEnv
                          ? `Needs ${provider.requiresEnv}. ${provider.freeNote}`
                          : provider.freeNote;

                        return (
                          <li
                            key={provider.id}
                            data-testid={`provider-row-${provider.id}`}
                            className="border-b border-slate-800/60"
                          >
                            <div className="grid gap-x-4 gap-y-3 py-4 sm:min-h-14 sm:grid-cols-[minmax(0,1.45fr)_8.75rem_minmax(0,1.35fr)_auto] sm:items-center sm:gap-x-6 sm:py-2">
                              {/* The name truncates on a span, not on the h3: globals.css
                                  sets text-wrap: balance on headings without a layer, so a
                                  truncate utility on the heading itself loses the nowrap and
                                  a long provider name wraps the row open. */}
                              <div className="min-w-0">
                                <h3 className="text-sm font-medium text-slate-100">
                                  <span className="block truncate">{provider.name}</span>
                                </h3>
                                <p className="mt-0.5 flex min-w-0 items-baseline gap-2 text-xs">
                                  <span
                                    className={`min-w-0 truncate ${provider.requiresEnv ? 'text-amber-400' : 'text-slate-500'}`}
                                    title={note}
                                  >
                                    {note}
                                  </span>
                                  <a
                                    href={provider.signupUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="shrink-0 text-copper-lift underline-offset-2 hover:underline"
                                  >
                                    Get a key
                                  </a>
                                </p>
                              </div>

                              <div className="flex min-w-0 flex-col items-start">
                                <HealthMark tone={status.tone} label={status.label} />
                                {providerKeys.length > 0 && (
                                  <p className="mt-0.5 text-xs text-slate-500">
                                    {providerKeys.length}{' '}
                                    {providerKeys.length === 1 ? 'key' : 'keys'}
                                  </p>
                                )}
                              </div>

                              {/* The form dissolves into the grid so the field lands in
                                  the Key column and its button in Actions. */}
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  submitProviderKey(provider.id);
                                }}
                                className="contents"
                              >
                                <label htmlFor={`provider-key-${provider.id}`} className="sr-only">
                                  Paste a {provider.name} key
                                </label>
                                <input
                                  ref={(node) => {
                                    inputRefs.current[provider.id] = node;
                                  }}
                                  id={`provider-key-${provider.id}`}
                                  type="password"
                                  placeholder={
                                    providerKeys.length > 0
                                      ? `Add another ${provider.name} key`
                                      : `Paste your ${provider.name} key`
                                  }
                                  value={currentValue}
                                  onChange={(e) =>
                                    setValues((s) => ({
                                      ...s,
                                      [provider.id]: e.target.value,
                                    }))
                                  }
                                  autoComplete="off"
                                  aria-invalid={rowError ? true : undefined}
                                  aria-describedby={rowError ? errorId : undefined}
                                  className={`${FIELD} min-w-0`}
                                />
                                <button
                                  type="submit"
                                  disabled={isOperating || !user}
                                  className={`${BUTTON_QUIET} sm:justify-self-end`}
                                >
                                  {isOperating && (
                                    <Loader2 className="animate-spin" size={14} aria-hidden />
                                  )}
                                  {isOperating ? describeState('loading', 'Adding') : 'Add key'}
                                </button>
                              </form>
                            </div>

                            {providerKeys.length > 0 && (
                              <ul className="mb-4 flex flex-col">
                                {providerKeys.map((key) => (
                                  <li key={key.id} className="border-l border-slate-800 py-2 pl-3">
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                                      <span className="min-w-0 flex-1">
                                        <span className="block truncate text-sm text-slate-200">
                                          {key.label}
                                        </span>
                                        <span className="mt-0.5 block truncate font-mono text-xs text-slate-500">
                                          {key.fingerprint.slice(0, 16)}
                                        </span>
                                      </span>

                                      {key.parked ? (
                                        <HealthMark
                                          tone="parked"
                                          label={`Parked, back in ${formatRetry(key.retry_after_ms)}`}
                                        />
                                      ) : (
                                        <HealthMark tone="ready" label="Ready" />
                                      )}

                                      <button
                                        type="button"
                                        onClick={() => testKey(key)}
                                        disabled={testingKey[key.id] === true}
                                        className={BUTTON_QUIET}
                                        title="Sends one small request through this key"
                                      >
                                        {testingKey[key.id] ? (
                                          <Loader2 className="animate-spin" size={13} aria-hidden />
                                        ) : (
                                          <Play size={13} aria-hidden />
                                        )}
                                        {testingKey[key.id]
                                          ? describeState('loading', 'Testing')
                                          : 'Test'}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => requestDelete(key)}
                                        aria-label={`Remove ${key.label}`}
                                        title="Remove this key"
                                        className={`${BUTTON_QUIET} px-2 text-red-400`}
                                      >
                                        <Trash2 size={13} aria-hidden />
                                      </button>
                                    </div>

                                    {testResults[key.id] && (
                                      <TestOutcome result={testResults[key.id]} />
                                    )}
                                    {testErrors[key.id] && (
                                      <p
                                        role="alert"
                                        className="mt-1 text-xs leading-relaxed text-red-400"
                                      >
                                        {testErrors[key.id]}
                                      </p>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            )}

                            {rowError && (
                              <p
                                id={errorId}
                                role="alert"
                                className="pb-3 text-sm leading-relaxed text-red-400"
                              >
                                {rowError}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                );
              })}
            </>
          )}
        </>
      )}

      <section className="mt-10 border-t border-slate-800/60 pt-6">
        <h2 className="text-base font-semibold text-slate-100">Password</h2>
        <p className="mt-1 max-w-[62ch] text-sm leading-relaxed text-slate-400">
          Changing your password signs out every other device. This browser stays signed in.
        </p>
        <button type="button" onClick={openPasswordChange} className={`${BUTTON_QUIET} mt-4`}>
          Change password
        </button>
      </section>

      <Dialog open={regenOpen} onClose={closeRegen} labelledBy="regen-gateway-key-title">
        <h2 id="regen-gateway-key-title" className="text-lg font-semibold text-slate-100">
          Regenerate gateway key
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          This rotates the key immediately. Every client still using the old key stops working until
          it is updated.
        </p>

        <form onSubmit={handleRegenerateKey} className="mt-4 flex flex-col gap-4">
          <div>
            <label htmlFor="regen-password" className="mb-1 block text-sm text-slate-300">
              Password
            </label>
            <input
              id="regen-password"
              type="password"
              required
              value={regenPassword}
              onChange={(e) => setRegenPassword(e.target.value)}
              className={FIELD}
              autoComplete="current-password"
            />
          </div>

          {regenError && (
            <p role="alert" className={ALERT_ERROR}>
              {regenError}
            </p>
          )}

          <div className="mt-1 flex justify-end gap-3">
            <button
              type="button"
              onClick={closeRegen}
              disabled={regenLoading}
              className={BUTTON_QUIET}
            >
              Cancel
            </button>
            <button type="submit" disabled={regenLoading || !regenPassword} className={BUTTON}>
              {regenLoading && <Loader2 className="animate-spin" size={14} aria-hidden />}
              {regenLoading ? describeState('loading', 'Regenerating') : 'Regenerate key'}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog open={pwOpen} onClose={closePasswordChange} labelledBy="change-password-title">
        <h2 id="change-password-title" className="text-lg font-semibold text-slate-100">
          Change password
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          You stay signed in here. Every other device is signed out immediately.
        </p>

        <form onSubmit={handleChangePassword} className="mt-4 flex flex-col gap-4">
          <div>
            <label htmlFor="current-password" className="mb-1 block text-sm text-slate-300">
              Current password
            </label>
            <input
              id="current-password"
              type="password"
              required
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              className={FIELD}
              autoComplete="current-password"
            />
          </div>

          <div>
            <label htmlFor="new-password" className="mb-1 block text-sm text-slate-300">
              New password
            </label>
            <input
              id="new-password"
              type="password"
              required
              minLength={8}
              value={nextPassword}
              onChange={(event) => setNextPassword(event.target.value)}
              className={FIELD}
              autoComplete="new-password"
            />
          </div>

          <div>
            <label htmlFor="confirm-password" className="mb-1 block text-sm text-slate-300">
              Confirm new password
            </label>
            <input
              id="confirm-password"
              type="password"
              required
              minLength={8}
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              className={FIELD}
              autoComplete="new-password"
            />
          </div>

          {pwError && (
            <p role="alert" className={ALERT_ERROR}>
              {pwError}
            </p>
          )}

          <div className="mt-1 flex justify-end gap-3">
            <button
              type="button"
              onClick={closePasswordChange}
              disabled={pwLoading}
              className={BUTTON_QUIET}
            >
              Cancel
            </button>
            <button type="submit" disabled={pwLoading} className={BUTTON}>
              {pwLoading && <Loader2 className="animate-spin" size={14} aria-hidden />}
              {pwLoading ? describeState('loading', 'Updating') : 'Change password'}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog open={deleteTarget !== null} onClose={closeDelete} labelledBy="delete-key-title">
        <h2 id="delete-key-title" className="text-lg font-semibold text-slate-100">
          Remove this key?
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          {deleteTarget
            ? `${deleteTarget.key.label} for ${deleteTarget.providerName} stops routing immediately. Other keys for this provider stay in place.`
            : ''}
        </p>

        {deleteError && (
          <p role="alert" className={`${ALERT_ERROR} mt-3`}>
            {deleteError}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-3">
          <button
            type="button"
            onClick={closeDelete}
            disabled={deleteLoading}
            className={BUTTON_QUIET}
          >
            Cancel
          </button>
          <button type="button" onClick={confirmDelete} disabled={deleteLoading} className={BUTTON}>
            {deleteLoading && <Loader2 className="animate-spin" size={14} aria-hidden />}
            {deleteLoading ? describeState('loading', 'Removing') : 'Remove key'}
          </button>
        </div>
      </Dialog>
    </div>
  );
}

/**
 * One status, said in a word and a shape. The word carries the meaning; the
 * mark only makes the four states tell apart at a glance, so nothing here is
 * colour alone.
 */
function HealthMark({ tone, label }: { tone: StatusTone; label: string }) {
  const { icon: Icon, tone: colour } = STATUS_MARK[tone];
  return (
    <span className={`inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs ${colour}`}>
      <Icon size={13} aria-hidden />
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
    </span>
  );
}

function TestOutcome({ result }: { result: KeyTestResult }) {
  if (result.ok) {
    return (
      <p role="status" className="mt-1 text-xs leading-relaxed text-emerald-400">
        Works: {result.model ?? 'a free model'}, {result.latency_ms} ms
        {result.prompt_tokens + result.completion_tokens > 0
          ? `, ${result.prompt_tokens + result.completion_tokens} tokens`
          : ''}
      </p>
    );
  }

  return (
    <p role="alert" className="mt-1 text-xs leading-relaxed text-red-400">
      Failed
      {result.http_status !== null ? ` (HTTP ${result.http_status})` : ''}:{' '}
      {result.error ?? 'the provider rejected the key'}
    </p>
  );
}

/**
 * The screen's signature: what the gateway key actually did in the window,
 * three figures a person can compare, and the window named in words.
 */
function UsageStrip({ usage, unavailable }: { usage: UsageSummary | null; unavailable: boolean }) {
  if (unavailable) {
    return (
      <p className="mt-6 border-t border-slate-800/60 pt-5 text-xs text-slate-500">
        Usage is not available on this gateway.
      </p>
    );
  }

  const windowDays = usage?.window_days ?? 30;
  const windowLabel = `Last ${windowDays} ${windowDays === 1 ? 'day' : 'days'}`;

  const cells = [
    { label: 'Requests', value: usage ? formatCount(usage.requests) : null },
    { label: 'Tokens', value: usage ? formatCount(usage.total_tokens) : null },
    { label: 'Est. cost', value: usage ? formatCost(usage.cost_usd) : null },
  ];

  return (
    <div className="mt-6 border-t border-slate-800/60 pt-5">
      <h3 className="text-xs text-slate-500">{windowLabel}</h3>

      <dl className="mt-3 grid grid-cols-3 gap-3 sm:gap-8">
        {cells.map((cell) => (
          <div key={cell.label} className="min-w-0">
            <dt className="text-xs text-slate-500">{cell.label}</dt>
            <dd className="h-num mt-1 text-2xl font-medium text-slate-100">
              {cell.value ?? (
                <span
                  className="inline-block h-7 w-14 rounded bg-slate-800/60 motion-safe:animate-pulse"
                  aria-hidden
                />
              )}
            </dd>
          </div>
        ))}
      </dl>

      {usage && (
        <p className="mt-3 text-xs text-slate-500">
          Requests that needed a second provider:{' '}
          <span className="h-num text-slate-300">{formatCount(usage.failovers)}</span>
        </p>
      )}
    </div>
  );
}

function ProviderSkeleton() {
  return (
    <div role="status" aria-live="polite" className="mt-10">
      <span className="sr-only">Loading provider keys</span>
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          className="h-14 border-b border-slate-800/60 bg-slate-900/40 motion-safe:animate-pulse"
          aria-hidden
        />
      ))}
    </div>
  );
}

function EmptyState({ onStart }: { onStart: () => void }) {
  const steps = [
    'Pick a free-tier provider below.',
    'Paste the key from its console.',
    'Press Test before you send real traffic.',
  ];

  return (
    <section className="mt-10 border-t border-slate-800/60 pt-6">
      <h2 className="text-base font-semibold text-slate-100">Nothing to route with yet</h2>
      <p className="mt-1 max-w-[60ch] text-sm leading-relaxed text-slate-400">
        Your gateway key is ready. Add one provider key and requests can start flowing.
      </p>

      <ol className="mt-4 flex flex-col gap-2 text-sm text-slate-300">
        {steps.map((step) => (
          <li key={step} className="flex items-start gap-2">
            <Check className="mt-0.5 shrink-0 text-copper" size={16} aria-hidden />
            <span>{step}</span>
          </li>
        ))}
      </ol>

      <button type="button" onClick={onStart} className={`${BUTTON_QUIET} mt-5`}>
        Add your first key
      </button>
    </section>
  );
}
