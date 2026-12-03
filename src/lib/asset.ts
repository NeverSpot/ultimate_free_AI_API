import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Where a shipped asset can live.
 *
 * `tsc` keeps the layout, so a `.lua` file copied by `scripts/copy-assets.mjs`
 * sits next to its compiled module and `__dirname` finds it.
 *
 * A bundler flattens the tree into one file, so the asset is no longer beside
 * `__dirname`. Netlify Server, for example, runs the bundle from
 * `/opt/user/netlify/server/` while `includedFiles` keeps the project layout
 * somewhere above it, so every ancestor is probed for `<ancestor>/dist/<dir>`
 * and `<ancestor>/<dir>` before giving up. `UFA_ASSET_ROOT` is checked first
 * when a platform needs to point somewhere else entirely.
 */
export function ancestorAssetPaths(start: string, name: string, dir: string): string[] {
  const candidates: string[] = [];
  let current = start;
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(
      join(current, name),
      join(current, 'dist', dir, name),
      join(current, dir, name),
    );
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return candidates;
}

export function candidateAssetPaths(name: string, dir: string): string[] {
  const candidates: string[] = [];

  const root = process.env.UFA_ASSET_ROOT;
  if (root !== undefined && root.length > 0) {
    candidates.push(join(root, dir, name), join(root, name));
  }

  candidates.push(...ancestorAssetPaths(__dirname, name, dir));
  candidates.push(...ancestorAssetPaths(process.cwd(), name, dir));

  return [...new Set(candidates)];
}

/**
 * Read an asset that a compiled or bundled module needs at load time. The error
 * lists every path tried, because the failure is otherwise a bare ENOENT that
 * says nothing about which layouts were searched.
 */
export function readAsset(name: string, dir: string): string {
  for (const candidate of candidateAssetPaths(name, dir)) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8');
    }
  }
  const tried = candidateAssetPaths(name, dir).join('\n  ');
  throw new Error(`asset "${dir}/${name}" not found; tried:\n  ${tried}`);
}
