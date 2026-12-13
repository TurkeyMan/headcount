import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';

const dir = mkdtempSync(join(tmpdir(), 'harness-broadcast-'));
process.env.HARNESS_HOME = dir;
const { DB } = await import('../src/db.ts');
const { BROADCAST_TYPE, Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { startWeb } = await import('../src/web.ts');

const db = new DB(join(dir, 'broadcast.db'));
const h = new Harness(db);
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
host['usageDue'] = Infinity;
host['clockDue'] = Infinity;
h.definePosition({ slug: 'role', title: 'Standing role' });
const sender = h.hire({ handle: 'sender', kind: 'human', position: 'role' });
const human = h.hire({ handle: 'human', kind: 'human', position: 'role' });
const idle = h.hire({ handle: 'idle', kind: 'agent', position: 'role' });
const running = h.hire({ handle: 'running', kind: 'agent' });
const absent = h.hire({ handle: 'absent', kind: 'agent', position: 'role' });
const paused = h.hire({ handle: 'paused', kind: 'agent', position: 'role' });
const queued = h.hire({ handle: 'queued', kind: 'agent' });
const outsider = h.hire({ handle: 'outsider', kind: 'human' });
const retired = h.hire({ handle: 'retired', kind: 'agent', position: 'role' });
h.retire(retired.id);
h.db.run("UPDATE staff SET status='paused' WHERE id=?", paused.id);
const ticket = h.createTicket({ by: sender.id, title: 'Related work', assignee: idle.handle });
const send = (args: Record<string, unknown>, from = sender.id) =>
  JSON.parse(callTool({ h, staffId: from }, 'broadcast_notice', { message: 'Awareness update', ...args }));
const optIn = (staffId: number, enabled?: boolean) =>
  JSON.parse(callTool({ h, staffId }, 'broadcast_wake', { enabled }));
const broadcasts = (staffId: number, includeRead = false) =>
  h.inbox(staffId, { include_read: includeRead }).filter(n => n.type === BROADCAST_TYPE);
const setSession = (staffId: number, status: string, ticketId?: number) => {
  const id = h.queuePrompt(staffId, 'original prompt', { ticket_id: ticketId });
  if (status !== 'queued') h.db.run('UPDATE sessions SET status=?, prompt=NULL WHERE id=?', status, id);
  return id;
};
const idleId = setSession(idle.id, 'idle', ticket);
const runningId = setSession(running.id, 'running');
const pausedId = setSession(paused.id, 'idle');
const queuedId = setSession(queued.id, 'queued');
for (const s of h.staffList()) h.takeNotices(s.id);

try {
  h.subscribe(human.id, 'ticket', String(ticket));
  h.subscribe(paused.id, 'ticket', String(ticket));
  h.subscribe(outsider.id, 'staff', sender.handle);
  h.subscribe(outsider.id, 'event_type', '*');
  assert.throws(() => send({ handles: [human.handle, 'missing'] }), /No such staff/);
  assert.throws(() => send({ handles: [human.handle], position: 'role' }), /Choose one/);
  assert.throws(() => send({ watchers: `C-${ticket}` }), /Bad arguments/);
  assert.throws(() => send({ handles: [human.handle], message: '  ' }), /Bad arguments/);
  assert.throws(() => send({ handles: [sender.handle, retired.handle] }), /No eligible recipients/);
  assert.throws(() => send({ handles: [human.handle] }, paused.id), /Only active staff/);
  assert.deepEqual(send({ handles: ['@HUMAN', human.handle], ticket, message: 'Private audience text' }), { recipients: 1 });
  assert.equal(broadcasts(human.id)[0].body, `@sender · T-${ticket}: Private audience text`);
  assert.equal(broadcasts(outsider.id).length, 0);
  assert.doesNotMatch(JSON.stringify(h.recentEvents(20)), /Private audience text/);
  assert.deepEqual(send({ position: 'role' }), { recipients: 4 });
  assert.deepEqual(send({ watchers: `T-${ticket}` }), { recipients: 2 });
  assert.equal(broadcasts(idle.id).length, 1, 'assignment alone does not make someone a watcher');
  assert.equal(broadcasts(paused.id).length, 2);
  assert.equal(broadcasts(retired.id).length, 0);
  assert.equal(h.listConversations({}).length, 0);

  assert.deepEqual(optIn(running.id), { enabled: false });
  assert.deepEqual(optIn(running.id, true), { enabled: true });
  optIn(absent.id, true);
  optIn(paused.id, true);
  optIn(queued.id, true);
  assert.throws(() => optIn(human.id, true), /Only agents/);
  let steered = '';
  host['running'].set(runningId, { abort: () => {}, steer: async text => { steered = text; return true; } });
  for (let i = 0; i < 10; i++) send({ handles: [idle.handle, running.handle, queued.handle], message: `Quiet update ${i}` });
  host.tick();
  assert.equal(h.session(idleId).status, 'idle', 'unrelated notices never wake by volume');
  assert.equal(h.session(queuedId).prompt, 'original prompt');
  assert.equal(h.session(pausedId).status, 'idle');
  assert.equal(h.activeSession(absent.id), undefined);
  assert.equal(steered, '', 'broadcast alone never steers');
  assert.equal(broadcasts(idle.id).length, 11);
  assert.equal(broadcasts(running.id).length, 10);
  assert.equal(h.takeNotices(running.id).length, 0, 'ordinary collection does not claim broadcasts');

  send({ handles: [running.handle], message: 'Second broadcast' });
  h.emit({ type: 'test.work', entity: ['staff', running.id], summary: 'Actionable update', notify: [running.id], urgent: true });
  host.tick();
  assert.match(steered, /Actionable update/);
  assert.doesNotMatch(steered, /broadcast|Quiet update/);
  h.db.run("UPDATE sessions SET status='idle' WHERE id=?", runningId);
  host.tick();
  assert.equal(h.session(runningId).status, 'idle', 'an ineligible broadcast never wakes a subsequent idle turn');
  assert.equal(broadcasts(running.id).length, 11);

  send({ handles: [idle.handle], ticket, message: 'Linked update' });
  send({ handles: [running.handle], message: 'Opted-in update' });
  host.tick();
  assert.equal(h.session(idleId).status, 'queued');
  assert.match(h.session(idleId).prompt!, /Do not acknowledge or reply[\s\S]*Linked update/);
  assert.doesNotMatch(h.session(idleId).prompt!, /Quiet update/);
  assert.equal(h.session(runningId).status, 'queued');
  assert.match(h.session(runningId).prompt!, /Opted-in update/);
  assert.equal(broadcasts(idle.id).length, 11, 'only the routed broadcast was marked read');
  assert.equal(broadcasts(idle.id, true).length, 12);

  h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", idleId);
  send({ handles: [idle.handle], ticket, message: 'Reassigned before delivery' });
  h.db.run('UPDATE tickets SET assignee_id=? WHERE id=?', running.id, ticket);
  host.tick();
  assert.equal(h.session(idleId).status, 'idle');
  assert.equal(broadcasts(idle.id).length, 12);
  assert.equal(h.listConversations({}).length, 0);

  const app = startWeb(h, { me: human.handle, port: 18958 });
  try {
    const html = await fetch(app.url).then(r => r.text());
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    new Script(script);
    assert.match(script, /Send a broadcast/);
    assert.match(script, /Broadcast · no reply needed/);
    const response = await fetch(app.url + '/api/inbox').then(r => r.json());
    assert.ok(response.some((n: { type: string; body: string }) =>
      n.type === BROADCAST_TYPE && n.body.endsWith('Private audience text')));
    const sent = await fetch(app.url + '/api/tool/broadcast_notice', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handles: [sender.handle], message: 'Sent from the Inbox API' }),
    }).then(r => r.json());
    assert.deepEqual(sent, { ok: true, result: { recipients: 1 } });
    assert.equal(broadcasts(sender.id)[0].body, '@human: Sent from the Inbox API');
  } finally {
    await app.close();
  }

  const reopened = new DB(join(dir, 'broadcast.db'));
  try {
    assert.equal(new Harness(reopened).staff(running.id).broadcast_wake, 1);
  } finally {
    reopened.raw.close();
  }
  console.log('Broadcast audience, Inbox privacy, and host routing checks passed');
} finally {
  db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}
