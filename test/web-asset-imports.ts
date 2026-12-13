// Every script the web page imports must be on the server's asset allowlist in src/web.ts.
// A missing entry 404s, the browser drops the whole module graph, and the page renders blank.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const webDir = join(root, 'src', 'web');
const served = new Set([...readFileSync(join(root, 'src', 'web.ts'), 'utf8')
  .matchAll(/'\/assets\/([\w.-]+)'\s*:/g)].map(m => m[1]));

const missing: string[] = [];
const seen = new Set<string>();
const visit = (file: string, from: string) => {
  if (seen.has(file)) return;
  seen.add(file);
  if (file !== 'index.html' && !served.has(file)) { missing.push(`${file} (imported by ${from})`); return; }
  const text = readFileSync(join(webDir, file), 'utf8');
  for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](?:\.\/|\/assets\/)([\w.-]+\.js)['"]/g)) visit(m[1], file);
};
visit('index.html', 'the page');
for (const file of readdirSync(webDir).filter(f => f.endsWith('.js') && served.has(f))) visit(file, 'the allowlist');

assert.deepEqual(missing, [], `web scripts imported but not served by src/web.ts:\n${missing.join('\n')}`);
console.log(`web asset imports: ${seen.size} files checked, all served`);
