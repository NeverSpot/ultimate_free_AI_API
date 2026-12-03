import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyRequest } from 'fastify';
import { signJwt } from '../../src/lib/jwt';
import { createJwtAuth } from '../../src/http/middleware/jwt-auth';

const HMAC_KEY = 'unit-test-hmac-key-0123456789abcdef';

function requestWith(cookie?: string): FastifyRequest {
  return { headers: cookie === undefined ? {} : { cookie } } as unknown as FastifyRequest;
}

function cookieFor(payload: { userId: string; username: string; tv?: number }): string {
  return `jwt=${signJwt(payload, HMAC_KEY)}`;
}

function authFor(storedVersion: number | undefined) {
  return createJwtAuth({
    jwtSecret: HMAC_KEY,
    findUserById: async (userId: string) =>
      userId === 'u1'
        ? {
            id: 'u1',
            username: 'alice',
            ...(storedVersion === undefined ? {} : { token_version: storedVersion }),
          }
        : null,
  });
}

test('a token whose version matches the stored counter authenticates', async () => {
  const user = await authFor(4).tryAuthenticate(
    requestWith(cookieFor({ userId: 'u1', username: 'alice', tv: 4 })),
  );
  assert.deepEqual(user, { userId: 'u1', username: 'alice' });
});

test('a token one version behind is rejected — that is the reset sign-out', async () => {
  const user = await authFor(5).tryAuthenticate(
    requestWith(cookieFor({ userId: 'u1', username: 'alice', tv: 4 })),
  );
  assert.equal(user, null);
});

test('a token minted before the column existed still authenticates at version 0', async () => {
  // No tv claim at all, stored counter still 0: deploying the column must not
  // sign anybody out.
  const user = await authFor(0).tryAuthenticate(
    requestWith(cookieFor({ userId: 'u1', username: 'alice' })),
  );
  assert.deepEqual(user, { userId: 'u1', username: 'alice' });
});

test('a legacy token is rejected once the counter has been bumped', async () => {
  const user = await authFor(1).tryAuthenticate(
    requestWith(cookieFor({ userId: 'u1', username: 'alice' })),
  );
  assert.equal(user, null);
});

test('a stored counter that is absent is treated as zero', async () => {
  const user = await authFor(undefined).tryAuthenticate(
    requestWith(cookieFor({ userId: 'u1', username: 'alice' })),
  );
  assert.deepEqual(user, { userId: 'u1', username: 'alice' });
});

test('no cookie, bad token and unknown user all yield null', async () => {
  const auth = authFor(0);
  assert.equal(await auth.tryAuthenticate(requestWith()), null);
  assert.equal(await auth.tryAuthenticate(requestWith('jwt=not.a.jwt')), null);
  assert.equal(
    await auth.tryAuthenticate(requestWith(cookieFor({ userId: 'nobody', username: 'x' }))),
    null,
  );
});
