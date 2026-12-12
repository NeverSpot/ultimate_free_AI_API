import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { oauthCallbackUrl } from '../../src/lib/oauth/providers';
import { buildReport } from '../../src/lib/oauth/report';

const base = 'https://app.example';
const uri = (p: 'github' | 'google'): string => oauthCallbackUrl(base, p);

describe('buildReport', () => {
  test('all registered → exit 0, one line per provider', () => {
    const report = buildReport({
      base,
      rows: [
        {
          name: 'github',
          uri: uri('github'),
          probe: { status: 'registered', reason: 'github: bad_verification_code' },
        },
        {
          name: 'google',
          uri: uri('google'),
          probe: { status: 'registered', reason: 'google: invalid_grant' },
        },
      ],
      skipped: [],
    });
    assert.equal(report.exitCode, 0);
    assert.equal(report.lines.length, 3);
    assert.match(report.lines[0] ?? '', /app\.example/);
    assert.match(report.lines[1] ?? '', /REGISTERED/);
  });

  test('a mismatch fails the gate and names the URI to paste', () => {
    const report = buildReport({
      base,
      rows: [
        {
          name: 'github',
          uri: uri('github'),
          probe: { status: 'mismatch', reason: 'github: redirect_uri_mismatch' },
        },
      ],
      skipped: [],
    });
    assert.equal(report.exitCode, 1);
    assert.ok(report.lines.some((line) => line.includes(uri('github'))));
    assert.ok(report.lines.some((line) => /add this exact URI to the GitHub app/.test(line)));
  });

  test('unknown fails the gate without telling the operator to edit a console', () => {
    const report = buildReport({
      base,
      rows: [
        {
          name: 'google',
          uri: uri('google'),
          probe: { status: 'unknown', reason: 'google: invalid_request (policy)' },
        },
      ],
      skipped: [],
    });
    assert.equal(report.exitCode, 1);
    assert.ok(!report.lines.some((line) => /add this exact URI/.test(line)));
    assert.ok(report.lines.some((line) => /no verdict/i.test(line)));
  });

  test('skipped providers never fail the gate', () => {
    const report = buildReport({ base, rows: [], skipped: ['github', 'google'] });
    assert.equal(report.exitCode, 0);
    assert.equal(report.lines.filter((line) => /SKIPPED \(no credentials\)/.test(line)).length, 2);
  });
});
