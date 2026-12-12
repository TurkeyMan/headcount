// Opens the source read-only, then runs all migrations ONLY on a consistent SQLite backup.
import assert from 'node:assert/strict';
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const sourcePath = process.argv[2];
if (!sourcePath) throw new Error('Usage: node test/migrate-live-copy.ts <source.db>');
const destination = join(mkdtempSync(join(tmpdir(), 'harness-migration-copy-')), 'copy.db');
assert.notEqual(resolve(sourcePath), resolve(destination));
const source = new DatabaseSync(sourcePath, { readOnly: true });
await backup(source, destination);
source.close();
process.env.HARNESS_HOME = join(destination, '..');
const { DB } = await import('../src/db.ts');
const before = new DatabaseSync(destination);
// Copy the old shape to exercise the additive migration even if the live source has advanced.
for (const [table, column] of [['sessions', 'active_prompt'], ['notices', 'claimed_session']]) {
  if ((before.prepare(`PRAGMA table_info(${table})`).all() as any[]).some(c => c.name === column)) before.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}
const rows = (db: DatabaseSync, table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map(row => {
  const { active_prompt, claimed_session, ...rest } = row; return rest;
});
const tables = ['sessions', 'notices', 'requests'];
const saved = tables.map(table => rows(before, table));
before.close();
for (let run = 0; run < 2; run++) {
  const db = new DB(destination);
  tables.forEach((table, i) => assert.deepEqual(rows(db.raw, table), saved[i], `${table} preserved on migration ${run + 1}`));
  assert.ok(db.all<any>('PRAGMA table_info(sessions)').some(c => c.name === 'active_prompt' && !c.notnull));
  assert.ok(db.all<any>('PRAGMA table_info(notices)').some(c => c.name === 'claimed_session' && !c.notnull));
  assert.equal(db.get<any>('PRAGMA integrity_check').integrity_check, 'ok');
  db.raw.close();
}
console.log(JSON.stringify({ copy: destination, migrations: 2, preserved: Object.fromEntries(tables.map((t, i) => [t, saved[i].length])), integrity: 'ok' }));
