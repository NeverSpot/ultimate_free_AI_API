import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionCookie } from '../../src/http/plugins/session-cookie';

test('serialize: HttpOnly, SameSite=Strict, Path=/, Max-Age, no Secure (non-prod)', () => {
  const c = sessionCookie.serialize('tok', 'test');
  assert.match(c, /^jwt=tok;/);
  assert.match(c, /HttpOnly/);
  assert.match(c, /SameSite=Strict/);
  assert.match(c, /Path=\//);
  assert.match(c, /Max-Age=604800/);
  assert.doesNotMatch(c, /Secure/);
});

test('serialize adds Secure in production', () => {
  assert.match(sessionCookie.serialize('tok', 'production'), /Secure/);
});

test('clear: Max-Age=0 + same attrs', () => {
  const c = sessionCookie.clear('production');
  assert.match(c, /^jwt=;/);
  assert.match(c, /Max-Age=0/);
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
});

test('no domain keeps the cookie host-only and uses SameSite=None in production', () => {
  const c = sessionCookie.serialize('tok', 'production');
  assert.match(c, /SameSite=None/);
  assert.match(c, /Secure/);
  assert.doesNotMatch(c, /Domain=/);
});

test('outside production a domainless cookie stays SameSite=Strict', () => {
  assert.match(sessionCookie.serialize('tok', 'test'), /SameSite=Strict/);
});

test('a cookie domain relaxes SameSite to Lax and scopes the cookie', () => {
  const c = sessionCookie.serialize('tok', 'production', 'example.com');
  assert.match(c, /^jwt=tok;/);
  assert.match(c, /SameSite=Lax/);
  assert.doesNotMatch(c, /SameSite=Strict/);
  assert.match(c, /Domain=example\.com/);
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
});

test('clear with a cookie domain matches serialize attributes', () => {
  const c = sessionCookie.clear('production', 'example.com');
  assert.match(c, /^jwt=;/);
  assert.match(c, /Max-Age=0/);
  assert.match(c, /Domain=example\.com/);
  assert.match(c, /SameSite=Lax/);
});
