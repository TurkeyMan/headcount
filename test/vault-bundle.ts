// T-244: command-result vault bundles are company-bound and never delete a destination they did not create.
import { disposableHome } from './fixtures/disposable-home.ts'; // first: refuses non-temporary company homes (T-229)
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// The process imports with one home (stands in for the live default home); the Harness under test is bound to another.
const processHome = disposableHome('vault-process-home-');
const scratch = disposableHome('vault-company-');
process.env.HARNESS_HOME = processHome;
const { CompanyContext } = await import('../src/company.ts');
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { commandFile, commandOutput } = await import('../src/command-results.ts');

const opened: { db: { raw: { close(): void } } }[] = [];
function company(name: string) {
  const home = join(scratch, name); mkdirSync(home);
  const h = new Harness(new DB(new CompanyContext(home, name))); opened.push(h);
  h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
  h.hire({ handle: 'owner', kind: 'human', position: 'principal' });
  h.hire({ handle: 'worker', kind: 'agent' });
  const owner = h.staff('owner').id, worker = h.staff('worker').id;
  const ticket = h.createTicket({ by: owner, title: 'Vault bundle check', assignee: 'worker' });
  const session = h.db.insert("INSERT INTO sessions (staff_id,status,home_dir,ticket_id,created_at,updated_at) VALUES (?,'idle',?,?,?,?)", worker, home, ticket, new Date().toISOString(), new Date().toISOString());
  const record = (output: string) => callTool({ h, staffId: worker, sessionId: session, home }, 'record_command',
    { ticket, command: 'synthetic check', cwd: home, exit_code: 0, started_at: '2026-12-14T00:00:00Z', ended_at: '2026-12-14T00:00:01Z', output });
  const count = (table: string) => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`)!.n;
  return { h, home, record, count };
}
const tempBundles = (vault: string) => existsSync(vault) ? readdirSync(vault).filter(f => f.startsWith('.bundle-')) : [];

try {
  // 1. Writes and reads use h.context.vaultDir, not the import-time HARNESS_HOME.
  const a = company('alpha');
  assert.equal(a.h.context.vaultDir, join(a.home, 'vault'));
  const row = JSON.parse(a.record('alpha evidence'));
  const expected = join(a.home, 'vault', String(row.vault_id), 'command-result', 'output.txt');
  assert.equal(readFileSync(expected, 'utf8'), 'alpha evidence');
  assert.equal(commandFile(a.h, row.id).file, expected);
  assert.equal(commandOutput(a.h, row.id), 'alpha evidence');
  assert.ok(!existsSync(join(processHome, 'vault')), 'nothing may be written under the process-wide home');
  // A second company with colliding vault ids stays separate.
  const b = company('beta');
  const rowB = JSON.parse(b.record('beta evidence'));
  assert.equal(rowB.vault_id, row.vault_id);
  assert.equal(commandOutput(b.h, rowB.id), 'beta evidence');
  assert.equal(commandOutput(a.h, row.id), 'alpha evidence');
  assert.ok(!existsSync(join(processHome, 'vault')));
  console.log('PASS company-bound vault writes/reads');

  // 2. A pre-existing destination is never deleted when the bundle cannot be placed.
  const c = company('gamma');
  const next = c.h.db.get<{ n: number }>('SELECT COALESCE(MAX(id),0)+1 n FROM vault')!.n;
  const existing = join(c.home, 'vault', String(next), 'command-result');
  mkdirSync(existing, { recursive: true }); writeFileSync(join(existing, 'output.txt'), 'pre-existing evidence');
  const vaultRows = c.count('vault'), resultRows = c.count('command_results');
  let error: unknown;
  try { c.record('new evidence'); } catch (e) { error = e; }
  assert.ok(error, 'recording onto an occupied destination must fail');
  assert.ok(existsSync(join(existing, 'output.txt')), 'pre-existing destination must not be deleted');
  assert.equal(readFileSync(join(existing, 'output.txt'), 'utf8'), 'pre-existing evidence');
  assert.match(String(error), /already exists and was left untouched/);
  assert.deepEqual(readdirSync(existing), ['output.txt']);
  assert.equal(c.count('vault'), vaultRows); assert.equal(c.count('command_results'), resultRows);
  assert.deepEqual(tempBundles(join(c.home, 'vault')), []);
  // Same for an empty pre-existing directory (POSIX rename would otherwise silently replace it).
  rmSync(join(existing, 'output.txt'));
  assert.throws(() => c.record('new evidence'), /already exists/);
  assert.ok(existsSync(existing));
  assert.deepEqual(tempBundles(join(c.home, 'vault')), []);
  console.log('PASS pre-existing destination preserved');

  // 3. A failure after this call placed its own bundle still removes only what it created.
  const d = company('delta');
  const nextD = d.h.db.get<{ n: number }>('SELECT COALESCE(MAX(id),0)+1 n FROM vault')!.n;
  d.h.db.raw.exec("CREATE TRIGGER fail_results BEFORE INSERT ON command_results BEGIN SELECT RAISE(ABORT, 'synthetic dependent-row failure'); END");
  assert.throws(() => d.record('rolled back'), /synthetic dependent-row failure/);
  assert.ok(!existsSync(join(d.home, 'vault', String(nextD))), 'own bundle and own id directory removed');
  assert.equal(d.count('vault'), 0);
  assert.deepEqual(tempBundles(join(d.home, 'vault')), []);
  console.log('PASS own bundle cleaned on dependent failure');

  // 4. Guard: runtime modules must take paths from their bound context, not the import-time DATA_DIR.
  const srcDir = new URL('../src/', import.meta.url);
  const users = readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.ts') && f !== 'db.ts' && /\bDATA_DIR\b/.test(readFileSync(new URL(f.replaceAll('\\', '/'), srcDir), 'utf8')));
  assert.deepEqual(users, [], 'use h.context paths instead of DATA_DIR');
  console.log('PASS no runtime DATA_DIR consumers');
} finally {
  for (const h of opened) { try { h.db.raw.close(); } catch { /* already closed */ } }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  rmSync(processHome, { recursive: true, force: true, maxRetries: 3 });
}
