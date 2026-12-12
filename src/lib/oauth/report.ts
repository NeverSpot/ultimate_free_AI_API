import type { CallbackProbe } from './probe';
import type { OAuthProviderName } from './providers';

/** One provider's line in the doctor's output. */
export interface DoctorRow {
  name: OAuthProviderName;
  uri: string;
  probe: CallbackProbe;
}

export interface DoctorReport {
  lines: string[];
  exitCode: 0 | 1;
}

const STATUS_LABEL: Readonly<Record<CallbackProbe['status'], string>> = {
  registered: 'REGISTERED',
  mismatch: 'MISMATCH',
  unknown: 'UNKNOWN',
};

/** Which console owns each provider's redirect URIs. */
const CONSOLE: Readonly<Record<OAuthProviderName, string>> = {
  github: "the GitHub app's Redirect URIs",
  google: 'the Google console Authorized redirect URIs',
};

/** Wide enough for the longest URI we actually run (`ultimate-free-ai-web.vercel.app`, 69 chars). */
const URI_COLUMN = 72;

/**
 * Turn probe results into the lines an operator reads and an exit code a deploy can gate on.
 *
 * Only `registered` is a pass: a mismatch and an unrecognised answer both fail, because a gate
 * that reports green on an answer it did not understand is worse than no gate. The hint differs
 * by verdict — `mismatch` means the console *is* missing the URI, while `unknown` means the
 * provider never gave a verdict, so pointing an operator at a console there would be a lie.
 */
export function buildReport(input: {
  base: string;
  rows: DoctorRow[];
  skipped: OAuthProviderName[];
}): DoctorReport {
  const lines = [`oauth:doctor — redirect URIs this API sends for ${input.base}`];
  let exitCode: 0 | 1 = 0;

  for (const row of input.rows) {
    if (row.probe.status !== 'registered') {
      exitCode = 1;
    }
    lines.push(
      `  ${row.name.padEnd(8)} ${row.uri.padEnd(URI_COLUMN)} ${STATUS_LABEL[row.probe.status]}`,
    );
    if (row.probe.status === 'mismatch') {
      lines.push(`           add this exact URI to ${CONSOLE[row.name]} (${row.probe.reason})`);
    } else if (row.probe.status === 'unknown') {
      lines.push(
        `           no verdict from ${row.name} — this is not proof the console is wrong (${row.probe.reason}); re-run before editing anything`,
      );
    }
  }
  for (const name of input.skipped) {
    lines.push(`  ${name.padEnd(8)} SKIPPED (no credentials)`);
  }
  if (input.rows.length === 0 && input.skipped.length === 0) {
    lines.push('  no OAuth providers configured — nothing to check');
  }

  return { lines, exitCode };
}
