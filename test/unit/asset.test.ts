import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ancestorAssetPaths, candidateAssetPaths, readAsset } from '../../src/lib/asset';

test('candidate paths start beside __dirname, which is the tsc layout', () => {
  const candidates = candidateAssetPaths('ledger.lua', 'limits');
  const first = candidates[0] ?? '';
  assert.ok(first.endsWith(join('limits', 'ledger.lua')) || first.endsWith('ledger.lua'));
  assert.ok(candidates.some((p) => p.includes(join('dist', 'limits', 'ledger.lua'))));
});

test('UFA_ASSET_ROOT wins when the asset is not beside the module', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ufa-asset-'));
  const previous = process.env.UFA_ASSET_ROOT;
  try {
    mkdirSync(join(dir, 'limits'), { recursive: true });
    writeFileSync(join(dir, 'limits', 'ledger.lua'), 'return 1', 'utf8');
    process.env.UFA_ASSET_ROOT = dir;
    assert.equal(readAsset('ledger.lua', 'limits'), 'return 1');
  } finally {
    if (previous === undefined) delete process.env.UFA_ASSET_ROOT;
    else process.env.UFA_ASSET_ROOT = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing asset lists every path it tried', () => {
  assert.throws(
    () => readAsset('definitely-not-here.lua', 'limits'),
    /asset "limits\/definitely-not-here\.lua" not found; tried:/,
  );
});

test('ancestor search climbs out of a bundled server directory', () => {
  const paths = ancestorAssetPaths('/opt/user/netlify/server', 'ledger.lua', 'limits');
  assert.ok(paths.includes(join('/opt/user', 'dist', 'limits', 'ledger.lua')));
  assert.ok(paths.includes(join('/opt/user', 'limits', 'ledger.lua')));
  assert.ok(paths.includes(join('/opt/user/netlify/server', 'ledger.lua')));
});
