// Restoring a retired temporary worker from the team menu (staff_restore): both retirement types, warm and cold, who may
// restore (including management through a former pool seat), refusals that leave retirement in force, and no turn dispatched.
// A fixture Codex app-server stands in for the runtime; no real profile is touched.
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CodexServer } from '../src/accounts.ts';
const fixture = mkdtempSync(join(import.meta.dirname, 'worker-restore-fixture-'));
process.env.HARNESS_HOME = fixture;
delete process.env.HARNESS_WORKER_WORKDIRS;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { REVIVAL_HOLD_MS, HOME_GRACE_MS, sweepHomes } = await import('../src/home-cleanup.ts');

const h = new Harness(new DB(join(fixture, 'main.db')));
h.definePosition({ slug: 'lead-role', title: 'Lead', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'lead-role' });
h.definePosition({ slug: 'helper', title: 'Helper', kind: 'worker' });
const profile = join(fixture, 'profile');
mkdirSync(profile);
h.defineAccount({ name: 'codex', provider: 'codex', kind: 'config_dir', value: profile });
seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
const lead = h.hire({ handle: 'lead', kind: 'human' });
const boss = h.hire({ handle: 'boss', kind: 'agent', position: 'lead-role' });   // manages the coder pool through its seat
const stranger = h.hire({ handle: 'stranger', kind: 'agent', position: 'helper', manager: 'lead' });

let count = 0, nonce = 0;
async function test(name: string, fn: () => void | Promise<void>) { await fn(); console.log(`PASS ${++count} ${name}`); }

const calls: string[] = [];
const codex = () => {
  let exit!: () => void, current = '';
  const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
    async request(method: string, params: any) {
      calls.push(method);
      if (method === 'thread/start') return { thread: { id: current = `thread-${++nonce}` } };
      if (method === 'thread/resume') return { thread: { id: current = params.threadId } };
      if (method === 'turn/start') { setTimeout(() => mock.onNotify('turn/completed', { threadId: current, turn: { id: 'turn', status: 'completed' } }), 0); return { turn: { id: 'turn' } }; }
      return { data: [] };
    } };
  return mock as unknown as CodexServer;
};
const host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex } });

const restore = (by: string, handle: string) => JSON.parse(String(callTool({ h, staffId: h.staff(by).id }, 'staff_restore', { handle })));
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const sessionCount = (staffId: number) => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions WHERE staff_id=?', staffId)!.n;

/** A coder that has run one turn and sits idle. `manager` omitted: managed only through the pool's reporting line. */
async function idleWorker(manager: string | null = 'lead') {
  const w = h.hire({ handle: `w-${++nonce}`, kind: 'agent', position: 'coder', ...(manager ? { manager } : {}) });
  h.setStaff(w.handle, { account: 'codex', model: 'gpt-6.1-sol' });
  const sid = h.queuePrompt(w.id, 'Do the job', { position: 'coder' });
  await host.runTurn(sid);
  assert.equal(h.session(sid).error, null);
  assert.equal(h.session(sid).status, 'idle');
  return { w, sid, home: h.session(sid).home_dir! };
}
/** Retired naturally: its session ended with session_end. */
async function finished(manager: string | null = 'lead') {
  const r = await idleWorker(manager);
  h.closeSession(r.sid, 'Finished the job.');
  assert.equal(h.staff(r.w.id).status, 'retired');
  assert.equal(h.staff(r.w.id).admin_retired_at, null);
  return r;
}
/** Nothing was dispatched: no prompt waits and a host tick starts no turn. */
async function noDispatch(staffId: number) {
  const pending = () => h.db.get('SELECT 1 FROM sessions WHERE staff_id=? AND (prompt IS NOT NULL OR status IN (\'queued\',\'running\'))', staffId);
  const state = () => JSON.stringify(h.db.all('SELECT id, status, prompt, updated_at FROM sessions WHERE staff_id=? ORDER BY id', staffId));
  assert.equal(pending(), undefined);
  const before = state();
  const tick = new Host(h, { accountProbes: false, log: () => {}, backends: { codex }, debounceMs: 0 });
  tick.tick();
  await tick.stop(5_000);
  assert.equal(state(), before, 'a host tick starts nothing for them');
}
/** A refusal writes nothing: the worker stays retired, as sticky as before. */
function refused(by: string, handle: string, why: RegExp) {
  const before = h.db.get('SELECT status, admin_retired_at FROM staff WHERE handle=?', handle);
  assert.throws(() => restore(by, handle), why);
  assert.deepEqual(h.db.get('SELECT status, admin_retired_at FROM staff WHERE handle=?', handle), before);
}

await test('natural finish within the hold: restored warm into the same idle session, nothing dispatched', async () => {
  const { w, sid, home } = await finished('lead');
  const result = restore('lead', w.handle);
  assert.deepEqual(result, { restored: '@' + w.handle, position: 'coder', continued_session: `S-${sid}` });
  assert.equal(h.staff(w.id).status, 'active');
  assert.deepEqual(h.seatsOf(w.id).map(p => p.slug), ['coder']);
  const s = h.session(sid);
  assert.equal(s.status, 'idle');
  assert.equal(s.ended_at, null);
  assert.equal(s.prompt, null);
  assert.ok(existsSync(home));
  assert.equal(sessionCount(w.id), 1);
  assert.match(h.db.get<{ summary: string }>("SELECT summary FROM events WHERE type='staff.revived' AND entity_id=? ORDER BY id DESC", w.id)!.summary,
    new RegExp(`back for restore by @lead, continuing S-${sid}`));
  await noDispatch(w.id);
  // The next message goes into that same session.
  h.openConversation({ by: lead.id, members: [w.handle], message: 'One more thing.' });
  assert.equal(h.activeSession(w.id)!.id, sid);
});

await test('natural finish after the hold: restored cold, and the next message starts a fresh session', async () => {
  const { w, sid } = await finished('lead');
  h.db.run('UPDATE sessions SET ended_at=? WHERE id=?', ago(REVIVAL_HOLD_MS + 60_000), sid);
  assert.deepEqual(restore('lead', w.handle), { restored: '@' + w.handle, position: 'coder', continued_session: null });
  assert.equal(h.staff(w.id).status, 'active');
  assert.equal(h.activeSession(w.id), undefined, 'no session is opened');
  assert.equal(sessionCount(w.id), 1);
  await noDispatch(w.id);
  // An active worker with no session: the host delivers the next message by starting one.
  h.openConversation({ by: lead.id, members: [w.handle], message: 'Back to work.' });
  const prompt = new Host(h, { accountProbes: false, log: () => {}, backends: { codex }, debounceMs: 0 });
  prompt.tick();
  await prompt.stop(5_000);
  assert.equal(sessionCount(w.id), 2, 'the message started a fresh session');
  assert.notEqual(h.db.get<{ id: number }>('SELECT id FROM sessions WHERE staff_id=? ORDER BY id DESC', w.id)!.id, sid);
});

await test('menu retirement: restored cold once the home is swept, and retirement side effects stay', async () => {
  const { w, sid, home } = await idleWorker('lead');
  h.subscribe(w.id, 'ticket', `T-${h.createTicket({ by: lead.id, title: 'Watched' })}`);
  const asked = h.askDecision({ by: w.id, to: 'lead', working_on: 'Choosing the retry policy for the build queue on behalf of the platform team.',
    why_yours: 'You own the build queue and its retry budget.', situation: 'Two retry policies fit the queue and both are cheap to build.',
    question: 'Which retry policy do we ship?', options: ['Fixed backoff', 'Exponential backoff'] });
  h.takeNotices(w.id);
  h.retireWorker(lead.id, w.handle);
  const rid = Number(String(asked.request).slice(2));
  assert.equal(h.request(rid).status, 'withdrawn');
  assert.deepEqual(sweepHomes(h, Date.now() + HOME_GRACE_MS + 60_000).removed, [home], 'a menu-retired home is not held');
  // Sticky until restored: a DM does not revive them.
  h.openConversation({ by: lead.id, members: [w.handle], message: 'Still there?' });
  assert.equal(h.staff(w.id).status, 'retired');

  assert.deepEqual(restore('lead', w.handle), { restored: '@' + w.handle, position: 'coder', continued_session: null });
  const after = h.staff(w.id);
  assert.equal(after.status, 'active');
  assert.equal(after.admin_retired_at, null);
  assert.equal(h.session(sid).status, 'done');
  assert.equal(h.db.get('SELECT 1 FROM subscriptions WHERE staff_id=?', w.id), undefined, 'subscriptions stay removed');
  assert.equal(h.request(rid).status, 'withdrawn', 'withdrawn requests stay withdrawn');
  await noDispatch(w.id);
  // Assignable again (refused while menu-retired), and the assignment starts a fresh session on that ticket.
  const tid = h.createTicket({ by: lead.id, title: 'Follow-up' });
  h.updateTicket(tid, lead.id, { assignee: w.handle });
  assert.equal(h.ticket(tid).assignee_id, w.id);
  const start = new Host(h, { accountProbes: false, log: () => {}, backends: { codex }, debounceMs: 0, batchMs: 0 });
  start.tick();
  await start.stop(5_000);
  const fresh = h.db.get<{ id: number; ticket_id: number | null }>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', w.id)!;
  assert.notEqual(fresh.id, sid, 'a fresh session');
  assert.equal(fresh.ticket_id, tid, 'bound to the assigned ticket');
  // The host acknowledges a notice only in the same transaction that queues the prompt carrying it.
  const assigned = h.db.get<{ body: string; delivered_at: string | null }>(`SELECT n.body, n.delivered_at FROM notices n JOIN events e ON e.id=n.event_id
    WHERE n.staff_id=? AND e.type='ticket.assigned' AND e.entity_id=?`, w.id, tid)!;
  assert.ok(assigned.delivered_at, 'the assignment is delivered');
  assert.match(assigned.body, new RegExp(`T-${tid}`));
});

await test('menu retirement within the home grace: restored warm, same session, nothing dispatched', async () => {
  const { w, sid } = await idleWorker('lead');
  h.retireWorker(lead.id, w.handle);
  assert.deepEqual(restore('lead', w.handle), { restored: '@' + w.handle, position: 'coder', continued_session: `S-${sid}` });
  assert.equal(h.session(sid).status, 'idle');
  await noDispatch(w.id);
});

await test('authority: humans and managers, including management through the former pool seat', async () => {
  const { w } = await finished(null);
  assert.equal(h.staff(w.id).manager_id, null);
  assert.deepEqual(h.managersOf(h.staff(w.id)), [], 'retirement closed the seat that carried management');
  refused('stranger', w.handle, /Only a human or @w-\d+'s manager can restore them/);
  assert.equal(restore('boss', w.handle).restored, '@' + w.handle);

  // An explicit agent manager decides; the former pool's manager is not one then.
  h.hire({ handle: 'overseer', kind: 'agent', position: 'helper', manager: 'lead' });
  const x = await finished('overseer');
  refused('boss', x.w.handle, /Only a human or/);
  refused('stranger', x.w.handle, /Only a human or/);
  assert.equal(restore('overseer', x.w.handle).restored, '@' + x.w.handle);
});

await test('refusals leave retirement in force', async () => {
  // Not retired, or not an agent.
  refused('lead', 'stranger', /is not retired/);
  refused('lead', 'lead', /is a human/);
  refused('lead', 'nobody', /No such staff member/);

  // Deleted worker: the handle never resolves again.
  const gone = await finished('lead');
  h.deleteWorker(lead.id, gone.w.handle);
  assert.throws(() => restore('lead', gone.w.handle), /was deleted and cannot be restored/);

  // A retired agent with no pool history.
  const loose = h.hire({ handle: 'loose', kind: 'agent', manager: 'lead' });
  h.retire(loose.id);
  refused('lead', 'loose', /never held a worker pool seat/);

  // Deleted pool, even after its slug is reused for a fresh role.
  h.definePosition({ slug: 'temp-pool', title: 'Temp', kind: 'worker' });
  const temp = h.hire({ handle: 'temp-1', kind: 'agent', position: 'temp-pool', manager: 'lead' });
  h.deletePosition(lead.id, 'temp-pool', ['temp-1']);
  refused('lead', temp.handle, /pool temp-pool was deleted/);
  h.definePosition({ slug: 'temp-pool', title: 'Temp again', kind: 'worker' });
  refused('lead', temp.handle, /pool temp-pool was deleted/);

  // Completed handover source: its work now belongs to the agent it handed over to.
  const src = await idleWorker('lead');
  h.db.run('UPDATE sessions SET switch_json=? WHERE id=?', JSON.stringify({ live_handover: { to: stranger.id, by: lead.id, at: ago(0), completed_at: ago(0) } }), src.sid);
  h.closeSession(src.sid, 'Handed over.', lead.id);
  h.retire(src.w.id);
  h.db.run('UPDATE staff SET admin_retired_at=? WHERE id=?', ago(0), src.w.id);
  refused('lead', src.w.handle, /handed their work over to @stranger and cannot be restored/);
});

await host.stop(5_000);
h.db.raw.close();
rmSync(fixture, { recursive: true, force: true });
console.log(`Worker restore: ${count} groups PASS. Fixture Codex runtime; no real runtime.`);
