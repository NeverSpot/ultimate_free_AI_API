import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Netlify attaches a Server to every project that has netlify/server/index.ts.
// The file only belongs to the API project, so it is generated here right
// before that project deploys and stays out of the repository.
const from = join('deploy', 'netlify', 'server-entry.ts');
const to = join('netlify', 'server', 'index.ts');
mkdirSync(dirname(to), { recursive: true });
cpSync(from, to);
console.log(`netlify-entry: ${from} -> ${to}`);
