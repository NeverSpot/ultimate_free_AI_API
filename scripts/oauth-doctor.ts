import { DEFAULT_OAUTH_CALLBACK_BASE, loadConfig } from '../src/config/env';
import type { CallbackProbe } from '../src/lib/oauth/probe';
import { probeRegisteredCallback } from '../src/lib/oauth/probe';
import type { OAuthProviderConfig, OAuthProviderName } from '../src/lib/oauth/providers';
import { githubProvider, googleProvider, oauthCallbackUrl } from '../src/lib/oauth/providers';

/**
 * Operator check: does every provider console hold the exact redirect URI this API sends?
 *
 *   npm run oauth:doctor
 *   OAUTH_CALLBACK_BASE=https://app.example npm run oauth:doctor
 *
 * Exits non-zero on any mismatch or unrecognised answer, so it is safe as a deploy gate.
 * It never prints a secret: only the client id is echoed indirectly through the provider answer.
 */

/** Which console owns each provider's redirect URIs, for the hint a mismatch prints. */
const CONSOLE: Readonly<Record<OAuthProviderName, string>> = {
  github: "add this exact URI to the GitHub app's Redirect URIs",
  google: 'add this exact URI to the Google console Authorized redirect URIs',
};

const STATUS_LABEL: Readonly<Record<CallbackProbe['status'], string>> = {
  registered: 'REGISTERED',
  mismatch: 'MISMATCH',
  unknown: 'UNKNOWN',
};

interface Row {
  name: OAuthProviderName;
  uri: string;
  probe: CallbackProbe | null;
}

function configuredProviders(
  config: ReturnType<typeof loadConfig>,
): Array<{ name: OAuthProviderName; provider: OAuthProviderConfig | null }> {
  const github =
    config.githubClientId !== undefined &&
    config.githubClientSecret !== undefined &&
    config.githubClientId.length > 0
      ? githubProvider({ clientId: config.githubClientId, clientSecret: config.githubClientSecret })
      : null;
  const google =
    config.googleClientId !== undefined &&
    config.googleClientSecret !== undefined &&
    config.googleClientId.length > 0
      ? googleProvider({ clientId: config.googleClientId, clientSecret: config.googleClientSecret })
      : null;
  return [
    { name: 'github', provider: github },
    { name: 'google', provider: google },
  ];
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const base = config.oauthCallbackBase ?? DEFAULT_OAUTH_CALLBACK_BASE;
  const rows: Row[] = [];
  const skipped: OAuthProviderName[] = [];

  for (const { name, provider } of configuredProviders(config)) {
    if (provider === null) {
      skipped.push(name);
      continue;
    }
    const uri = oauthCallbackUrl(base, name);
    let probe: CallbackProbe;
    try {
      probe = await probeRegisteredCallback(provider, { redirectUri: uri });
    } catch (error) {
      probe = {
        status: 'unknown',
        reason: error instanceof Error ? `network: ${error.message}` : 'network: unreachable',
      };
    }
    rows.push({ name, uri, probe });
  }

  console.log(`oauth:doctor — redirect URIs this API sends for ${base}`);
  let failed = false;
  for (const row of rows) {
    const probe = row.probe ?? { status: 'unknown' as const, reason: 'not probed' };
    const ok = probe.status === 'registered';
    if (!ok) failed = true;
    console.log(`  ${row.name.padEnd(8)} ${row.uri.padEnd(64)} ${STATUS_LABEL[probe.status]}`);
    if (!ok) {
      console.log(`           ${CONSOLE[row.name]} (${probe.reason})`);
    }
  }
  for (const name of skipped) {
    console.log(`  ${name.padEnd(8)} SKIPPED (no credentials)`);
  }
  if (rows.length === 0) {
    console.log('  no provider credentials configured — nothing to check');
  }

  process.exitCode = failed ? 1 : 0;
}

void main();
