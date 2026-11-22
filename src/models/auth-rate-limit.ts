import type { DbExecutor } from '../db/client';

export interface RateLimitDecision {
  allowed: boolean;
  /** Seconds until the window rolls over; only meaningful when `allowed` is false. */
  retryAfterSeconds: number;
}

export interface AuthRateLimitOptions {
  windowSeconds: number;
  maxPerWindow: number;
}

/**
 * Fixed-window counters for the unauthenticated auth endpoints.
 *
 * There is one implementation detail that matters: the counter advances in a
 * single atomic upsert. A read-then-write would let a burst of parallel requests
 * all observe the same count and sail past the limit.
 *
 * The bucket name belongs to the caller (`pw-forgot:ip:<addr>`), so the forgot
 * and reset windows can never consume each other's budget.
 */
export function createAuthRateLimitModel(db: DbExecutor, options: AuthRateLimitOptions) {
  async function hit(bucket: string): Promise<RateLimitDecision> {
    const result = await db.query<{ count: number; retry_after_seconds: number | string }>(
      `insert into auth_rate_limits (bucket, window_started_at, count)
       values ($1, now(), 1)
       on conflict (bucket) do update
         set count = case
               when auth_rate_limits.window_started_at <= now() - make_interval(secs => $2) then 1
               else auth_rate_limits.count + 1
             end,
             window_started_at = case
               when auth_rate_limits.window_started_at <= now() - make_interval(secs => $2) then now()
               else auth_rate_limits.window_started_at
             end
       returning count,
                 extract(epoch from (window_started_at + make_interval(secs => $2) - now()))
                   as retry_after_seconds`,
      [bucket, options.windowSeconds],
    );

    const row = result.rows[0];
    if (row === undefined) {
      // No row back means the statement did not take effect; refusing would turn
      // a database quirk into an outage, so let the request through.
      return { allowed: true, retryAfterSeconds: 0 };
    }

    // `extract(epoch …)` comes back as numeric, i.e. a string over the wire.
    const remaining = Math.ceil(Number(row.retry_after_seconds));
    const allowed = row.count <= options.maxPerWindow;
    return { allowed, retryAfterSeconds: allowed ? 0 : Math.max(1, remaining) };
  }

  return { hit };
}

export type AuthRateLimitModel = ReturnType<typeof createAuthRateLimitModel>;
