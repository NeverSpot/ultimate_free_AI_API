import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { probeRegisteredCallback } from '../../src/lib/oauth/probe';
import { githubProvider, googleProvider } from '../../src/lib/oauth/providers';

const github = githubProvider({ clientId: 'cid', clientSecret: 'secret' });
const google = googleProvider({ clientId: 'cid', clientSecret: 'secret' });
const uri = 'https://app.example/v1/auth/oauth/github/callback';

function fakeFetch(payload: unknown, status = 200): typeof fetch {
  return (async () => new Response(JSON.stringify(payload), { status })) as unknown as typeof fetch;
}

describe('probeRegisteredCallback', () => {
  test('github: bad_verification_code means the URI is registered', async () => {
    const r = await probeRegisteredCallback(github, {
      redirectUri: uri,
      fetchImpl: fakeFetch({ error: 'bad_verification_code' }),
    });
    assert.equal(r.status, 'registered');
  });

  test('github: redirect_uri_mismatch means it is not', async () => {
    const r = await probeRegisteredCallback(github, {
      redirectUri: uri,
      fetchImpl: fakeFetch({ error: 'redirect_uri_mismatch' }),
    });
    assert.equal(r.status, 'mismatch');
  });

  test('google: invalid_grant means the URI is registered', async () => {
    const r = await probeRegisteredCallback(google, {
      redirectUri: uri,
      fetchImpl: fakeFetch({ error: 'invalid_grant' }),
    });
    assert.equal(r.status, 'registered');
  });

  test('a 500 is unknown, never registered', async () => {
    const r = await probeRegisteredCallback(github, {
      redirectUri: uri,
      fetchImpl: fakeFetch({ message: 'boom' }, 500),
    });
    assert.equal(r.status, 'unknown');
    assert.match(r.reason, /500/);
  });

  test('an unrelated provider error is unknown', async () => {
    const r = await probeRegisteredCallback(github, {
      redirectUri: uri,
      fetchImpl: fakeFetch({ error: 'incorrect_client_credentials' }),
    });
    assert.equal(r.status, 'unknown');
  });

  test('a non-JSON body is unknown, never registered', async () => {
    const fetchImpl = (async () =>
      new Response('<html>maintenance</html>', { status: 200 })) as unknown as typeof fetch;
    const r = await probeRegisteredCallback(github, { redirectUri: uri, fetchImpl });
    assert.equal(r.status, 'unknown');
    assert.match(r.reason, /unparsable/i);
  });

  test('a throwing fetch is unknown, not a crash', async () => {
    const fetchImpl = (() =>
      Promise.reject(new Error('getaddrinfo ENOTFOUND'))) as unknown as typeof fetch;
    const r = await probeRegisteredCallback(github, { redirectUri: uri, fetchImpl });
    assert.equal(r.status, 'unknown');
    assert.match(r.reason, /network/i);
  });

  test('google: invalid_request naming redirect_uri is a mismatch', async () => {
    const r = await probeRegisteredCallback(google, {
      redirectUri: uri,
      fetchImpl: fakeFetch({
        error: 'invalid_request',
        error_description: 'Invalid parameter value for redirect_uri: Missing scheme',
      }),
    });
    assert.equal(r.status, 'mismatch');
  });

  test('google: invalid_request with an unrelated description stays unknown', async () => {
    const r = await probeRegisteredCallback(google, {
      redirectUri: uri,
      fetchImpl: fakeFetch({ error: 'invalid_request', error_description: 'Bad Request' }),
    });
    assert.equal(r.status, 'unknown');
  });
});
