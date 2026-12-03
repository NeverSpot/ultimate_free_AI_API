import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config/env';

const base = { ADMIN_TOKEN: 'a'.repeat(32), MASTER_ENCRYPTION_KEY: 'b'.repeat(32) };

test('JWT_SECRET optional outside production', () => {
  assert.equal(loadConfig({ ...base, NODE_ENV: 'development' }).jwtSecret, undefined);
});

test('JWT_SECRET captured when present', () => {
  assert.equal(
    loadConfig({ ...base, NODE_ENV: 'development', JWT_SECRET: 'x'.repeat(32) }).jwtSecret,
    'x'.repeat(32),
  );
});

test('production without JWT_SECRET is a problem', () => {
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production' }), /JWT_SECRET is required/);
});

test('production with a short JWT_SECRET is a problem', () => {
  assert.throws(
    () => loadConfig({ ...base, NODE_ENV: 'production', JWT_SECRET: 'short' }),
    /at least 32/,
  );
});

test('SMTP_USER without SMTP_PASS is a problem even in development', () => {
  assert.throws(
    () =>
      loadConfig({
        ...base,
        NODE_ENV: 'development',
        MAIL_TRANSPORT: 'smtp',
        SMTP_HOST: 'smtp-relay.brevo.com',
        SMTP_USER: 'sender@example.com',
      }),
    /SMTP_USER and SMTP_PASS must be set together/,
  );
});

test('SMTP_PASS without SMTP_USER is a problem even in development', () => {
  assert.throws(
    () =>
      loadConfig({
        ...base,
        NODE_ENV: 'development',
        MAIL_TRANSPORT: 'smtp',
        SMTP_HOST: 'smtp-relay.brevo.com',
        SMTP_PASS: 'secret',
      }),
    /SMTP_USER and SMTP_PASS must be set together/,
  );
});

test('smtp with both credentials, and an unauthenticated relay, both load', () => {
  const paired = loadConfig({
    ...base,
    NODE_ENV: 'development',
    MAIL_TRANSPORT: 'smtp',
    SMTP_HOST: 'smtp-relay.brevo.com',
    SMTP_USER: 'sender@example.com',
    SMTP_PASS: 'secret',
  });
  assert.equal(paired.smtpUser, 'sender@example.com');
  assert.equal(paired.smtpPass, 'secret');

  const anonymous = loadConfig({
    ...base,
    NODE_ENV: 'development',
    MAIL_TRANSPORT: 'smtp',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '1025',
  });
  assert.equal(anonymous.smtpHost, '127.0.0.1');
  assert.equal(anonymous.smtpUser, undefined);
});

test('COOKIE_DOMAIN is undefined when unset', () => {
  assert.equal(loadConfig({ ...base, NODE_ENV: 'development' }).cookieDomain, undefined);
});

test('COOKIE_DOMAIN accepts a bare domain, with or without a leading dot', () => {
  assert.equal(
    loadConfig({ ...base, NODE_ENV: 'development', COOKIE_DOMAIN: 'example.com' }).cookieDomain,
    'example.com',
  );
  assert.equal(
    loadConfig({ ...base, NODE_ENV: 'development', COOKIE_DOMAIN: '.example.com' }).cookieDomain,
    '.example.com',
  );
});

test('COOKIE_DOMAIN rejects a URL or a domain with a path', () => {
  assert.throws(
    () => loadConfig({ ...base, NODE_ENV: 'development', COOKIE_DOMAIN: 'https://example.com' }),
    /COOKIE_DOMAIN must be a bare domain/,
  );
  assert.throws(
    () => loadConfig({ ...base, NODE_ENV: 'development', COOKIE_DOMAIN: 'example.com/app' }),
    /COOKIE_DOMAIN must be a bare domain/,
  );
});
