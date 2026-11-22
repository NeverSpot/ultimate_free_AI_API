import jwt from 'jsonwebtoken';

export interface JwtPayload {
  userId: string;
  username: string;
  /**
   * Session revocation counter — the value of `users.token_version` when this
   * token was minted. The JWT auth middleware rejects a token whose `tv` is
   * behind the stored column, which is how a password reset or change signs
   * every existing device out without a server-side session table. Absent on
   * tokens minted before the column existed; those compare equal to its
   * default of 0, so shipping this does not sign anyone out.
   */
  tv?: number;
  exp?: number;
  iat?: number;
}

/**
 * Sign the session payload (HS256).
 *
 * `expiresIn` is only applied when the caller set no expiry and the payload has
 * no `exp` — otherwise jsonwebtoken throws "Bad options.expiresIn option the
 * payload already has an exp property".
 */
export function signJwt(
  payload: JwtPayload,
  secret: string,
  options: { expiresIn?: jwt.SignOptions['expiresIn'] } = {},
): string {
  const opts: jwt.SignOptions = { algorithm: 'HS256' };
  if (options.expiresIn !== undefined) {
    opts.expiresIn = options.expiresIn;
  } else if (payload.exp === undefined) {
    opts.expiresIn = '7d';
  }
  return jwt.sign(payload, secret, opts);
}

/** Verify and decode an HS256 session token. Any failure yields null. */
export function verifyJwt(token: string, secret: string): JwtPayload | null {
  try {
    return jwt.verify(token, secret, { algorithms: ['HS256'] }) as JwtPayload;
  } catch {
    return null;
  }
}
