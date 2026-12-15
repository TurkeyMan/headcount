// T-283: the child-role bodies of the held process fixture (test/held/host-ownership-process.ts), shared with the in-process CI
// regression (test/held-fixture-roles.ts). The held child acquires real OS ownership and passes it here; the regression passes
// fixtureHostOwnership on temp homes. Everything after acquisition (org, account and catalog seeding, sessions, the stub
// runtime, start, report, stop) is this code in both, so a role's setup preconditions fail in CI before they can fail a run.
// Only type imports from src/: importing this module must never load src/ (DEFAULT_COMPANY is built at company.ts load).
import type { Harness } from '../../src/harness.ts';
import type { Host } from '../../src/host.ts';
import type { HostOwnership, readPriorOwner as ReadPriorOwner } from '../../src/host-ownership.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedModelCatalog } from './model-catalog.ts';

/**
 * A held child's whole environment: process essentials from `base`, the fixture marker, its own temp home, and temp user and
 * provider config directories under `scratch`. Nothing else is inherited (no HARNESS_* identity, landing or deployment
 * controls, no NODE_OPTIONS). The CI regression runs its roles under this same environment.
 */
export function fixtureChildEnv(base: NodeJS.ProcessEnv, marker: string, home: string, scratch: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(base).filter(([k]) => /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SYSTEMDRIVE|OS|LANG|LC_ALL|NUMBER_OF_PROCESSORS|TEMP|TMP|TMPDIR)$/i.test(k))),
    [marker]: '1', HARNESS_T283_PROCESS_RUN: '1', HARNESS_HOME: home,
    HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
    CLAUDE_CONFIG_DIR: join(scratch, 'claude'), CODEX_HOME: join(scratch, 'codex'), ...extra,
  };
}

export const ROLES = ['own', 'seed-running', 'seed-turn'] as const;
export type Role = typeof ROLES[number];
export type RoleDeps = {
  h: Harness; host: Host; ownership: HostOwnership; readPriorOwner: typeof ReadPriorOwner;
  /** seed-running only: start the detached grandchild once the seeded state exists (held run only). */
  spawnGrandchild?: () => void;
};
export type RoleHandle = { report: Record<string, any>; stop(): Promise<void> };

/**
 * Model-free on every role: both runtimes are stubbed before start, so nothing a Host schedules can reach a provider.
 * The fresh home has the default 'claude' and 'codex' accounts and no confirmed catalog; queuePrompt needs a confirmed
 * account/model pair, so the claude default gets a signed-in fixture catalog (as the in-process tests do).
 */
export async function startRole(role: Role, { h, host, ownership, readPriorOwner, spawnGrandchild }: RoleDeps): Promise<RoleHandle> {
  if (!ROLES.includes(role)) throw new Error(`unknown role ${role}`);
  host['usageDue'] = Infinity;
  let turn: Promise<void> | undefined;
  const refuseRuntime = async () => ({ error: 'fixture: no provider runtime in this role' });
  host['runClaude'] = refuseRuntime;
  host['runCodex'] = refuseRuntime;
  const org = () => {
    if (h.positions().length) return;
    h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
    h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
    h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
    h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
  };
  const queue = (text: string) => { org(); seedModelCatalog(h, 'claude', 'claude-opus-5-5'); return h.queuePrompt(h.staff('agent').id, text); };
  const prior = readPriorOwner(h.context);   // what this successor is about to accept or refuse, read before start
  const report = (extra: Record<string, unknown> = {}) => ({ owner: true, prior: prior.proof, priorNonce: prior.prior?.nonce ?? null,
    nonce: JSON.parse(readFileSync(join(h.context.home, 'host.owner'), 'utf8')).nonce,
    sessions: h.db.all('SELECT id,status,prompt,active_prompt FROM sessions'), holds: h.db.all('SELECT * FROM host_recovery_holds'),
    claims: h.db.all('SELECT id,claimed_session,delivered_at,body FROM notices WHERE claimed_session IS NOT NULL'),
    notices: h.db.all('SELECT id,claimed_session,delivered_at,body FROM notices'), ...extra });

  if (role === 'seed-running') {
    // A running row with a claimed notice, as a crashed runtime would leave it.
    const sid = queue('fixture work');
    host.start(ownership);
    h.db.run("UPDATE sessions SET status='running', active_prompt=? WHERE id=?", JSON.stringify({ text: 'fixture work', convs: [] }), sid);
    h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [h.staff('agent').id], summary: 'claimed' });
    h.takeNotices(h.staff('agent').id, sid);
    spawnGrandchild?.();
    // Only ever killed: its running row has no live runtime, so a graceful stop's drain check rightly refuses the clean marker.
    return { report: report({ sid }), stop: async () => { throw new Error('seed-running is only ever killed (its running row has no runtime to drain)'); } };
  }
  if (role === 'seed-turn') {
    // A real turn through runTurn with a stub runtime that runs until aborted, plus a steer it has claimed.
    const sid = queue('fixture turn work');
    h.db.run("UPDATE sessions SET runtime='claude', account_id=?, model='claude-opus-5-5', sdk_session_id='fixture-native', token='fixture-token' WHERE id=?",
      h.account('claude').id, sid);
    const steers: string[] = [];
    let started!: () => void;
    const running = new Promise<void>(r => { started = r; });
    host['runClaude'] = async () => await new Promise<any>(resolve => {
      host['running'].set(sid, {
        abort: () => setTimeout(() => resolve({ error: 'aborted by host', unanswered: steers }), 20),
        steer: async (_t: string, _u: boolean, prompt: string) => { steers.push(prompt); return true; },
      });
      started();
    });
    host.start(ownership);
    turn = host.runTurn(sid);
    await Promise.race([running, turn.then(() => { throw new Error('seed-turn: the turn ended before the stub runtime started'); })]);
    h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [h.staff('agent').id], summary: 'seeded steer' });
    host.tick(); await Promise.resolve();
    return { report: report({ sid }), stop: async () => { await host.stop(0); await turn; } };
  }
  host.start(ownership);
  return { report: report(), stop: async () => { await host.stop(0); } };
}

// ── case checks, shared by the held driver (on IPC reports) and the CI regression (on the same reports, JSON round-tripped) ──
type Report = Record<string, any>;
const ownerRecord = (home: string) => JSON.parse(readFileSync(join(home, 'host.owner'), 'utf8'));
/** Case 3, first successor after an unclean exit: the row and claim are held untouched, proof 'unclean'. */
export function checkUncleanRecovery(r: Report, sid: number) {
  assert.ok(r.owner, 'reacquired after the unclean exit');
  assert.equal(r.prior, 'unclean');
  assert.deepEqual(r.holds.map((x: any) => [x.session_id, x.proof]), [[sid, 'unclean']]);
  assert.equal(r.sessions.find((s: any) => s.id === sid).status, 'running');
  assert.ok(r.claims.some((c: any) => c.claimed_session === sid), 'claim preserved');
}
/** Case 3, next owner after a graceful stop: the hold, claim and count survive a clean restart. */
export function checkHeldAfterCleanRestart(r: Report, sid: number) {
  assert.equal(r.prior, 'clean', 'the previous owner handed off cleanly with the hold in place');
  assert.deepEqual(r.holds.map((x: any) => x.session_id), [sid], 'still held after a clean restart');
  assert.ok(r.claims.some((c: any) => c.claimed_session === sid), 'claim still preserved');
}
/** Case 4, the seeded owner: a real running turn with a claimed steer. */
export function checkSeededTurn(r: Report) {
  assert.equal(r.sessions.find((s: any) => s.id === r.sid).status, 'running', 'seeded a real running turn');
  assert.ok(r.claims.some((c: any) => c.claimed_session === r.sid && c.body.includes('seeded steer')), 'seeded steer claimed');
}
/** Case 4, between owners: the retained record is a clean handoff bound to the stopped owner's nonce. */
export function checkRetainedHandoff(home: string, stopped: Report, proof: (home: string) => string) {
  const retained = ownerRecord(home);
  assert.equal(retained.nonce, stopped.nonce); assert.equal(retained.released?.nonce, stopped.nonce);
  assert.equal(proof(home), 'clean');
}
/** Case 4, the successor: accepted the proof, superseded the record, requeued the work and the steer exactly once. */
export function checkCleanSuccessor(home: string, rb: Report, ra: Report) {
  assert.equal(rb.prior, 'clean', 'successor accepted the nonce-bound clean proof');
  assert.equal(rb.priorNonce, ra.nonce);
  const now = ownerRecord(home);
  assert.equal(now.nonce, rb.nonce); assert.notEqual(rb.nonce, ra.nonce); assert.equal(now.released, undefined, 'clean proof consumed');
  assert.deepEqual(rb.holds, [], 'clean handoff: nothing held');
  assert.deepEqual(rb.claims, [], 'no claims left');
  const s = rb.sessions.find((x: any) => x.id === ra.sid);
  assert.equal(s.status, 'queued'); assert.equal(s.active_prompt, null);
  assert.match(s.prompt, /fixture turn work/);
  const copies = (s.prompt.match(/seeded steer/g) ?? []).length
    + rb.notices.filter((n: any) => n.body.includes('seeded steer') && !n.delivered_at && !n.claimed_session).length;
  assert.equal(copies, 1, 'the steer survives exactly once');
}
/** Case 5, after the owner stopped: rewrite the clean record with another nonce; it must classify as 'foreign'. */
export function checkForeignRecord(home: string, proof: (home: string) => string) {
  const record = ownerRecord(home);
  writeFileSync(join(home, 'host.owner'), JSON.stringify({ ...record, released: { ...record.released, nonce: 'someone-else' } }));
  assert.equal(proof(home), 'foreign');
}