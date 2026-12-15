// T-291: operator release of one recovery-held session (design V-884, policy D-151).
// T-283 holds a session's running row and notice claims when the previous Host owner left no nonce-bound clean handoff: its
// runtime child may still be alive. This module is the only supported way to end such a hold.
// - Authority: an active human with management rights, acting through the Serve process whose Host currently owns this home.
//   The owning Host registers itself here after startup recovery commits and unregisters when shutdown begins, so a release
//   cannot interleave with either. Any other process (a CLI writing the DB directly, a web-only server, a secondary company
//   mount) finds no registration and is refused. The CLI command forwards to the Serve instead (src/cli.ts hold-release).
//   Accepted limit (D-152): the Serve's loopback web API has no sign-in and acts as its configured operator, so a local
//   process that can reach 127.0.0.1 can call this tool as that human, exactly as it can host_restart or staff_delete.
//   The checks here bind the release to the owning Host and the exact hold; they do not authenticate the HTTP caller.
//   Caller authentication for the whole web API is T-294.
// - Evidence: diagnostics are best effort and labelled checked / unverified; a known active prior runtime refuses. Otherwise
//   the operator's explicit attestation for this exact hold decides (D-151). It is stored as an operator decision, not proof.
// - Transition: one transaction rechecks authority and the exact hold, applies the ordinary restart transformation once (or
//   returns only this session's claims), deletes the hold, and records the release with its audit event. A repeat finds the
//   release record and changes nothing.
// Deliberately no imports from host.ts: host.ts imports tools.ts, which imports this module.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { now } from './db.ts';
import { HarnessError } from './harness.ts';
import type { Harness, Session } from './harness.ts';

/** What the owning Host exposes to the release service. */
export type RecoveryAuthority = {
  current(): { owns: boolean; stopping: boolean; ownerNonce?: string; home?: string };
  runningHere(sessionId: number): boolean;
  requeueInterrupted(s: Session): void;
};
const registry = new WeakMap<Harness, RecoveryAuthority>();
export function registerRecoveryAuthority(h: Harness, authority: RecoveryAuthority) { registry.set(h, authority); }
export function unregisterRecoveryAuthority(h: Harness, authority: RecoveryAuthority) { if (registry.get(h) === authority) registry.delete(h); }

export type RecoveryHold = {
  session_id: number; proof: string; reason: string; held_at: string; owner_nonce: string;
  prior_nonce: string | null; prior_pid: number | null; prior_pid_started_at: string | null;
};
export type ReleaseRecord = {
  id: number; session_id: number; owner_nonce: string; hold_json: string; actor_id: number; released_at: string;
  attestation_json: string; diagnostics_json: string; transition: string; event_id: number | null;
};
export const RELEASE_RISK = 'Releasing assumes no runtime of the previous Host is still working on this session. If one is (a detached '
  + 'process on this machine, or remote work), the requeued session can repeat or conflict with its file changes and external actions.';

const refuse = (why: string): never => { throw new HarnessError(why); };

/** The caller, the owning Host and its home, rechecked on every call (and again inside the release transaction). */
function authorize(h: Harness, actorId: number) {
  const actor = h.staff(actorId);
  if (actor.kind !== 'human' || actor.status !== 'active' || !h.canManage(actor))
    refuse('Releasing a recovery hold requires an active human with management rights.');
  const authority = registry.get(h);
  const state = authority?.current();
  if (!authority || !state?.owns || !state.ownerNonce || !state.home)
    refuse('No Host owning this home runs in this process. Release a recovery hold through the Serve that owns it '
      + '(`harness hold-release S-n` on that machine forwards to it); a separate process must not change recovery state.');
  if (state!.stopping) refuse('The Host is stopping; release the hold after it has restarted.');
  return { actor, authority: authority!, home: state!.home!, ownerNonce: state!.ownerNonce! };
}

const holdOf = (h: Harness, sessionId: number) =>
  h.db.get<RecoveryHold>('SELECT * FROM host_recovery_holds WHERE session_id=?', sessionId);
const releaseOf = (h: Harness, sessionId: number, ownerNonce: string) =>
  h.db.get<ReleaseRecord>('SELECT * FROM host_recovery_releases WHERE session_id=? AND owner_nonce=?', sessionId, ownerNonce);

/** Binds a confirmation to this company, home, session and exact hold as presented. */
export function holdToken(h: Harness, home: string, hold: RecoveryHold): string {
  return createHash('sha256').update(JSON.stringify([h.context.id, home, hold.session_id, hold.owner_nonce, hold.proof, hold.reason,
    hold.held_at, hold.prior_nonce, hold.prior_pid, hold.prior_pid_started_at])).digest('hex');
}

export type Diagnostics = {
  status: 'checked' | 'unverified' | 'known_active'; scope: string; observed_at: string;
  reboot: { status: 'after_hold' | 'not_since_hold' | 'unavailable'; booted_at?: string };
  previous_host: { status: 'not_recorded' | 'not_running' | 'running' | 'pid_in_use_unverified' | 'pid_reused' | 'unavailable'; pid?: number };
  this_host: { status: 'not_running_here' | 'running_here' };
  notes: string[];
};

/** Linux only: the start time of one specific PID, from /proc. No command lines are read. */
function linuxProcessStart(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(fields[19]);   // field 22 (starttime), counted from field 3
    const btime = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
    if (!Number.isFinite(ticks) || !Number.isFinite(btime)) return undefined;
    return new Date((btime + ticks / 100) * 1000).toISOString();   // USER_HZ is 100 on supported Linux builds
  } catch { return undefined; }
}

/** Best-effort, scoped diagnostics for one hold. Absence of an observation never proves that a runtime tree exited. */
export function diagnose(hold: RecoveryHold, authority: RecoveryAuthority): Diagnostics {
  const notes: string[] = [];
  let reboot: Diagnostics['reboot'];
  try {
    const booted = new Date(Date.now() - uptime() * 1000).toISOString();
    reboot = { status: booted > hold.held_at ? 'after_hold' : 'not_since_hold', booted_at: booted };
  } catch { reboot = { status: 'unavailable' }; }
  let previous: Diagnostics['previous_host'] = { status: 'not_recorded' };
  if (hold.prior_pid !== null && hold.prior_pid > 0) {
    const pid = hold.prior_pid;
    let alive: boolean | undefined;
    try { process.kill(pid, 0); alive = true; }
    catch (error) { alive = (error as NodeJS.ErrnoException).code === 'EPERM' ? true : (error as NodeJS.ErrnoException).code === 'ESRCH' ? false : undefined; }
    if (alive === undefined) previous = { status: 'unavailable', pid };
    else if (!alive) previous = { status: 'not_running', pid };
    else {
      const started = linuxProcessStart(pid), recorded = hold.prior_pid_started_at ? Date.parse(hold.prior_pid_started_at) : NaN;
      if (started === undefined || !Number.isFinite(recorded)) previous = { status: 'pid_in_use_unverified', pid };
      else previous = { status: Math.abs(Date.parse(started) - recorded) <= 5_000 ? 'running' : 'pid_reused', pid };
    }
  }
  const here = authority.runningHere(hold.session_id);
  const knownActive = here || previous.status === 'running';
  if (here) notes.push('This Host is running a turn for the session.');
  if (previous.status === 'running') notes.push(`The previous Host process (pid ${previous.pid}) is still running with its recorded start time.`);
  if (previous.status === 'pid_in_use_unverified') notes.push(`PID ${previous.pid} is in use; its identity could not be checked on this platform.`);
  if (reboot.status === 'after_hold') notes.push('This machine rebooted after the hold was recorded: no local process from before the hold survives. Remote work is not covered.');
  notes.push('Runtime child processes are not tracked: a process that is not observed may still exist.');
  return {
    status: knownActive ? 'known_active' : reboot.status === 'after_hold' ? 'checked' : 'unverified',
    scope: 'this machine only; remote or provider-side work is not observed', observed_at: now(),
    reboot, previous_host: previous, this_host: { status: here ? 'running_here' : 'not_running_here' }, notes,
  };
}

const describe = (h: Harness, hold: RecoveryHold) => {
  const s = h.db.get<Session>('SELECT * FROM sessions WHERE id=?', hold.session_id);
  const claims = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE claimed_session=? AND delivered_at IS NULL', hold.session_id)!.n;
  return { s, claims, kind: s?.status === 'running' ? 'running' as const : 'claim-only' as const };
};

/** Through the owning Host: every hold in this home, with the company and home they belong to. Writes nothing. */
export function holdsOverview(h: Harness, actorId: number) {
  const { home } = authorize(h, actorId);
  return { company: h.context.id, home, operator: `@${h.staff(actorId).handle}`, holds: listHolds(h) };
}

/** Read-only: every hold in this home (the web UI's session and worker views show the same). */
export function listHolds(h: Harness) {
  return h.db.all<RecoveryHold>('SELECT * FROM host_recovery_holds ORDER BY session_id').map(hold => {
    const { s, claims, kind } = describe(h, hold);
    return { session: `S-${hold.session_id}`, staff: s ? `@${h.staff(s.staff_id).handle}` : null, kind, claims,
      proof: hold.proof, reason: hold.reason, held_at: hold.held_at, owner_nonce: hold.owner_nonce };
  });
}

/** Step 1: what releasing this hold would do, with diagnostics and the token a confirmation must carry. Writes nothing. */
export function previewRelease(h: Harness, actorId: number, sessionId: number) {
  const { authority, home } = authorize(h, actorId);
  const hold = holdOf(h, sessionId);
  if (!hold) {
    const last = h.db.get<ReleaseRecord>('SELECT * FROM host_recovery_releases WHERE session_id=? ORDER BY id DESC LIMIT 1', sessionId);
    return { status: 'not_held' as const, company: h.context.id, home, session: `S-${sessionId}`, last_release: last ? publicRelease(h, last) : null };
  }
  const { s, claims, kind } = describe(h, hold);
  if (!s) refuse(`S-${sessionId} has a recovery hold but no session row; it cannot be reconciled. Keep the hold and escalate.`);
  const diagnostics = diagnose(hold, authority);
  return {
    status: 'held' as const, company: h.context.id, home, operator: `@${h.staff(actorId).handle}`,
    session: `S-${sessionId}`, staff: `@${h.staff(s!.staff_id).handle}`,
    session_status: s!.status, kind, unresolved_claims: claims,
    hold: { proof: hold.proof, reason: hold.reason, held_at: hold.held_at, owner_nonce: hold.owner_nonce, previous_owner: hold.prior_nonce },
    effect: kind === 'running'
      ? 'Requeue the interrupted turn once, as a clean restart would (interrupted prompt kept, follow-ups and pause kept), and return its unresolved notice claims to normal routing.'
      : `Return its ${claims} unresolved notice claim(s) to normal routing and keep the session as it is (${s!.status}).`,
    diagnostics, risk: RELEASE_RISK, token: holdToken(h, home, hold),
    can_release: diagnostics.status !== 'known_active',
  };
}

export type ReleaseConfirmation = {
  owner_nonce: string; token: string; method: 'checked' | 'rebooted'; no_surviving_runtime_known: true; note?: string;
};

function publicRelease(h: Harness, r: ReleaseRecord) {
  return { release: r.id, session: `S-${r.session_id}`, owner_nonce: r.owner_nonce, released_at: r.released_at,
    by: `@${h.staff(r.actor_id).handle}`, transition: r.transition, attestation: JSON.parse(r.attestation_json),
    diagnostics: JSON.parse(r.diagnostics_json), event: r.event_id };
}

/** Step 2: release exactly the presented hold, atomically. A repeat after commit returns the recorded release unchanged. */
export function releaseHold(h: Harness, actorId: number, sessionId: number, confirm: ReleaseConfirmation) {
  if (confirm.no_surviving_runtime_known !== true) refuse('The release needs your explicit attestation that you know of no surviving prior runtime.');
  return h.db.tx(() => {
    const { actor, authority, home } = authorize(h, actorId);
    const done = releaseOf(h, sessionId, confirm.owner_nonce);
    if (done) return { status: 'already_released' as const, ...publicRelease(h, done) };
    const hold = holdOf(h, sessionId);
    if (!hold) refuse(`S-${sessionId} has no recovery hold. Nothing was changed.`);
    if (hold!.owner_nonce !== confirm.owner_nonce || holdToken(h, home, hold!) !== confirm.token)
      refuse(`The hold on S-${sessionId} is not the one you confirmed (it changed or was replaced). Preview it again. Nothing was changed.`);
    const { s, claims, kind } = describe(h, hold!);
    if (!s) refuse(`S-${sessionId} has a recovery hold but no session row; it cannot be reconciled. Keep the hold and escalate.`);
    const diagnostics = diagnose(hold!, authority);
    if (diagnostics.status === 'known_active') refuse(`A runtime for S-${sessionId} is known to be active (${diagnostics.notes[0]}). The hold stays.`);
    if (kind === 'running') authority.requeueInterrupted(s!);
    const returned = Number(h.db.run('UPDATE notices SET claimed_session=NULL WHERE claimed_session=? AND delivered_at IS NULL', sessionId).changes);
    h.db.run('DELETE FROM host_recovery_holds WHERE session_id=? AND owner_nonce=?', sessionId, hold!.owner_nonce);
    const transition = kind === 'running'
      ? `requeued the interrupted turn; ${returned} claim(s) returned to routing`
      : `${returned} claim(s) returned to routing; session left ${s!.status}`;
    const attestation = { method: confirm.method, no_surviving_runtime_known: true, note: confirm.note?.slice(0, 500) ?? null,
      risk_disclosed: RELEASE_RISK, by: `@${actor.handle}` };
    const managers = h.staffList().filter(x => x.status === 'active' && h.canManage(x)).map(x => x.id);
    const event = h.emit({ type: 'host.recovery_released', entity: ['session', sessionId], actor: actorId, notify: managers,
      summary: `@${actor.handle} released the recovery hold on S-${sessionId} (${hold!.proof}; attested ${confirm.method}, diagnostics ${diagnostics.status}): ${transition}.`,
      payload: { owner_nonce: hold!.owner_nonce, hold: hold!, attestation, diagnostics, transition, claims_before: claims } });
    const id = h.db.insert(`INSERT INTO host_recovery_releases (session_id, owner_nonce, hold_json, actor_id, released_at, attestation_json,
      diagnostics_json, transition, event_id) VALUES (?,?,?,?,?,?,?,?,?)`, sessionId, hold!.owner_nonce, JSON.stringify(hold),
      actorId, now(), JSON.stringify(attestation), JSON.stringify(diagnostics), transition, event);
    return { status: 'released' as const, ...publicRelease(h, h.db.get<ReleaseRecord>('SELECT * FROM host_recovery_releases WHERE id=?', id)!) };
  });
}
