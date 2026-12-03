/**
 * Preload for `npm run test:int`.
 *
 * Loaded with `node --import ./test/integration/guard.ts --test ...`, so it runs once before
 * any suite file is even parsed: an unsafe target aborts the run instead of deleting rows
 * from the first suite that happens to touch the database.
 *
 * Invoking a suite directly (`node --test test/integration/ledger.test.ts`) bypasses this
 * preload, which is why `assertDisposableTargets` is also exported from `guard-core` for a
 * suite to call in its own `before` hook.
 */
import { assertDisposableTargets } from './guard-core';

try {
  assertDisposableTargets();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
