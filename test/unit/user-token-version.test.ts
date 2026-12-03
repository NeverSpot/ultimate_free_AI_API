import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createUserModel } from '../../src/models/user';
import type { DbExecutor, DbResult } from '../../src/db/client';

/**
 * Hermetic tests for the two user-model additions the password-reset feature
 * needs: the session revocation counter and a way to write a new password hash.
 *
 * The fake DbExecutor records every statement, so the load-bearing assertions are
 * about the SQL actually issued — a fake row would satisfy a value assertion even
 * if the real query never selected the column.
 */

interface QueryCall {
  sql: string;
  params: readonly unknown[];
}

interface FakeRow {
  [column: string]: unknown;
}

function makeFakeDb(options: { rows: FakeRow[]; rowCount?: number }): {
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
      return {
        rows: options.rows as Row[],
        rowCount: options.rowCount ?? options.rows.length,
      } as DbResult<Row>;
    },
  };
  return { db, calls };
}

describe('user model — token version and password updates', () => {
  test('findById selects the token version with the identity columns', async () => {
    const { db, calls } = makeFakeDb({
      rows: [{ id: 'u1', username: 'alice', email: 'a@x.io', token_version: 7 }],
      rowCount: 1,
    });
    const model = createUserModel(db);

    const user = await model.findById('u1');

    assert.ok(user, 'a matching row must be returned');
    assert.equal(user.token_version, 7, 'the token version must be carried on the user');

    const select = calls.find((call) => /from users where id/i.test(call.sql));
    assert.ok(select, 'findById must select from users by id');
    assert.match(
      select.sql,
      /token_version/,
      'the select list must include token_version or the middleware sees 0 forever',
    );
  });

  test('bumpTokenVersion increments in SQL rather than read-then-write', async () => {
    const { db, calls } = makeFakeDb({ rows: [], rowCount: 1 });
    const model = createUserModel(db);

    await model.bumpTokenVersion('u1');

    const update = calls.find((call) => /update\s+users/i.test(call.sql));
    assert.ok(update, 'bumpTokenVersion must issue an UPDATE');
    assert.match(
      update.sql,
      /token_version\s*=\s*token_version\s*\+\s*1/,
      'the increment must happen in SQL so concurrent resets cannot lose one',
    );
    assert.deepEqual(update.params, ['u1']);
  });

  test('updatePassword writes the supplied hash for that user', async () => {
    const { db, calls } = makeFakeDb({ rows: [], rowCount: 1 });
    const model = createUserModel(db);

    await model.updatePassword('u1', 'aa:bb');

    const update = calls.find((call) => /update\s+users/i.test(call.sql));
    assert.ok(update, 'updatePassword must issue an UPDATE');
    assert.match(
      update.sql,
      /set\s+password_hash\s*=\s*\$1/i,
      'password_hash must be the bound value',
    );
    assert.deepEqual(update.params, ['aa:bb', 'u1']);
  });

  test('updatePassword refuses a user that does not exist', async () => {
    const { db } = makeFakeDb({ rows: [], rowCount: 0 });
    const model = createUserModel(db);

    await assert.rejects(() => model.updatePassword('missing', 'aa:bb'), /not found/i);
  });
});
