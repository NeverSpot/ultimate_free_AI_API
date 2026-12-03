import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// Removes the generated Server entry so other Netlify projects in this repo
// never inherit it. Run after the API project finishes deploying.
const entry = join('netlify', 'server', 'index.ts');
if (existsSync(entry)) {
  rmSync(entry);
  console.log(`netlify-clean: removed ${entry}`);
}
