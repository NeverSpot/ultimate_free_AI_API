import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthRateLimitModel } from '../../src/models/auth-rate-limit';
import type { DbExecutor, DbResult } from '../../src/db/client';

interface QueryCall {
  sql: string;
  params: readonly unknown[];
}

function countingDb(row: { count: number; retry_after_seconds: number }): {
  db: DbExecutor;
  calls: QueryCall[];
} {
  const calls: QueryCall[] = [];
  const db: DbExecutor = {
    async query<Row = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<DbResult<Row>> {
      calls.push({ sql, params });
      return { rows: [row] as Row[], rowCount: 1 } as DbResult<Row>;
    },
  };
  return { db, calls };
}

describe('per-IP auth rate limiter', () => {
  test('a hit inside the allowance is allowed', async () => {
    const { db } = countingDb({ count: 3, retry_after_seconds: 41 });
    const limiter = createAuthRateLimitModel(db, { windowSeconds: 60, maxPerWindow: 5 });

    const decision = await limiter.hit('pw-forgot:ip:1.2.3.4');

    assert.deepEqual(decision, { allowed: true, retryAfterSeconds: 0 });
  });

  test('the hit that exceeds the allowance is refused with a retry hint', async () => {
    const { db } = countingDb({ count: 6, retry_after_seconds: 41 });
    const limiter = createAuthRateLimitModel(db, { windowSeconds: 60, maxPerWindow: 5 });

    const decision = await limiter.hit('pw-forgot:ip:1.2.3.4');

    assert.equal(decision.allowed, false);
    assert.equal(decision.retryAfterSeconds, 41);
  });

  test('counting is one atomic upsert that rolls the window over', async () => {
    const { db, calls } = countingDb({ count: 1, retry_after_seconds: 60 });
    const limiter = createAuthRateLimitModel(db, { windowSeconds: 60, maxPerWindow: 5 });

    await limiter.hit('pw-reset:ip:1.2.3.4');

    assert.equal(calls.length, 1, 'no read-then-write: one statement per hit');
    const sql = calls[0]!.sql;
    assert.match(sql, /insert into auth_rate_limits/i);
    assert.match(sql, /on conflict\s*\(bucket\)\s*do update/i);
    assert.match(sql, /make_interval/i);
    assert.match(sql, /returning count/i);
    assert.deepEqual(calls[0]!.params, ['pw-reset:ip:1.2.3.4', 60]);
  });

  test('the bucket name is the caller’s, so forgot and reset windows never share', async () => {
    const { db, calls } = countingDb({ count: 1, retry_after_seconds: 60 });
    const limiter = createAuthRateLimitModel(db, { windowSeconds: 60, maxPerWindow: 5 });

    await limiter.hit('pw-forgot:ip:9.9.9.9');
    await limiter.hit('pw-reset:ip:9.9.9.9');

    assert.equal(calls[0]!.params[0], 'pw-forgot:ip:9.9.9.9');
    assert.equal(calls[1]!.params[0], 'pw-reset:ip:9.9.9.9');
  });
});
