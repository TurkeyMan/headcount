// Write the SQL schema held in src/db.ts to sql/, where the D store imports it.
// With --check, fail instead when the files on disk differ.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const { FINALISATION_METADATA_SCHEMA } = await import(pathToFileURL(join(root, 'src/finalisation-metadata-schema.ts')));
const source = readFileSync(join(root, 'src/db.ts'), 'utf8');
const literal = name => {
  const match = source.match(new RegExp('const ' + name + ' = `([\\s\\S]*?)`;'));
  if (!match) throw new Error(`src/db.ts has no ${name} template`);
  return match[1];
};
// A template may interpolate other templates of src/db.ts, each of which is filled in the same way.
const filled = name => {
  if (name === 'FINALISATION_METADATA_SCHEMA') return FINALISATION_METADATA_SCHEMA;
  const text = literal(name), parts = [...new Set([...text.matchAll(/\$\{(\w+)\}/g)].map(match => match[1]))];
  return new Function(...parts, 'return `' + text + '`')(...parts.map(filled));
};
// The whole schema, and the tables the store rebuilds by themselves when an older database has them in an earlier form.
const files = { 'schema.sql': 'SCHEMA', 'subscriptions.sql': 'SUBSCRIPTIONS_SCHEMA', 'forge_write_ops.sql': 'FORGE_WRITE_SCHEMA',
  'forge_artifact_ops.sql': 'FORGE_ARTIFACT_SCHEMA', 'messages.sql': 'MESSAGES_SCHEMA' };

let stale = 0;
for (const [file, sql] of Object.entries(files).map(([file, name]) => [file, filled(name)])) {
  const path = join(root, 'sql', file), text = sql.trim().replace(/\r\n/g, '\n') + '\n';
  if (!check) writeFileSync(path, text);
  else if (readFileSync(path, 'utf8').replace(/\r\n/g, '\n') !== text) { console.error(`sql/${file} is out of date; run node tools/extract-schema.mjs`); stale++; }
}
process.exit(stale ? 1 : 0);
