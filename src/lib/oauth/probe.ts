import type { OAuthProviderConfig, OAuthProviderName } from './providers';
import { TOKEN_URLS } from './providers';

/**
 * Ask a provider whether it has `redirectUri` registered for this client, without a browser.
 *
 * A dummy code always fails the exchange, and the *way* it fails is the answer:
 * `bad_verification_code` (GitHub) / `invalid_grant` (Google) mean GitHub or Google got past
 * the URI check and only rejected the code — the URI is registered. `redirect_uri_mismatch`
 * means it is not. Anything else is `unknown`, never `registered`: an operator check must not
 * report green on a provider answer it does not understand.
 */
export type CallbackProbe = { status: 'registered' | 'mismatch' | 'unknown'; reason: string };

/** The error each provider returns once the redirect URI has been accepted. */
const REGISTERED_ERROR: Readonly<Record<OAuthProviderName, string>> = {
  github: 'bad_verification_code',
  google: 'invalid_grant',
};

const PROBE_CODE = 'oauth-doctor-probe';
const PROBE_TIMEOUT_MS = 10_000;

export async function probeRegisteredCallback(
  provider: OAuthProviderConfig,
  input: { redirectUri: string; fetchImpl?: typeof fetch },
): Promise<CallbackProbe> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    client_id: provider.clientId,
    client_secret: provider.clientSecret,
    code: PROBE_CODE,
    grant_type: 'authorization_code',
    redirect_uri: input.redirectUri,
  });

  const response = await (async (): Promise<Response | null> => {
    try {
      return await fetchImpl(TOKEN_URLS[provider.name], {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          // GitHub rejects requests without a User-Agent.
          'user-agent': 'ultimate-free-ai-gateway',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
    } catch {
      return null;
    }
  })();
  if (response === null) {
    return { status: 'unknown', reason: `${provider.name}: network unreachable` };
  }

  // Google answers a bad code with HTTP 400 and a JSON body, so the body decides, not the status.
  let payload: Record<string, unknown> | null = null;
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    // A non-JSON body falls through to the `unknown` verdict below; it is not a crash.
  }
  const error = payload !== null && typeof payload.error === 'string' ? payload.error : '';
  const description =
    payload !== null && typeof payload.error_description === 'string'
      ? payload.error_description.replace(/\s+/g, ' ').trim().slice(0, 120)
      : '';
  const detail = description.length > 0 ? `${error} (${description})` : error;

  if (error === REGISTERED_ERROR[provider.name]) {
    return { status: 'registered', reason: `${provider.name}: ${error}` };
  }
  if (error === 'redirect_uri_mismatch') {
    return { status: 'mismatch', reason: `${provider.name}: ${error}` };
  }
  // Google names the offending parameter instead of giving a dedicated code.
  if (error === 'invalid_request' && /redirect.?uri/i.test(description)) {
    return { status: 'mismatch', reason: `${provider.name}: ${detail}` };
  }
  return {
    status: 'unknown',
    reason:
      detail.length > 0
        ? `${provider.name}: ${detail}`
        : `${provider.name}: unparsable body (HTTP ${String(response.status)})`,
  };
}
