import type { FastifyRequest } from 'fastify';
import { verifyJwt } from '../../lib/jwt';

export interface JwtCookieUser {
  userId: string;
  username: string;
}

function readCookie(req: FastifyRequest, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) {
    return null;
  }
  const hit = raw
    .split(';')
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : null;
}

/**
 * Read and verify the httpOnly session cookie, re-check the user still exists,
 * and confirm the token's `tv` matches the user's current `token_version`.
 * Never throws: any failure is simply "no JWT session", so the next authenticator
 * (gateway key / admin token) can still run.
 */
export function createJwtAuth({
  jwtSecret,
  findUserById,
}: {
  jwtSecret: string;
  /**
   * `token_version` is optional here only so pre-existing test fakes stay
   * assignable; the real `userStore.findById` always selects it. Absence means
   * 0, the column's default.
   */
  findUserById: (
    userId: string,
  ) => Promise<{ id: string; username: string; token_version?: number } | null>;
}) {
  async function tryAuthenticate(req: FastifyRequest): Promise<JwtCookieUser | null> {
    const token = readCookie(req, 'jwt');
    if (!token) {
      return null;
    }
    const payload = verifyJwt(token, jwtSecret);
    if (!payload?.userId) {
      return null;
    }
    const user = await findUserById(payload.userId);
    if (!user) {
      return null;
    }
    // Session revocation: a token minted before the user's latest password
    // reset/change carries an older version and dies here. A token minted
    // before the column existed has no `tv` and compares as 0 — the column
    // default — so shipping this signs nobody out.
    if ((payload.tv ?? 0) !== (user.token_version ?? 0)) {
      return null;
    }
    return { userId: user.id, username: user.username };
  }

  return { tryAuthenticate };
}
