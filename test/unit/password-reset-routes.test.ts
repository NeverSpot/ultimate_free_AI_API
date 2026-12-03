import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../../src/config/env';
import { buildServer } from '../../src/http/server';
import type { UserModel } from '../../src/models/user';
import type { PendingReset } from '../../src/models/password-reset';
import type { AuthRateLimitModel } from '../../src/models/auth-rate-limit';
import type { Mailer, MailMessage } from '../../src/lib/mailer';
import { hashPassword, verifyPassword } from '../../src/lib/crypto';
import { signJwt, verifyJwt } from '../../src/lib/jwt';
import { MockProviderAdapter } from '../../src/providers/mock';
import type { Credential } from '../../src/providers/types';

/**
 * Route-level tests for /v1/auth/password/*.
 *
 * These drive the real routes through `buildServer` with in-memory stores, so the
 * assertions are about observable HTTP behaviour: status, body shape, whether a
 * mail went out, and what the session cookie says. Enumeration resistance is the
 * property under test more than any individual handler.
 */

const EMAIL = 'alice@example.com';
const USERNAME = 'alice';
const PASSWORD = 'correct-horse-9';

interface Recorded {
  passwordWrites: Array<{ userId: string; hash: string }>;
  bumps: string[];
  mails: MailMessage[];
}

interface Harness {
  app: FastifyInstance;
  rows: Map<string, PendingReset>;
  recorded: Recorded;
  version: () => number;
  close: () => Promise<void>;
}

function baseConfig(devCode: boolean): Config {
  return {
    port: 0,
    adminToken: 'test-admin-token',
    encryptionKey: 'test-master-key-32-chars-minimum!',
    maxBodyBytes: 2 * 1024 * 1024,
    attemptTimeoutMs: 10_000,
    requestDeadlineMs: 30_000,
    logLevel: 'silent',
    nodeEnv: 'test',
    jwtSecret: 'test-secret',
    otpPepper: 'test-otp-pepper',
    ...(devCode ? { otpDevReturnCode: true } : {}),
  };
}

function createFakeResetStore(): Map<string, PendingReset> {
  return new Map<string, PendingReset>();
}

async function makeHarness(options: {
  devCode?: boolean;
  rateLimitMax?: number;
  mailFails?: boolean;
}): Promise<Harness> {
  const recorded: Recorded = { passwordWrites: [], bumps: [], mails: [] };
  const rows = createFakeResetStore();
  let tokenVersion = 0;
  const storedHash = await hashPassword(PASSWORD);

  const userStore = {
    async findByEmail(email: string) {
      return email === EMAIL
        ? {
            id: 'u1',
            username: USERNAME,
            email: EMAIL,
            password_hash: storedHash,
            gateway_api_key_hash: 'hash',
            created_at: new Date(),
            token_version: tokenVersion,
          }
        : null;
    },
    async findByUsername(username: string) {
      return username === USERNAME
        ? {
            id: 'u1',
            username: USERNAME,
            email: EMAIL,
            password_hash: storedHash,
            gateway_api_key_hash: 'hash',
            created_at: new Date(),
            token_version: tokenVersion,
          }
        : null;
    },
    async findById(id: string) {
      return id === 'u1'
        ? { id: 'u1', username: USERNAME, email: EMAIL, token_version: tokenVersion }
        : null;
    },
    async verifyPassword(username: string, password: string) {
      if (username !== USERNAME) return null;
      if (!(await verifyPassword(password, storedHash))) return null;
      return {
        id: 'u1',
        username: USERNAME,
        email: EMAIL,
        token_version: tokenVersion,
      };
    },
    async updatePassword(userId: string, hash: string) {
      recorded.passwordWrites.push({ userId, hash });
    },
    async bumpTokenVersion(userId: string) {
      recorded.bumps.push(userId);
      tokenVersion += 1;
    },
    async markEmailVerified() {},
    async setGatewayApiKeyHash() {
      return 'gk_unused';
    },
    async getGatewayApiKey() {
      return null;
    },
    async findByGatewayApiKeyHash() {
      return null;
    },
    async createUser() {
      throw new Error('not used');
    },
    async createUserWithHash() {
      throw new Error('not used');
    },
    async createOAuthUser() {
      throw new Error('not used');
    },
  } as unknown as UserModel;

  const mailer: Mailer = {
    transport: 'console',
    async send(message: MailMessage) {
      if (options.mailFails === true) {
        throw new Error('smtp down');
      }
      recorded.mails.push(message);
    },
    verify: async () => undefined,
  };

  const limitMax = options.rateLimitMax ?? 1_000;
  const counts = new Map<string, number>();
  const authRateLimit: AuthRateLimitModel = {
    async hit(bucket: string) {
      const next = (counts.get(bucket) ?? 0) + 1;
      counts.set(bucket, next);
      return next <= limitMax
        ? { allowed: true, retryAfterSeconds: 0 }
        : { allowed: false, retryAfterSeconds: 60 };
    },
  };

  const app = buildServer({
    config: baseConfig(options.devCode === true),
    provider: new MockProviderAdapter(),
    credential: { id: 'cred-1', provider: 'mock' } as unknown as Credential,
    logger: false,
    userStore,
    mailer,
    passwordResetStore: {
      start: (input) => {
        const existing = rows.get(input.email);
        if (
          existing !== undefined &&
          Date.now() - existing.last_sent_at.getTime() < input.cooldownSeconds * 1000
        ) {
          return Promise.resolve(null);
        }
        const expiresAt = new Date(Date.now() + input.ttlSeconds * 1000);
        rows.set(input.email, {
          email: input.email,
          code_hash: input.codeHash,
          attempts: 0,
          expires_at: expiresAt,
          last_sent_at: new Date(),
        });
        return Promise.resolve({ expiresAt });
      },
      find: (email) => Promise.resolve(rows.get(email) ?? null),
      recordFailure: (email) => {
        const row = rows.get(email);
        if (row === undefined) return Promise.resolve(0);
        row.attempts += 1;
        return Promise.resolve(row.attempts);
      },
      consume: (email) => Promise.resolve(rows.delete(email)),
      purgeExpired: () => Promise.resolve(0),
    },
    authRateLimit,
  });

  return {
    app,
    rows,
    recorded,
    version: () => tokenVersion,
    close: () => app.close(),
  };
}

function post(app: FastifyInstance, url: string, payload: unknown, cookie?: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: {
      'content-type': 'application/json',
      ...(cookie === undefined ? {} : { cookie }),
    },
    payload: payload as string,
  });
}

/** Ask for a reset code and read it back from the dev-only echo. */
async function requestCode(app: FastifyInstance, email = EMAIL): Promise<string> {
  const response = await post(app, '/v1/auth/password/forgot', { email });
  assert.equal(response.statusCode, 202, response.body);
  const body = response.json() as { dev_code?: string };
  assert.ok(body.dev_code, 'the dev harness must expose the code');
  return body.dev_code;
}

describe('POST /v1/auth/password/forgot', () => {
  test('answers identically for a known and an unknown address', async () => {
    const harness = await makeHarness({});
    try {
      const known = await post(harness.app, '/v1/auth/password/forgot', { email: EMAIL });
      const unknown = await post(harness.app, '/v1/auth/password/forgot', {
        email: 'nobody@example.com',
      });

      assert.equal(known.statusCode, 202);
      assert.equal(unknown.statusCode, 202);

      // The body echoes the address the caller sent, so that one field must
      // differ. Everything else — status, key set, expiry, absence of dev_code —
      // must be indistinguishable.
      const knownBody = known.json() as Record<string, unknown>;
      const unknownBody = unknown.json() as Record<string, unknown>;
      assert.deepEqual(Object.keys(knownBody).sort(), Object.keys(unknownBody).sort());

      const { email: knownEmail, ...knownRest } = knownBody;
      const { email: unknownEmail, ...unknownRest } = unknownBody;
      assert.equal(knownEmail, EMAIL);
      assert.equal(unknownEmail, 'nobody@example.com');
      assert.deepEqual(knownRest, unknownRest);
      assert.equal(harness.recorded.mails.length, 1, 'only the real account gets a mail');
    } finally {
      await harness.close();
    }
  });

  test('a second request inside the cooldown still answers 202 and sends nothing', async () => {
    const harness = await makeHarness({});
    try {
      const first = await post(harness.app, '/v1/auth/password/forgot', { email: EMAIL });
      const second = await post(harness.app, '/v1/auth/password/forgot', { email: EMAIL });

      assert.equal(first.statusCode, 202);
      // A 429 here would reveal that the account exists.
      assert.equal(second.statusCode, 202);
      assert.deepEqual(second.json(), first.json());
      assert.equal(harness.recorded.mails.length, 1);
    } finally {
      await harness.close();
    }
  });

  test('a failed send is a 502 and releases the code row', async () => {
    const harness = await makeHarness({ mailFails: true });
    try {
      const response = await post(harness.app, '/v1/auth/password/forgot', { email: EMAIL });

      assert.equal(response.statusCode, 502, response.body);
      assert.equal(harness.rows.size, 0, 'the cooldown must not be burned by a failed send');
    } finally {
      await harness.close();
    }
  });

  test('the per-IP limiter is the only thing that may answer 429', async () => {
    const harness = await makeHarness({ rateLimitMax: 1 });
    try {
      const first = await post(harness.app, '/v1/auth/password/forgot', {
        email: 'one@example.com',
      });
      const second = await post(harness.app, '/v1/auth/password/forgot', {
        email: 'two@example.com',
      });

      assert.equal(first.statusCode, 202);
      assert.equal(second.statusCode, 429);
      assert.ok(second.headers['retry-after'] !== undefined);
    } finally {
      await harness.close();
    }
  });

  test('a malformed address is a 400, which is not an enumeration signal', async () => {
    const harness = await makeHarness({});
    try {
      const response = await post(harness.app, '/v1/auth/password/forgot', { email: 'nope' });
      assert.equal(response.statusCode, 400);
      assert.equal(harness.recorded.mails.length, 0);
    } finally {
      await harness.close();
    }
  });
});

describe('POST /v1/auth/password/reset', () => {
  test('the happy path rewrites the hash, bumps the version and spends the code', async () => {
    const harness = await makeHarness({ devCode: true });
    try {
      const code = await requestCode(harness.app);

      const response = await post(harness.app, '/v1/auth/password/reset', {
        email: EMAIL,
        code,
        newPassword: 'a-brand-new-password',
      });

      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json(), { ok: true });
      assert.equal(harness.recorded.passwordWrites.length, 1);
      const write = harness.recorded.passwordWrites[0]!;
      assert.equal(write.userId, 'u1');
      assert.notEqual(write.hash, 'a-brand-new-password', 'never store the plaintext');
      assert.equal(await verifyPassword('a-brand-new-password', write.hash), true);
      assert.deepEqual(harness.recorded.bumps, ['u1']);
      assert.equal(harness.rows.size, 0, 'the code is single use');
    } finally {
      await harness.close();
    }
  });

  test('reusing the same code fails', async () => {
    const harness = await makeHarness({ devCode: true });
    try {
      const code = await requestCode(harness.app);
      const first = await post(harness.app, '/v1/auth/password/reset', {
        email: EMAIL,
        code,
        newPassword: 'a-brand-new-password',
      });
      const second = await post(harness.app, '/v1/auth/password/reset', {
        email: EMAIL,
        code,
        newPassword: 'another-password-1',
      });

      assert.equal(first.statusCode, 200);
      assert.equal(second.statusCode, 400);
      assert.equal(harness.recorded.passwordWrites.length, 1);
    } finally {
      await harness.close();
    }
  });

  test('a wrong code and an unknown address answer with the same body', async () => {
    const harness = await makeHarness({ devCode: true });
    try {
      const code = await requestCode(harness.app);
      const wrong = code === '000000' ? '111111' : '000000';

      const badCode = await post(harness.app, '/v1/auth/password/reset', {
        email: EMAIL,
        code: wrong,
        newPassword: 'a-brand-new-password',
      });
      const badEmail = await post(harness.app, '/v1/auth/password/reset', {
        email: 'nobody@example.com',
        code: wrong,
        newPassword: 'a-brand-new-password',
      });

      assert.equal(badCode.statusCode, 400);
      assert.equal(badEmail.statusCode, 400);
      assert.deepEqual(badCode.json(), badEmail.json());
      assert.equal(harness.recorded.passwordWrites.length, 0);
    } finally {
      await harness.close();
    }
  });

  test('a code dies after maxAttempts wrong guesses, and the right code then fails', async () => {
    const harness = await makeHarness({ devCode: true });
    try {
      const code = await requestCode(harness.app);
      const wrong = code === '000000' ? '111111' : '000000';

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await post(harness.app, '/v1/auth/password/reset', {
          email: EMAIL,
          code: wrong,
          newPassword: 'a-brand-new-password',
        });
        assert.equal(response.statusCode, 400, `attempt ${attempt + 1} must fail`);
      }

      const afterCap = await post(harness.app, '/v1/auth/password/reset', {
        email: EMAIL,
        code,
        newPassword: 'a-brand-new-password',
      });
      assert.equal(afterCap.statusCode, 400, 'the row is gone, so the real code is useless');
      assert.equal(harness.recorded.passwordWrites.length, 0);
    } finally {
      await harness.close();
    }
  });

  test('an expired code fails', async () => {
    const harness = await makeHarness({ devCode: true });
    try {
      const code = await requestCode(harness.app);
      const row = harness.rows.get(EMAIL)!;
      row.expires_at = new Date(Date.now() - 1_000);

      const response = await post(harness.app, '/v1/auth/password/reset', {
        email: EMAIL,
        code,
        newPassword: 'a-brand-new-password',
      });

      assert.equal(response.statusCode, 400);
      assert.equal(harness.rows.size, 0);
    } finally {
      await harness.close();
    }
  });

  test('the password policy applies to newPassword, and nothing is written', async () => {
    const harness = await makeHarness({ devCode: true });
    try {
      const code = await requestCode(harness.app);
      const response = await post(harness.app, '/v1/auth/password/reset', {
        email: EMAIL,
        code,
        newPassword: 'short',
      });

      assert.equal(response.statusCode, 400);
      assert.equal(response.json().error.param, 'newPassword');
      assert.equal(harness.recorded.passwordWrites.length, 0);
      assert.equal(harness.rows.size, 1, 'a rejected password must not spend the code');
    } finally {
      await harness.close();
    }
  });
});

describe('POST /v1/auth/password/change', () => {
  function sessionCookieFor(version: number): string {
    return `jwt=${signJwt({ userId: 'u1', username: USERNAME, tv: version }, 'test-secret')}`;
  }

  test('no session cookie is a 401', async () => {
    const harness = await makeHarness({});
    try {
      const response = await post(harness.app, '/v1/auth/password/change', {
        currentPassword: PASSWORD,
        newPassword: 'a-brand-new-password',
      });
      assert.equal(response.statusCode, 401);
    } finally {
      await harness.close();
    }
  });

  test('the happy path keeps this session alive and invalidates the old one', async () => {
    const harness = await makeHarness({});
    try {
      const oldCookie = sessionCookieFor(0);

      const response = await post(
        harness.app,
        '/v1/auth/password/change',
        { currentPassword: PASSWORD, newPassword: 'a-brand-new-password' },
        oldCookie,
      );

      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json(), { ok: true });
      assert.equal(harness.recorded.passwordWrites.length, 1);
      assert.deepEqual(harness.recorded.bumps, ['u1']);

      // The response re-issues a cookie at the new version …
      const setCookie = response.headers['set-cookie'];
      const token = /^jwt=([^;]+)/.exec(String(setCookie))![1]!;
      const payload = verifyJwt(token, 'test-secret');
      assert.ok(payload);
      assert.equal(payload!.tv, harness.version());

      // … while the pre-change cookie is now stale.
      const stale = await harness.app.inject({
        method: 'GET',
        url: '/v1/user/me',
        headers: { cookie: oldCookie },
      });
      assert.equal(stale.statusCode, 401, 'the old cookie must stop working');
    } finally {
      await harness.close();
    }
  });

  test('a wrong current password is a 400 and writes nothing', async () => {
    const harness = await makeHarness({});
    try {
      const response = await post(
        harness.app,
        '/v1/auth/password/change',
        { currentPassword: 'not-the-password', newPassword: 'a-brand-new-password' },
        sessionCookieFor(0),
      );

      assert.equal(response.statusCode, 400);
      assert.equal(response.json().error.param, 'currentPassword');
      assert.equal(harness.recorded.passwordWrites.length, 0);
      assert.deepEqual(harness.recorded.bumps, []);
    } finally {
      await harness.close();
    }
  });

  test('reusing the current password is refused', async () => {
    const harness = await makeHarness({});
    try {
      const response = await post(
        harness.app,
        '/v1/auth/password/change',
        { currentPassword: PASSWORD, newPassword: PASSWORD },
        sessionCookieFor(0),
      );

      assert.equal(response.statusCode, 400);
      assert.equal(response.json().error.param, 'newPassword');
      assert.equal(harness.recorded.passwordWrites.length, 0);
    } finally {
      await harness.close();
    }
  });
});
