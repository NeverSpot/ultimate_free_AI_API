import type { DbExecutor } from '../db/client';

/**
 * One outstanding password-reset code per address.
 *
 * The shape mirrors `email_verifications` (migrations/040) on purpose: the code
 * is stored only as an HMAC and the resend cooldown is decided by the database,
 * never by a read-then-write in application code.
 */
export interface PendingReset {
  email: string;
  code_hash: string;
  attempts: number;
  expires_at: Date;
  last_sent_at: Date;
}

export interface StartResetInput {
  email: string;
  codeHash: string;
  ttlSeconds: number;
  cooldownSeconds: number;
}

export function createPasswordResetModel(db: DbExecutor) {
  /**
   * Insert or replace this address's code, unless a code was sent inside the
   * cooldown. `null` means "throttled" — the caller must stay silent about it
   * rather than answer differently, or the response becomes an enumeration
   * oracle.
   */
  async function start(input: StartResetInput): Promise<{ expiresAt: Date } | null> {
    const result = await db.query<{ expires_at: Date }>(
      `insert into password_reset_codes (email, code_hash, expires_at, last_sent_at)
       values ($1, $2, now() + make_interval(secs => $3), now())
       on conflict (email) do update
         set code_hash = excluded.code_hash,
             expires_at = excluded.expires_at,
             attempts = 0,
             last_sent_at = now()
         where password_reset_codes.last_sent_at <= now() - make_interval(secs => $4)
       returning expires_at`,
      [input.email, input.codeHash, input.ttlSeconds, input.cooldownSeconds],
    );
    const row = result.rows[0];
    return row ? { expiresAt: row.expires_at } : null;
  }

  async function find(email: string): Promise<PendingReset | null> {
    const result = await db.query<PendingReset>(
      `select email, code_hash, attempts, expires_at, last_sent_at
       from password_reset_codes
       where email = $1`,
      [email],
    );
    return result.rows[0] ?? null;
  }

  /** Increment the wrong-guess counter and return the new value. */
  async function recordFailure(email: string): Promise<number> {
    const result = await db.query<{ attempts: number }>(
      `update password_reset_codes
       set attempts = attempts + 1
       where email = $1
       returning attempts`,
      [email],
    );
    return result.rows[0]?.attempts ?? 0;
  }

  /**
   * Delete the row and report whether it existed. Deleting is what makes the
   * code single-use: a second attempt with the same digits finds nothing.
   */
  async function consume(email: string): Promise<boolean> {
    const result = await db.query(
      `delete from password_reset_codes where email = $1 returning email`,
      [email],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** Housekeeping for expired rows; safe to call from any periodic path. */
  async function purgeExpired(): Promise<number> {
    const result = await db.query(`delete from password_reset_codes where expires_at < now()`);
    return result.rowCount ?? 0;
  }

  return { start, find, recordFailure, consume, purgeExpired };
}

export type PasswordResetModel = ReturnType<typeof createPasswordResetModel>;
