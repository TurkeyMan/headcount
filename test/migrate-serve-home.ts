import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { CompanyContext } from '../src/company.ts';
import { registerCompany } from '../src/company-registration.ts';
import { DB } from '../src/db.ts';
import { setProjectForgeRepository, setVerifiedGithubToken } from '../src/forge-config.ts';
import { Harness } from '../src/harness.ts';
import { localGit } from '../src/landing-worktree.ts';
import { createManagedWorktree, fetchManagedWorktree, ManagedWorktrees, managedWorktreeStatus } from '../src/managed-worktrees.ts';
import { ensureDeploymentJournal } from '../src/serve-state.ts';
import { fixtureSession } from './fixtures/auth-client.ts';

const repo = join(import.meta.dirname, '..');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'migrate-serve-home-')));
const checkout = join(root, 'checkout');
const source = join(checkout, 'data');
const serve = join(root, 'companies');
const dest = join(serve, 'headcount');
const peer = join(serve, 'peer');
const web = join(root, 'web');
const operator = join(root, 'operator');
const pin = join(operator, 'landing-preflight.ts');
const stopHook = join(operator, 'stop.mjs');
const stopFile = join(operator, 'stop');
const registryPath = join(serve, 'companies.json');
const remote = join(root, 'remote.git');
const repoId = '101';
function managedWorktrees(h: Harness) {
  return new ManagedWorktrees(h, { mirrorRoot: join(h.context.home, 'mirrors'), protocols: ['file'],
    remoteUrl: () => remote, credentials: async () => 'fixture-token' });
}
const id = 'stable-company-id';
const credentials = { login: 'fixture-serve', password: 'Disposable Serve password!' };
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^HARNESS_|^NODE_OPTIONS$|^PORT$|^GH_CONFIG_DIR$/i.test(key)));
Object.assign(env, { HARNESS_FIXTURE_HOME_ONLY: '1', HARNESS_PR_LIFECYCLE: 'off' });

function node(args: string[], extra: NodeJS.ProcessEnv = {}, input?: string) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], {
    cwd: checkout, env: { ...env, ...extra }, encoding: 'utf8', input, timeout: 50_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}
function success(result: ReturnType<typeof node>) {
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
  return result.stdout;
}
function query(home: string, name: string, sql: string) {
  const db = new DatabaseSync(join(home, name), { readOnly: true });
  try { return db.prepare(sql).get(); } finally { db.close(); }
}
function inventory(path: string): unknown {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return ['link', realpathSync(path)];
  if (info.isDirectory()) return readdirSync(path).sort().map(name => [name, inventory(join(path, name))]);
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const address = probe.address();
assert.ok(address && typeof address !== 'string');
const port = address.port;
await new Promise<void>(resolve => probe.close(() => resolve()));
const url = 'http://127.0.0.1:' + port;
function migration(...flags: string[]) {
  return node(['tools/migrate-serve-home.ts', '--from', source, '--serve-home', serve, '--company-home', dest,
    '--web-dir', web, '--port', String(port), '--max', '0', '--preflight', pin, ...flags], {
    HARNESS_HOME: source, HARNESS_COMPANY: id, HARNESS_LAND_SOURCE: 'https://github.com/TurkeyMan/headcount.git',
    HARNESS_FOLLOW_GITHUB: '1', HARNESS_LAND_PREFLIGHT_SHA256: 'old-pin',
    HARNESS_GITHUB_CI_WORKFLOW_BLOB: localGit(checkout, 'rev-parse', 'HEAD:.github/workflows/full-suite.yml'),
    NODE_OPTIONS: '--import=' + pathToFileURL(stopHook).href,
  });
}

let pid: number | undefined;
async function stopServe() {
  if (!pid) return;
  writeFileSync(stopFile, 'stop');
  for (let attempt = 0; attempt < 150; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      pid = undefined;
      return;
    }
    await delay(100);
  }
  process.kill(pid, 'SIGKILL');
  pid = undefined;
}
try {
  mkdirSync(checkout);
  cpSync(join(repo, 'src'), join(checkout, 'src'), { recursive: true });
  mkdirSync(join(checkout, 'tools'));
  copyFileSync(join(repo, 'tools', 'migrate-serve-home.ts'), join(checkout, 'tools', 'migrate-serve-home.ts'));
  copyFileSync(join(repo, 'package.json'), join(checkout, 'package.json'));
  symlinkSync(join(repo, 'node_modules'), join(checkout, 'node_modules'), 'junction');
  mkdirSync(join(checkout, '.github', 'workflows'), { recursive: true });
  copyFileSync(join(repo, '.github', 'workflows', 'full-suite.yml'), join(checkout, '.github', 'workflows', 'full-suite.yml'));
  localGit(checkout, 'init', '--initial-branch=master');
  localGit(checkout, 'add', '.github/workflows/full-suite.yml');
  localGit(checkout, '-c', 'user.name=Migration Test', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Seed workflow');

  mkdirSync(operator);
  writeFileSync(stopHook, `import { existsSync } from 'node:fs';
    if (process.argv[2] === 'serve') {
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(stopFile)})) return;
        clearInterval(timer);
        process.emit('SIGTERM');
      }, 100);
      timer.unref();
    }
  `);
  for (const name of ['landing-preflight.ts', 'landing-worktree.ts']) copyFileSync(join(repo, 'src', name), join(operator, name));
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), 'migration fixture index');
  writeFileSync(join(web, 'login.html'), '<html>migration fixture sign-in</html>');

  const sessionHome = join(source, 'homes', 'S-1-coder');
  const worktree = join(sessionHome, 'topic');
  localGit(checkout, 'clone', '--bare', checkout, remote);
  const base = localGit(remote, 'rev-parse', 'master');
  mkdirSync(sessionHome, { recursive: true });
  const mirror = join(source, 'mirrors', 'fixture', 'example.git');
  const alternate = join(mirror, 'objects', 'info', 'alternates');
  const oldStagingObjects = join(source, 'mirrors', '.serve', 'fixture', 'example.git', 'objects');
  const peerEntry = { id: 'peer', home: peer, operator: 'peer-owner' };
  const sourceEntry = { id, home: source, operator: 'owner' };
  for (const entry of [sourceEntry, peerEntry]) {
    const h = new Harness(new DB(new CompanyContext(entry.home, entry.id)));
    try {
      const owner = h.hire({ handle: entry.operator, kind: 'human' });
      registerCompany(h.db, { name: entry.id, owner: entry.operator });
      h.db.run("INSERT INTO startup_guidance (singleton,company_name,company_text) VALUES (1,?,'')", entry.id);
      if (entry.id === id) {
        h.defineProject({ by: owner.id, slug: 'fixture', name: 'Fixture' });
        const position = h.definePosition({ slug: 'coder', title: 'Coder', project: 'fixture' });
        const coder = h.hire({ handle: 'coder', kind: 'agent' }).id;
        h.seat(coder, 'coder');
        const session = h.db.insert("INSERT INTO sessions (staff_id,position_id,status,home_dir,launch_cwd,created_at,updated_at) VALUES (?,?,'idle',?,?,'fixture','fixture')",
          coder, position.id, sessionHome, worktree);
        const account = setVerifiedGithubToken(h, owner.id, { installation_id: randomUUID(), credential_ref: 'github-pat:' + randomUUID(),
          repositories: [{ name: 'fixture/example', id: repoId, base: 'master' }] },
        { id: '5', login: 'fixture', label: null }).accounts[0].id;
        setProjectForgeRepository(h, owner.id, { project: 'fixture', account_id: account, repository_id: repoId, base: 'master' });
        const managed = managedWorktrees(h);
        const { operation } = createManagedWorktree(h, coder, session, { name: 'topic', branch: 'topic' });
        try {
          await managed.tick();
          const status = managedWorktreeStatus(h, operation, coder);
          assert.equal(status.status, 'ready', status.error);
          assert.equal(status.path, worktree);
        } finally { await managed.stop(); }
        ensureDeploymentJournal(h.db.raw);
        h.db.run('INSERT INTO github_follower VALUES (1)');
        h.db.run("INSERT INTO github_deployments VALUES (1,'base','candidate',2,3,'succeeded','fixture')");
        h.db.run("INSERT INTO host_hold (singleton,paused_at,paused_by) VALUES (1,'fixture',?)", owner.id);
      }
    } finally { h.db.raw.close(); }
  }
  writeFileSync(registryPath, JSON.stringify({ version: 2, revision: 'fixture', companies: [sourceEntry, peerEntry] }));
  writeFileSync(join(source, 'config.json'), JSON.stringify({ me: 'owner', companyRegistryPath: registryPath }));
  mkdirSync(sessionHome, { recursive: true });
  for (const folder of ['attachments', 'vault', 'records', 'logs', 'github-credentials', 'mirrors']) {
    mkdirSync(join(source, folder), { recursive: true });
    writeFileSync(join(source, folder, 'fixture.txt'), folder);
  }
  symlinkSync(join(source, 'attachments'), join(sessionHome, 'attachment-link'), 'junction');
  writeFileSync(join(source, 'forge.json'), '{}');
  assert.equal(readFileSync(alternate, 'utf8'), oldStagingObjects + '\n');
  const mirrorObjects = localGit(mirror, 'count-objects', '-v');
  assert.match(mirrorObjects, /^in-pack: 0$/m);
  assert.match(mirrorObjects, /^count: 0$/m);
  writeFileSync(join(worktree, 'untracked.txt'), 'keep work in progress');
  success(node(['src/cli.ts', 'auth-bootstrap', '--serve-home', source, '--companies', registryPath,
    '--username', credentials.login, '--grant', id + ':owner', '--grant', 'peer:peer-owner'], {}, credentials.password + '\n'));

  // A separate process leaves committed pages in WAL without running sqlite close/checkpoint.
  const wal = (name: string, sql: string) => success(node(['--input-type=module', '-e',
    "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1]); db.exec(process.argv[2]); process.exit(0);",
    join(source, name), 'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ' + sql]));
  wal('harness.db', "CREATE TABLE migration_probe (value TEXT); INSERT INTO migration_probe VALUES ('company WAL')");
  wal('auth.db', "CREATE TABLE migration_probe (value TEXT); INSERT INTO migration_probe VALUES ('auth WAL')");
  wal('serve.db', "CREATE TABLE migration_probe (value TEXT); INSERT INTO migration_probe VALUES ('Serve WAL')");
  for (const name of ['harness.db', 'auth.db', 'serve.db']) assert.ok(statSync(join(source, name + '-wal')).size > 32);
  const originalSource = inventory(source);
  const originalServe = inventory(serve);
  const originalGit = inventory(join(checkout, '.git'));
  const preview = success(migration('--dry-run'));
  assert.match(preview, /Dry run complete/);
  assert.match(preview, /HARNESS_LAND_PREFLIGHT_SHA256=[a-f0-9]{64},[a-f0-9]{64}/);
  assert.deepEqual(inventory(source), originalSource);
  assert.deepEqual(inventory(serve), originalServe);
  assert.deepEqual(inventory(join(checkout, '.git')), originalGit);

  const refused = (pattern: RegExp) => {
    const result = migration('--no-launch');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, pattern);
    assert.deepEqual(JSON.parse(readFileSync(registryPath, 'utf8')).companies, [sourceEntry, peerEntry]);
  };
  writeFileSync(join(source, 'host.alive'), JSON.stringify({ pid: process.pid, clean: false }));
  refused(/still active/);
  rmSync(join(source, 'host.alive'));
  mkdirSync(dest);
  writeFileSync(join(dest, 'keep.txt'), 'existing company');
  refused(/non-empty/);
  assert.equal(readFileSync(join(dest, 'keep.txt'), 'utf8'), 'existing company');
  rmSync(join(dest, 'keep.txt'));
  writeFileSync(join(serve, 'forge.json'), 'existing forge');
  refused(/overwrite existing Serve data/);
  rmSync(join(serve, 'forge.json'));
  writeFileSync(alternate, join(checkout, '.git', 'objects') + '\n');
  refused(/canonical Serve staging repository/);
  writeFileSync(alternate, (oldStagingObjects + '\n').repeat(2));
  refused(/canonical Serve staging repository/);
  writeFileSync(alternate, oldStagingObjects + '\n');
  const locked = new DatabaseSync(join(source, 'harness.db'));
  try {
    locked.exec('BEGIN IMMEDIATE');
    refused(/Cannot lock SQLite file/);
    locked.exec("INSERT INTO github_deployments VALUES (2,'base','candidate',2,3,'blocked','fixture'); COMMIT");
    refused(/Finish the in-flight/);
    locked.exec("DELETE FROM github_deployments WHERE id=2");
  } finally { locked.close(); }

  // Invalid linked worktree metadata fails after promotion but before publishing the registry.
  const invalid = join(sessionHome, 'invalid-worktree');
  mkdirSync(invalid);
  writeFileSync(join(invalid, '.git'), 'gitdir: ' + join(source, 'config.json') + '\n');
  refused(/git rev-parse failed/);
  unlinkSync(join(invalid, '.git'));
  rmdirSync(invalid);
  assert.deepEqual(readdirSync(dest), []);
  assert.equal(existsSync(join(serve, 'auth.db')), false);
  assert.equal(existsSync(join(serve, '.migrate-serve-home.lock')), false);

  for (const [name, value] of [['harness.db', 'company WAL'], ['auth.db', 'auth WAL'], ['serve.db', 'Serve WAL']]) {
    wal(name, "UPDATE migration_probe SET value='" + value + " at cutover'");
    assert.ok(statSync(join(source, name + '-wal')).size > 32);
  }
  const result = migration();
  if (result.status !== 0) {
    for (const log of ['host-serve.out.log', 'host-serve.err.log']) {
      const path = join(serve, 'logs', log);
      if (existsSync(path)) console.error(log + ':\n' + readFileSync(path, 'utf8'));
    }
  }
  const migrated = success(result);
  assert.match(migrated, /Serve is healthy/);
  pid = Number(migrated.match(/\(PID (\d+)\)/)?.[1]);
  assert.ok(pid);
  assert.deepEqual(JSON.parse(readFileSync(registryPath, 'utf8')), {
    version: 2, revision: 'fixture', companies: [{ ...sourceEntry, home: dest }, peerEntry],
  });
  const record = JSON.parse(success(node(['src/cli.ts', 'company-check'], { HARNESS_HOME: dest, HARNESS_COMPANY: id })));
  assert.equal(record.id, id);
  assert.equal(record.home, dest);
  assert.equal(query(source, 'harness.db', 'SELECT home FROM company')?.home, source);
  for (const [home, name, value] of [[dest, 'harness.db', 'company WAL'], [serve, 'auth.db', 'auth WAL'], [serve, 'serve.db', 'Serve WAL']])
    assert.equal(query(home, name, 'SELECT value FROM migration_probe')?.value, value + ' at cutover');
  assert.equal(query(serve, 'serve.db', 'SELECT detail FROM github_deployments WHERE id=1')?.detail, 'fixture');
  assert.equal(query(serve, 'serve.db', 'SELECT singleton FROM deployment_import')?.singleton, 1);
  assert.equal(query(serve, 'serve.db', 'SELECT paused_by FROM serve_hold')?.paused_by, 'owner');
  assert.equal(query(serve, 'serve.db', 'SELECT singleton FROM github_follower')?.singleton, 1);
  const movedHome = join(dest, 'homes', 'S-1-coder');
  const movedWorktree = join(movedHome, 'topic');
  assert.equal(query(dest, 'harness.db', 'SELECT home_dir FROM sessions WHERE id=1')?.home_dir, movedHome);
  assert.equal(query(dest, 'harness.db', 'SELECT launch_cwd FROM sessions WHERE id=1')?.launch_cwd, movedWorktree);
  assert.equal(query(dest, 'harness.db', 'SELECT path FROM managed_worktrees WHERE id=1')?.path, movedWorktree);
  if (process.platform !== 'win32') assert.equal(statSync(join(serve, 'auth.db')).mode & 0o777, 0o600);
  assert.equal(existsSync(join(dest, 'auth.db')), false);
  assert.equal(existsSync(join(dest, 'companies.json')), false);
  assert.equal(existsSync(join(dest, 'forge.json')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dest, 'config.json'), 'utf8')), { me: 'owner' });
  assert.equal(readFileSync(join(movedHome, 'attachment-link', 'fixture.txt'), 'utf8'), 'attachments');
  assert.equal(realpathSync.native(join(movedHome, 'attachment-link')), join(dest, 'attachments'));
  for (const folder of ['attachments', 'vault', 'records', 'logs'])
    assert.equal(readFileSync(join(dest, folder, 'fixture.txt'), 'utf8'), folder);
  assert.equal(readFileSync(join(serve, 'github-credentials', 'fixture.txt'), 'utf8'), 'github-credentials');
  assert.equal(readFileSync(join(serve, 'forge.json'), 'utf8'), '{}');
  const movedMirror = join(dest, 'mirrors', 'fixture', 'example.git');
  const movedStagingObjects = join(dest, 'mirrors', '.serve', 'fixture', 'example.git', 'objects');
  assert.equal(readFileSync(join(movedMirror, 'objects', 'info', 'alternates'), 'utf8'), movedStagingObjects + '\n');
  assert.equal(readFileSync(alternate, 'utf8'), oldStagingObjects + '\n');
  // Remove the original staging path from Git's view before exercising the moved object store.
  renameSync(join(source, 'mirrors'), join(source, 'mirrors-offline'));
  assert.equal(localGit(movedMirror, 'rev-parse', '--is-bare-repository'), 'true');
  assert.ok(localGit(movedMirror, 'worktree', 'list', '--porcelain').includes(movedWorktree.split('\\').join('/')));
  assert.equal(localGit(movedMirror, 'cat-file', '-t', base), 'commit');
  assert.equal(localGit(movedWorktree, 'cat-file', '-t', 'HEAD:.github/workflows/full-suite.yml'), 'blob');

  assert.match(await (await fetch(url)).text(), /migration fixture sign-in/);
  const cookie = await fixtureSession(url, credentials);
  for (const company of [id, 'peer'])
    assert.equal((await fetch(url + '/api/company/' + company + '/state', { headers: { cookie } })).status, 200);
  await stopServe();
  const seed = join(root, 'seed');
  localGit(root, 'clone', remote, seed);
  writeFileSync(join(seed, 'new.txt'), 'new object after migration');
  localGit(seed, 'add', 'new.txt');
  localGit(seed, '-c', 'user.name=Migration Test', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Advance local remote');
  localGit(seed, 'push', 'origin', 'HEAD:master');
  const next = localGit(seed, 'rev-parse', 'HEAD');
  assert.equal(localGit(join(movedStagingObjects, '..'), 'cat-file', '-t', base), 'commit');
  const moved = new Harness(new DB(new CompanyContext(dest, id)));
  const managed = managedWorktrees(moved);
  try {
    const coder = moved.staff('coder').id;
    const { operation } = fetchManagedWorktree(moved, coder, 1, { name: 'topic' });
    await managed.tick();
    const status = managedWorktreeStatus(moved, operation, coder);
    assert.equal(status.status, 'ready', status.error);
    assert.equal(localGit(movedWorktree, 'rev-parse', 'origin/master'), next);
    assert.equal(localGit(movedMirror, 'show', next + ':new.txt'), 'new object after migration');
  } finally {
    await managed.stop();
    moved.db.raw.close();
  }
  assert.equal(readFileSync(join(movedWorktree, 'untracked.txt'), 'utf8'), 'keep work in progress');

  console.log('PASS offline Serve-home migration, committed WAL, linked worktree, pinned follower launch, and access to both companies');
} finally {
  if (!pid && existsSync(join(serve, 'serve.db'))) pid = Number(query(serve, 'serve.db', 'SELECT pid FROM serve_runtime WHERE clean=0')?.pid);
  await stopServe();
  // Remove junctions themselves before deleting the disposable tree.
  for (const link of [join(checkout, 'node_modules'), ...[source, dest].map(home => join(home, 'homes', 'S-1-coder', 'attachment-link'))]) {
    try {
      assert.ok(lstatSync(link).isSymbolicLink());
      if (process.platform === 'win32') rmdirSync(link);
      else unlinkSync(link);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
}
