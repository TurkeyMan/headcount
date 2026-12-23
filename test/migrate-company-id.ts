import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Harness as Company } from '../src/harness.ts';

const root = disposableHome('migrate-company-id-');
process.env.HARNESS_HOME = join(root, 'unused');
const { CompanyContext } = await import('../src/company.ts');
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { checkCompany, registerCompany } = await import('../src/company-registration.ts');
const { ServeCompanies } = await import('../src/serve-companies.ts');
const { openWebCompanies } = await import('../src/web-companies.ts');
const { ServeAuth } = await import('../src/serve-auth.ts');
const { seedFixtureLogin } = await import('./fixtures/auth-client.ts');
const { resolveServeHome } = await import('../src/serve-home.ts');
const { claimServeStart, serveStartGate } = await import('../src/serve-state.ts');

const serve = join(root, 'serve'), legacyHome = join(root, 'legacy'), betaHome = join(root, 'beta'), gammaHome = join(root, 'gamma');
const registryPath = join(serve, 'companies.json'), authPath = join(serve, 'auth.db'), credentials = join(serve, 'github-credentials');
const operator = join(root, 'operator'), launcher = join(operator, 'launch.ps1');
mkdirSync(credentials, { recursive: true });
mkdirSync(operator);

function company(home: string, id?: string) {
  const h = new Harness(new DB(new CompanyContext(home, id)));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', reports_to: 'manager' });
  h.hire({ kind: 'human', handle: 'boss', position: 'manager' });
  h.hire({ kind: 'agent', handle: 'alex', position: 'worker', account: 'codex', model: 'gpt-5' });
  registerCompany(h.db, { name: id ?? 'Headcount', owner: 'boss' });
  h.setStartupGuidance(h.staff('boss').id, { company: { name: id ?? 'Headcount', text: 'Test company' } });
  h.position('worker');
  return h;
}
const tool = (h: Company, name: string, args: object) => callTool({ h, staffId: h.staff('alex').id }, name, args);
const read = (h: Company, conversation: number) => JSON.parse(tool(h, 'conv_read', { conversation, limit: 30 }));

/** Schedule the companies as Serve does, run the body, then release every handle. */
function scheduled(legacyId: string, body: (legacy: Company, beta: Company, gamma?: Company) => void, withGamma = false) {
  const legacy = new Harness(new DB(new CompanyContext(legacyHome, legacyId)));
  const others = [[betaHome, 'beta'], ...withGamma ? [[gammaHome, 'gamma']] : []].map(([home, id]) => new Harness(new DB(new CompanyContext(home, id))));
  const companies = openWebCompanies(legacy, 'boss', { version: 2, revision: 'test',
    companies: [legacy, ...others].map(h => ({ id: h.context.id, home: h.context.home, operator: 'boss' })) });
  const group = new ServeCompanies({ maxConcurrent: 0, stopping: () => false });
  group.primary(legacy, shared => new Host(legacy, { ...shared, accountProbes: false, maxConcurrent: 0 }));
  for (const entry of companies.list.slice(1)) group.company(entry, (h, shared) => new Host(h, { ...shared, accountProbes: false, maxConcurrent: 0 }));
  try { body(legacy, group.harnessOf('beta')!, group.harnessOf('gamma')); }
  finally { companies.close(); group.close(); legacy.db.raw.close(); for (const h of others) h.db.raw.close(); }
}

// Databases compare by content, since opening one in WAL mode creates sidecar files.
function rows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
      .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
  } finally { db.close(); }
}
const inventory = () => [serve, legacyHome, betaHome, launcher].map(function walk(path: string): unknown {
  if (statSync(path).isDirectory()) return readdirSync(path).filter(name => name !== 'backups' && !/\.db-(wal|shm)$/.test(name)).sort().map(name => [name, walk(join(path, name))]);
  return createHash('sha256').update(path.endsWith('.db') ? JSON.stringify(rows(path)) : readFileSync(path)).digest('hex');
});
// Faults are injected into the tool's write reservations: exit after the nth COMMIT, or fail every COMMIT from the nth.
const faults = join(root, 'faults.mjs');
writeFileSync(faults, `import { DatabaseSync } from 'node:sqlite';
  const exec = DatabaseSync.prototype.exec, reserved = new WeakSet();
  let commits = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (/BEGIN IMMEDIATE/i.test(sql)) reserved.add(this);
    const commit = reserved.has(this) && /^\\s*COMMIT\\b/i.test(sql);
    if (commit && ++commits >= Number(process.env.FAIL_COMMIT_FROM || Infinity)) throw new Error('injected commit failure');
    const result = exec.call(this, sql);
    if (commit && commits === Number(process.env.EXIT_AFTER_COMMIT)) process.exit(70);
    return result;
  };
  // Or exit once a file is renamed into place at EXIT_AFTER_RENAME.
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const renameSync = fs.renameSync;
  fs.renameSync = function (from, to) {
    renameSync(from, to);
    if (String(to).toLowerCase() === String(process.env.EXIT_AFTER_RENAME).toLowerCase()) process.exit(71);
  };
  syncBuiltinESMExports();`);
function migrate(args: string[], fault: Record<string, string> = {}) {
  const env = { ...process.env, ...fault, ...(Object.keys(fault).length ? { NODE_OPTIONS: '--import=' + pathToFileURL(faults).href } : {}) };
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'tools', 'migrate-company-id.ts'), ...args],
    { encoding: 'utf8', timeout: 60_000, windowsHide: true, env });
  if (result.error) throw result.error;
  return result;
}
const rename = (extra: string[] = [], fault: Record<string, string> = {}) =>
  migrate(['--serve-home', serve, '--from', legacyId, '--to', 'headcount', '--launcher', launcher, ...extra], fault);
const journalPath = join(serve, 'company-id-migration.json');
const journal = () => JSON.parse(readFileSync(journalPath, 'utf8'));
const mode = (path: string) => statSync(path).mode & 0o777;
// Set up a hazard, run the migration, remove the hazard, and prove nothing changed.
function refused(pattern: RegExp, setup: () => void, teardown: () => void) {
  const before = inventory();
  setup();
  let result;
  try { result = rename(); } finally { teardown(); }
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, pattern);
  assert.deepEqual(inventory(), before);
}
const get = (path: string, sql: string, ...params: string[]) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).get(...params) as Record<string, unknown>; } finally { db.close(); }
};

// A legacy company whose ID was derived from its home path, peered with a company that has a stable ID.
const seeded = company(legacyHome), legacyId = seeded.context.id;
assert.match(legacyId, /^home-[a-f0-9]{24}$/);
seeded.db.raw.close();
company(betaHome, 'beta').db.raw.close();
scheduled(legacyId, (legacy, beta) => {
  for (const h of [legacy, beta]) callTool({ h, staffId: h.staff('boss').id }, 'position_define', { slug: 'worker', cross_company_send: true });
  assert.equal(tool(beta, 'conv_open', { members: [`@${legacyId}:alex`], message: `Is ${legacyId} your company?` }), 'Opened C-1');
  assert.equal(tool(legacy, 'conv_post', { conversation: 1, message: 'Yes' }), 'Posted');
  assert.deepEqual(read(beta, 1).messages.map((m: any) => m.author), ['@alex', `@${legacyId}:alex`]);
});
writeFileSync(registryPath, JSON.stringify({ version: 2, revision: 'before', companies: [
  { id: legacyId, home: legacyHome, operator: 'boss' }, { id: 'beta', home: betaHome, operator: 'boss' }] }));
await seedFixtureLogin(authPath, [{ company_id: legacyId, staff_id: 1 }, { company_id: 'beta', staff_id: 1 }]);
const auth = new ServeAuth(authPath);
try { auth.createPat(1, { label: 'both', scope: 'read', company_ids: ['beta', legacyId] }); } finally { auth.close(); }
const legacyToken = join(credentials, '00000000-0000-4000-8000-000000000001.json'), betaToken = join(credentials, '00000000-0000-4000-8000-000000000002.json');
writeFileSync(legacyToken, JSON.stringify({ company: legacyId, token: 'ghp_legacy' }));
writeFileSync(betaToken, JSON.stringify({ company: 'beta', token: 'ghp_beta' }));
writeFileSync(launcher, `$env:HARNESS_HOME = '${legacyHome}'; $env:HARNESS_COMPANY = '${legacyId}'\n`);
chmodSync(launcher, 0o755);
const launcherMode = mode(launcher);

try {
  const collision = migrate(['--serve-home', serve, '--from', legacyId, '--to', 'Beta']);
  assert.match(collision.stderr, /already a registered company ID/);
  const marker = join(legacyHome, 'host.alive');
  refused(/still active/, () => writeFileSync(marker, JSON.stringify({ pid: process.pid })), () => rmSync(marker));
  const writer = new DatabaseSync(join(betaHome, 'harness.db'));
  refused(/Cannot lock .*harness\.db/, () => writer.exec('BEGIN IMMEDIATE'), () => writer.exec('ROLLBACK'));
  // Only the row's presence matters; it needs no live session.
  writer.exec('PRAGMA foreign_keys=OFF');
  writer.exec(`INSERT INTO peer_chat_requests (id,session_id,intent,expires_at,proof) VALUES ('r',1,'{}','2099-01-01','p')`);
  const pending = inventory();
  const inFlight = rename();
  assert.match(inFlight.stderr, /in flight/);
  assert.deepEqual(inventory(), pending);
  writer.exec('DELETE FROM peer_chat_requests');
  writer.close();
  console.log('PASS refuses a taken ID, a live Serve, a held database and in-flight peer requests without changes');

  const first = claimServeStart(serve), second = claimServeStart(serve);
  first.close();
  try { assert.match(rename().stderr, /Stop Serve and standalone web/); }
  finally { second.close(); }
  // Whoever holds the gate excludes Serve starts, renames and rollbacks alike.
  const holder = new DatabaseSync(serveStartGate(serve));
  holder.exec('BEGIN EXCLUSIVE');
  try {
    assert.throws(() => claimServeStart(serve), /company ID migration is running/);
    assert.match(rename().stderr, /Stop Serve and standalone web/);
  } finally { holder.exec('ROLLBACK'); holder.close(); }
  console.log('PASS Serve starts and migrations exclude each other through the start gate');

  const before = inventory(), dry = rename(['--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(inventory(), before);
  assert.match(dry.stdout, /Would rewrite/);
  assert.match(dry.stdout, /user_company_grants\.company_id 1/);
  assert.match(dry.stdout, /peer_chats\.peer_company 1/);
  assert.match(dry.stdout, /messages\.remote_author 1/);
  assert.match(dry.stdout, /Historical mentions left as written:[\s\S]*messages\.body: 1/);
  assert.doesNotMatch(dry.stdout, /ghp_/);
  console.log('PASS dry run lists operational and historical references and changes nothing');

  // Publication fails after the databases commit: a read-only launcher (file on Windows, folder elsewhere).
  const committed = inventory();
  chmodSync(launcher, 0o444);
  chmodSync(operator, 0o555);
  let failed;
  try { failed = rename(); } finally { chmodSync(operator, 0o755); chmodSync(launcher, launcherMode); }
  assert.notEqual(failed.status, 0, failed.stdout);
  assert.match(failed.stderr, /and was rolled back/);
  assert.match(failed.stdout, /Rewriting/);
  assert.deepEqual(inventory(), committed);
  console.log('PASS a failed publication renames every store back');

  // The first database commits, the second fails, and so does the automatic rollback.
  const recovery = rename([], { FAIL_COMMIT_FROM: '2' });
  assert.notEqual(recovery.status, 0);
  assert.match(recovery.stderr, /rollback did not finish/);
  assert.equal(journal().state, 'rolling-back');
  assert.throws(() => resolveServeHome(serve), /company ID migration .* is unfinished/);
  assert.match(rename().stderr, /unfinished rollback .* needs completing first/);
  const finished = migrate(['--rollback', journal().backup]);
  assert.equal(finished.status, 0, finished.stderr);
  assert.deepEqual(inventory(), committed);
  console.log('PASS a failed recovery keeps Serve blocked until an explicit rollback completes it');

  // The process dies after the first database commits, leaving the stores split.
  const interrupted = rename([], { EXIT_AFTER_COMMIT: '1' });
  assert.equal(interrupted.status, 70, interrupted.stderr);
  assert.equal(journal().state, 'applying');
  assert.equal(get(join(legacyHome, 'harness.db'), 'SELECT id FROM company').id, 'headcount');
  assert.equal(get(join(betaHome, 'harness.db'), 'SELECT peer_company FROM peer_chats').peer_company, legacyId);
  assert.throws(() => resolveServeHome(serve), /unfinished/);
  assert.throws(() => claimServeStart(serve), /unfinished/);
  assert.match(migrate(['--serve-home', serve, '--from', legacyId, '--to', 'other']).stderr, /needs completing first/);
  const holder2 = new DatabaseSync(serveStartGate(serve));
  holder2.exec('BEGIN EXCLUSIVE');
  try { assert.match(migrate(['--rollback', journal().backup]).stderr, /Stop Serve and standalone web/); }
  finally { holder2.exec('ROLLBACK'); holder2.close(); }
  // The dead process released the gate with it, so the next run takes over.
  const applied = rename();
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /Resuming the rewrite/);
  assert.equal(existsSync(journalPath), false);
  assert.equal(resolveServeHome(serve).home, serve);
  console.log('PASS an interrupted rename blocks Serve and other operations, then resumes to completion');
  const backupDir = /Backup: (.+)/.exec(applied.stdout)![1].trim();
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  assert.deepEqual(registry.companies.map((c: any) => c.id), ['headcount', 'beta']);
  assert.equal(checkCompany(new CompanyContext(legacyHome, 'headcount'))!.id, 'headcount');
  const grants = new ServeAuth(authPath);
  try {
    assert.deepEqual(grants.grants().map(g => g.company_id).sort(), ['beta', 'headcount']);
    assert.deepEqual(grants.pats(1).map(p => p.company_ids), [['beta', 'headcount']]);
  } finally { grants.close(); }
  assert.deepEqual(JSON.parse(readFileSync(legacyToken, 'utf8')), { company: 'headcount', token: 'ghp_legacy' });
  assert.deepEqual(JSON.parse(readFileSync(betaToken, 'utf8')), { company: 'beta', token: 'ghp_beta' });
  assert.equal(readFileSync(launcher, 'utf8').includes(legacyId), false);
  assert.equal(mode(launcher), launcherMode);
  const betaDb = join(betaHome, 'harness.db');
  assert.equal(get(betaDb, 'SELECT peer_company FROM peer_chats').peer_company, 'headcount');
  assert.equal(get(betaDb, 'SELECT COUNT(*) n FROM messages WHERE instr(remote_author,?)>0', legacyId).n, 0);
  assert.equal(get(betaDb, 'SELECT COUNT(*) n FROM messages WHERE instr(body,?)>0', legacyId).n, 1);
  console.log('PASS registry, record, grants, token scopes, credentials, launcher and peer links use the new ID');

  const web = spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'cli.ts'), 'web',
    '--serve-home', serve, '--port', '0'], { windowsHide: true, env: { ...process.env,
      HARNESS_HOME: legacyHome, HARNESS_COMPANY: 'headcount', HARNESS_AUTH_DB: undefined, HARNESS_WEB_DIR: undefined,
      HARNESS_LAND_SOURCE: undefined, HARNESS_PUBLIC_ORIGIN: '', HARNESS_FOLLOW_GITHUB: undefined } });
  const closed = once(web, 'close');
  let output = '';
  web.stdout.on('data', chunk => { output += chunk; });
  web.stderr.on('data', chunk => { output += chunk; });
  try {
    for (let i = 0; !output.includes('login required, loopback only'); i++) {
      assert.ok(i < 200 && web.exitCode === null, output);
      await delay(100);
    }
    assert.match(migrate(['--serve-home', serve, '--from', 'headcount', '--to', 'other']).stderr, /Stop Serve and standalone web/);
    assert.match(migrate(['--rollback', backupDir]).stderr, /Stop Serve and standalone web/);
    assert.equal(existsSync(journalPath), false);
  } finally { web.kill(); await closed; }
  console.log('PASS standalone web excludes rename and rollback until exit');

  const queued = new DatabaseSync(betaDb);
  try {
    queued.exec(`PRAGMA foreign_keys=OFF;
      INSERT INTO peer_chat_requests (id,session_id,intent,expires_at,proof)
      VALUES ('later',1,'{"members":["@headcount:alex"]}','2099-01-01','p')`);
    const snapshot = inventory();
    assert.match(migrate(['--rollback', backupDir]).stderr, /in flight.*rolling back/);
    assert.equal(existsSync(journalPath), false);
    assert.deepEqual(inventory(), snapshot);
    queued.exec("DELETE FROM peer_chat_requests WHERE id='later'");
  } finally { queued.close(); }
  console.log('PASS queued peer work stops rollback before journaling or changing stores');

  scheduled('headcount', (legacy, beta) => {
    assert.deepEqual(read(beta, 1).members, ['@alex', '@headcount:alex']);
    assert.deepEqual(read(beta, 1).messages.map((m: any) => m.author), ['@alex', '@headcount:alex']);
    assert.equal(tool(beta, 'conv_post', { conversation: 1, message: 'Still linked' }), 'Posted');
    assert.equal(tool(legacy, 'conv_post', { conversation: 1, message: 'Both ways' }), 'Posted');
    assert.deepEqual(read(beta, 1).messages.map((m: any) => m.body).slice(-2), ['Still linked', 'Both ways']);
    assert.match(tool(beta, 'conv_open', { members: ['@headcount:alex'], message: 'New chat' }), /Opened C-2/);
    assert.throws(() => tool(beta, 'conv_open', { members: [`@${legacyId}:alex`], message: 'Old address' }), /unavailable/);
  });
  console.log('PASS existing peer chats continue both ways and only the new address routes');

  // After the rename, a new company peers with the renamed one and a new credential is saved for it.
  company(gammaHome, 'gamma').db.raw.close();
  writeFileSync(registryPath, JSON.stringify({ ...registry, companies: [...registry.companies, { id: 'gamma', home: gammaHome, operator: 'boss' }] }));
  scheduled('headcount', (_legacy, _beta, gamma) => {
    callTool({ h: gamma!, staffId: gamma!.staff('boss').id }, 'position_define', { slug: 'worker', cross_company_send: true });
    assert.match(tool(gamma!, 'conv_open', { members: ['@headcount:alex'], message: 'Hello from gamma' }), /Opened C-1/);
  }, true);
  const gammaDb = join(gammaHome, 'harness.db'), laterToken = join(credentials, '00000000-0000-4000-8000-000000000003.json');
  assert.equal(get(gammaDb, 'SELECT peer_company FROM peer_chats').peer_company, 'headcount');
  writeFileSync(laterToken, JSON.stringify({ company: 'headcount', token: 'ghp_later' }));

  const restored = migrate(['--rollback', backupDir]);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(get(gammaDb, 'SELECT peer_company FROM peer_chats').peer_company, legacyId);
  assert.deepEqual(JSON.parse(readFileSync(laterToken, 'utf8')), { company: legacyId, token: 'ghp_later' });
  assert.deepEqual(JSON.parse(readFileSync(registryPath, 'utf8')).companies.map((c: any) => c.id), [legacyId, 'beta', 'gamma']);
  assert.equal(mode(launcher), launcherMode);
  // Messages exchanged after the rename survive it, under the restored address.
  assert.equal(get(betaDb, 'SELECT COUNT(*) n FROM messages WHERE remote_author=?', `@${legacyId}:alex`).n, 2);
  assert.equal(get(betaDb, "SELECT COUNT(*) n FROM messages WHERE body IN ('Still linked','Both ways')").n, 2);
  assert.equal(JSON.parse(readFileSync(registryPath, 'utf8')).companies[0].id, legacyId);
  assert.equal(checkCompany(new CompanyContext(legacyHome, legacyId))!.id, legacyId);
  assert.equal(get(betaDb, 'SELECT peer_company FROM peer_chats').peer_company, legacyId);
  assert.equal(get(authPath, 'SELECT company_id FROM user_company_grants WHERE company_id=?', legacyId).company_id, legacyId);
  assert.equal(JSON.parse(readFileSync(legacyToken, 'utf8')).company, legacyId);
  assert.ok(readFileSync(launcher, 'utf8').includes(legacyId));
  scheduled(legacyId, (_legacy, beta) => assert.equal(read(beta, 1).members[1], `@${legacyId}:alex`));
  console.log('PASS rollback renames every store back, including companies and credentials added since, keeping later writes and launcher permissions');

  // When the new ID contains the old one, an interrupted run that already published the launcher must not rewrite it again.
  const original = readFileSync(launcher, 'utf8'), overlapping = legacyId + '-live';
  const toLive = (fault: Record<string, string> = {}) =>
    migrate(['--serve-home', serve, '--from', legacyId, '--to', overlapping, '--launcher', launcher], fault);
  const stopped = toLive({ EXIT_AFTER_RENAME: launcher });
  assert.equal(stopped.status, 71, stopped.stderr);
  assert.equal(readFileSync(launcher, 'utf8'), original.split(legacyId).join(overlapping));
  const resumed = toLive();
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFileSync(launcher, 'utf8'), original.split(legacyId).join(overlapping));
  assert.equal(readFileSync(launcher, 'utf8').includes(overlapping + '-live'), false);
  assert.equal(JSON.parse(readFileSync(registryPath, 'utf8')).companies[0].id, overlapping);
  const back = migrate(['--rollback', /Backup: (.+)/.exec(resumed.stdout)![1].trim()]);
  assert.equal(back.status, 0, back.stderr);
  assert.equal(readFileSync(launcher, 'utf8'), original);
  console.log('PASS a resumed rename publishes a launcher once when the new ID contains the old one');
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { console.error('Could not remove ' + root + ': ' + (error as Error).message); }
}
