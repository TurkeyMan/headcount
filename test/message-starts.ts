// T-221: a direct message or @mention starts an agent with no live session, whatever its seat kind.
// T-222: an agent's own model setting is honoured even outside its role list, and a start failure is logged, recorded on the
// staff row (written only when the reason changes) and shown by the web API the agent page reads, until a session starts.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-message-starts-'));
process.env.HARNESS_HOME = dir;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const h = new Harness(new DB(join(dir, 'harness.db')));
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
const logs: string[] = [];
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: line => { logs.push(line); } });
host['usageDue'] = Infinity;
host['clockDue'] = Infinity;
let app: ReturnType<typeof startWeb> | undefined;
try {
  h.definePosition({ slug: 'lead', title: 'Lead' });
  h.definePosition({ slug: 'pool', title: 'Pool', kind: 'worker' });
  const human = h.hire({ handle: 'human', kind: 'human', position: 'lead' });
  const ada = h.hire({ handle: 'ada', kind: 'agent', position: 'pool' });
  const bee = h.hire({ handle: 'bee', kind: 'agent', position: 'pool' });
  const cid = h.hire({ handle: 'cid', kind: 'agent', position: 'pool' });

  // A direct (two-person) chat to a fresh worker-pool agent with no ticket starts it with the message.
  h.openConversation({ by: human.id, members: ['ada'], message: 'Please look into the failed sessions' });
  host.tick();
  const adaSession = h.activeSession(ada.id);
  assert.ok(adaSession, 'a direct message starts a worker-pool agent with no session');
  assert.equal(adaSession.status, 'queued');
  assert.match(adaSession.prompt!, /Please look into the failed sessions/);

  // An @mention in a group chat starts one too. Group traffic before it does not start a session and is not
  // acknowledged either (T-221 #990): it stays pending and rides along with the start.
  const undelivered = (id: number) => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', id)!.n;
  h.openConversation({ by: human.id, members: ['bee', 'cid'], message: 'Group hello' });
  host.tick();
  assert.equal(h.activeSession(bee.id), undefined, 'plain group traffic does not revive a worker with no session');
  assert.ok(undelivered(bee.id) > 0, 'group traffic to a worker with no session is not acknowledged');
  const group = h.openConversation({ by: human.id, members: ['bee', 'cid'], message: 'Another group thread' });
  host.tick();
  let checks = 0;
  const addressed = host['addressed'].bind(host);
  host['addressed'] = (...a: Parameters<typeof addressed>) => { checks++; return addressed(...a); };
  host.tick(); host.tick();
  assert.equal(checks, 0, 'a parked backlog is not re-examined until a newer notice arrives');
  host['addressed'] = addressed;
  h.post(group, human.id, '@bee can you take this?');
  host.tick();
  const beeSession = h.activeSession(bee.id);
  assert.ok(beeSession, 'an @mention starts a worker-pool agent');
  assert.match(beeSession.prompt!, /Group hello/, 'the parked group traffic rides along with the start');
  assert.match(beeSession.prompt!, /can you take this/);
  assert.equal(undelivered(bee.id), 0);

  // A plain agent's @mention does not start a paid session for another worker, and is kept, not dropped.
  const dan = h.hire({ handle: 'dan', kind: 'agent', position: 'pool' });
  const eve = h.hire({ handle: 'eve', kind: 'agent', position: 'pool' });
  h.hire({ handle: 'fay', kind: 'agent', position: 'pool' });
  const trio = h.openConversation({ by: human.id, members: ['dan', 'eve', 'fay'], message: 'Trio thread' });
  h.post(trio, dan.id, '@eve over to you');
  host.tick();
  assert.equal(h.activeSession(eve.id), undefined, "a plain agent's mention does not start a worker");
  assert.ok(undelivered(eve.id) >= 2, 'and the notices stay pending');

  // The answer to a decision a worker asked starts it; a subscriber to decisions is not woken by it.
  const gus = h.hire({ handle: 'gus', kind: 'agent', position: 'pool' });
  const hal = h.hire({ handle: 'hal', kind: 'agent', position: 'pool' });
  h.subscribe(hal.id, 'event_type', 'decision.*');
  const asked = h.askDecision({ by: gus.id, to: 'human', working_on: 'Checking which retry policy to use for the host', why_yours: 'Policy',
    situation: 'Two retry policies are viable.', question: 'Which retry policy?', options: ['Fixed', 'Backoff'] });
  host.tick();
  h.answerDecision({ by: human.id, id: Number(asked.request.slice(2)), choice: 'b', expected_card: h.cardToken(h.request(Number(asked.request.slice(2)))) });
  host.tick();
  const gusSession = h.activeSession(gus.id);
  assert.ok(gusSession, 'a decision answer starts the worker that asked it');
  assert.match(gusSession.prompt!, /decided D-\d+/);
  assert.equal(h.activeSession(hal.id), undefined, 'a decision.* subscriber is not started by decisions it is not party to');
  assert.ok(undelivered(hal.id) > 0, "and the subscriber's notices are kept");

  // A worker parked a long time wakes on a bounded prompt: what is addressed to it, the newest REVIVAL_TAIL others,
  // and a pointer to the rest, which are taken by the start but left unread in its inbox.
  // D-114: omitted overflow may be marked delivered, but must stay unread, be in the inbox and be counted in the prompt.
  const { REVIVAL_TAIL } = await import('../src/host.ts');
  type Row = { id: number; body: string; delivered_at: string | null; read_at: string | null; claimed_session: number | null };
  const rows = (id: number) => h.db.all<Row>('SELECT id, body, delivered_at, read_at, claimed_session FROM notices WHERE staff_id=? ORDER BY id', id);
  const backlog = (who: string, other: string) => {
    const c = h.openConversation({ by: human.id, members: [who, other], message: 'Busy thread 0' });
    for (let i = 1; i <= REVIVAL_TAIL + 4; i++) h.post(c, human.id, `Busy thread ${i}`);
  };
  const ivy = h.hire({ handle: 'ivy', kind: 'agent', position: 'pool' });
  h.hire({ handle: 'jay', kind: 'agent', position: 'pool' });
  backlog('ivy', 'jay');
  host.tick();
  assert.equal(h.activeSession(ivy.id), undefined);
  const parkedRows = rows(ivy.id);
  assert.equal(parkedRows.length, REVIVAL_TAIL + 5);
  assert.ok(parkedRows.every(r => r.delivered_at === null && r.read_at === null), 'the parked backlog is untouched');
  h.openConversation({ by: human.id, members: ['ivy'], message: 'Wake up, ivy' });
  host.tick();
  const ivySession = h.activeSession(ivy.id);
  assert.ok(ivySession);
  const prompt = ivySession.prompt!;
  // Exact notice lines (`N. body`), so "Busy thread 1" does not match inside "Busy thread 10".
  const lines = new Set(prompt.split('\n').map(l => l.replace(/^\d+\. (\(URGENT\) )?/, '')));
  const inPrompt = (body: string) => lines.has(body);
  const after = rows(ivy.id), byId = new Map(after.map(r => [r.id, r]));
  const omitted = parkedRows.slice(0, 5), tail = parkedRows.slice(5);
  assert.deepEqual(omitted.map(r => r.body.replace(/^.*": /, '')), ['Busy thread 0', 'Busy thread 1', 'Busy thread 2', 'Busy thread 3', 'Busy thread 4']);
  assert.match(prompt, /Wake up, ivy/, 'the addressed notice is in the prompt');
  for (const r of tail) assert.ok(inPrompt(r.body), `tail notice ${r.id} is in the prompt`);
  assert.match(prompt, /\[5 older notices from while you had no session are unread in your inbox/, 'the prompt states the exact omitted count');
  const unreadInbox = new Map(h.inbox(ivy.id, { limit: 500 }).map(n => [n.id, n]));
  for (const r of omitted) {
    assert.ok(!inPrompt(r.body), `omitted notice ${r.id} is not in the prompt`);
    assert.ok(byId.get(r.id)!.delivered_at, `omitted notice ${r.id} is taken by this start (not steered later)`);
    assert.equal(byId.get(r.id)!.read_at, null, `omitted notice ${r.id} stays unread`);
    assert.equal(unreadInbox.get(r.id)?.body, r.body, `omitted notice ${r.id} is retrievable from the inbox by id and body`);
  }
  for (const r of after) assert.ok(inPrompt(r.body) || (r.read_at === null && unreadInbox.has(r.id)), `notice ${r.id} is either in the prompt or unread in the inbox`);
  // The next ticks steer nothing: no notice is pending and the queued prompt is unchanged.
  host.tick(); host.tick();
  assert.equal(undelivered(ivy.id), 0);
  assert.equal(h.activeSession(ivy.id)!.id, ivySession.id);
  assert.equal(h.activeSession(ivy.id)!.prompt, prompt, 'the omitted backlog is not steered into the new session');
  assert.deepEqual(rows(ivy.id), after);

  // A start that fails rolls back the take and the read_at reset together: the whole backlog stays pending and unread.
  const kim = h.hire({ handle: 'kim', kind: 'agent', position: 'pool' });
  h.hire({ handle: 'lou', kind: 'agent', position: 'pool' });
  backlog('kim', 'lou');
  h.setStaff('kim', { model: 'model-nobody-serves' });
  h.openConversation({ by: human.id, members: ['kim'], message: 'Wake up, kim' });
  host.tick();
  assert.equal(h.activeSession(kim.id), undefined);
  assert.ok(rows(kim.id).every(r => r.delivered_at === null && r.read_at === null && r.claimed_session === null), 'a failed start acknowledges nothing');
  h.setStaff('kim', { model: 'claude-opus-5-5' });
  host.tick();
  assert.match(h.activeSession(kim.id)!.prompt!, /Wake up, kim[\s\S]*5 older notices/, 'once startable it starts with the same bounded prompt');

  // #990: no notice of an agent that never had a session was acknowledged.
  const acked = h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM notices n JOIN staff s ON s.id=n.staff_id
    WHERE s.kind='agent' AND n.delivered_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessions x WHERE x.staff_id=s.id)`)!.n;
  assert.equal(acked, 0, 'no notice of a never-started agent is acknowledged');

  // An agent whose last session failed is revived by a direct message.
  h.db.run("UPDATE sessions SET status='failed', ended_at=? WHERE id=?", new Date().toISOString(), adaSession.id);
  h.openConversation({ by: human.id, members: ['ada'], message: 'Try again now there is disk space' });
  host.tick();
  const revived = h.activeSession(ada.id);
  assert.ok(revived && revived.id !== adaSession.id, 'a failed agent is revived by a new direct message');
  assert.match(revived.prompt!, /Try again now there is disk space/);

  // A start that cannot be satisfied is logged, and the notice stays pending rather than being dropped.
  h.setStaff('cid', { model: 'model-nobody-serves' });
  h.openConversation({ by: human.id, members: ['cid'], message: 'Are you there?' });
  host.tick();
  assert.equal(h.activeSession(cid.id), undefined);
  assert.ok(logs.some(line => /cannot start @cid/.test(line)), 'an unstartable agent is reported in the host log');
  const pending = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', cid.id)!.n;
  assert.ok(pending > 0, 'the message is kept for a later start, not dropped');

  // The reason is recorded on the staff row for the agent page, outside the rolled-back delivery transaction.
  const recorded = h.staff('cid');
  assert.match(recorded.start_error ?? '', /model-nobody-serves|no eligible|unavailable|no account/i, `start_error records the reason: ${recorded.start_error}`);
  assert.ok(recorded.start_error_at, 'start_error_at records when');
  // A stuck agent does not rewrite the row or the log every tick.
  const loggedOnce = logs.filter(line => /cannot start @cid/.test(line)).length;
  host.tick(); host.tick();
  assert.equal(h.staff('cid').start_error_at, recorded.start_error_at, 'the same reason does not rewrite the row');
  assert.equal(logs.filter(line => /cannot start @cid/.test(line)).length, loggedOnce, 'the same reason is logged once');

  // The web API behind the agent page and the sidebar shows it.
  await new Promise<void>(resolve => { app = startWeb(h, { me: 'human', port: 18941, onListening: resolve }); });
  const page = await fetch('http://127.0.0.1:18941/api/staff/cid').then(r => r.json());
  assert.equal(page.start_error?.reason, recorded.start_error, 'the agent page payload carries the start failure');
  const state = await fetch('http://127.0.0.1:18941/api/state').then(r => r.json());
  assert.equal(state.staff.find((x: { handle: string }) => x.handle === 'cid')?.start_error?.reason, recorded.start_error, 'the sidebar row carries it too');
  assert.equal(state.staff.find((x: { handle: string }) => x.handle === 'ada')?.start_error, null, 'a startable agent shows none');

  // Fixing the setting lets the pending message start a session, which clears the record.
  h.setStaff('cid', { model: 'claude-opus-5-5' });
  host.tick();
  assert.ok(h.activeSession(cid.id), 'the kept message starts the agent once its setting is usable');
  assert.equal(h.staff('cid').start_error, null, 'a successful start clears the recorded failure');
  const cleared = await fetch('http://127.0.0.1:18941/api/staff/cid').then(r => r.json());
  assert.equal(cleared.start_error, null, 'and the agent page no longer shows it');
  console.log('PASS direct messages and mentions start any agent; failed agents revive; start failures are logged, recorded once, shown to the agent page, kept and cleared on the next start');
} finally {
  app?.close();
  h.db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}
