import { loadOAuthConfig } from '../src/config/env';
import type { CallbackProbe } from '../src/lib/oauth/probe';
import { probeRegisteredCallback } from '../src/lib/oauth/probe';
import type { OAuthProviderConfig, OAuthProviderName } from '../src/lib/oauth/providers';
import { githubProvider, googleProvider, oauthCallbackUrl } from '../src/lib/oauth/providers';
import type { DoctorRow } from '../src/lib/oauth/report';
import { buildReport } from '../src/lib/oauth/report';

/**
 * Operator check: does every provider console hold the exact redirect URI this API sends?
 *
 *   npm run oauth:doctor                                              # reads .env
 *   node --env-file=.env.prod --import tsx scripts/oauth-doctor.ts    # reads the deploy's env
 *
 * It reads only the OAuth variables — not the full config — so it runs on a host that holds the
 * OAuth secrets but not ADMIN_TOKEN/MASTER_ENCRYPTION_KEY. It never prints a secret.
 * Exits non-zero on any mismatch or unrecognised answer, so it is safe as a deploy gate.
 */

const PROVIDERS: ReadonlyArray<{
  name: OAuthProviderName;
  build: (creds: { clientId: string; clientSecret: string }) => OAuthProviderConfig;
}> = [
  { name: 'github', build: githubProvider },
  { name: 'google', build: googleProvider },
];

async function main(): Promise<void> {
  const config = loadOAuthConfig(process.env);
  const rows: DoctorRow[] = [];
  const skipped: OAuthProviderName[] = [];

  for (const { name, build } of PROVIDERS) {
    const creds = name === 'github' ? config.github : config.google;
    if (creds === null) {
      skipped.push(name);
      continue;
    }
    const uri = oauthCallbackUrl(config.callbackBase, name);
    let probe: CallbackProbe;
    try {
      probe = await probeRegisteredCallback(build(creds), { redirectUri: uri });
    } catch (error) {
      // The probe handles its own network failures; this is the last line of defence.
      probe = {
        status: 'unknown',
        reason: error instanceof Error ? `${name}: ${error.message}` : `${name}: probe failed`,
      };
    }
    rows.push({ name, uri, probe });
  }

  const report = buildReport({ base: config.callbackBase, rows, skipped });
  for (const line of report.lines) {
    console.log(line);
  }
  process.exitCode = report.exitCode;
}

void main();
