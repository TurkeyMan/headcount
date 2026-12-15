// T-283: Host ownership, nonce-bound heartbeat/restart and clean handoff, and fail-closed recovery. In-process and model-free:
// ownership comes from fixtureHostOwnership (no OS endpoint). The OS primitive itself is specified in host-ownership-process.ts.
import { disposableHome } from './fixtures/disposable-home.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = disposableHome('harness-ownership-');
process.env.HARNESS_HOME = join(root, 'default');   // DEFAULT_COMPANY must resolve inside the disposable root too
const { CompanyContext } = await import('../src/company.ts');
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, RESTART_RESUME } = await import('../src/host.ts');
const { fixtureHostOwnership, ownershipEndpoint, readPriorOwner } = await import('../src/host-ownership.ts');
const { requestRestart } = await import('../src/host-control.ts');

let checks = 0, n = 0;
const opened: { h: InstanceType<typeof Harness>; hosts: InstanceType<typeof Host>[] }[] = [];
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);

function fixture() {
  const context = new CompanyContext(join(root, `home-${++n}`));
  const h = new Harness(new DB(context));
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
  h.hire({ handle: 'other', kind: 'agent', position: 'worker' });
  const host = new Host(h, { maxConcurrent: 2, debounceMs: 0, log: () => {} });
  host['usageDue'] = Infinity;
  let runs = 0;
  host['runClaude'] = async () => { runs++; return {}; };
  host['runCodex'] = async () => { runs++; return {}; };
  const sid = h.queuePrompt(h.staff('agent').id, 'initial work');
  opened.push({ h, hosts: [host] });
  return { context, h, host, sid, runs: () => runs, own: () => fixtureHostOwnership(context) };
}
/** The state a crashed previous runtime leaves: a running row with an active prompt and a claimed notice. */
function crashed(f: ReturnType<typeof fixture>) {
  f.h.db.run("UPDATE sessions SET status='running', active_prompt=? WHERE id=?", JSON.stringify({ text: 'active before crash', convs: [] }), f.sid);
  const event = f.h.emit({ type: 'test.input', entity: ['session', f.sid], actor: f.h.staff('boss').id, notify: [f.h.staff('agent').id], summary: 'claimed before crash' });
  f.h.takeNotices(f.h.staff('agent').id, f.sid);
  return event;
}
const snapshot = (f: ReturnType<typeof fixture>) => JSON.stringify([
  f.h.db.all('SELECT * FROM sessions ORDER BY id'), f.h.db.all('SELECT * FROM notices ORDER BY id'),
  f.h.db.all('SELECT * FROM events ORDER BY id'), f.h.db.all('SELECT * FROM host_recovery_holds ORDER BY session_id')]);
const owner = (f: ReturnType<typeof fixture>) => JSON.parse(readFileSync(join(f.context.home, 'host.owner'), 'utf8'));
const alive = (f: ReturnType<typeof fixture>) => JSON.parse(readFileSync(f.context.hostAlivePath, 'utf8'));

// Endpoint naming: from the canonical home, never a caller-supplied company ID; unsupported platforms refuse.
{
  const home = join(root, 'naming');
  assert.match(ownershipEndpoint(home, 'win32'), /^\\\\\.\\pipe\\harness-host-[0-9a-f]{32}$/);
  assert.match(ownershipEndpoint(home, 'linux'), /^\0harness-host-[0-9a-f]{32}$/);
  assert.equal(ownershipEndpoint(home, 'linux').slice(1), ownershipEndpoint(join(home, '.', 'x', '..'), 'linux').slice(1));
  assert.notEqual(ownershipEndpoint(home, 'linux'), ownershipEndpoint(join(root, 'naming2'), 'linux'));
  assert.throws(() => ownershipEndpoint(home, 'darwin'), /not supported on darwin/);
  ok('endpoint is keyed by canonical home; macOS/other platforms refuse instead of a filesystem fallback');
}

// No ownership: start refuses before any write; an unowned Host never writes the heartbeat or consumes restarts.
{
  const f = fixture();
  crashed(f);
  const before = snapshot(f);
  assert.throws(() => f.host.start(), /requires exclusive Host ownership/);
  const elsewhere = fixture();
  assert.throws(() => f.host.start(elsewhere.own()), /requires exclusive Host ownership/, 'ownership of another home does not count');
  const released = f.own(); await released.release();
  assert.throws(() => f.host.start(released), /requires exclusive Host ownership/, 'a released handle does not count');
  assert.equal(snapshot(f), before, 'loser wrote nothing to the DB');
  assert.equal(existsSync(join(f.context.home, 'host.owner')), false);
  writeFileSync(f.context.hostRestartPath, JSON.stringify({ pid: process.pid }));
  f.host.tick();
  assert.equal(existsSync(f.context.hostAlivePath), false, 'no heartbeat without ownership');
  assert.equal(existsSync(f.context.hostRestartPath), true, 'restart request untouched without ownership');
  assert.equal(f.h.session(f.sid).status, 'running', 'unproven row untouched');
  ok('without matching held ownership start refuses with zero writes; tick writes no heartbeat and consumes no restart');
}

// First start under ownership (missing proof) with prior work: preserve and hold, report, keep inert and counted.
{
  const f = fixture();
  const event = crashed(f);
  const other = f.h.queuePrompt(f.h.staff('other').id, 'other work');
  f.host.start(f.own());
  assert.equal(readPriorOwner(f.context).proof, 'unclean', 'our own record supersedes the missing one at once');
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'running');
  assert.match(s.active_prompt!, /active before crash/);
  assert.equal(f.h.db.get<any>('SELECT * FROM notices WHERE event_id=? AND staff_id=?', event, f.h.staff('agent').id)!.claimed_session, f.sid, 'claim preserved');
  const hold = f.h.db.get<any>('SELECT * FROM host_recovery_holds WHERE session_id=?', f.sid)!;
  assert.equal(hold.proof, 'missing');
  assert.equal(hold.owner_nonce, owner(f).nonce);
  const report = f.h.db.get<any>("SELECT * FROM events WHERE type='host.recovery_held'")!;
  assert.match(report.summary, new RegExp(`S-${f.sid}\\b`));
  assert.ok(f.h.db.get("SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='host.recovery_held' AND n.staff_id=? AND n.urgent=1", f.h.staff('boss').id), 'managers told');
  assert.equal(alive(f).nonce, owner(f).nonce, 'heartbeat carries the owner nonce');
  // Inert: a steer, a direct runTurn and the queued scan all leave it alone; it keeps one of the two slots.
  f.h.emit({ type: 'test.input', entity: ['session', f.sid], actor: f.h.staff('boss').id, notify: [f.h.staff('agent').id], summary: 'later input' });
  f.host.tick(); await f.host.runTurn(f.sid);
  assert.equal(f.h.session(f.sid).status, 'running');
  assert.equal(f.h.session(f.sid).turns, 0);
  assert.equal(f.h.db.get<any>("SELECT COUNT(*) n FROM notices WHERE claimed_session=? ", f.sid).n, 1, 'no new claims taken by the held session');
  await Promise.all(f.host['tasks']);
  assert.notEqual(f.h.session(other).status, 'queued', 'the free slot still runs other work');
  // Capacity: with max 1, the held session takes the only slot.
  f.host['opts'].maxConcurrent = 1;
  const third = f.h.queuePrompt(f.h.staff('other').id, 'more work');
  f.host.tick();
  assert.equal(f.h.session(third).status, 'queued', 'held session counts against --max');
  f.host['opts'].maxConcurrent = 2;
  // A clean stop is still possible with holds and lists them; the next owner keeps them held with their claims.
  await f.host.stop();
  assert.deepEqual(owner(f).released.held, [f.sid]);
  assert.equal(readPriorOwner(f.context).proof, 'clean');
  f.host.start(f.own());
  assert.equal(f.h.session(f.sid).status, 'running', 'still held after a clean restart');
  assert.equal(f.h.db.get<any>('SELECT COUNT(*) n FROM notices WHERE claimed_session=?', f.sid).n, 1, 'claim still preserved');
  assert.equal(f.h.db.get<any>("SELECT COUNT(*) n FROM events WHERE type='host.recovery_held'").n, 1, 'not reported again');
  await f.host.stop(); await Promise.all(f.host['tasks']);
  ok('missing proof holds running rows and claims, reports once, stays inert and counted, and survives a later clean restart');
}

// Clean handoff bound to the immediately prior owner: current requeue behaviour; the record is usable once.
{
  const f = fixture();
  f.host['opts'].maxConcurrent = 0;   // observe recovery itself: nothing is started by the start-up tick
  f.host.start(f.own());
  await f.host.stop();
  const first = owner(f);
  assert.equal(first.released.nonce, first.nonce);
  assert.equal(alive(f).clean, true);
  // Inject a running row as if left by that owner (the requeue path the clean handoff keeps).
  crashed(f);
  f.host.start(f.own());
  assert.notEqual(owner(f).nonce, first.nonce, 'fresh nonce per incarnation');
  assert.equal(owner(f).released, undefined, 'the clean record was superseded before recovery');
  assert.equal(f.h.session(f.sid).status, 'queued');
  assert.ok(f.h.session(f.sid).prompt!.startsWith(RESTART_RESUME));
  assert.equal(f.h.db.get<any>('SELECT COUNT(*) n FROM notices WHERE claimed_session IS NOT NULL').n, 0, 'claims replayed');
  assert.equal(f.h.db.get<any>('SELECT COUNT(*) n FROM host_recovery_holds').n, 0);
  // Replay: this owner dies without a handoff; the earlier clean record must not be reused.
  f.host['stopping'] = true; clearInterval(f.host['timer']); f.host['timer'] = undefined;
  await Promise.all(f.host['tasks']);
  crashed(f);
  const g = new Host(f.h, { debounceMs: 0, log: () => {} }); g['usageDue'] = Infinity; opened.at(-1)!.hosts.push(g);
  g.start(f.own());
  assert.equal(f.h.session(f.sid).status, 'running');
  assert.equal(f.h.db.get<any>('SELECT proof FROM host_recovery_holds WHERE session_id=?', f.sid)!.proof, 'unclean');
  g['stopping'] = true; clearInterval(g['timer']);
  ok('a nonce-bound clean handoff requeues as before and is consumed once; a later crash is unclean, not replayed');
}

// Foreign proof: a released record not bound to its own nonce, or a heartbeat written by another process since the handoff.
for (const tamper of ['foreign-release', 'foreign-heartbeat', 'nonce-less-heartbeat', 'unreadable'] as const) {
  const f = fixture();
  f.host.start(f.own());
  await f.host.stop();
  const record = owner(f);
  if (tamper === 'foreign-release') writeFileSync(join(f.context.home, 'host.owner'), JSON.stringify({ ...record, released: { ...record.released, nonce: 'someone-else' } }));
  if (tamper === 'foreign-heartbeat') writeFileSync(f.context.hostAlivePath, JSON.stringify({ ...alive(f), nonce: 'someone-else' }));
  if (tamper === 'nonce-less-heartbeat') writeFileSync(f.context.hostAlivePath, JSON.stringify({ pid: 99, at: new Date().toISOString(), clean: true }));
  if (tamper === 'unreadable') writeFileSync(join(f.context.home, 'host.owner'), '{"v":');
  crashed(f);
  f.host.start(f.own());
  assert.equal(f.h.session(f.sid).status, 'running', tamper);
  assert.equal(f.h.db.get<any>('SELECT proof FROM host_recovery_holds WHERE session_id=?', f.sid)!.proof,
    tamper === 'unreadable' ? 'unreadable' : 'foreign', tamper);
  f.host['stopping'] = true; clearInterval(f.host['timer']);
  ok(`${tamper}: not accepted as clean; work preserved and held`);
}

// Restart requests: only the owner's nonce is consumed; foreign and nonce-less requests are ignored and left in place.
{
  const f = fixture();
  let restarted = 0;
  const host = new Host(f.h, { maxConcurrent: 0, debounceMs: 0, log: () => {}, onRestart: () => { restarted++; } });
  host['usageDue'] = Infinity; opened.at(-1)!.hosts.push(host);
  host.start(f.own());
  for (const foreign of [{ pid: process.pid }, { pid: process.pid, nonce: 'someone-else' }]) {
    writeFileSync(f.context.hostRestartPath, JSON.stringify(foreign));
    host.tick();
    assert.equal(restarted, 0);
    assert.deepEqual(JSON.parse(readFileSync(f.context.hostRestartPath, 'utf8')), foreign, 'left in place');
  }
  rmSync(f.context.hostRestartPath);
  const plan = requestRestart(f.h, f.h.staff('boss').id, false);
  assert.equal(plan.host!.nonce, owner(f).nonce);
  assert.equal(JSON.parse(readFileSync(f.context.hostRestartPath, 'utf8')).nonce, owner(f).nonce);
  host['opts'].restartAllowed = () => false;
  host.tick();
  assert.equal(restarted, 0, 'waits while restart is not allowed');
  host['opts'].restartAllowed = () => true;
  host.tick(); host.tick();
  assert.equal(restarted, 1);
  assert.equal(existsSync(f.context.hostRestartPath), false);
  await host.stop();
  ok('restart requests are bound to the owner nonce; foreign and nonce-less requests are ignored, not deleted');
}

// An idle session held through a claim: the idle wake-up and broadcast routing take, acknowledge and queue nothing for it.
{
  const f = fixture();
  const claim = f.h.emit({ type: 'test.input', entity: ['session', f.sid], actor: f.h.staff('boss').id, notify: [f.h.staff('agent').id], summary: 'claimed then left' });
  f.h.takeNotices(f.h.staff('agent').id, f.sid);
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", f.sid);   // a claim left on an idle session
  f.host.start(f.own());
  assert.ok(f.h.db.get('SELECT 1 FROM host_recovery_holds WHERE session_id=?', f.sid), 'claim-only session held');
  const wake = f.h.emit({ type: 'test.input', entity: ['session', f.sid], actor: f.h.staff('boss').id, notify: [f.h.staff('agent').id], urgent: true, summary: 'wake me' });
  f.h.broadcast({ by: f.h.staff('boss').id, message: 'Everyone, wake', recipients: ['@agent'], delivery: 'wake_all_idle' });
  f.host.tick(); f.host.tick();
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'idle'); assert.equal(s.prompt, null, 'nothing queued on the held session');
  for (const n of f.h.db.all<any>('SELECT * FROM notices WHERE staff_id=? AND event_id<>?', f.h.staff('agent').id, claim))
    assert.ok(n.delivered_at === null && n.claimed_session === null, `notice ${n.id} untaken`);
  assert.ok(f.h.db.get('SELECT 1 FROM notices WHERE event_id=? AND staff_id=? AND delivered_at IS NULL', wake, f.h.staff('agent').id));
  assert.equal(f.h.db.get<any>('SELECT claimed_session FROM notices WHERE event_id=? AND staff_id=?', claim, f.h.staff('agent').id).claimed_session, f.sid);
  // The broadcast keeps its wake routing while held (the normal inbox-only resolution would clear it), across further ticks.
  const pendingBroadcast = () => f.h.db.get<any>("SELECT n.* FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.broadcast_pending=1", f.h.staff('agent').id);
  assert.ok(pendingBroadcast(), 'broadcast_pending kept while held');
  f.host.tick(); f.host.tick();
  assert.ok(pendingBroadcast(), 'still pending after more ticks');
  // Once the hold is resolved (stand-in for the separately reviewed release contract: the hold row goes), the wake is delivered.
  f.host['opts'].maxConcurrent = 0;
  f.h.db.run('UPDATE notices SET delivered_at=?, read_at=? WHERE event_id=?', new Date().toISOString(), new Date().toISOString(), wake);   // settle the direct notice separately
  f.h.db.run('DELETE FROM host_recovery_holds WHERE session_id=?', f.sid);
  f.host.tick();
  assert.equal(pendingBroadcast(), undefined);
  assert.ok(f.h.db.get("SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.body LIKE '%Everyone, wake%' AND n.delivered_at IS NOT NULL", f.h.staff('agent').id), 'broadcast delivered');
  assert.match(f.h.session(f.sid).prompt ?? '', /Everyone, wake/, 'the wake reached the released session');
  f.host['stopping'] = true; clearInterval(f.host['timer']);
  ok('an idle held session gets no wake-up or broadcast: notices stay pending, broadcast routing survives ticks and is delivered after release');
}

// One Host per acquired handle: a second instance cannot supersede the first owner's nonce with the same handle.
{
  const f = fixture();
  const handle = f.own();
  f.host['opts'].maxConcurrent = 0;
  f.host.start(handle);
  const nonce = owner(f).nonce;
  const second = new Host(f.h, { maxConcurrent: 0, log: () => {} }); opened.at(-1)!.hosts.push(second);
  assert.throws(() => second.start(handle), /already attached to another Host/);
  assert.equal(owner(f).nonce, nonce, 'owner record untouched');
  await f.host.stop(); f.host.start(handle);   // the same Host may restart in place on its own handle
  await f.host.stop();
  ok('a handle attaches to one Host instance; that instance may restart in place');
}

// A held receiving session's claim is not proof that a live handover brief arrived.
{
  const f = fixture();
  crashed(f);
  f.host.start(f.own());
  const claimed = f.h.db.get<any>('SELECT * FROM notices WHERE claimed_session=?', f.sid)!;
  const other = f.h.queuePrompt(f.h.staff('other').id, 'source work');
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL, switch_json=? WHERE id=?",
    JSON.stringify({ live_handover: { event_id: claimed.event_id, to: f.h.staff('agent').id, to_session: f.sid, by: f.h.staff('boss').id } }), other);
  assert.deepEqual(f.h.completeLiveHandovers(), []);
  const lh = JSON.parse(f.h.session(other).switch_json!).live_handover;
  assert.equal(lh.completed_at, undefined);
  assert.equal(lh.failure, undefined, 'it waits rather than failing');
  f.host['stopping'] = true; clearInterval(f.host['timer']);
  ok('a live handover does not complete on a claim held by recovery');
}

for (const { h, hosts } of opened) { for (const x of hosts) { x['stopping'] = true; clearInterval(x['timer']); } await Promise.all(hosts.flatMap(x => [...x['tasks']])); h.db.raw.close(); }
rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(`all ${checks} host ownership checks passed`);
