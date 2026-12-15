// T-283: in-process CI coverage for the held process fixture's child roles and case checks (test/held/host-ownership-process.ts).
// Each role body (test/fixtures/ownership-roles.ts) runs here exactly as the held child runs it, on a disposable temp home,
// with fixtureHostOwnership instead of the OS endpoint: no endpoint is bound and no process is spawned. Reports are JSON
// round-tripped as over IPC, and cases 3-7 are checked with the same functions the held driver uses. A "kill" is simulated by
// stopping the Host's timer, releasing the handle and closing the DB without the clean handoff.
// What only the held run can show: real exclusive acquisition and refusal, the kernel freeing the endpoint on SIGKILL, IPC,
// the detached grandchild, and the child's new Harness() on DEFAULT_COMPANY = its case home (here each home gets its own DB).
// The process runs under the held child's allowlisted environment (fixtureChildEnv), so env-dependent setup matches.
import { disposableHome, FIXTURE_MARKER } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkCleanSuccessor, checkForeignRecord, checkHeldAfterCleanRestart, checkRetainedHandoff, checkSeededTurn, checkUncleanRecovery,
  fixtureChildEnv, ROLES, startRole, type Role,
} from './fixtures/ownership-roles.ts';

const root = disposableHome('t283-roles-');
// The held child's environment, before any src/ import: allowlisted essentials, temp HOME and provider config dirs, and a
// HARNESS_HOME inside the disposable root (DEFAULT_COMPANY resolves there).
const scratch = join(root, 'env'); mkdirSync(scratch);
const childEnv = fixtureChildEnv(process.env, FIXTURE_MARKER, join(root, 'default'), scratch);
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, childEnv);
const { CompanyContext } = await import('../src/company.ts');
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { fixtureHostOwnership, ownershipEndpoint, readPriorOwner } = await import('../src/host-ownership.ts');

let checks = 0, n = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
const live: { close(): Promise<void> }[] = [];
const homeFor = (name: string) => { const home = join(root, `${name}-${++n}`); mkdirSync(home); return home; };
const proof = (home: string) => readPriorOwner(new CompanyContext(home)).proof;

/** A role as the held child runs it, after acquisition; `max` is the child's argv[4]. */
async function role(name: Role, home: string, max = 0, spawnGrandchild?: () => void) {
  const context = new CompanyContext(home);
  const h = new Harness(new DB(context));
  const host = new Host(h, { maxConcurrent: max, debounceMs: 0, log: () => {} });
  const ownership = fixtureHostOwnership(context);
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await Promise.all(host['tasks'] ?? []); h.db.raw.close(); };
  /** SIGKILL: no stop, no handoff; the endpoint is freed. */
  const kill = async () => { host['stopping'] = true; clearInterval(host['timer']); host['timer'] = undefined; await ownership.release(); await close(); };
  live.push({ close: kill });   // registered before the role runs, so a setup failure still closes its DB
  const handle = await startRole(name, { h, host, ownership, readPriorOwner, spawnGrandchild });
  return {
    report: JSON.parse(JSON.stringify(handle.report)), host, kill,
    /** The 'stop' IPC message: graceful stop, then the child closes its DB and exits. */
    stop: async () => { await handle.stop(); await ownership.release(); await close(); },
  };
}

try {
  // Every role starts, seeds and reports on a fresh disposable home, as each held child must before it can report.
  for (const name of ROLES) {
    const r = await role(name, homeFor(`role-${name}`));
    assert.equal(r.report.owner, true, `${name} reports ownership`);
    assert.equal(r.report.prior, 'missing', `${name}: a fresh home has no prior owner`);
    assert.match(r.report.nonce, /^[0-9a-f-]{16,}$/i);
    if (name !== 'own') assert.ok(Number.isInteger(r.report.sid), `${name} reports its seeded session`);
    if (name === 'seed-running') {
      await assert.rejects(r.stop(), /only ever killed/);   // the driver never stops it gracefully
      await r.kill();
    } else await r.stop();
  }
  ok('each child role (own, seed-running, seed-turn) seeds and reports on a fresh disposable home');

  { // case 3: killed-reacquire+unsafe-recovery
    const home = homeFor('kill');
    const seeded = await role('seed-running', home);
    await seeded.kill();
    const second = await role('own', home, 1);
    checkUncleanRecovery(second.report, seeded.report.sid);
    await second.stop();
    const third = await role('own', home, 1);
    checkHeldAfterCleanRestart(third.report, seeded.report.sid);
    await third.stop();
    ok('case 3 in-process: unclean exit holds row and claim; a later clean restart keeps the hold');
  }
  { // case 4: clean-restart
    const home = homeFor('clean');
    const a = await role('seed-turn', home);
    checkSeededTurn(a.report);
    await a.stop();
    checkRetainedHandoff(home, a.report, proof);
    const b = await role('own', home);
    checkCleanSuccessor(home, b.report, a.report);
    await b.stop();
    ok('case 4 in-process: seeded turn stops cleanly; successor accepts the nonce-bound proof and requeues once');
  }
  { // case 5: foreign-nonce, with the positive control
    const home = homeFor('foreign');
    const a = await role('own', home);
    const request = join(home, 'host.restart');
    writeFileSync(request, JSON.stringify({ pid: process.pid, nonce: 'someone-else' }));
    a.host.tick(); a.host.tick();
    assert.ok(existsSync(request), 'foreign request left in place');
    writeFileSync(request, JSON.stringify({ pid: process.pid, nonce: a.report.nonce }));
    a.host.tick();
    assert.ok(!existsSync(request), 'own-nonce request consumed');
    await a.stop();
    checkForeignRecord(home, proof);
    ok('case 5 in-process: foreign request ignored and kept, own-nonce request consumed, foreign record classified');
  }
  { // case 6: child-not-inherit (the grandchild itself is held-run only)
    const home = homeFor('child');
    let spawned = 0;
    const seeded = await role('seed-running', home, 0, () => { spawned++; });
    assert.equal(spawned, 1, 'grandchild spawned once, after the seeded state exists');
    await seeded.kill();
    const b = await role('own', home);
    assert.ok(b.report.owner);
    assert.equal(b.report.holds.length, 1, 'its session is held, not requeued');
    await b.stop();
    ok('case 6 in-process: grandchild hook runs once after seeding; the next owner holds the session');
  }
  { // case 7: home-aliases (the refusal itself is held-run only)
    const home = homeFor('alias');
    const alias = join(root, 'alias-link');
    symlinkSync(home, alias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const platform of ['win32', 'linux'] as const)
      if (platform === process.platform) assert.equal(ownershipEndpoint(alias, platform), ownershipEndpoint(home, platform), 'link maps to the same endpoint');
    if (process.platform === 'win32') assert.equal(ownershipEndpoint(home.toUpperCase(), 'win32'), ownershipEndpoint(home, 'win32'), 'case-insensitive');
    new CompanyContext(alias);   // the alias child constructs its context before acquisition: it must not throw
    ok('case 7 in-process: a link (and on Windows a differently cased path) maps to the same endpoint');
  }
} finally {
  for (const x of live) await x.close().catch(() => {});
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(`all ${checks} held fixture role checks passed`);
