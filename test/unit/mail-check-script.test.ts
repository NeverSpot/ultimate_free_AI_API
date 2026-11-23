import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * These assert SOURCE TEXT, not behaviour: they would still pass against a script that is
 * broken at runtime. That is a deliberate trade - the real behaviour is proved by running
 * `npm run mail:check` against a live catcher, which needs a network and so cannot run here.
 */
test('mail:check is registered as an npm script', () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.match(String(pkg.scripts?.['mail:check']), /scripts\/mail-check\.ts/);
});

test('the probe mail cannot be mistaken for a real code', () => {
  const source = readFileSync(join(process.cwd(), 'scripts/mail-check.ts'), 'utf8');
  // A hardcoded "000000" OTP was mailed to operators and looked like live traffic.
  assert.doesNotMatch(source, /000000/);
  assert.doesNotMatch(source, /passwordResetMail|otpMail/);
  assert.match(source, /delivery test/);
});

test('the script loads config, verifies, and exits non-zero on failure', () => {
  const source = readFileSync(join(process.cwd(), 'scripts/mail-check.ts'), 'utf8');
  assert.match(source, /loadConfig\(process\.env\)/);
  assert.match(source, /await mailer\.verify\(\)/);
  assert.match(source, /process\.exit\(1\)/);
});
