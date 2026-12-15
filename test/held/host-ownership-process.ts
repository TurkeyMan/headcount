// T-283 HELD process/native fixture. It is kept in test/held/, outside the landing runner's non-recursive test/*.ts discovery.
// It exercises the OS ownership primitive (Windows named pipe, Linux abstract unix socket) with real processes on disposable
// homes. Not part of `npm test`. Run only once routed, one attempt per platform:
//   HARNESS_T283_PROCESS_RUN=1 HARNESS_T283_RESULTS=<absolute dir outside temp> node --disable-warning=ExperimentalWarning test/held/host-ownership-process.ts
// Model-free: no provider is ever called. Stub runtimes only; CLI accounts are neutralised before the daemon starts.
//
// Guarantees:
// - Homes: one run root from mkdtemp in the OS temp dir, named with a random run ID, and a fresh mkdtemp home per case inside it.
//   Each home's realpath is unique, so each endpoint key is unique and cannot equal a live home's. The fixture marker makes
//   every CompanyContext refuse a home outside the temp dir.
// - Environment: every child gets an allowlisted environment (process essentials, the fixture marker and its own temp home,
//   and temp HOME/config dirs). Nothing else is inherited: no HARNESS_HOME/COMPANY/SESSION/TOKEN, no landing, follower or
//   deployment controls (HARNESS_LAND_*, HARNESS_FOLLOW_GITHUB, HARNESS_GITHUB_*), and no NODE_OPTIONS preloads.
// - Processes (test/fixtures/process-tracker.ts): direct children are signalled only through their ChildProcess handle, and
//   only before their exit has been observed, so a reused PID is never signalled. The one detached grandchild is never
//   signalled: it terminates itself (stop file, directory gone, or a 90 s cap) and teardown is verified from its exit marker.
//   The spawner writes an intent marker before spawning, so a grandchild is accounted for even if its spawner fails before
//   reporting.
// - Waits are bounded: 20 s for a child's report, 20 s for a graceful stop, 10 s for teardown.
// - Setup: after the results-directory precondition, every step (temp root, HARNESS_HOME, src/ imports, setup checks) runs inside
//   the try, so a setup failure still writes results.json and tears down. Inherited HARNESS_* variables other than the fixture
//   marker and HARNESS_T283_* are removed before any src/ import. HARNESS_T283_PROCESS_RUN=preflight runs that setup and its
//   checks, then teardown, and never spawns a process or binds an endpoint; a child-role invocation in preflight is refused
//   before any src/ import. test/held-fixture-preflight.ts runs it in CI.
// - A refused child exits only after its report is flushed, and the driver waits on 'close' (which follows every IPC message).
// - Stop on first failure: the remaining cases are recorded as "not run". There are no retries.
// - Teardown runs in `finally`, even after a failed assertion. It kills owned children by handle and waits for their exits,
//   stops and verifies the grandchild, and removes the run root only if every process is verified gone. Otherwise the run
//   root is preserved as evidence and the run is marked uncertain. results.json goes to HARNESS_T283_RESULTS with
//   per-case outcome, errors, the process event log and the teardown verification. The exit code is nonzero on any failure
//   or teardown uncertainty.
//
// Cases, each on its own home:
//   1. concurrent-starts  8 children race acquireHostOwnership + Host.start: exactly one owner, every loser refused, and the
//                          DB/owner files unchanged after the decision.
//   2. cli-loser           a second `cli.ts daemon` on a home owned by a live `cli.ts daemon` exits 1 with the ownership refusal;
//                          harness.db/-wal/-shm/host.owner are byte-identical (no DB open or migration by the loser).
//   3. killed-reacquire    an owner with a running session and a claimed notice is killed; a new child acquires at once and
//                          holds the row and claim untouched (proof 'unclean'). Then a graceful stop and a third owner: still
//                          held, claim kept, still counted.
//   4. clean-restart       an owner with a real (stub-runtime) running turn and a claimed steer stops gracefully. Between owners,
//                          the retained record is a clean handoff bound to that owner's nonce. The successor reports that it
//                          accepted the proof as 'clean' and superseded the record with its own nonce (consumed): the session
//                          is queued with its work and the steer once, there are no claims and no holds.
//   5. foreign-nonce       the live owner ignores a restart request carrying another nonce and leaves it in place across at
//                          least two polls, then consumes one carrying its own nonce (positive control: its ticks run); a
//                          clean record carrying another nonce is classified 'foreign'.
// Child-role bodies (seeding, stub runtimes, report, stop) and the case checks live in test/fixtures/ownership-roles.ts and
// run in-process in CI (test/held-fixture-roles.ts) under the same allowlisted environment; only acquisition differs here.
//   6. child-not-inherit   an owner spawns a long-lived grandchild and is killed. The grandchild is still alive (fresh heartbeat),
//                          yet a new owner acquires at once, and the session is held.
//   7. home-aliases        a junction/symlink to the same home (and on Windows, a differently cased path) is refused.
// Recorded limits, not tested: older binaries never take the lock; macOS and other platforms are refused; Linux abstract
// names are per network namespace.
import { disposableHome, FIXTURE_MARKER } from '../fixtures/disposable-home.ts';
import { OwnedProcesses, exitWithin, grandchildAlive, grandchildIntent, grandchildScript, stopGrandchild } from '../fixtures/process-tracker.ts';
import type { GrandchildTeardown } from '../fixtures/process-tracker.ts';
// Type-only src/ imports: loading it never builds DEFAULT_COMPANY. The same checks run in-process in test/held-fixture-roles.ts.
import { checkCleanSuccessor, checkForeignRecord, checkHeldAfterCleanRestart, checkRetainedHandoff, checkSeededTurn,
  checkUncleanRecovery, fixtureChildEnv } from '../fixtures/ownership-roles.ts';
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const mode = process.env.HARNESS_T283_PROCESS_RUN;   // '1': the routed run; 'preflight': driver setup and teardown only, no child spawned
if (mode !== '1' && mode !== 'preflight') {
  console.error('HELD: T-283 process/native ownership fixture. Set HARNESS_T283_PROCESS_RUN=1 only where held process execution is routed.');
  process.exit(2);
}
if (process.platform !== 'win32' && process.platform !== 'linux') throw new Error(`Unsupported platform ${process.platform}`);

const self = import.meta.filename;
const role = process.argv[2];
// Preflight is the driver's setup only: a role (child) invocation would import src/ and acquire the OS endpoint. Refuse it first.
if (mode === 'preflight' && role !== undefined) {
  console.error('HELD: preflight runs the driver only; child roles are refused.');
  process.exit(2);
}

// ── child roles ──
if (role) {
  const home = process.argv[3];
  const { CompanyContext } = await import('../../src/company.ts');
  const { acquireHostOwnership, HostOwnershipRefused, readPriorOwner } = await import('../../src/host-ownership.ts');
  let ownership;
  try { ownership = await acquireHostOwnership(new CompanyContext(home)); }
  catch (error) {
    // process.send is asynchronous: exit only once the report is flushed, or the driver sees an exit without a report.
    const report = { refused: error instanceof HostOwnershipRefused, message: (error as Error).message };
    if (process.send) process.send(report, () => process.exit(3)); else process.exit(3);
    await new Promise<never>(() => {});
    throw new Error('unreachable');
  }
  const { Harness } = await import('../../src/harness.ts');
  const { Host } = await import('../../src/host.ts');
  const { startRole, ROLES } = await import('../fixtures/ownership-roles.ts');
  if (!(ROLES as readonly string[]).includes(role)) throw new Error(`unknown role ${role}`);
  const h = new Harness();
  const host = new Host(h, { maxConcurrent: Number(process.argv[4] ?? 0), debounceMs: 0, log: () => {} });
  const gc = process.argv.find(a => a.startsWith('--spawn-child='))?.slice('--spawn-child='.length);
  // The same role body test/held-fixture-roles.ts runs in-process in CI; only the acquisition above differs.
  const { report, stop } = await startRole(role as typeof ROLES[number], { h, host, ownership, readPriorOwner,
    spawnGrandchild: gc ? () => {
      grandchildIntent(gc);   // before spawning: the driver accounts for it even if this process dies right after
      spawn(process.execPath, ['-e', grandchildScript, gc], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env }).unref();
    } : undefined });
  process.send?.(report);
  process.on('message', message => {
    if (message === 'stop') void (async () => { await stop(); h.db.raw.close(); process.exit(0); })();
  });
  process.on('disconnect', () => process.exit(4));   // the driver is gone: never outlive it
  setInterval(() => {}, 1000);
} else {
  // ── driver ──
  // Precondition only: nothing has been created yet, and without a results directory there is nowhere to report.
  const resultsDir = process.env.HARNESS_T283_RESULTS;
  if (!resultsDir || !isAbsolute(resultsDir)) {
    console.error('HARNESS_T283_RESULTS must be an absolute directory outside the temp homes');
    process.exit(2);
  }
  const runId = randomBytes(6).toString('hex');
  // The operator's shell identity never reaches src/ module load (DEFAULT_COMPANY reads HARNESS_HOME/HARNESS_COMPANY) or a child.
  for (const key of Object.keys(process.env))
    if (/^HARNESS_/i.test(key) && key !== FIXTURE_MARKER && !/^HARNESS_T283_/i.test(key)) delete process.env[key];
  // Every step that creates or imports anything runs inside the try below, so a failure still reaches teardown and results.json.
  let root: string | undefined;
  let scratch!: string;
  const homeFor = (name: string) => mkdtempSync(join(root!, `${name}-`));
  /** Bounded stdout/stderr tails per child, for diagnosis in results.json. Draining also keeps a chatty child from blocking. */
  const output: Record<string, string> = {};
  const capture = <T extends ChildProcess>(p: T, label: string): T => {
    const key = `${label} pid ${p.pid}`;
    output[key] = '';
    for (const s of [p.stdout, p.stderr]) s?.on('data', d => { output[key] = (output[key] + d).slice(-4000); });
    return p;
  };
  // Allowlisted environment: process essentials only, plus this fixture's marker, home and temp user/config directories.
  const childEnv = (home: string, extra: NodeJS.ProcessEnv = {}) => fixtureChildEnv(process.env, FIXTURE_MARKER, home, scratch, extra);
  const owned = new OwnedProcesses();
  const grandchildren: string[] = [];
  const noSpawnInPreflight = () => { if (mode === 'preflight') throw new Error('preflight never spawns a process'); };
  const start = (role: string, home: string, ...extra: string[]) => { noSpawnInPreflight(); return capture(owned.track(fork(self, [role, home, ...extra],
    { env: childEnv(home), execArgv: ['--disable-warning=ExperimentalWarning'], silent: true }), `${role}:${home}`), role); };
  /** The child's first IPC message, bounded; fails if it closes first. 'close' follows every IPC message, unlike 'exit'. */
  const first = (p: ChildProcess) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error(`pid ${p.pid}: no report within 20s`)); }, 20_000);
    const message = (m: unknown) => { cleanup(); resolve(m); };
    const close = (code: number | null) => { cleanup(); reject(new Error(`pid ${p.pid} exited (${code}) before reporting`)); };
    const cleanup = () => { clearTimeout(timer); p.off('message', message); p.off('close', close); };
    p.once('message', message); p.once('close', close);
  });
  /** A reporting role that exits with code 3 when refused reports first, then exits. */
  const refusal = async (p: ChildProcess) => { const r = await first(p); await exitWithin(p, 20_000); return r; };
  const stop = async (p: ChildProcess) => { p.send('stop'); await exitWithin(p, 20_000); };
  const kill = async (p: ChildProcess) => { assert.ok(owned.signal(p), `pid ${p.pid} still owned`); await exitWithin(p, 20_000); };
  const digest = (path: string) => existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
  const homeState = (home: string) => ['harness.db', 'harness.db-wal', 'harness.db-shm', 'host.owner'].map(f => [f, digest(join(home, f))]);
  const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
  const runCli = (home: string, args: string[], env: NodeJS.ProcessEnv) => { noSpawnInPreflight(); return capture(owned.track(spawn(process.execPath,
    ['--disable-warning=ExperimentalWarning', cli, ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }), `cli ${args[0]}:${home}`), `cli ${args[0]}`); };
  let CompanyContext!: typeof import('../../src/company.ts').CompanyContext;
  let readPriorOwner!: typeof import('../../src/host-ownership.ts').readPriorOwner;
  const proof = (home: string) => readPriorOwner(new CompanyContext(home)).proof;

  const cases: [string, () => Promise<void>][] = [
    ['concurrent-starts', async () => {
      const home = homeFor('race');
      const racers = Array.from({ length: 8 }, () => start('own', home));
      const results = await Promise.all(racers.map(first));
      assert.equal(results.filter(r => r.owner).length, 1, 'exactly one owner');
      assert.ok(results.filter(r => !r.owner).every(r => r.refused), 'every loser refused');
      await Promise.all(racers.filter((_, i) => !results[i].owner).map(p => exitWithin(p, 20_000)));
      const after = homeState(home);
      await delay(500);
      assert.deepEqual(homeState(home), after, 'nothing written by losers after the decision');
      await stop(racers[results.findIndex(r => r.owner)]);
    }],
    ['cli-loser', async () => {
      const home = homeFor('cli');
      const env = childEnv(home, { HARNESS_CODEX_BIN: join(scratch, 'fixture-codex.cjs') });
      writeFileSync(env.HARNESS_CODEX_BIN!, 'process.exit(0);\n');
      const init = runCli(home, ['init', '--company-name', 'Fixture', '--me', 'boss'], env);
      await exitWithin(init, 30_000); assert.equal(init.exitCode, 0);
      // No provider: default accounts point at an unset key and a fixture Codex binary (as test/host-process.ts does).
      const db = new DatabaseSync(join(home, 'harness.db'));
      db.exec("UPDATE accounts SET kind='api_key_env', value='HARNESS_FIXTURE_UNUSED_CREDENTIAL' WHERE provider='claude' AND kind='default'");
      db.prepare("UPDATE accounts SET kind='config_dir', value=? WHERE provider='codex' AND kind='default'").run(join(scratch, 'codex-fixture'));
      db.close();
      const owner = runCli(home, ['daemon', '--max', '0'], env);
      for (let i = 0; i < 400 && !existsSync(join(home, 'host.alive')); i++) await delay(50);
      assert.ok(existsSync(join(home, 'host.alive')), 'owner daemon running');
      await delay(500);
      const before = homeState(home);
      const loser = runCli(home, ['daemon', '--max', '0'], env);
      let err = ''; loser.stderr!.on('data', d => err += d);
      await exitWithin(loser, 30_000);
      assert.equal(loser.exitCode, 1);
      assert.match(err, /Another process owns the Host/);
      assert.deepEqual(homeState(home), before, 'loser did not open, migrate or write');
      await kill(owner);
    }],
    ['killed-reacquire+unsafe-recovery', async () => {
      const home = homeFor('kill');
      const seeded = start('seed-running', home); const { sid } = await first(seeded);
      await kill(seeded);
      const second = start('own', home, '1'); const r2 = await first(second);
      checkUncleanRecovery(r2, sid);
      await stop(second);
      const third = start('own', home, '1'); const r3 = await first(third);
      checkHeldAfterCleanRestart(r3, sid);
      await stop(third);
    }],
    ['clean-restart', async () => {
      const home = homeFor('clean');
      const a = start('seed-turn', home); const ra = await first(a);
      checkSeededTurn(ra);
      await stop(a);
      checkRetainedHandoff(home, ra, proof);
      const b = start('own', home); const rb = await first(b);
      checkCleanSuccessor(home, rb, ra);
      await stop(b);
    }],
    ['foreign-nonce', async () => {
      const home = homeFor('foreign');
      const a = start('own', home); const ra = await first(a);
      const request = join(home, 'host.restart');
      writeFileSync(request, JSON.stringify({ pid: a.pid, nonce: 'someone-else' }));
      await delay(3_500);   // at least two 1.5 s polls
      assert.ok(existsSync(request), 'foreign request left in place');
      // Positive control: the same owner does consume a request addressed to its own nonce, so its ticks were running.
      // (The fixture Host has no onRestart, so consuming it only removes the file.)
      writeFileSync(request, JSON.stringify({ pid: a.pid, nonce: ra.nonce }));
      for (let i = 0; i < 100 && existsSync(request); i++) await delay(50);
      assert.ok(!existsSync(request), 'own-nonce request consumed');
      assert.equal(a.exitCode, null, 'owner still running');
      await stop(a);
      checkForeignRecord(home, proof);
    }],
    ['child-not-inherit', async () => {
      const home = homeFor('child');
      const gc = join(root!, `grandchild-${runId}`); grandchildren.push(gc);
      const seeded = start('seed-running', home, '0', `--spawn-child=${gc}`); await first(seeded);
      for (let i = 0; i < 100 && !grandchildAlive(gc); i++) await delay(50);
      assert.ok(grandchildAlive(gc), 'grandchild running');
      await kill(seeded);
      await delay(300);
      assert.ok(grandchildAlive(gc), 'grandchild survived its parent');
      const b = start('own', home); const rb = await first(b);
      assert.ok(rb.owner, 'a surviving child does not keep ownership');
      assert.equal(rb.holds.length, 1, 'its session is held, not requeued');
      await stop(b);
    }],
    ['home-aliases', async () => {
      const home = homeFor('alias');
      const alias = join(root!, `alias-link-${runId}`);
      symlinkSync(home, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const a = start('own', home); await first(a);
      assert.ok((await refusal(start('own', alias))).refused, 'a link to the same home maps to the same endpoint');
      if (process.platform === 'win32') assert.ok((await refusal(start('own', home.toUpperCase()))).refused, 'case-insensitive on Windows');
      await stop(a);
    }],
  ];

  const results: { case: string; status: 'pass' | 'fail' | 'not run'; ms?: number; error?: string }[] = [];
  let failed = false;
  let teardown: { survivors: number[]; grandchildren: (GrandchildTeardown | { state: 'uncertain'; detail: string })[]; rootRemoved: boolean;
    rootPreserved?: string; rmError?: string } | undefined;
  let setup: Record<string, unknown> = {};
  try {
    // Driver setup, everything up to the first spawn. Preflight runs exactly this and stops.
    try {
      mkdirSync(resultsDir, { recursive: true });
      root = disposableHome(`t283-${runId}-`);
      // Before any src/ import: DEFAULT_COMPANY resolves at module load and, under the fixture marker, must be inside the temp dir.
      // (D-146 Windows attempt at a0c0f9a stopped there: it fell back to the checkout's data/ and was refused. V-875.)
      process.env.HARNESS_HOME = join(root, 'driver-home');
      scratch = mkdtempSync(join(root, 'env-'));
      const company = await import('../../src/company.ts');
      ({ CompanyContext } = company);
      ({ readPriorOwner } = await import('../../src/host-ownership.ts'));
      // What the first case relies on, checked without spawning: the default company and a case home are disposable
      // temp homes under this run's root; a fresh home has no prior owner; a child environment carries only allowlisted keys.
      assert.ok(company.insideTemp(company.DEFAULT_COMPANY.home), 'driver default company is a temp home');
      assert.equal(company.canonicalHomeKey(company.DEFAULT_COMPANY.home), company.canonicalHomeKey(join(root, 'driver-home')));
      const probe = homeFor('preflight');
      assert.equal(readPriorOwner(new CompanyContext(probe)).proof, 'missing', 'a fresh case home has no prior owner');
      const env = childEnv(probe);
      const harnessKeys = Object.keys(env).filter(k => /^HARNESS_/i.test(k)).sort();
      assert.deepEqual(harnessKeys, [FIXTURE_MARKER, 'HARNESS_HOME', 'HARNESS_T283_PROCESS_RUN'].sort(), 'child HARNESS_* keys are allowlisted');
      assert.equal(env.HARNESS_HOME, probe);
      assert.ok(!('NODE_OPTIONS' in env), 'no NODE_OPTIONS preload reaches a child');
      setup = { defaultHome: company.DEFAULT_COMPANY.home, childEnvKeys: Object.keys(env).sort() };
      results.push({ case: 'driver-setup', status: 'pass' });
    } catch (error) { failed = true; results.push({ case: 'driver-setup', status: 'fail', error: String((error as Error).stack ?? error) }); }
    for (const [name, run] of mode === 'preflight' ? [] : cases) {
      if (failed) { results.push({ case: name, status: 'not run' }); continue; }
      const t = Date.now();
      try { await run(); results.push({ case: name, status: 'pass', ms: Date.now() - t }); console.log(`PASS ${name}`); }
      catch (error) { failed = true; results.push({ case: name, status: 'fail', ms: Date.now() - t, error: String((error as Error).stack ?? error) }); console.error(`FAIL ${name}`); }
    }
  } finally {
    const survivors = await owned.teardown(10_000);
    const gcs = await Promise.all(grandchildren.map(dir => stopGrandchild(dir, 10_000)
      .catch(e => ({ state: 'uncertain' as const, detail: `teardown check failed: ${e}` }))));
    const verified = survivors.length === 0 && gcs.every(g => g.state !== 'uncertain');
    teardown = { survivors, grandchildren: gcs, rootRemoved: root === undefined };   // no root: nothing was created
    if (root !== undefined) {
      if (verified) {
        try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { teardown.rmError = String(e); }
        teardown.rootRemoved = !existsSync(root);
      } else teardown.rootPreserved = root;   // uncertainty: keep the evidence, signal nothing further
    }
    const ok = !failed && verified && teardown.rootRemoved;
    const file = join(resultsDir, `t283-${process.platform}-${runId}.json`);
    try {
      writeFileSync(file, JSON.stringify({ fixture: 'T-283 host-ownership-process', mode, runId, platform: process.platform, node: process.version,
        pid: process.pid, fixtureSha256: createHash('sha256').update(readFileSync(self)).digest('hex'), root: root ?? null, setup, results,
        processes: owned.events, output, teardown, ok }, null, 2));
      console.log(`results: ${file} ok=${ok}`);
    } catch (error) {
      console.error(`results could not be written to ${file}: ${error}`);
      console.error(JSON.stringify({ runId, root: root ?? null, results, teardown, ok }));
      failed = true;
    }
    process.exitCode = ok && !failed ? 0 : 1;
  }
}
