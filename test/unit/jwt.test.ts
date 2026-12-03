import { test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { signJwt, verifyJwt, type JwtPayload } from '../../src/lib/jwt';

const SECRET = 'test-secret';

test('round-trips userId/username', () => {
  const d = verifyJwt(signJwt({ userId: 'u1', username: 'alice' }, SECRET), SECRET);
  assert.ok(d);
  assert.equal(d!.userId, 'u1');
  assert.equal(d!.username, 'alice');
  assert.equal(typeof d!.exp, 'number');
});

test('tampered token -> null', () => {
  assert.equal(verifyJwt('not.a.jwt', SECRET), null);
});

test('wrong secret -> null', () => {
  assert.equal(verifyJwt(signJwt({ userId: 'u1', username: 'a' }, 'other'), SECRET), null);
});

test('expired token -> null', () => {
  const expired = jwt.sign({ userId: 'u1', username: 'a' }, SECRET, { expiresIn: '-1s' });
  assert.equal(verifyJwt(expired, SECRET), null);
});

// Characterisation: jsonwebtoken copies unknown claims, so this already held
// before `tv` was added to JwtPayload. It pins the guarantee the middleware
// relies on: whatever version was signed is what comes back.
test('round-trips the token version claim', () => {
  const d = verifyJwt(signJwt({ userId: 'u1', username: 'alice', tv: 3 }, SECRET), SECRET);
  assert.ok(d);
  assert.equal(d!.tv, 3);
});

test('a payload signed without tv verifies with tv undefined', () => {
  const d = verifyJwt(signJwt({ userId: 'u1', username: 'alice' }, SECRET), SECRET);
  assert.ok(d);
  assert.equal(d!.tv, undefined);
});

// Type-level gate: this line only compiles once JwtPayload declares `tv`, so
// `npm run typecheck` is the red step for it (the runtime runner cannot fail it).
test('JwtPayload accepts a token version', () => {
  const payload: JwtPayload = { userId: 'u1', username: 'alice', tv: 2 };
  assert.equal(payload.tv, 2);
});
