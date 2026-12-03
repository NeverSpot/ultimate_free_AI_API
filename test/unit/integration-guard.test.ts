import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DESTRUCTIVE_ENV_VARS,
  OVERRIDE_ENV_VAR,
  assertDisposableTargets,
  describeUnsafeTargets,
  findUnsafeTargets,
  isOverrideSet,
} from '../integration/guard-core';

const LOCAL_PG = 'postgres://gateway:gateway@127.0.0.1:55432/gateway';
const LOCAL_REDIS = 'redis://127.0.0.1:6379';
const SUPABASE_PG =
  'postgresql://postgres:***@db.bdqtywcqdoxwupbxlocl.supabase.co:5432/postgres?sslmode=no-verify';
const UPSTASH_REDIS = 'rediss://default:***@liked-gull-142235.upstash.io:6379';

describe('integration guard', () => {
  it('covers both destructive variables', () => {
    assert.deepEqual([...DESTRUCTIVE_ENV_VARS].sort(), ['DATABASE_URL', 'REDIS_URL']);
  });

  it('treats local docker fixtures as disposable', () => {
    assert.deepEqual(findUnsafeTargets({ DATABASE_URL: LOCAL_PG, REDIS_URL: LOCAL_REDIS }), []);
  });

  it('skips variables that are unset, blank or not URLs', () => {
    assert.deepEqual(findUnsafeTargets({}), []);
    assert.deepEqual(findUnsafeTargets({ DATABASE_URL: '   ', REDIS_URL: '' }), []);
    assert.deepEqual(findUnsafeTargets({ DATABASE_URL: 'not-a-url' }), []);
  });

  it('flags a managed Postgres host', () => {
    const targets = findUnsafeTargets({ DATABASE_URL: SUPABASE_PG });
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.envVar, 'DATABASE_URL');
    assert.equal(targets[0]?.host, 'db.bdqtywcqdoxwupbxlocl.supabase.co');
  });

  it('flags a managed Redis host', () => {
    const targets = findUnsafeTargets({ REDIS_URL: UPSTASH_REDIS });
    assert.deepEqual(
      targets.map((t) => t.envVar),
      ['REDIS_URL'],
    );
  });

  it('flags both when both are managed', () => {
    const targets = findUnsafeTargets({ DATABASE_URL: SUPABASE_PG, REDIS_URL: UPSTASH_REDIS });
    assert.deepEqual(
      targets.map((t) => t.envVar),
      ['REDIS_URL', 'DATABASE_URL'],
    );
  });

  it('is case-insensitive about the host', () => {
    const targets = findUnsafeTargets({
      DATABASE_URL: 'postgres://u:p@DB.Example.Supabase.Co:5432/x',
    });
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.host, 'db.example.supabase.co');
  });

  it('does not flag a look-alike domain', () => {
    assert.deepEqual(
      findUnsafeTargets({ DATABASE_URL: 'postgres://u:p@supabase.co.evil.test/x' }),
      [],
    );
  });

  it('asserts nothing for disposable targets', () => {
    assert.doesNotThrow(() =>
      assertDisposableTargets({ DATABASE_URL: LOCAL_PG, REDIS_URL: LOCAL_REDIS }),
    );
  });

  it('throws for a managed target, naming the variable and host', () => {
    assert.throws(
      () => assertDisposableTargets({ DATABASE_URL: SUPABASE_PG }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /DATABASE_URL -> db\.bdqtywcqdoxwupbxlocl\.supabase\.co/);
        assert.match(error.message, new RegExp(`${OVERRIDE_ENV_VAR}=1`));
        return true;
      },
    );
  });

  it('honours the explicit override', () => {
    const env = { DATABASE_URL: SUPABASE_PG, REDIS_URL: UPSTASH_REDIS, [OVERRIDE_ENV_VAR]: '1' };
    assert.equal(isOverrideSet(env), true);
    assert.doesNotThrow(() => assertDisposableTargets(env));
  });

  it('accepts only "1" as the override', () => {
    for (const value of ['true', 'yes', '0', '']) {
      assert.equal(isOverrideSet({ [OVERRIDE_ENV_VAR]: value }), false, `value ${value}`);
    }
  });

  it('describes every unsafe target', () => {
    const message = describeUnsafeTargets([
      { envVar: 'REDIS_URL', host: 'a.upstash.io' },
      { envVar: 'DATABASE_URL', host: 'b.supabase.co' },
    ]);
    assert.match(message, /REDIS_URL -> a\.upstash\.io/);
    assert.match(message, /DATABASE_URL -> b\.supabase\.co/);
    assert.match(message, /FLUSHDB/);
  });
});
