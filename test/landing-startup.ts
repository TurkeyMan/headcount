import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';

const root = mkdtempSync(join(process.cwd(), '.landing-startup-'));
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

function createFixture(mode: 'staged' | 'mixed' | 'committed' | 'foreign-merge') {
  const target = join(root, mode, 'checkout'), home = join(root, mode, 'home');
  mkdirSync(target, { recursive: true });
  mkdirSync(home);
  cpSync(new URL('../src', import.meta.url), join(target, 'src'), { recursive: true });
  cpSync(new URL('../package.json', import.meta.url), join(target, 'package.json'));
  // max=0 suppresses turns. Stub startup usage polling as well so the
  // fixture exercises the real CLI and listener without provider processes.
  const accounts = join(target, 'src', 'accounts.ts');
  const accountSource = readFileSync(accounts, 'utf8');
  const refresh = /^export const refreshAccounts = .*;$/m;
  assert.match(accountSource, refresh);
  writeFileSync(accounts, accountSource.replace(refresh, 'export const refreshAccounts = async () => [];'));
  writeFileSync(join(target, 'tracked'), 'base');
  git(target, 'init', '-b', 'master');
  git(target, 'config', 'user.name', 'Fixture');
  git(target, 'config', 'user.email', 'fixture@harness.invalid');
  git(target, 'add', '.');
  git(target, 'commit', '-m', 'Fixture base');
  const reviewBase = git(target, 'rev-parse', 'HEAD');
  git(target, 'switch', '-c', 'topic');
  const cli = join(target, 'src', 'cli.ts'), marker = join(home, 'application-source-loaded');
  writeFileSync(cli, `import { writeFileSync as writeFixtureMarker } from 'node:fs';\nwriteFixtureMarker(${JSON.stringify(marker)}, 'candidate loaded');\n` +
    readFileSync(cli, 'utf8'));
  writeFileSync(join(target, 'tracked'), 'candidate');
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
  writeFileSync(join(target, 'seed.log'), 'keep untracked');
  const dbPath = join(home, 'harness.db'), h = new Harness(new DB(dbPath));
  const boss = h.hire({ handle: 'boss', kind: 'human' }).id;
  const ticket = h.createTicket({ by: boss, title: 'Fixture landing' });
  const item = h.addItem({ on: `T-${ticket}`, by: boss, kind: 'check', text: 'Fixture approval' });
  const event = h.emit({ type: 'review.requested', entity: ['ticket', ticket], summary: 'Fixture request' });
  const time = new Date().toISOString();
  h.db.run(`INSERT INTO landings(requester_id,review_item_id,review_event_id,review_stamp,reviewer_id,verdict,
    commit_id,base_id,tree_id,review_base_id,state,candidate_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'publishing',?,?,?)`,
    boss, item, event, time, boss, 'Fixture', reviewed, base, tree, reviewBase, candidate, time, time);
  h.db.raw.close();
  return { target, home, cli, marker, base, candidate, dbPath };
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
  for (const mode of ['foreign-merge', 'staged', 'mixed', 'committed'] as const) {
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
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
  catch (error) { console.warn(`Could not delete disposable fixture ${root}: ${error}`); }
}
