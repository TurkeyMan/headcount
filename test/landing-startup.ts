import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { ServeState } from '../src/serve-state.ts';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { dependencyProblems } from '../src/serve-dependencies.ts';

const root = mkdtempSync(join(process.cwd(), '.landing-startup-'));
const bootstrapOnly = process.argv.includes('--dependency-bootstrap-only');
const stable = join(root, 'operator-preflight');
mkdirSync(stable);
const files = ['landing-preflight.ts', 'landing-worktree.ts'];
for (const file of files) cpSync(new URL(`../src/${file}`, import.meta.url), join(stable, file));
const pin = files.map(file => createHash('sha256').update(readFileSync(join(stable, file))).digest('hex')).join(',');
const preload = pathToFileURL(join(stable, files[0])).href;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

async function unusedPort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((ok, bad) => probe.close(error => error ? bad(error) : ok()));
  return address.port;
}

const baselineLock = JSON.stringify({ lockfileVersion: 3, packages: {} });
const npm = (cwd: string, ...args: string[]) => process.platform === 'win32'
  ? execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd, stdio: 'pipe', windowsHide: true, encoding: 'utf8' })
  : execFileSync('npm', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

// T-215: the fixture's own lock installs one package offline from a tracked tarball.
// The application's real dependencies still resolve from the parent repository.
function dependencyFixture(target: string, version = '1.0.0', rejectPromotion = false) {
  const vendor = join(target, '..', `vendor-src-${version}`);
  mkdirSync(vendor);
  writeFileSync(join(vendor, 'package.json'), JSON.stringify({ name: 'fixture-dep', version, type: 'module', main: 'index.js' }));
  writeFileSync(join(vendor, 'index.js'), (rejectPromotion
    ? "if (import.meta.url.includes('/checkout/node_modules/')) throw new Error('Fixture rejects promoted import');\n" : '')
    + 'export const fixture = true;\n');
  npm(vendor, 'pack', '--pack-destination', target, '--silent');
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'fixture-checkout', private: true, type: 'module',
    dependencies: { 'fixture-dep': `file:fixture-dep-${version}.tgz` } }, null, 2));
  writeFileSync(join(target, '.gitignore'), 'node_modules/\n');
  npm(target, 'install', '--ignore-scripts', '--no-audit', '--no-fund');
}

// The old pinned preload recognizes the legacy journal and emits no Serve-home capability marker.
const legacyPreflight = join(stable, 'legacy-preflight.ts');
const sourcePreflight = readFileSync(join(stable, files[0]), 'utf8');
writeFileSync(legacyPreflight, sourcePreflight.replace(
  "const journal = recoverJournals(target, serveDir, legacyDir, process.env.HARNESS_FOLLOW_GITHUB === '1');",
  `const follower = process.env.HARNESS_FOLLOW_GITHUB === '1';
   const legacyDb = join(legacyDir, 'harness.db');
   recoverLocalLanding(target, legacyDb, follower);
   const journal = { bootDeployment: withJournal(legacyDb, false, db => recoverGithubDeployment(db, target, follower)) };`)
  .replace('githubFollower: true, serveHome: serveDir, ...journal', 'githubFollower: true, ...journal'));
const legacyPin = [legacyPreflight, join(stable, files[1])].map(file =>
  createHash('sha256').update(readFileSync(file)).digest('hex')).join(',');

type Mode = 'staged' | 'mixed' | 'committed' | 'foreign-merge' | 'github' | 'github-legacy' | 'github-recovery' | 'github-dependency' | 'github-deps-repair' | 'github-deps-hold' | 'github-deps-bootstrap' | 'github-deps-bootstrap-fail' | 'github-deps-bootstrap-fallback'
  | 'plain-deps';
function createFixture(mode: Mode) {
  const target = join(root, mode, 'checkout'), home = join(root, mode, 'home');
  mkdirSync(target, { recursive: true });
  mkdirSync(home);
  cpSync(new URL('../src', import.meta.url), join(target, 'src'), { recursive: true });
  const bootstrap = mode.startsWith('github-deps-bootstrap');
  if (bootstrap) {
    rmSync(join(target, 'src', 'dependency-deploy.ts'));
    mkdirSync(join(target, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(target, '.github', 'workflows', 'full-suite.yml'), 'name: Fixture pinned workflow\n');
  }
  cpSync(new URL('../package.json', import.meta.url), join(target, 'package.json'));
  // max=0 suppresses turns. Stub startup usage polling as well so the
  // fixture exercises the real CLI and listener without provider processes.
  const accounts = join(target, 'src', 'accounts.ts');
  const accountSource = readFileSync(accounts, 'utf8');
  const refresh = /^export const refreshAccounts = .*;$/m;
  assert.match(accountSource, refresh);
  writeFileSync(accounts, accountSource.replace(refresh, 'export const refreshAccounts = async () => [];'));
  const github = mode.startsWith('github');
  const remote = join(root, mode, 'upstream.git');
  if (github) {
    const cli = join(target, 'src', 'cli.ts');
    writeFileSync(cli, readFileSync(cli, 'utf8')
      .replace("'https://github.com/TurkeyMan/headcount.git'", JSON.stringify(remote))
      .replace('githubSyncDestination(landingSource!) !== source', 'landingSource !== source'));
    writeFileSync(join(target, 'src', 'github-master-ci.ts'), `import { existsSync } from 'node:fs';
    export function createGithubMasterCiVerifier() {
      return async sha => existsSync(${JSON.stringify(join(home, 'ci-approved'))})
        ? { status: 'passed', sha, runId: 123, attempt: 2 }
        : { status: 'pending', reason: 'Fixture CI still running.' };
    }`);
    const follower = join(target, 'src', 'github-deployment.ts');
    writeFileSync(follower, readFileSync(follower, 'utf8').replace('Date.now() + 30_000', 'Date.now() + 100'));
  }
  const lock = join(target, 'package-lock.json');
  // Restarts fail closed without a lock. The application's packages resolve from the parent repository.
  if (mode.includes('deps')) dependencyFixture(target);
  else writeFileSync(lock, baselineLock);
  writeFileSync(join(target, 'tracked'), 'base');
  git(target, 'init', '-b', 'master');
  git(target, 'config', 'user.name', 'Fixture');
  git(target, 'config', 'user.email', 'fixture@harness.invalid');
  git(target, 'add', '.');
  git(target, 'commit', '-m', 'Fixture base');
  const reviewBase = git(target, 'rev-parse', 'HEAD');
  git(target, 'switch', '-c', 'topic');
  const cli = join(target, 'src', 'cli.ts'), marker = join(home, 'application-source-loaded');
  const checkBootstrap = bootstrap ? `if (process.argv.includes('serve')) {
    if (process.env.HARNESS_USER !== undefined || process.env.HARNESS_SESSION !== undefined)
      throw new Error('Fixture successor inherited a requester identity');
    if (process.argv[process.argv.indexOf('--as') + 1] !== 'boss')
      throw new Error('Fixture successor did not use the human operator');
    if (${mode === 'github-deps-bootstrap-fallback'} && !process.env.FIXTURE_OPERATOR_LAUNCHER)
      throw new Error('Fixture direct successor exited before readiness');
  }\n` : '';
  writeFileSync(cli, `import { writeFileSync as writeFixtureMarker } from 'node:fs';\nwriteFixtureMarker(${JSON.stringify(marker)}, 'candidate loaded');\n` +
    checkBootstrap + readFileSync(cli, 'utf8'));
  writeFileSync(join(target, 'tracked'), 'candidate');
  if (mode === 'github-dependency') writeFileSync(lock, JSON.stringify({
    lockfileVersion: 3, packages: { 'node_modules/new-runtime-package': { version: '1.0.0' } },
  }));
  if (bootstrap) dependencyFixture(target, '2.0.0', mode === 'github-deps-bootstrap-fail');
  git(target, 'add', '.');
  git(target, 'commit', '-m', 'Fixture candidate topic');
  const reviewed = git(target, 'rev-parse', 'HEAD'), tree = git(target, 'rev-parse', 'HEAD^{tree}');
  git(target, 'switch', 'master');
  writeFileSync(join(target, 'upstream'), 'master advanced independently');
  git(target, 'add', 'upstream');
  git(target, 'commit', '-m', 'Fixture advanced master');
  const base = git(target, 'rev-parse', 'HEAD');
  git(target, 'switch', '-c', 'candidate', base);
  git(target, 'merge', '--no-ff', '-m', 'Fixture candidate merge', 'topic');
  const candidate = git(target, 'rev-parse', 'HEAD');
  git(target, 'switch', 'master');
  if (bootstrap) {
    npm(target, 'ci', '--ignore-scripts', '--no-audit', '--no-fund');
  }
  writeFileSync(join(target, 'seed.log'), 'keep untracked');
  const dbPath = join(home, 'harness.db'), h = new Harness(new DB(dbPath));
  const boss = h.hire({ handle: 'boss', kind: 'human' }).id;
  if (bootstrap) {
    h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
    h.hire({ handle: 'fixture-manager', kind: 'agent', position: 'manager' });
    h.hire({ handle: 'worker', kind: 'agent' });
  }
  h.db.run("INSERT INTO startup_guidance (singleton,company_name,company_text) VALUES (1,'Fixture company','')");   // serve requires the startup guidance record (not T-218 registration)
  if (github) {
    git(target, 'clone', '--bare', '.', remote);
    git(remote, 'update-ref', 'refs/heads/master', candidate);
    h.db.raw.close();
    return { target, home, cli, marker, base, candidate, dbPath, remote };
  }
  const ticket = h.createTicket({ by: boss, title: 'Fixture landing' });
  const item = h.addItem({ on: `T-${ticket}`, by: boss, kind: 'check', text: 'Fixture approval' });
  const event = h.emit({ type: 'review.requested', entity: ['ticket', ticket], summary: 'Fixture request' });
  const time = new Date().toISOString();
  h.db.run(`INSERT INTO landings(requester_id,review_item_id,review_event_id,review_stamp,reviewer_id,verdict,
    commit_id,base_id,tree_id,review_base_id,state,candidate_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'publishing',?,?,?)`,
    boss, item, event, time, boss, 'Fixture', reviewed, base, tree, reviewBase, candidate, time, time);
  h.db.raw.close();
  return { target, home, cli, marker, base, candidate, dbPath, remote };
}

function view(dbPath: string) {
  const db = new DB(dbPath);
  try { return db.get<{ state: string; detail: string }>('SELECT state,detail FROM landings')!; }
  finally { db.raw.close(); }
}

async function stage(fixture: ReturnType<typeof createFixture>, mode: string) {
  const p = spawn(process.execPath, ['-e', `
    const { execFileSync } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const [base, candidate, mode] = process.argv.slice(1);
    const git = (...args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'inherit'] });
    if (mode === 'mixed') writeFileSync('src/cli.ts', git('show', candidate + ':src/cli.ts'));
    else git('read-tree', '-m', '-u', base, candidate);
    if (mode === 'committed') git('update-ref', 'refs/heads/master', candidate, base);
    process.send('interrupted-boundary');
    setInterval(() => {}, 1000);
  `, fixture.base, fixture.candidate, mode], { cwd: fixture.target, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(p, 'exit');
  try {
    assert.equal((await once(p, 'message', { signal: AbortSignal.timeout(10_000) }))[0], 'interrupted-boundary');
  } finally {
    if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    await exited;
  }
}

try {
  for (const mode of bootstrapOnly ? [] : ['foreign-merge', 'staged', 'mixed', 'committed'] as const) {
    const fixture = createFixture(mode);
    const port = await unusedPort();
    const args = [fixture.cli, 'serve', '--as', 'boss', '--max', '0', '--port', String(port)];
    const options = { cwd: fixture.target, windowsHide: true, env: {
      ...process.env, HARNESS_HOME: fixture.home, HARNESS_LAND_SOURCE: fixture.target, HARNESS_LAND_PREFLIGHT_SHA256: pin,
    } };
    const preloaded = ['--disable-warning=ExperimentalWarning', '--import', preload, ...args];
    const refused = (argv: string[], message: RegExp) => assert.throws(
      () => execFileSync(process.execPath, argv, { ...options, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }),
      error => message.test(String((error as { stderr?: Buffer }).stderr)));
    if (mode === 'staged') refused(args, /require the operator-pinned pre-serve recovery preload/);
    let preserved: { path: string; bytes: Buffer }[] = [];
    if (mode === 'foreign-merge') {
      git(fixture.target, 'merge', '--no-commit', '--no-ff', fixture.candidate);
      assert.equal(git(fixture.target, 'write-tree'), git(fixture.target, 'rev-parse', `${fixture.candidate}^{tree}`));
      const paths = ['index', 'MERGE_HEAD'].map(name => git(fixture.target, 'rev-parse', '--path-format=absolute', '--git-path', name));
      assert.equal(readFileSync(paths[1], 'utf8').trim(), fixture.candidate);
      preserved = [...paths, fixture.cli, join(fixture.target, 'tracked')].map(path => ({ path, bytes: readFileSync(path) }));
    } else {
      await stage(fixture, mode);
    }
    const p = spawn(process.execPath, preloaded, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    p.stdout.on('data', chunk => { output += chunk; });
    p.stderr.on('data', chunk => { output += chunk; });
    const exited = once(p, 'close');
    try {
      if (mode === 'mixed' || mode === 'foreign-merge') {
        const result = await Promise.race([exited, delay(10_000, ['timed out'], { ref: false })]);
        assert.equal(result[0], 1, output);
        for (const { path, bytes } of preserved)
          assert.ok(readFileSync(path).equals(bytes), `preflight changed ${path} during a foreign merge`);
        assert.match(output, mode === 'mixed' ? /tracked state matches neither journaled tree/ : /Git operation.*MERGE_HEAD/);
        assert.equal(view(fixture.dbPath).state, 'blocked');
        assert.equal(existsSync(fixture.marker), false);
        assert.equal(git(fixture.target, 'rev-parse', 'HEAD'), fixture.base);
        assert.match(readFileSync(fixture.cli, 'utf8'), /writeFixtureMarker/);
        await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }));
      } else {
        let listening = false;
        for (let tries = 0; tries < 100 && p.exitCode === null; tries++) {
          try {
            const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
            await response.text();
            listening = response.ok;
            if (listening) break;
          } catch { /* the listener has not bound yet */ }
          await delay(100);
        }
        assert.ok(listening, output);
        const expected = mode === 'staged' ? 'failed' : 'succeeded';
        for (let tries = 0; tries < 80 && view(fixture.dbPath).state !== expected; tries++) await delay(100);
        assert.equal(view(fixture.dbPath).state, expected, output);
        assert.equal(git(fixture.target, 'rev-parse', 'HEAD'), mode === 'staged' ? fixture.base : fixture.candidate);
        assert.equal(existsSync(fixture.marker), mode === 'committed');
        assert.equal(readFileSync(join(fixture.target, 'tracked'), 'utf8'), mode === 'staged' ? 'base' : 'candidate');
        if (mode === 'staged') refused(preloaded, /Unable to acquire serve\/recovery lock/);
      }
      assert.equal(readFileSync(join(fixture.target, 'seed.log'), 'utf8'), 'keep untracked');
      assert.equal(readFileSync(join(fixture.target, 'upstream'), 'utf8'), 'master advanced independently');
      console.log(`PASS actual serve entry with publication journal: ${mode}`);
    } finally {
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
      await exited;
    }
  }
  for (const mode of bootstrapOnly ? [] : ['github', 'github-legacy', 'github-recovery', 'github-dependency', 'github-deps-repair', 'github-deps-hold'] as const) {
    const fixture = createFixture(mode);
    const port = await unusedPort();
    if (mode === 'github-recovery') {
      const db = new ServeState(fixture.home, fixture.dbPath);
      db.run(`INSERT INTO github_deployments (base_id,candidate_id,run_id,run_attempt,state,detail)
        VALUES (?,?,123,2,'publishing','Crash after ref update')`, fixture.base, fixture.candidate);
      db.close();
      await stage(fixture, 'committed');
    }
    if (mode === 'github-dependency') writeFileSync(join(fixture.home, 'ci-approved'), 'green');
    const legacy = mode === 'github-legacy';
    const args = ['--disable-warning=ExperimentalWarning', '--import', legacy ? pathToFileURL(legacyPreflight).href : preload,
      fixture.cli, 'serve', '--as', 'boss', '--max', '0', '--port', String(port)];
    const p = spawn(process.execPath, args, { cwd: fixture.target, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, HARNESS_HOME: fixture.home, HARNESS_LAND_SOURCE: fixture.remote, HARNESS_LAND_PREFLIGHT_SHA256: legacy ? legacyPin : pin,
      HARNESS_FOLLOW_GITHUB: '1', HARNESS_GITHUB_CI_WORKFLOW_BLOB: '1'.repeat(40), HARNESS_LAND_SYNC_GITHUB: undefined,
    } });
    const exited = once(p, 'close');
    let output = '';
    p.stdout.on('data', chunk => { output += chunk; });
    p.stderr.on('data', chunk => { output += chunk; });
    const rows = () => {
      const file = legacy ? fixture.dbPath : join(fixture.home, 'serve.db');
      if (!existsSync(file)) return [];
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout=5000');
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='github_deployments'").get()) return [];
        return db.prepare('SELECT state,candidate_id,run_id,run_attempt FROM github_deployments').all();
      } finally { db.close(); }
    };
    const markerFile = join(fixture.home, 'host.alive');
    try {
      if (mode === 'github-dependency') {
        const refusal = 'The dependency lock changed. Operator provisioning is required';
        for (let tries = 0; tries < 150 && !output.includes(refusal); tries++) await delay(100);
        assert.ok(output.includes(refusal), output);
        assert.deepEqual(git(fixture.target, 'rev-parse', 'HEAD', 'refs/heads/master').split(/\r?\n/), [fixture.base, fixture.base]);
        assert.equal(readFileSync(join(fixture.target, 'package-lock.json'), 'utf8'), baselineLock);
        assert.equal(rows().length, 0);
        assert.equal(existsSync(join(fixture.home, 'logs', 'host-serve.out.log')), false);
        assert.equal(JSON.parse(readFileSync(markerFile, 'utf8')).pid, p.pid);
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
        assert.ok(response.ok);
        await response.text();
        console.log('PASS actual Serve follower holds a CI-approved dependency change for operator provisioning');
        continue;
      }
      if (mode === 'github-deps-repair' || mode === 'github-deps-hold') {
        const events = (type: string) => {
          const db = new DB(fixture.dbPath);
          try { return db.all<{ urgent: number }>(`SELECT n.urgent FROM events e JOIN notices n ON n.event_id=e.id
            JOIN staff s ON s.id=n.staff_id WHERE e.type=? AND s.handle='boss'`, type).map(row => ({ urgent: row.urgent })); }
          finally { db.raw.close(); }
        };
        for (let tries = 0; tries < 150 && !output.includes('Fixture CI still running'); tries++) await delay(100);
        assert.match(output, /Fixture CI still running/);
        // A worker's worktree cleanup deleting through a junction leaves the live checkout like this.
        const installed = join(fixture.target, 'node_modules', 'fixture-dep');
        rmSync(installed, { recursive: true });
        // dry-run makes the automatic npm install a no-op, so the repair cannot succeed.
        if (mode === 'github-deps-hold') writeFileSync(join(fixture.target, '.npmrc'), 'dry-run=true\n');
        writeFileSync(join(fixture.home, 'ci-approved'), 'green');
        if (mode === 'github-deps-hold') {
          for (let tries = 0; tries < 300 && !output.includes('Serve restart held'); tries++) await delay(100);
          assert.match(output, /Serve restart held: Dependency repair did not fix 1 problem.*fixture-dep is missing/);
          await delay(1500);
          assert.deepEqual(rows().map(row => row.state), ['restart_pending'], output);
          assert.equal(p.exitCode, null, 'the current Serve keeps running');
          assert.equal(JSON.parse(readFileSync(markerFile, 'utf8')).pid, p.pid);
          const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
          assert.ok(response.ok);
          await response.text();
          assert.deepEqual(events('host.restart_held'), [{ urgent: 1 }], 'one urgent alert per hold, not one per poll');
          assert.equal(output.match(/\[deps\] Repairing/g)?.length, 1, 'repair is not rerun on every poll');
          assert.equal(existsSync(join(fixture.home, 'logs', 'host-serve.out.log')), false, 'no replacement waiter was started');
          // Operator repairs in place; the follower's next poll resumes the held deployment.
          rmSync(join(fixture.target, '.npmrc'));
          npm(fixture.target, 'install', '--ignore-scripts', '--no-audit', '--no-fund');
        }
        for (let tries = 0; tries < 300 && rows()[0]?.state !== 'succeeded'; tries++) await delay(100);
        const handoffLog = join(fixture.home, 'logs', 'host-serve.out.log');
        assert.deepEqual(rows().map(row => row.state), ['succeeded'], output + (existsSync(handoffLog) ? readFileSync(handoffLog, 'utf8') : ''));
        assert.equal((await exited)[0], 0);
        assert.notEqual(JSON.parse(readFileSync(markerFile, 'utf8')).pid, p.pid);
        assert.ok(existsSync(join(installed, 'index.js')), 'the deleted package is back');
        if (mode === 'github-deps-repair') assert.match(output, /fixture-dep is missing[\s\S]*Dependencies repaired and verified/);
        else assert.deepEqual(events('host.restart_unheld'), [{ urgent: 0 }]);
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
        assert.ok(response.ok);
        await response.text();
        assert.equal(git(fixture.target, 'rev-parse', 'HEAD'), fixture.candidate);
        console.log(`PASS actual Serve follower ${mode === 'github-deps-repair'
          ? 'repairs a deleted package before restarting' : 'holds the restart while repair fails, keeps Serve up, alerts once, and resumes after repair'}`);
        continue;
      }
      if (mode === 'github' || legacy) {
        for (let tries = 0; tries < 150 && !output.includes('Fixture CI still running'); tries++) await delay(100);
        assert.match(output, /held by CI \(pending\): Fixture CI still running/);
        assert.equal(git(fixture.target, 'rev-parse', 'HEAD'), fixture.base);
        assert.equal(rows().length, 0);
        assert.throws(() => execFileSync(process.execPath, [fixture.cli, '--as', 'boss', 'land_request',
          'review_item=1', `commit=${fixture.candidate}`, `base=${fixture.base}`, `tree=${fixture.base}`],
        { cwd: fixture.target, env: { ...process.env, HARNESS_HOME: fixture.home }, stdio: ['ignore', 'pipe', 'pipe'] }),
        /GitHub master is the integration source/);
        writeFileSync(join(fixture.home, 'ci-approved'), 'green');
      }
      for (let tries = 0; tries < 150 && rows()[0]?.state !== 'succeeded'; tries++) await delay(100);
      const handoffLog = join(fixture.home, 'logs', 'host-serve.out.log');
      assert.deepEqual(rows().map(row => ({ ...row })), [{ state: 'succeeded', candidate_id: fixture.candidate, run_id: 123, run_attempt: 2 }],
        output + (existsSync(handoffLog) ? readFileSync(handoffLog, 'utf8') : ''));
      const { pid } = JSON.parse(readFileSync(markerFile, 'utf8')) as { pid: number };
      if (mode === 'github' || legacy) {
        assert.notEqual(pid, p.pid);
        assert.equal((await exited)[0], 0);
      } else assert.equal(pid, p.pid);
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
      assert.ok(response.ok);
      await response.text();
      assert.equal(git(fixture.target, 'rev-parse', 'HEAD'), fixture.candidate);
      assert.equal(readFileSync(fixture.marker, 'utf8'), 'candidate loaded');
      assert.equal(readFileSync(join(fixture.target, 'seed.log'), 'utf8'), 'keep untracked');
      await delay(1800);
      assert.equal(rows().length, 1, 'same GitHub tip must not deploy twice');
      const inactive = new DatabaseSync(legacy ? join(fixture.home, 'serve.db') : fixture.dbPath, { readOnly: true });
      try { assert.equal(inactive.prepare("SELECT 1 FROM sqlite_master WHERE name='github_deployments'").get(), undefined); }
      finally { inactive.close(); }
      console.log(`PASS actual serve entry with GitHub deployment: ${mode}`);
    } finally {
      if (existsSync(markerFile)) {
        const { pid } = JSON.parse(readFileSync(markerFile, 'utf8')) as { pid: number };
        try { process.kill(pid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      if (p.exitCode === null && p.signalCode === null && !p.killed) p.kill('SIGKILL');
      await exited;
    }
  }

  for (const mode of process.platform === 'win32' ? ['github-deps-bootstrap', 'github-deps-bootstrap-fail',
    'github-deps-bootstrap-fallback'] as const : []) {
    const f = createFixture(mode), failPromotion = mode.endsWith('-fail'), expectFallback = mode.endsWith('-fallback');
    const port = await unusedPort(), staging = join(root, mode, 'dependency-stage');
    mkdirSync(staging);
    const install = join(root, mode, 'operator-bootstrap'), configPath = join(install, 'deployment.json');
    mkdirSync(install);
    const bootstrap = join(install, 'dependency-deploy.ts');
    const bootstrapSource = readFileSync(new URL('../src/dependency-deploy.ts', import.meta.url), 'utf8');
    // The installed fixture reads a disposable remote and allows its local test tarball.
    // Everything from CLI parsing and launch through drain and promotion is production code.
    const sourceAnchor = "const SOURCE = 'https://github.com/TurkeyMan/headcount.git';";
    const registryAnchor = 'npmCi(plan.stage, runtime.source === SOURCE);';
    assert.ok(bootstrapSource.includes(sourceAnchor) && bootstrapSource.includes(registryAnchor));
    writeFileSync(bootstrap, bootstrapSource.replace(sourceAnchor, () => `const SOURCE = ${JSON.stringify(f.remote)};`)
      .replace(registryAnchor, 'npmCi(plan.stage, false);'));
    for (const file of ['landing-worktree.ts', 'serve-dependencies.ts'])
      cpSync(new URL(`../src/${file}`, import.meta.url), join(install, file));
    const ciReady = join(install, 'ci-ready');
    writeFileSync(join(install, 'github-master-ci.ts'), `import { existsSync } from 'node:fs';
      export function createGithubMasterCiVerifier() {
        return async sha => existsSync(${JSON.stringify(ciReady)})
          ? { status: 'passed', sha, runId: 123, attempt: 2 }
          : { status: 'pending', reason: 'Fixture check pending' };
      }`);
    const operatorLauncher = join(install, 'start-serve.ps1');
    const config = { checkout: f.target, home: f.home, staging, preflight: join(stable, files[0]),
      port, manager: 'fixture-manager', operator: 'boss', operatorLauncher, max: 0 };
    const setConfig = (value = config) => writeFileSync(configPath, JSON.stringify(value));
    setConfig();
    const env = { ...process.env, HARNESS_HOME: f.home, HARNESS_LAND_SOURCE: f.remote, HARNESS_FOLLOW_GITHUB: '1',
      HARNESS_LAND_PREFLIGHT_SHA256: pin, HARNESS_GITHUB_CI_WORKFLOW_BLOB: git(f.target, 'rev-parse', 'HEAD:.github/workflows/full-suite.yml') };
    const serveArgs = ['--import', preload, f.cli, 'serve', '--as', 'boss', '--max', '0', '--port', String(port)];
    const psLiteral = (value: string) => "'" + value.replaceAll("'", "''") + "'";
    writeFileSync(operatorLauncher, [
      "$ErrorActionPreference = 'Stop'",
      "if (Test-Path Env:HARNESS_USER) { throw 'Inherited HARNESS_USER' }",
      "if (Test-Path Env:HARNESS_SESSION) { throw 'Inherited HARNESS_SESSION' }",
      "$env:FIXTURE_OPERATOR_LAUNCHER = '1'",
      'Start-Process -WindowStyle Hidden -FilePath ' + psLiteral(process.execPath)
        + ' -ArgumentList ' + psLiteral(serveArgs.map(value => '"' + value + '"').join(' '))
        + ' -RedirectStandardOutput ' + psLiteral(join(install, 'fallback-stdout.log'))
        + ' -RedirectStandardError ' + psLiteral(join(install, 'fallback-stderr.log')),
    ].join('\r\n'));
    const old = spawn(process.execPath, serveArgs, { cwd: f.target, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const oldExit = once(old, 'exit');
    let recovered: ReturnType<typeof spawn> | undefined;
    let output = '';
    old.stdout.on('data', chunk => { output += chunk; });
    old.stderr.on('data', chunk => { output += chunk; });
    const marker = join(f.home, 'host.alive'), log = join(f.home, 'logs', 'host-serve.out.log');
    const version = (dir: string) => JSON.parse(readFileSync(join(dir, 'node_modules', 'fixture-dep', 'package.json'), 'utf8')).version;
    const readJournal = () => {
      const db = new DatabaseSync(join(f.home, 'serve.db'), { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout=5000');
        return db.prepare('SELECT * FROM github_deployments').all() as { state: string; base_id: string; candidate_id: string; detail: string }[];
      } finally { db.close(); }
    };
    const cli = (args: string[] = [], overrides: NodeJS.ProcessEnv = {}, candidate = f.candidate) =>
      execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', bootstrap, configPath, candidate, ...args],
        { cwd: install, env: { ...env, HARNESS_USER: 'fixture-manager', HARNESS_SESSION: '999', ...overrides },
          encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 30_000 });
    const listening = async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
        await response.body?.cancel();
        return response.ok;
      }
      catch { return false; }
    };
    try {
      for (let i = 0; i < 150 && !(output.includes('[web]') && existsSync(marker)); i++) await delay(100);
      assert.match(output, /\[web\]/);
      assert.equal(existsSync(marker), true, output);
      const oldMarker = JSON.parse(readFileSync(marker, 'utf8'));
      assert.equal(oldMarker.pid, old.pid, output);
      assert.equal(oldMarker.clean, false, JSON.stringify(oldMarker));
      assert.ok(!existsSync(join(f.target, 'src', 'dependency-deploy.ts')), 'the old Serve has no bootstrap implementation');
      assert.equal(version(f.target), '1.0.0');
      setConfig({ ...config, staging: f.target });
      assert.throws(() => cli(), /Stage outside the checkout/);
      setConfig({ ...config, manager: 'worker' });
      assert.throws(() => cli(), /existing manager restart command failed/);
      setConfig({ ...config, operator: 'fixture-manager' });
      assert.throws(() => cli(), /operator must be an active local human/);
      setConfig({ ...config, operatorLauncher: join(staging, 'start-serve.ps1') });
      cpSync(operatorLauncher, join(staging, 'start-serve.ps1'));
      assert.throws(() => cli(), /Keep the normal operator launcher outside/);
      setConfig();
      assert.throws(() => cli([], { HARNESS_GITHUB_CI_WORKFLOW_BLOB: 'a'.repeat(40) }), /pinned follower environment/);
      assert.throws(() => cli([], { HARNESS_LAND_PREFLIGHT_SHA256: 'bad-pin' }), /preload files do not match/);
      assert.throws(() => cli([], {}, f.base), /current upstream master/);
      assert.throws(() => cli(), /exact master push check/);
      writeFileSync(ciReady, 'verified');
      const lockPath = join(staging, 'dependency-deploy.lock');
      writeFileSync(lockPath, 'fixture holds runner lock');
      assert.throws(() => cli(), /EEXIST/);
      assert.equal(readFileSync(lockPath, 'utf8'), 'fixture holds runner lock');
      rmSync(lockPath);
      assert.equal(JSON.parse(cli().trim()).apply, false);
      assert.deepEqual(readJournal(), []);
      assert.equal(JSON.parse(readFileSync(marker, 'utf8')).pid, old.pid);
      // execFileSync returns only after the launcher exits, while the detached runner
      // continues through dependency staging, drain, and promotion.
      assert.match(cli(['--apply']), /Started the dependency deployment runner/);
      assert.notEqual(readJournal()[0]?.state, 'succeeded');
      const runnerLog = join(staging, 'dependency-deploy.log');
      let runnerOutput = '';
      const outcome = failPromotion ? /promoted source and dependencies did not verify/ : /Serve is listening on deployment/;
      for (let deadline = Date.now() + 150_000; Date.now() < deadline; await delay(250)) {
        runnerOutput = readFileSync(runnerLog, 'utf8');
        if (outcome.test(runnerOutput) && !existsSync(lockPath)) break;
        if (!existsSync(lockPath) && /Error:|AssertionError/.test(runnerOutput)) break;
      }
      assert.match(runnerOutput, outcome);
      assert.equal(existsSync(lockPath), false);
      assert.equal((await oldExit)[0], 0);
      assert.equal(git(f.target, 'rev-parse', 'HEAD'), f.candidate);
      assert.equal(version(f.target), '2.0.0');
      const backups = readdirSync(staging).map(dir => join(staging, dir, 'previous-node_modules'))
        .filter(dir => existsSync(dir));
      assert.equal(backups.length, 1);
      assert.equal(JSON.parse(readFileSync(join(backups[0], 'fixture-dep', 'package.json'), 'utf8')).version, '1.0.0');
      assert.equal(readFileSync(join(f.target, 'seed.log'), 'utf8'), 'keep untracked');
      assert.match(readFileSync(log, 'utf8'), /requires follower recovery/);
      const [row] = readJournal();
      assert.equal(row.base_id, f.base);
      assert.equal(row.candidate_id, f.candidate);
      if (!failPromotion) {
        assert.equal(row.state, 'succeeded');
        assert.notEqual(JSON.parse(readFileSync(marker, 'utf8')).pid, old.pid);
        assert.ok(await listening());
        const launchOutput = readFileSync(log, 'utf8');
        assert.equal(runnerOutput.includes('Starting the normal operator launcher once'), expectFallback);
        assert.equal(launchOutput.includes('Fixture direct successor exited before readiness'), expectFallback);
        assert.equal(existsSync(join(install, 'fallback-stdout.log')), expectFallback);
        console.log(expectFallback
          ? 'PASS the normal operator launcher recovered a failed direct successor with a clean identity'
          : 'PASS installed Windows bootstrap uses an agent manager to drain and a human operator to start the successor');
      } else {
        assert.equal(row.state, 'blocked');
        assert.doesNotMatch(runnerOutput, /Starting the normal operator launcher/);
        assert.ok(row.detail.includes(backups[0]), row.detail);
        assert.equal(JSON.parse(readFileSync(marker, 'utf8')).clean, true);
        assert.equal(await listening(), false);
        assert.throws(() => execFileSync(process.execPath, serveArgs, { cwd: f.target, env, stdio: 'pipe' }), /requires follower recovery/);
        assert.equal(readJournal()[0].state, 'blocked');
        // Recover the matching old source and retained modules in this disposable fixture.
        renameSync(join(f.target, 'node_modules'), join(dirname(backups[0]), 'failed-node_modules'));
        git(f.target, 'reset', '--hard', f.base);
        renameSync(backups[0], join(f.target, 'node_modules'));
        assert.equal(version(f.target), '1.0.0');
        assert.deepEqual(await dependencyProblems(f.target), []);
        const db = new ServeState(f.home);
        try { db.run("UPDATE github_deployments SET state='rolled_back' WHERE state='blocked'"); }
        finally { db.raw.close(); }
        recovered = spawn(process.execPath, serveArgs, { cwd: f.target, env, windowsHide: true, stdio: 'ignore' });
        for (let deadline = Date.now() + 20_000; Date.now() < deadline && !await listening(); await delay(200)) {}
        assert.ok(await listening(), 'the recovered base and old dependency tree can start');
        assert.equal(git(f.target, 'rev-parse', 'HEAD'), f.base);
        console.log('PASS failed promoted import retains a blocked journal and supports recovery of the previous matched pair');
      }
    } finally {
      const recoveryExit = recovered && recovered.exitCode === null && recovered.signalCode === null ? once(recovered, 'exit') : undefined;
      if (recoveryExit) recovered!.kill('SIGKILL');
      if (existsSync(marker)) {
        const { pid } = JSON.parse(readFileSync(marker, 'utf8'));
        try { process.kill(pid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
        for (let deadline = Date.now() + 5000; Date.now() < deadline; await delay(100)) {
          try { process.kill(pid, 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            break;
          }
        }
      }
      if (old.exitCode === null && old.signalCode === null) old.kill('SIGKILL');
      await oldExit;
      await recoveryExit;
    }
  }

  // T-215: the plain restart path (no landing source) uses the dependency gate and the recovering waiter too.
  if (!bootstrapOnly) {
    const fixture = createFixture('plain-deps');
    const port = await unusedPort();
    const installed = join(fixture.target, 'node_modules', 'fixture-dep'), entry = join(installed, 'index.js');
    const damageFlag = join(fixture.home, 'damage-after-gate'), hostLog = join(fixture.home, 'host.log');
    // The application itself needs the package, and a test-only hook damages it after the gate has passed.
    const cliSource = readFileSync(fixture.cli, 'utf8'), anchor = 'await checkRestartDependencies();';
    assert.equal(cliSource.split(anchor).length, 2, 'one dependency gate call in replaceServe');
    writeFileSync(fixture.cli, `import 'fixture-dep';\n` + cliSource.replace(anchor, `${anchor} { const fs = await import('node:fs');
      const flag = ${JSON.stringify(damageFlag)}; if (fs.existsSync(flag)) { fs.rmSync(fs.readFileSync(flag, 'utf8')); fs.rmSync(flag); } }`));
    const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_HOME: fixture.home };
    for (const key of ['HARNESS_LAND_SOURCE', 'HARNESS_LAND_PREFLIGHT_SHA256', 'HARNESS_FOLLOW_GITHUB', 'HARNESS_LAND_SYNC_GITHUB']) delete env[key];
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fixture.cli, 'serve', '--as', 'boss', '--max', '0', '--port', String(port)],
      { cwd: fixture.target, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    const exited = once(p, 'close');
    let output = '';
    p.stdout.on('data', chunk => { output += chunk; });
    p.stderr.on('data', chunk => { output += chunk; });
    const markerFile = join(fixture.home, 'host.alive');
    const alivePid = () => { try { return (JSON.parse(readFileSync(markerFile, 'utf8')) as { pid: number }).pid; } catch { return undefined; } };
    const serving = async () => {
      try { const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) }); await response.text(); return response.ok; }
      catch { return false; }
    };
    const replacedBy = async (old: number) => {
      for (let tries = 0; tries < 600; tries++) {
        const pid = alivePid();
        if (pid && pid !== old && await serving()) return pid;
        await delay(100);
      }
      assert.fail(`no replacement for ${old}\n${output}\n${existsSync(hostLog) ? readFileSync(hostLog, 'utf8') : ''}`);
    };
    try {
      for (let tries = 0; tries < 150 && !(alivePid() === p.pid && await serving()); tries++) await delay(100);
      assert.equal(alivePid(), p.pid, output);
      // Partial damage before the restart: the gate in the running Serve reinstalls the package, then restarts.
      rmSync(entry);
      const request = (pid: number) => {
        // The running process can accept requests even when its on-disk dependencies cannot load the CLI.
        const state = new ServeState(fixture.home);
        try { assert.equal(state.requestRestart(pid, 'boss'), true); } finally { state.close(); }
      };
      request(p.pid!);
      assert.equal((await exited)[0], 0, output);
      const second = await replacedBy(p.pid!);
      assert.match(output, /fixture-dep is missing index\.js[\s\S]*reinstalling damaged fixture-dep[\s\S]*repaired and verified/, output);
      assert.ok(existsSync(entry));
      assert.match(readFileSync(hostLog, 'utf8'), /Old PID exited\. Starting replacement serve\./);
      // Damage after the gate passed: the replacement dies at startup, the waiter repairs, verifies and starts it again.
      writeFileSync(damageFlag, entry);
      request(second);
      await replacedBy(second);
      assert.equal(existsSync(damageFlag), false, 'the hook ran');
      assert.match(readFileSync(hostLog, 'utf8'), /Replacement serve exited: 1[\s\S]*fixture-dep is missing index\.js[\s\S]*repaired and verified\. Starting the replacement again/);
      assert.ok(existsSync(entry));
      console.log('PASS actual Serve plain restart repairs partial damage before restarting and recovers a replacement that dies after the gate');
    } finally {
      const pid = alivePid();
      if (pid) try { process.kill(pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      if (p.exitCode === null && p.signalCode === null && !p.killed) p.kill('SIGKILL');
      await exited;
    }
  }
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
  catch (error) { console.warn(`Could not delete disposable fixture ${root}: ${error}`); }
}
