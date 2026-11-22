import { ApiError } from '../http/errors';

/**
 * Shortest password accepted anywhere in the auth surface.
 *
 * Lives here rather than in the route module so registration, reset and change
 * cannot drift apart. The value is the rule registration has always enforced.
 */
export const MIN_PASSWORD_LENGTH = 8;

/**
 * Enforce the shared password rule, throwing the same 400 shape the register
 * route has always returned.
 *
 * `param` names the offending field so the three call sites can report
 * `password` (register/change) or `newPassword` (reset) without a second copy of
 * the message.
 *
 * Declared as an assertion so a route can validate an `unknown` body field and
 * then use it as a string without a cast.
 */
export function assertPasswordPolicy(
  password: unknown,
  param = 'password',
): asserts password is string {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new ApiError(
      'client',
      `${param} must be at least ${MIN_PASSWORD_LENGTH} characters`,
      { param },
    );
  }
}
