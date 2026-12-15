// T-283: offline regression for the held process fixture's driver setup (test/held/host-ownership-process.ts), up to its first
// spawn. The driver runs only in HARNESS_T283_PROCESS_RUN=preflight mode, which creates its temp root, imports src/, checks the
// default company, a case home and the child environment, then tears down. It never spawns a child or binds an endpoint.
// It starts from a hostile shell environment (a non-temp HARNESS_HOME and live-looking session identity), the class of failure
// that stopped the D-146 Windows attempt before any case (V-875).
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = join(import.meta.dirname, 'held', 'host-ownership-process.ts');
const scratch = disposableHome('t283-preflight-test-');
let checks = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
const runRoots = () => new Set(readdirSync(tmpdir()).filter(n => /^t283-[0-9a-f]{12}-/.test(n)));
const hostile = {
  HARNESS_HOME: join(import.meta.dirname, '..', 'data'),   // the checkout's data/: refused under the fixture marker
  HARNESS_COMPANY: 'live-company', HARNESS_SESSION: '1', HARNESS_TOKEN: 'not-a-real-token', HARNESS_LAND_SOURCE: 'unused',
};
// NODE_OPTIONS (any case) is scrubbed: a preload would run before the fixture's guards.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'NODE_OPTIONS'));
const driver = (env: NodeJS.ProcessEnv, args: string[] = []) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fixture, ...args],
  { env: { ...inherited, ...hostile, ...env }, encoding: 'utf8', timeout: 60_000, windowsHide: true });

try {
  {
    const results = join(scratch, 'results');
    const r = driver({ HARNESS_T283_PROCESS_RUN: 'preflight', HARNESS_T283_RESULTS: results });
    assert.equal(r.status, 0, `preflight exit 0\n${r.stdout}\n${r.stderr}`);
    const files = readdirSync(results);
    assert.equal(files.length, 1);
    const report = JSON.parse(readFileSync(join(results, files[0]), 'utf8'));
    assert.equal(report.mode, 'preflight');
    assert.equal(report.ok, true);
    assert.deepEqual(report.results, [{ case: 'driver-setup', status: 'pass' }]);
    assert.deepEqual(report.processes, [], 'nothing spawned');
    assert.equal(report.fixtureSha256, createHash('sha256').update(readFileSync(fixture)).digest('hex'));
    assert.equal(report.teardown.rootRemoved, true);
    assert.ok(report.root && !existsSync(report.root), 'run root removed');
    assert.ok(report.setup.defaultHome.startsWith(report.root), 'driver default company inside the run root, not the inherited HARNESS_HOME');
    assert.ok(!report.setup.childEnvKeys.some((k: string) => /^HARNESS_(COMPANY|SESSION|TOKEN|LAND_)/.test(k)), 'no inherited identity in child env');
    ok('preflight from a hostile shell: setup passes, nothing spawned, root removed, results written');
  }
  {
    const before = runRoots();
    const r = driver({ HARNESS_T283_PROCESS_RUN: '', HARNESS_T283_RESULTS: join(scratch, 'unrouted') });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /HELD/);
    assert.ok(!existsSync(join(scratch, 'unrouted')));
    assert.deepEqual(runRoots(), before);
    ok('unrouted: refused with exit 2 before creating anything');
  }
  {
    // A child role in preflight would import src/ and acquire the endpoint: refused before either. The home is a fresh temp dir
    // that must stay untouched (no host.owner, no DB).
    const home = disposableHome('t283-preflight-role-');
    try {
      for (const role of ['own', 'seed-running', 'seed-turn']) {
        const r = driver({ HARNESS_T283_PROCESS_RUN: 'preflight', HARNESS_T283_RESULTS: join(scratch, 'role'), HARNESS_HOME: home }, [role, home]);
        assert.equal(r.status, 2, `${role}: ${r.stderr}`);
        assert.match(r.stderr, /child roles are refused/);
      }
      assert.deepEqual(readdirSync(home), [], 'no owner record or DB written');
      assert.ok(!existsSync(join(scratch, 'role')));
    } finally { rmSync(home, { recursive: true, force: true }); }
    ok('preflight with a child role: refused with exit 2 before any import or acquisition');
  }
  {
    const before = runRoots();
    const r = driver({ HARNESS_T283_PROCESS_RUN: 'preflight', HARNESS_T283_RESULTS: 'relative-results' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /must be an absolute directory/);
    assert.deepEqual(runRoots(), before);
    ok('relative results directory: refused with exit 2 before creating anything');
  }
  {
    // A setup step fails inside the try (the results path is a file): teardown still runs and the outcome is reported.
    const blocker = join(scratch, 'blocker');
    writeFileSync(blocker, '');
    const before = runRoots();
    const r = driver({ HARNESS_T283_PROCESS_RUN: 'preflight', HARNESS_T283_RESULTS: join(blocker, 'results') });
    assert.equal(r.status, 1);
    const reported = JSON.parse(r.stderr.trim().split('\n').at(-1)!);
    assert.equal(reported.results[0].case, 'driver-setup');
    assert.equal(reported.results[0].status, 'fail');
    assert.equal(reported.ok, false);
    assert.deepEqual(runRoots(), before, 'no run root left behind');
    ok('setup failure inside the try: reported on stderr, exit 1, nothing left behind');
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`${checks} checks passed`);
