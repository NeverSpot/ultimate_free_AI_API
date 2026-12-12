import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEFAULT_OAUTH_CALLBACK_BASE, loadOAuthConfig } from '../../src/config/env';

describe('loadOAuthConfig', () => {
  test('reads only the OAuth vars — no ADMIN_TOKEN required', () => {
    const config = loadOAuthConfig({
      OAUTH_CALLBACK_BASE: 'https://app.example',
      GITHUB_CLIENT_ID: 'gid',
      GITHUB_CLIENT_SECRET: 'gsec',
    });
    assert.equal(config.callbackBase, 'https://app.example');
    assert.deepEqual(config.github, { clientId: 'gid', clientSecret: 'gsec' });
    assert.equal(config.google, null);
  });

  test('defaults the base when unset', () => {
    assert.equal(loadOAuthConfig({}).callbackBase, DEFAULT_OAUTH_CALLBACK_BASE);
  });

  test('a half-configured pair is reported as unconfigured, never half-built', () => {
    assert.equal(loadOAuthConfig({ GITHUB_CLIENT_ID: 'gid' }).github, null);
    assert.equal(loadOAuthConfig({ GOOGLE_CLIENT_SECRET: 'gsec' }).google, null);
  });

  test('rejects a base that is not an http(s) origin', () => {
    assert.throws(
      () => loadOAuthConfig({ OAUTH_CALLBACK_BASE: 'app.example' }),
      /OAUTH_CALLBACK_BASE/,
    );
  });
});
