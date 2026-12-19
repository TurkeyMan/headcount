import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { CompanyContext } from '../src/company.ts';
import { registerCompany } from '../src/company-registration.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { ensureDeploymentJournal, ServeState } from '../src/serve-state.ts';
import { fixtureSession } from './fixtures/auth-client.ts';

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'serve-home-')));
const serveHome = join(root, 'server');
const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
const legacy = new Harness(new DB(new CompanyContext(join(root, 'legacy'), 'legacy')));
const peer = new Harness(new DB(new CompanyContext(join(root, 'peer'), 'peer')));
const handles = [legacy, peer];
mkdirSync(serveHome);
const stopHook = join(root, 'stop.mjs');
writeFileSync(stopHook, `import { existsSync } from 'node:fs';
const timer = setInterval(() => {
  if (!existsSync(process.env.SERVE_FIXTURE_STOP)) return;
  clearInterval(timer);
  process.emit('SIGTERM');
}, 100);
timer.unref();
`);

function seed() {
  for (const [i, h] of handles.entries()) {
    const operator = i ? 'peer-owner' : 'legacy-owner';
    h.hire({ handle: operator, kind: 'human' });
    registerCompany(h.db, { name: h.context.id, owner: operator });
    h.db.run("INSERT INTO startup_guidance (singleton,company_name,company_text) VALUES (1,?,'')", h.context.id);
  }
  writeFileSync(join(serveHome, 'companies.json'), JSON.stringify({ version: 2, revision: 'fixture',
    companies: [peer, legacy].map(h => ({ id: h.context.id, home: h.context.home, operator: h.context.id + '-owner' })),
  }));
}

function migration() {
  ensureDeploymentJournal(legacy.db.raw);
  const deployments = "INSERT INTO github_deployments VALUES (?, 'base', 'candidate', 2, 3, ?, 'journal')";
  legacy.db.run('INSERT INTO github_follower VALUES (1)');
  legacy.db.run(deployments, 42, 'succeeded');
  legacy.db.run(deployments, 43, 'blocked');
  assert.throws(() => new ServeState(legacy.context.home, legacy.context.dbPath), /Finish the legacy GitHub deployment/);
  legacy.db.run("UPDATE github_deployments SET state='rolled_back' WHERE id=43");
  const state = new ServeState(legacy.context.home, legacy.context.dbPath);
  try {
    assert.equal(state.get('SELECT singleton FROM github_follower')?.singleton, 1);
    assert.deepEqual(state.raw.prepare('SELECT id,state FROM github_deployments ORDER BY id').all().map(row => ({ ...row })),
      [{ id: 42, state: 'succeeded' }, { id: 43, state: 'rolled_back' }]);
    state.run("UPDATE github_deployments SET detail='Serve changed' WHERE id=42");
  } finally { state.close(); }

  const reopened = new ServeState(legacy.context.home, legacy.context.dbPath);
  try {
    assert.equal(reopened.get('SELECT detail FROM github_deployments WHERE id=42')?.detail, 'Serve changed');
    assert.equal(legacy.db.get('SELECT detail FROM github_deployments WHERE id=42')?.detail, 'journal');
    assert.equal(legacy.db.get('SELECT COUNT(*) AS n FROM github_deployments')?.n, 2);
  } finally { reopened.close(); }
}

const credentials = { login: 'fixture-admin', password: 'Fixture Serve password!' };
const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_SERVE_HOME: serveHome, HARNESS_PUBLIC_ORIGIN: '',
  HARNESS_HOME: undefined, HARNESS_COMPANY: undefined, HARNESS_USER: undefined,
  HARNESS_AUTH_DB: undefined, HARNESS_FORGE_CONFIG: undefined, HARNESS_FORGE_TOKEN_STORE: undefined,
  HARNESS_LAND_SOURCE: undefined, HARNESS_FOLLOW_GITHUB: undefined, HARNESS_PR_LIFECYCLE: 'off',
  HARNESS_FIXTURE_HOME_ONLY: undefined };
let output = '';
const children = new Set<number>();
let restarted = false;
async function reservePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return address.port;
}
async function until<T>(probe: () => T | Promise<T>, message: string) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await probe();
    if (value) return value;
    await delay(100);
  }
  assert.fail(message + '\n' + output);
}
function runtimePid(home: string) {
  const path = join(home, 'serve.db');
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    return Number(db.prepare('SELECT pid FROM serve_runtime WHERE clean=0').get()?.pid) || undefined;
  }
  catch { return; } finally { db.close(); }
}
function start(port: number, extra: string[] = [], overrides: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(stopHook).href,
    cli, 'serve', '--max', '0',
    '--port', String(port), ...extra], { env: { ...env, SERVE_FIXTURE_STOP: join(root, 'stop-serve'), ...overrides }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (child.pid !== undefined) children.add(child.pid);
  child.once('exit', () => children.delete(child.pid!));
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  return child;
}
async function listens(url: string) {
  try {
    const result = await fetch(url, { signal: AbortSignal.timeout(500) });
    await result.body?.cancel();
    return result.ok;
  } catch { return false; }
}

try {
  seed();
  migration();
  const fallbackPort = await reservePort();
  const fallback = start(fallbackPort, ['--as', 'legacy-owner'], {
    HARNESS_SERVE_HOME: undefined, HARNESS_HOME: legacy.context.home, HARNESS_COMPANY: legacy.context.id,
    SERVE_FIXTURE_STOP: join(root, 'stop-fallback'),
  });
  await until(() => listens('http://127.0.0.1:' + fallbackPort), 'Fallback Serve did not listen');
  assert.equal(runtimePid(legacy.context.home), fallback.pid);
  assert.equal(existsSync(join(legacy.context.home, 'auth.db')), true);
  const fallbackExit = once(fallback, 'exit');
  writeFileSync(join(root, 'stop-fallback'), 'stop');
  assert.equal((await fallbackExit)[0], 0);

  const port = await reservePort();
  const url = 'http://127.0.0.1:' + port;
  // Use the flag for bootstrap and the environment for Serve. Neither invocation names a company home.
  const boot = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'auth-bootstrap',
    '--serve-home', serveHome, '--username', credentials.login, '--grant', 'legacy:legacy-owner'], {
    env: { ...env, HARNESS_SERVE_HOME: join(root, 'ignored-by-flag') }, input: credentials.password + '\n', encoding: 'utf8',
  });
  assert.equal(boot.status, 0, boot.stderr);
  const serve = start(port, ['--as', 'legacy-owner']);
  await until(() => listens(url), 'Registry-only Serve did not listen');
  assert.equal(existsSync(join(serveHome, 'harness.db')), false);
  assert.equal(peer.db.get("SELECT name FROM sqlite_master WHERE name='github_deployments'"), undefined);
  assert.equal(existsSync(join(serveHome, 'auth.db')), true);
  const cookie = await fixtureSession(url, credentials);
  const call = (name: string, body: unknown = {}, session = cookie) => fetch(url + '/api/serve/' + name, {
    method: 'POST', headers: { cookie: session, origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const getCompany = (name: string) => fetch(url + '/api/company/' + name + '/state', { headers: { cookie } });
  assert.equal((await getCompany('peer')).status, 404, 'the admin has no grant to the first registry entry');
  const legacyState = await getCompany('legacy');
  assert.equal(legacyState.status, 200);
  assert.equal((await legacyState.json()).can_import_session, true, 'a Serve with no company of its own still imports sessions');
  const importAccounts = await fetch(url + '/api/company/legacy/session-import/accounts', { headers: { cookie } });
  assert.equal(importAccounts.status, 200, await importAccounts.text());
  const admin = { login: 'standalone-admin', password: 'Another fixture password!' };
  assert.equal((await call('admin/users', { username: admin.login, display_name: 'Standalone', password: admin.password,
    is_server_admin: true })).status, 201);
  const standalone = await fixtureSession(url, admin);
  assert.equal((await (await fetch(url + '/api/companies', { headers: { cookie: standalone } })).json()).companies.length, 0);
  assert.equal((await call('settings', {}, standalone)).status, 200, 'Serve administration is independent of all company grants');
  assert.equal((await call('pause', { paused: true })).status, 200);
  const paused = await until(async () => (await (await call('status')).json()).paused?.confirmed_at, 'No drain confirmation');
  assert.equal(typeof paused, 'string');
  const preview = await (await call('restart')).json();
  assert.equal(preview.dry_run, true);
  assert.equal(runtimePid(serveHome), serve.pid);
  assert.equal((await call('restart', { dry_run: false })).status, 200);
  const successor = await until(async () => {
    const pid = runtimePid(serveHome);
    return pid && pid !== serve.pid && await listens(url) ? pid : undefined;
  }, 'Registry-only Serve did not restart');
  children.add(successor);
  restarted = true;
  assert.equal((await (await call('status')).json()).paused.paused_by, credentials.login);
  assert.equal((await call('pause', { paused: false })).status, 200);
  assert.equal((await (await call('status')).json()).paused, null);
  console.log('PASS Serve home flag and environment, peer registry, legacy fallback and import, and persistent pause across HTTP restart');
} finally {
  const successor = runtimePid(serveHome);
  if (successor) children.add(successor);
  if (restarted) {
    writeFileSync(join(root, 'stop-serve'), 'stop');
    const log = join(serveHome, 'host.log');
    await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('Replacement serve exited: 0'), 'Serve did not stop cleanly');
    children.delete(successor!);
  }
  for (const pid of children) {
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  for (const h of handles) h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
