// Check that the bundled module imports resolve through the same file lookup Serve uses.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { WebFiles } from '../src/web-files.ts';

const root = join(import.meta.dirname, '..');
const webDir = join(root, 'src', 'web');
const files = new WebFiles();

const missing: string[] = [];
const seen = new Set<string>();
const visit = (file: string, from: string) => {
  if (seen.has(file)) return;
  seen.add(file);
  const asset = files.file(file);
  if (!asset) { missing.push(`${file} (imported by ${from})`); return; }
  for (const m of asset.body.toString('utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]((?:\.\/|\/)[\w./-]+\.m?js)['"]/g)) {
    visit(m[1].startsWith('./') ? file.replace(/[^/]+$/, m[1].slice(2)) : m[1].slice(1), file);
  }
};
visit('index.html', 'the page');
for (const file of readdirSync(webDir).filter(f => /\.m?js$/.test(f))) visit('assets/' + file, 'the bundled directory');

assert.deepEqual(missing, [], `web scripts imported but not served by src/web.ts:\n${missing.join('\n')}`);
console.log(`web asset imports: ${seen.size} files checked, all served`);
