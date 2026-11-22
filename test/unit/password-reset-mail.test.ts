import { test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordResetMail } from '../../src/lib/mailer';

/**
 * The reset mail is the only place a reset code reaches a human, so its content
 * is pinned: the code must be present, the expiry must be stated, and the copy
 * must make clear that ignoring the message leaves the password alone.
 */
test('carries the code in the subject, text and html parts', () => {
  const mail = passwordResetMail({ code: '123456', ttlMinutes: 10 });

  assert.match(String(mail.subject), /123456/);
  assert.match(String(mail.text), /123456/);
  assert.match(String(mail.html), /123456/);
});

test('states the expiry in minutes', () => {
  const mail = passwordResetMail({ code: '654321', ttlMinutes: 10 });

  assert.match(String(mail.text), /10 minutes/);
  assert.match(String(mail.html), /10 minutes/);
});

test('says no password changes if the mail is ignored', () => {
  const mail = passwordResetMail({ code: '000111', ttlMinutes: 10 });

  assert.match(String(mail.text), /no password (has been|was) changed/i);
});

test('names the app and escapes it', () => {
  const mail = passwordResetMail({ code: '111222', ttlMinutes: 5, appName: '<b>Gateway</b>' });

  assert.match(String(mail.subject), /Gateway/);
  assert.match(String(mail.html), /&lt;b&gt;Gateway&lt;\/b&gt;/);
  assert.doesNotMatch(String(mail.html), /<b>Gateway<\/b>/);
});

test('rounds a fractional ttl up to at least one minute', () => {
  const mail = passwordResetMail({ code: '222333', ttlMinutes: 0.2 });

  assert.match(String(mail.text), /1 minute/);
});
