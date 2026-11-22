import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createPasswordResetModel } from '../../src/models/password-reset';
import type { DbExecutor, DbResult } from '../../src/db/client';

interface QueryCall {
  sql: string;
  params: readonly unknown[];
}

function collectingDb(
  responses: Array<{ rows?: unknown[]; rowCount?: number }> = [{ rows: [], rowCount: 0 }],
): { db: DbExecutor; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  let index = 0;
  const db: DbExecutor = {
    async query<Row = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<DbResult<Row>> {
      calls.push({ sql, params });
      const response = responses[Math.min(index, responses.length - 1)] ?? {
        rows: [],
        rowCount: 0,
      };
      index += 1;
      return {
        rows: (response.rows ?? []) as Row[],
        rowCount: response.rowCount ?? (response.rows ?? []).length,
      } as DbResult<Row>;
    },
  };
  return { db, calls };
}

describe('password reset code store', () => {
  test('start issues one atomic upsert whose WHERE enforces the cooldown', async () => {
    const expiresAt = new Date('2026-11-23T05:00:00Z');
    const { db, calls } = collectingDb([{ rows: [{ expires_at: expiresAt }], rowCount: 1 }]);
    const store = createPasswordResetModel(db);

    const result = await store.start({
      email: 'alice@example.com',
      codeHash: 'abc123',
      ttlSeconds: 600,
      cooldownSeconds: 60,
    });

    assert.deepEqual(result, { expiresAt });
    assert.equal(calls.length, 1, 'the cooldown must be one statement, never read-then-write');
    const sql = calls[0]!.sql;
    assert.match(sql, /insert into password_reset_codes/i);
    assert.match(sql, /on conflict\s*\(email\)\s*do update/i);
    assert.match(sql, /last_sent_at\s*<=\s*now\(\)\s*-\s*make_interval/i);
    assert.match(sql, /returning expires_at/i);
    assert.deepEqual(calls[0]!.params, ['alice@example.com', 'abc123', 600, 60]);
  });

  test('start returns null when the cooldown window is still open', async () => {
    const { db } = collectingDb([{ rows: [], rowCount: 0 }]);
    const store = createPasswordResetModel(db);

    const result = await store.start({
      email: 'alice@example.com',
      codeHash: 'abc123',
      ttlSeconds: 600,
      cooldownSeconds: 60,
    });

    assert.equal(result, null);
  });

  test('find returns the stored row by lowercased email', async () => {
    const row = {
      email: 'alice@example.com',
      code_hash: 'abc123',
      attempts: 2,
      expires_at: new Date('2026-11-23T05:00:00Z'),
      last_sent_at: new Date('2026-11-23T04:50:00Z'),
    };
    const { db, calls } = collectingDb([{ rows: [row], rowCount: 1 }]);
    const store = createPasswordResetModel(db);

    const found = await store.find('alice@example.com');

    assert.deepEqual(found, row);
    assert.deepEqual(calls[0]!.params, ['alice@example.com']);
  });

  test('recordFailure increments in SQL and returns the new count', async () => {
    const { db, calls } = collectingDb([{ rows: [{ attempts: 3 }], rowCount: 1 }]);
    const store = createPasswordResetModel(db);

    const attempts = await store.recordFailure('alice@example.com');

    assert.equal(attempts, 3);
    assert.match(calls[0]!.sql, /set\s+attempts\s*=\s*attempts\s*\+\s*1/i);
    assert.match(calls[0]!.sql, /returning attempts/i);
  });

  test('consume deletes the row and reports whether it existed — single use', async () => {
    const { db, calls } = collectingDb([
      { rows: [{ email: 'alice@example.com' }], rowCount: 1 },
      { rows: [], rowCount: 0 },
    ]);
    const store = createPasswordResetModel(db);

    assert.equal(await store.consume('alice@example.com'), true);
    assert.equal(await store.consume('alice@example.com'), false, 'a second use must find nothing');
    assert.match(calls[0]!.sql, /delete from password_reset_codes/i);
  });

  test('purgeExpired removes only rows past their expiry', async () => {
    const { db, calls } = collectingDb([{ rows: [], rowCount: 4 }]);
    const store = createPasswordResetModel(db);

    assert.equal(await store.purgeExpired(), 4);
    assert.match(calls[0]!.sql, /expires_at\s*<\s*now\(\)/i);
  });
});
