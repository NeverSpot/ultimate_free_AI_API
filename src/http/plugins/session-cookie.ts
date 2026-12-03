const NAME = 'jwt';
const MAX_AGE = 60 * 60 * 24 * 7; // 7 days

/**
 * Attributes shared by the session cookie. `Secure` is added only in production.
 *
 * A split deployment (frontend on one host, API on another subdomain of the same
 * registrable domain) needs a cross-subdomain cookie, so when `cookieDomain` is
 * set the cookie carries `Domain=` and relaxes to `SameSite=Lax`. `Lax` keeps
 * `HttpOnly` + `Secure` and still blocks cross-site POSTs; it only permits the
 * sibling subdomain to receive the cookie on top-level navigation. Without a
 * domain the cookie stays host-only and `SameSite=Strict`, as before.
 */
function attributes(nodeEnv: string, cookieDomain?: string, maxAge = MAX_AGE): string {
  const secure = nodeEnv === 'production' ? '; Secure' : '';
  const domain = cookieDomain === undefined ? '' : `; Domain=${cookieDomain}`;
  const sameSite = cookieDomain === undefined ? 'Strict' : 'Lax';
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
