/**
 * Refuse to treat a managed datastore as disposable test state.
 *
 * The integration suites are destructive by design: `ledger`, `budget` and `capacity` call
 * `FLUSHDB`, and `registry-store`, `accounting`, `spend-cap` and `organization` run
 * `DELETE FROM`. That is correct against the Docker fixtures they were written for, and it
 * is data loss against a hosted database.
 *
 * The switch is a URL, so the moment `DATABASE_URL` or `REDIS_URL` points at a managed
 * provider, `npm run test:int` becomes a wipe tool. This module is the brake: it inspects
 * those two variables and reports a target that must not be deleted from.
 *
 * Overriding is possible but deliberately explicit: `ALLOW_DESTRUCTIVE_INT=1`. It exists so
 * a throwaway cloud database can still be used on purpose, not so the guard can be ignored.
 *
 * Pure functions only: no environment reads at import time, no side effects. The preload
 * entry point (`guard.ts`) is what acts on the result.
 */

/** Managed providers whose data must never be assumed replaceable. */
const MANAGED_HOST_SUFFIXES: readonly string[] = [
  '.supabase.co',
  '.supabase.com',
  '.upstash.io',
  '.neon.tech',
  '.render.com',
  '.railway.app',
  '.aivencloud.com',
];

/** The variables whose target the destructive fixtures actually delete from. */
export const DESTRUCTIVE_ENV_VARS: readonly string[] = ['REDIS_URL', 'DATABASE_URL'];

/** Set to `1` to run the destructive fixtures against a managed target on purpose. */
export const OVERRIDE_ENV_VAR = 'ALLOW_DESTRUCTIVE_INT';

export interface UnsafeTarget {
  /** The environment variable that points at it. */
  envVar: string;
  /** Lower-cased hostname, safe to print. */
  host: string;
}

type Env = Record<string, string | undefined>;

function hostOf(rawUrl: string): string | null {
  try {
    // `new URL` accepts redis://, rediss://, postgres:// and postgresql:// alike.
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    // Not a URL we can reason about; the suite's own connection attempt will report it.
    return null;
  }
}

/**
 * Every configured target that belongs to a managed provider.
 *
 * Empty means "safe to run the destructive fixtures". An unset or blank variable is skipped:
 * the suites already skip themselves when their variable is missing.
 */
export function findUnsafeTargets(env: Env = process.env): UnsafeTarget[] {
  const targets: UnsafeTarget[] = [];

  for (const envVar of DESTRUCTIVE_ENV_VARS) {
    const raw = env[envVar]?.trim() ?? '';
    if (raw === '') continue;

    const host = hostOf(raw);
    if (host === null) continue;

    const managed = MANAGED_HOST_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix),
    );
    if (managed) targets.push({ envVar, host });
  }

  return targets;
}

export function isOverrideSet(env: Env = process.env): boolean {
  return (env[OVERRIDE_ENV_VAR] ?? '').trim() === '1';
}

/** The operator-facing explanation, including how to proceed deliberately. */
export function describeUnsafeTargets(targets: readonly UnsafeTarget[]): string {
  return [
    'Refusing to run destructive integration fixtures against a managed datastore.',
    '',
    ...targets.map((t) => `  ${t.envVar} -> ${t.host}`),
    '',
    'ledger/budget/capacity call FLUSHDB and registry-store/accounting/spend-cap/organization',
    'run DELETE FROM. Against a hosted database that is data loss.',
    '',
    'Point these at disposable fixtures instead (for example `npm run db:up`), or, if this',
    `target really is throwaway, re-run with ${OVERRIDE_ENV_VAR}=1.`,
  ].join('\n');
}

/**
 * Throws when a destructive target is configured and the override is not set.
 *
 * Callers own the failure mode: the preload exits non-zero, a suite's `before` hook fails.
 */
export function assertDisposableTargets(env: Env = process.env): void {
  if (isOverrideSet(env)) return;

  const targets = findUnsafeTargets(env);
  if (targets.length > 0) {
    throw new Error(describeUnsafeTargets(targets));
  }
}
