import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_PASSWORD_LENGTH, assertPasswordPolicy } from '../../src/lib/password-policy';
import { ApiError } from '../../src/http/errors';

/**
 * One rule, three call sites (register, reset, change). These tests pin the rule
 * and the 400 shape that registration already shipped, because the new routes
 * must not answer differently for the same mistake.
 */

test('the minimum length is 8, matching the existing registration rule', () => {
  assert.equal(MIN_PASSWORD_LENGTH, 8);
});

test('an eight character password is accepted', () => {
  assert.doesNotThrow(() => assertPasswordPolicy('12345678'));
});

test('a seven character password is a 400 on the password param', () => {
  assert.throws(
    () => assertPasswordPolicy('1234567'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.kind, 'client');
      assert.equal(error.status, 400);
      assert.equal(error.param, 'password');
      assert.equal(error.message, 'password must be at least 8 characters');
      return true;
    },
  );
});

test('a non-string password is rejected rather than coerced', () => {
  assert.throws(() => assertPasswordPolicy(undefined), ApiError);
  assert.throws(() => assertPasswordPolicy(12345678), ApiError);
});

test('the param name is overridable so reset can report newPassword', () => {
  assert.throws(
    () => assertPasswordPolicy('short', 'newPassword'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.param, 'newPassword');
      assert.equal(error.message, 'newPassword must be at least 8 characters');
      return true;
    },
  );
});
