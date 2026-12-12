import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const tempParent = realpathSync(tmpdir());
const home = mkdtempSync(join(tempParent, 'harness-landings-test-'));
const ownership = lstatSync(home);
const opened = new Set<import('../src/db.ts').DB>();
const previousHome = process.env.HARNESS_HOME;
process.env.HARNESS_HOME = join(home, 'data');

async function cleanupFixtures() {
  try {
    for (const storage of opened) if (storage.raw.isOpen) storage.raw.close();
  } finally {
    if (previousHome === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = previousHome;
    const current = lstatSync(home, { throwIfNoEntry: false });
    if (current) {
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== ownership.dev ||
          current.ino !== ownership.ino || dirname(home) !== tempParent || realpathSync(home) !== home)
        throw new Error(`Refusing to remove replaced fixture directory ${home}`);
      // Detached test children can briefly retain their inherited log handles on Windows.
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

const [{ Harness }, { callTool }, { Landings }, { DB }, { recordLanding }, { restartServe, prepareServeRestart }] = await Promise.all([
  import('../src/harness.ts'), import('../src/tools.ts'), import('../src/landings.ts'),
  import('../src/db.ts'), import('../src/landing-queue.ts'), import('../src/landing-restart.ts'),
]).catch(async error => {
  await cleanupFixtures();
  throw error;
});
type Landing = import('../src/landing-queue.ts').Landing;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}
const content = (path: string) => readFileSync(path, 'utf8').trim();

function fixture(label: string, history: 'merge' | 'linear' | 'merge-in-range' | 'divergent' = 'merge') {
  const dir = join(home, label), target = join(dir, 'target'), source = join(dir, 'source');
  mkdirSync(target, { recursive: true });
  git(target, 'init', '-b', 'master');
  git(target, 'config', 'user.name', 'Fixture');
  git(target, 'config', 'user.email', 'fixture@harness.invalid');
  writeFileSync(join(target, '.gitignore'), 'ignored.dat\ndata/\n');
  writeFileSync(join(target, 'tracked'), 'base\n');
  git(target, 'add', '.');
  git(target, 'commit', '-m', 'base');
  const base = git(target, 'rev-parse', 'HEAD');
  git(dir, 'clone', '--no-hardlinks', target, source);
  git(source, 'config', 'user.name', 'Fixture');
  git(source, 'config', 'user.email', 'fixture@harness.invalid');
  git(source, 'switch', '-c', 'topic');
  writeFileSync(join(source, 'tracked'), 'reviewed\n');
  writeFileSync(join(source, 'new-file'), 'reviewed addition\n');
  writeFileSync(join(source, 'ignored.dat'), 'reviewed addition\n');
  git(source, 'add', 'tracked', 'new-file');
  git(source, 'add', '-f', 'ignored.dat');
  git(source, 'commit', '-m', 'topic change');
  git(source, 'switch', 'master');
  git(source, 'merge', '--no-ff', '-m', 'reviewed merge', 'topic');
  if (history === 'linear') git(source, 'switch', 'topic');
  if (history === 'divergent') {
    git(source, 'switch', '--orphan', 'unrelated');
    git(source, 'commit', '--allow-empty', '-m', 'unrelated root');
  }
  if (history !== 'merge') {
    writeFileSync(join(source, 'tracked'), 'second reviewed commit\n');
    git(source, 'add', 'tracked');
    git(source, 'commit', '-m', 'second reviewed commit');
  }
  const commit = git(source, 'rev-parse', 'HEAD'), tree = git(source, 'rev-parse', 'HEAD^{tree}');
  mkdirSync(join(target, 'data'));
  writeFileSync(join(target, 'data', 'retained'), 'user data');
  writeFileSync(join(target, 'seed.log'), 'untracked');
  const storage = new DB(join(dir, 'test.db'));
  opened.add(storage);
  const h = new Harness(storage);
  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  const manager = h.hire({ handle: 'manager', kind: 'human' }).id;
  const worker = h.hire({ handle: 'worker', kind: 'agent' }).id;
  const reviewer = h.hire({ handle: 'reviewer', kind: 'agent', position: 'reviewer' }).id;
  const ticket = h.createTicket({ by: manager, title: 'Reviewed source' });
  h.updateTicket(ticket, manager, { status: 'review' });
  const check = h.addItem({ on: `T-${ticket}`, by: manager, kind: 'check', text: 'Independent review' });
  h.db.run('UPDATE items SET reviewer_id=? WHERE id=?', reviewer, check);
  const round = () => h.reviewRequest(ticket, manager);
  round();
  const verdict = `PASS land master ${commit} ${base} ${tree}`;
  const args = { review_item: check, commit, base, tree };
  const approve = (number: number, resultTree = tree) => callTool({ h, staffId: reviewer }, 'land_review', {
    ...args, round: number, tree: resultTree,
  });
  approve(1);
  const queue = () => JSON.parse(callTool({ h, staffId: manager }, 'land_request', args)) as Landing;
  const state = (row: Landing) => JSON.parse(callTool({ h, staffId: manager }, 'land_status', { landing: row.id })) as Landing;
  const assertPreserved = () => {
    assert.equal(git(target, 'rev-parse', 'HEAD'), base);
    assert.equal(content(join(target, 'tracked')), 'base');
    assert.equal(content(join(target, 'data', 'retained')), 'user data');
    assert.equal(content(join(target, 'seed.log')), 'untracked');
  };
  return { target, source, base, commit, tree, h, dbPath: join(dir, 'test.db'), manager, worker, reviewer, check, args, queue, state, assertPreserved, verdict, round, approve };
}
type Fixture = ReturnType<typeof fixture>;
function runner(f: Fixture, options: { check?: () => Promise<void>; restart?: () => Promise<void> } = {}) {
  const host = new Landings(f.h, { target: f.target, source: f.source, log: console.error,
    check: options.check ?? (async () => {}), restart: options.restart ?? (async () => {}), });
  host.markServeReady();
  return host;
}

try {
  {
    const f = fixture('linear', 'linear'), row = f.queue();
    assert.equal(git(f.source, 'rev-list', '--count', `${f.base}..${f.commit}`), '2');
    const host = runner(f);
    await host.tick();
    assert.equal(f.state(row).state, 'restart_pending', f.state(row).detail!);
    assert.equal(git(f.target, 'rev-parse', 'HEAD'), f.commit);
    assert.equal(git(f.target, 'rev-parse', 'HEAD^{tree}'), f.tree);
    assert.equal(content(join(f.target, 'tracked')), 'second reviewed commit');
    assert.equal(content(join(f.target, 'seed.log')), 'untracked');
    assert.equal(content(join(f.target, 'data', 'retained')), 'user data');
  }
  for (const history of ['divergent', 'merge-in-range'] as const) {
    const f = fixture(history, history), row = f.queue();
    await runner(f).tick();
    assert.equal(f.state(row).state, 'failed');
    assert.match(f.state(row).detail!, history === 'divergent' ? /must descend from the expected master/ : /range contains a merge commit/);
    f.assertPreserved();
  }
  {
    const f = fixture('approval');
    assert.throws(() => callTool({ h: f.h, staffId: f.worker }, 'land_request', f.args), /manager/);
    assert.throws(() => callTool({ h: f.h, staffId: f.manager }, 'land_review', { ...f.args, round: 1 }), /assigned reviewer/);
    f.h.setItem(f.check, f.manager, { state: 'done', outcome: f.verdict });
    assert.throws(f.queue, /assigned reviewer/);
    f.h.setItem(f.check, f.reviewer, { text: 'Reviewer edited check text only' });
    assert.throws(f.queue, /assigned reviewer/);
    f.approve(1);
    const row = f.queue();
    assert.throws(() => callTool({ h: f.h, staffId: f.worker }, 'land_status', { landing: row.id }), /accessible/);
    assert.equal(f.state(row).state, 'queued');
    f.round();
    assert.throws(() => f.approve(1), /current requested review round/);
    assert.throws(f.queue, /assigned reviewer/);
    f.approve(2);
    await runner(f).tick();
    assert.match(f.state(row).detail!, /review changed/);
    f.assertPreserved();
    f.h.db.raw.close();
  }
  {
    const f = fixture('dirty'), row = f.queue();
    writeFileSync(join(f.target, 'tracked'), 'user edit');
    await runner(f).tick();
    assert.match(f.state(row).detail!, /modified tracked/);
    assert.equal(content(join(f.target, 'tracked')), 'user edit');
    assert.equal(git(f.target, 'rev-parse', 'HEAD'), f.base);
    f.h.db.raw.close();
  }
  {
    const f = fixture('sparse-new-file'), row = f.queue();
    git(f.target, 'sparse-checkout', 'set', '--no-cone', '/*', '!/new-file');
    assert.doesNotMatch(git(f.target, 'ls-files', '-v'), /^S /m);
    await runner(f).tick();
    assert.equal(f.state(row).state, 'failed');
    assert.match(f.state(row).detail!, /Sparse checkouts/);
    assert.equal(existsSync(join(f.target, 'new-file')), false);
    f.assertPreserved();
    f.h.db.raw.close();
  }
  {
    const f = fixture('drift'), row = f.queue(), host = runner(f, { check: async () => {
      git(f.target, 'commit', '--allow-empty', '-m', 'operator moved master');
    } });
    await host.tick();
    assert.match(f.state(row).detail!, /moved from the expected HEAD/);
    assert.equal(git(f.target, 'log', '-1', '--format=%s'), 'operator moved master');
    f.h.db.raw.close();
  }
  {
    const f = fixture('revoked-during-check'), row = f.queue();
    await runner(f, { check: async () => { f.h.setItem(f.check, f.reviewer, { state: 'open' }); } }).tick();
    assert.match(f.state(row).detail!, /assigned reviewer/);
    f.assertPreserved();
    f.h.db.raw.close();
  }
  {
    const f = fixture('wrong-reviewed-tree');
    const tree = git(f.source, 'rev-parse', `${f.base}^{tree}`);
    f.approve(1, tree);
    const row = JSON.parse(callTool({ h: f.h, staffId: f.manager }, 'land_request', { ...f.args, tree })) as Landing;
    await runner(f).tick();
    assert.match(f.state(row).detail!, /does not match the reviewed base and tree/);
    f.assertPreserved();
    f.h.db.raw.close();
  }
  {
    const f = fixture('failed-check'), row = f.queue();
    await runner(f, { check: async () => { throw new Error('npm test failed\nfixture output tail'); } }).tick();
    assert.equal(f.state(row).state, 'failed');
    assert.match(f.state(row).detail!, /fixture output tail/);
    f.assertPreserved();
    assert.equal(f.h.inbox(f.manager).filter(item => item.type === 'landing.failed').length, 1);
    f.h.db.raw.close();
  }
  for (const collision of ['new-file', 'ignored.dat']) {
    const f = fixture(collision), row = f.queue();
    writeFileSync(join(f.target, collision), 'do not overwrite');
    await runner(f).tick();
    assert.equal(f.state(row).state, 'failed', collision);
    assert.match(f.state(row).detail!, /would be overwritten/);
    assert.equal(content(join(f.target, collision)), 'do not overwrite');
    f.assertPreserved();
    f.h.db.raw.close();
  }
  {
    const f = fixture('publication-recovery'), row = f.queue();
    git(f.target, 'fetch', f.source, f.commit);
    recordLanding(f.h, row, 'publishing', 'Fixture publication intent', f.commit);
    git(f.target, 'read-tree', '-m', '-u', f.base, f.commit);
    await runner(f).tick();
    assert.equal(f.state(row).state, 'failed');
    f.assertPreserved();
    f.h.db.raw.close();
  }
  {
    const f = fixture('serialization'), row = f.queue();
    let release!: () => void, entered!: () => void;
    const seen = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    let restartAttempts = 0, checks = 0;
    const host = runner(f, { check: async () => { checks++; entered(); await hold; }, restart: async () => {
      restartAttempts++;
      throw new Error('stub waiter failed before ready');
    } });
    const other = runner(f, { check: async () => { checks++; } });
    const tick = host.tick();
    try {
      await Promise.race([seen, tick]);
      assert.equal(checks, 1, 'the first landing reached the check fixture');
      await other.tick();
      assert.equal(checks, 1);
      assert.equal(f.state(row).state, 'checking');
    } finally {
      release();
      await tick;
    }
    assert.equal(f.state(row).state, 'restart_pending', f.state(row).detail!);
    assert.equal(git(f.target, 'rev-parse', 'HEAD'), f.commit);
    assert.equal(content(join(f.target, 'tracked')), 'reviewed');
    assert.equal(content(join(f.target, 'seed.log')), 'untracked');
    assert.equal(content(join(f.target, 'data', 'retained')), 'user data');
    await host.tick();
    await host.tick();
    assert.equal(restartAttempts, 1);
    assert.equal(f.state(row).state, 'restart_failed');
    f.h.db.raw.close();
    const reopened = new DB(f.dbPath);
    opened.add(reopened);
    f.h = new Harness(reopened);
    const successor = runner(f);
    await successor.tick();
    assert.equal(f.h.db.get<Landing>('SELECT * FROM landings WHERE id=?', row.id)?.state, 'succeeded');
    assert.equal(f.h.db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE type='landing.succeeded'")?.n, 1);
    f.h.db.raw.close();
  }
  {
    const actions: string[] = [];
    await assert.rejects(restartServe(async () => { throw new Error('spawn'); }, async () => { actions.push('stop'); }), /spawn/);
    assert.equal(actions.length, 0);
    await assert.rejects(restartServe(async () => ({
      arm: async () => { actions.push('arm'); throw new Error('handshake'); },
      cancel: () => { actions.push('cancel'); },
    }), async () => { actions.push('stop'); }), /handshake/);
    assert.deepEqual(actions, ['arm', 'cancel']);
    await restartServe(async () => ({
      arm: async () => { actions.push('ready'); }, cancel: () => { actions.push('cancel'); },
    }), async () => { actions.push('stop'); });
    assert.deepEqual(actions, ['arm', 'cancel', 'ready', 'stop']);
    // Exercise the real waiter handshake with a harmless fake serve. Cancel while
    // the current PID is alive, so the fake command must never execute.
    const log = join(home, 'logs', 'host-serve.out.log');
    const waiter = await prepareServeRestart(home, {
      execPath: process.execPath, execArgv: [], argv: ['-e', "console.log('FAKE SERVE STARTED')"], cwd: tempParent, env: process.env,
    });
    try {
      await waiter.arm();
      assert.match(content(log), /waiter ready/);
      assert.doesNotMatch(content(log), /FAKE SERVE STARTED/);
    } finally { waiter.cancel(); }
  }
  {
    const replacementHome = join(home, 'restart');
    const log = join(replacementHome, 'logs', 'host-serve.out.log');
    const proof = join(home, 'replacement.json'), replacementScript = join(home, 'replacement.mjs');
    writeFileSync(replacementScript, `
      import { writeFileSync } from 'node:fs';
      writeFileSync(process.env.T125_PROOF, JSON.stringify({ args: process.argv.slice(2), flags: process.execArgv, cwd: process.cwd() }));
    `);
    const old = spawn(process.execPath, ['--input-type=module', '-e', `
      import { prepareServeRestart } from ${JSON.stringify(new URL('../src/landing-restart.ts', import.meta.url).href)};
      const waiter = await prepareServeRestart(${JSON.stringify(replacementHome)}, {
        execPath: process.execPath, execArgv: ['--no-warnings'], argv: [${JSON.stringify(replacementScript)}, 'serve', 'a spaced argument'],
        cwd: process.cwd(), env: process.env,
      });
      await waiter.arm();
      process.once('message', command => {
        if (command === 'cancel') waiter.cancel();
        process.exit(0);
      });
      process.send('ready');
    `], { cwd: tempParent, env: { ...process.env, T125_PROOF: proof }, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(old, 'close');
    const ready = AbortSignal.timeout(8000);
    try {
      const reply = await Promise.race([once(old, 'message', { signal: ready }), exited]);
      assert.equal(reply[0], 'ready', 'the old fixture sent readiness before exiting');
      await delay(250);
      assert.equal(existsSync(proof), false, 'successor waits while the old PID is alive');
      old.send('exit');
      assert.equal((await exited)[0], 0);
      for (let attempts = 0; !content(log).includes('Replacement serve exited: 0') && attempts < 100; attempts++) await delay(50);
      assert.match(content(log), /Replacement serve exited: 0/);
      assert.deepEqual(JSON.parse(content(proof)), { args: ['serve', 'a spaced argument'], flags: ['--no-warnings'], cwd: tempParent });
      assert.match(content(log), /Old PID exited/);
    } finally {
      if (old.connected) {
        old.send('cancel', () => {});
        await Promise.race([exited, delay(1000, undefined, { ref: false })]);
      }
      if (old.exitCode === null && old.signalCode === null) old.kill();
      await exited;
    }
  }
  console.log('PASS landings: exact linear head and transition merge, history and authority refusal, checkout protection, rollback and durable restart');
} finally {
  await cleanupFixtures();
}
