const NAME = 'jwt';
const MAX_AGE = 60 * 60 * 24 * 7; // 7 days

/**
 * Attributes shared by the session cookie. `Secure` is added only in production.
 *
 * Three deployment shapes, and the SameSite value follows from them:
 * - same origin (Docker/nginx proxying `/v1`): host-only, `SameSite=Strict`.
 * - sibling subdomains (`app.example.com` + `api.example.com`): `cookieDomain`
 *   set, so the cookie carries `Domain=` and relaxes to `SameSite=Lax`.
 * - two hosts with no shared registrable domain (e.g. two `*.netlify.app`
 *   sites): production without a domain falls back to `SameSite=None`, because
 *   the frontend's fetch is cross-site and a Strict/Lax cookie is never attached
 *   to it. `None` is only valid alongside `Secure`, which production sets.
 */
function attributes(nodeEnv: string, cookieDomain?: string, maxAge = MAX_AGE): string {
  const secure = nodeEnv === 'production' ? '; Secure' : '';
  const domain = cookieDomain === undefined ? '' : `; Domain=${cookieDomain}`;
  const sameSite =
    cookieDomain !== undefined ? 'Lax' : nodeEnv === 'production' ? 'None' : 'Strict';
  return `Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${secure}${domain}`;
}

/**
 * The single source of truth for the session cookie's name and attributes.
 * `Secure` is added only in production; `nodeEnv` is injected, never read from
 * `process.env` here.
 */
export const sessionCookie = {
  name: NAME,
  serialize: (token: string, nodeEnv: string, cookieDomain?: string): string =>
    `${NAME}=${token}; ${attributes(nodeEnv, cookieDomain)}`,
  clear: (nodeEnv: string, cookieDomain?: string): string =>
    `${NAME}=; ${attributes(nodeEnv, cookieDomain, 0)}`,
};
