import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-broadcast-'));
process.env.HARNESS_HOME = dir;
const { DB } = await import('../src/db.ts');
const { BROADCAST_TYPE, Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { appendClaude, compressRecord } = await import('../src/records.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const db = new DB(join(dir, 'harness.db'));
const h = new Harness(db);
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
host['usageDue'] = Infinity;
host['clockDue'] = Infinity;
h.definePosition({ slug: 'role', title: 'Standing role' });
const sender = h.hire({ handle: 'sender', kind: 'human', position: 'role' });
const human = h.hire({ handle: 'human', kind: 'human', position: 'role' });
const idle = h.hire({ handle: 'idle', kind: 'agent', position: 'role', manager: human.handle });
const running = h.hire({ handle: 'running', kind: 'agent' });
const absent = h.hire({ handle: 'absent', kind: 'agent', position: 'role', manager: human.handle });
const paused = h.hire({ handle: 'paused', kind: 'agent', position: 'role' });
const queued = h.hire({ handle: 'queued', kind: 'agent' });
const outsider = h.hire({ handle: 'outsider', kind: 'human' });
const retired = h.hire({ handle: 'retired', kind: 'agent', position: 'role' });
h.retire(retired.id);
h.db.run("UPDATE staff SET status='paused' WHERE id=?", paused.id);
const ticket = h.createTicket({ by: sender.id, title: 'Related work', assignee: idle.handle });
const send = (args: Record<string, unknown>, from = sender.id) =>
  JSON.parse(callTool({ h, staffId: from }, 'broadcast_notice', { message: 'Awareness update', delivery: 'wake_related_idle', ...args }));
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
  assert.throws(() => send({ recipients: ['@human', '@missing'] }), /No such staff/);
  assert.throws(() => send({ recipients: ['@[role]', `C-${ticket}`] }), /Invalid recipient/);
  assert.throws(() => send({ recipients: ['@human', '@[rôle]'] }), /Invalid recipient/);
  assert.throws(() => send({ recipients: ['@Koder'] }), /Invalid recipient/);
  assert.throws(() => send({ recipients: ['@human'], message: '  ' }), /Bad arguments/);
  assert.throws(() => send({ recipients: ['@sender', '@retired'] }), /No eligible recipients/);
  assert.throws(() => send({ recipients: ['@human'] }, paused.id), /Only active staff/);
  assert.deepEqual(send({ recipients: ['@HUMAN', '@human'], ticket, message: 'Private audience text' }), { recipients: 1 });
  assert.equal(broadcasts(human.id)[0].body, `@sender · T-${ticket}: Private audience text`);
  assert.equal(broadcasts(outsider.id).length, 0);
  assert.doesNotMatch(JSON.stringify(h.recentEvents(20)), /Private audience text/);
  assert.deepEqual(send({ recipients: ['@[role]'] }), { recipients: 4 });
  assert.deepEqual(send({ recipients: [`#T-${ticket}`] }), { recipients: 2 });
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
  for (let i = 0; i < 10; i++) send({ recipients: ['@idle', '@running', '@queued'], message: `Quiet update ${i}` });
  host.tick();
  assert.equal(h.session(idleId).status, 'idle', 'unrelated notices never wake by volume');
  assert.equal(h.session(queuedId).prompt, 'original prompt');
  assert.equal(h.session(pausedId).status, 'idle');
  assert.equal(h.activeSession(absent.id), undefined);
  assert.equal(steered, '', 'broadcast alone never steers');
  assert.equal(broadcasts(idle.id).length, 11);
  assert.equal(broadcasts(running.id).length, 10);
  assert.equal(h.takeNotices(running.id).length, 0, 'ordinary collection does not claim broadcasts');

  send({ recipients: ['@running'], message: 'Second broadcast' });
  h.emit({ type: 'test.work', entity: ['staff', running.id], summary: 'Actionable update', notify: [running.id], urgent: true });
  host.tick();
  assert.match(steered, /Actionable update/);
  assert.doesNotMatch(steered, /broadcast|Quiet update/);
  h.db.run("UPDATE sessions SET status='idle' WHERE id=?", runningId);
  host.tick();
  assert.equal(h.session(runningId).status, 'idle', 'an ineligible broadcast never wakes a subsequent idle turn');
  assert.equal(broadcasts(running.id).length, 11);

  const nextTurn = h.hire({ handle: 'next-turn', kind: 'agent' });
  const nextTurnId = setSession(nextTurn.id, 'idle');
  optIn(nextTurn.id, true);
  callTool({ h, staffId: sender.id }, 'broadcast_notice', { recipients: ['@next-turn'], message: 'Read at the next turn' });
  host.tick();
  assert.equal(h.session(nextTurnId).status, 'idle', 'default delivery does not wake an opted-in recipient');
  h.queuePrompt(nextTurn.id, 'Ordinary queued work');
  h.db.run("UPDATE sessions SET runtime='claude' WHERE id=?", nextTurnId);
  let naturalPrompt = '';
  host['runClaude'] = async ({ prompt }) => { naturalPrompt = prompt; return {}; };
  await host.runTurn(nextTurnId);
  assert.match(naturalPrompt, /Ordinary queued work[\s\S]*unread announcements/);
  assert.doesNotMatch(naturalPrompt, /Read at the next turn/, 'the reminder does not expose announcement text');
  h.emit({ type: 'test.work', entity: ['staff', nextTurn.id], summary: 'An ordinary unread notice', notify: [nextTurn.id] });
  assert.match(callTool({ h, staffId: nextTurn.id, sessionId: nextTurnId }, 'inbox', { broadcasts_only: true, mark_read: true }), /Read at the next turn/);
  assert.equal(broadcasts(nextTurn.id).length, 0);
  assert.ok(h.inbox(nextTurn.id).some(n => n.type === 'test.work'), 'marking announcements read preserves ordinary notices');

  send({ recipients: ['@idle'], ticket, message: 'Linked update' });
  send({ recipients: ['@running'], message: 'Opted-in update' });
  host.tick();
  assert.equal(h.session(idleId).status, 'queued');
  assert.match(h.session(idleId).prompt!, /Do not acknowledge or reply[\s\S]*Linked update/);
  assert.doesNotMatch(h.session(idleId).prompt!, /Quiet update/);
  assert.equal(h.session(runningId).status, 'queued');
  assert.match(h.session(runningId).prompt!, /Opted-in update/);
  assert.equal(broadcasts(idle.id).length, 11, 'only the routed broadcast was marked read');
  assert.equal(broadcasts(idle.id, true).length, 12);

  h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", idleId);
  send({ recipients: ['@idle'], ticket, message: 'Reassigned before delivery' });
  h.db.run('UPDATE tickets SET assignee_id=? WHERE id=?', running.id, ticket);
  host.tick();
  assert.equal(h.session(idleId).status, 'idle');
  assert.equal(broadcasts(idle.id).length, 12);
  assert.equal(h.listConversations({}).length, 0);

  h.db.run("UPDATE sessions SET status='running', prompt=NULL WHERE id=?", runningId);
  steered = '';
  send({
    recipients: ['@idle', '@absent', '@paused', '@queued', '@running'],
    message: 'Awareness for all idle recipients', delivery: 'wake_all_idle',
  });
  host.tick();
  assert.equal(h.session(idleId).status, 'queued', 'explicit all-idle delivery wakes an unrelated, opted-out idle agent');
  assert.match(h.session(idleId).prompt!, /Awareness for all idle recipients/);
  assert.equal(h.session(queuedId).prompt, 'original prompt');
  assert.equal(h.session(pausedId).status, 'idle');
  assert.equal(h.activeSession(absent.id), undefined);
  assert.equal(steered, '', 'all-idle delivery still cannot steer a running agent');

  const lead = h.hire({ handle: 'lead', kind: 'agent', manager: human.handle });
  const author = h.hire({ handle: 'author', kind: 'agent', manager: lead.handle });
  const authorSession = setSession(author.id, 'running');
  const privateMessage = 'Broadcast text from a managed agent';
  const args = { recipients: ['@running'], message: privateMessage };
  const record = (by: number, session: number) => callTool({ h, staffId: by }, 'record_read', { session });
  // T-223: sending or receiving an announcement never hides a record. Humans and managers read it as any other.
  appendClaude(authorSession, 'author-native', [{ type: 'assistant', uuid: 'sender-call', message: { content: [
    { type: 'tool_use', id: 'broadcast-call', name: 'mcp__harness__broadcast_notice', input: args },
  ] } }]);
  callTool({ h, staffId: author.id, sessionId: authorSession }, 'broadcast_notice', args);
  assert.match(record(human.id, authorSession), /Broadcast text from a managed agent/);
  assert.match(record(author.id, authorSession), /Broadcast text from a managed agent/);
  assert.match(record(lead.id, authorSession), /Broadcast text from a managed agent/, 'an agent manager reads it too');
  assert.throws(() => record(queued.id, authorSession), /Only a human, @author or their manager/, 'ordinary access rules still apply');

  appendClaude(idleId, 'receiver-native', [{ type: 'user', uuid: 'delivered-notice', message: { content: 'Linked update' } }]);
  assert.ok(compressRecord(idleId));
  assert.match(record(human.id, idleId), /Linked update/);
  assert.match(record(idle.id, idleId), /Linked update/);

  const inboxReader = setSession(absent.id, 'running');
  const result = callTool({ h, staffId: absent.id, sessionId: inboxReader }, 'inbox', {});
  assert.match(result, /Awareness update/);
  appendClaude(inboxReader, 'inbox-native', [{ type: 'user', uuid: 'inbox-result', message: { content: [
    { type: 'tool_result', tool_use_id: 'inbox-call', content: result },
  ] } }]);
  assert.match(record(human.id, inboxReader), /Awareness update/);
  assert.match(record(absent.id, inboxReader), /Awareness update/);
  writeFileSync(join(dir, 'logs', `S-${idleId}.log`), `[2026-12-13T00:00:00.000Z] PROMPT Linked update\n`);
  const cli = (handle: string) => spawnSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', 'src/cli.ts', '--as', handle, 'log', `S-${idleId}`], { encoding: 'utf8' });
  const humanLog = cli(human.handle);
  assert.equal(humanLog.status, 0);
  assert.match(humanLog.stdout, /Linked update/);
  const ownLog = cli(idle.handle);
  assert.equal(ownLog.status, 0);
  assert.match(ownLog.stdout, /Linked update/);
  h.db.run('UPDATE sessions SET summary=?, error=? WHERE id=?', 'Announcement recipient summary', 'Announcement recipient error', idleId);
  h.db.run('UPDATE sessions SET summary=?, error=? WHERE id=?', 'Ordinary summary', 'Ordinary error', queuedId);
  const listed = JSON.parse(callTool({ h, staffId: human.id }, 'sessions_list', {}));
  const listedSession = (id: number) => listed.find((s: { id: string }) => s.id === `S-${id}`);
  assert.equal(listedSession(idleId).summary, 'Announcement recipient summary');
  assert.equal(listedSession(idleId).error, 'Announcement recipient error');
  assert.equal(listedSession(queuedId).summary, 'Ordinary summary');
  assert.equal(listedSession(queuedId).error, 'Ordinary error');
  const cliSessions = spawnSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', 'src/cli.ts', '--as', human.handle, 'sessions'], { encoding: 'utf8' });
  assert.equal(cliSessions.status, 0);
  assert.match(cliSessions.stdout, /Announcement recipient summary/);
  assert.match(cliSessions.stdout, /Ordinary summary/);
  const handover = h.handOver(authorSession, `Continue the same work after reading the earlier notes from the agent. ${privateMessage}.`);
  assert.doesNotThrow(() => record(human.id, handover.to));

  const app = await new Promise<ReturnType<typeof startWeb>>(ready => {
    const app = startWeb(h, { me: human.handle, port: 0, onListening: () => ready(app) });
  });
  try {
    const html = await fetch(app.url).then(r => r.text());
    const script = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    new Script(script.replace(/^import .*;\r?$/gm, ''));
    assert.match(script, /Send an announcement/);
    assert.match(script, /Announcement · no reply needed/);
    assert.match(script, /Wake all idle recipients/);
    assert.match(script, /@riley, #T-158, @\[coder\]/);
    const response = await fetch(app.url + '/api/inbox').then(r => r.json());
    assert.ok(response.some((n: { type: string; body: string }) =>
      n.type === BROADCAST_TYPE && n.body.endsWith('Private audience text')));
    const sent = await fetch(app.url + '/api/tool/broadcast_notice', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recipients: ['@sender'], message: 'Sent from the Inbox API' }),
    }).then(r => r.json());
    assert.deepEqual(sent, { ok: true, result: { recipients: 1 } });
    assert.equal(broadcasts(sender.id)[0].body, '@human: Sent from the Inbox API');
    for (const id of [authorSession, idleId, inboxReader])
      assert.ok((await fetch(app.url + `/api/session/${id}/record`).then(r => r.json())).total > 0, `S-${id} record is readable`);
    assert.ok((await fetch(app.url + `/api/session/${idleId}/log`).then(r => r.json())).length > 0);
    const session = await fetch(app.url + `/api/session/${idleId}`).then(r => r.json());
    assert.equal(session.private_record, undefined);
    assert.equal(session.summary, 'Announcement recipient summary');
    assert.equal(session.error, 'Announcement recipient error');
  } finally {
    await app.close();
  }

  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  const reviewTicket = h.createTicket({ by: sender.id, title: 'Legacy review' });
  h.reviewRequest(sender.id, reviewTicket);
  const reviewer = h.staff(`reviewer-t${reviewTicket}`);
  const original = h.activeSession(reviewer.id)!;
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", original.id);
  send({ recipients: [`@${reviewer.handle}`], ticket: reviewTicket, message: 'Legacy review awareness' });
  host.tick();
  const reviewBroadcast = broadcasts(reviewer.id)[0];
  h.retire(reviewer.id);
  assert.match(h.reviewRequest(sender.id, reviewTicket), /revived reviewer of this ticket/);
  assert.notEqual(h.activeSession(reviewer.id)?.id, original.id);
  assert.equal(h.inbox(reviewer.id).find(n => n.id === reviewBroadcast.id)?.read, 0);
  assert.equal(h.db.get('SELECT delivered_at FROM notices WHERE id=?', reviewBroadcast.id)?.delivered_at, null);
  assert.doesNotMatch(h.activeSession(reviewer.id)!.prompt!, /Legacy review awareness/);

  h.subscribe(outsider.id, 'ticket', String(reviewTicket));
  assert.deepEqual(send({ recipients: ['@human', '@[ROLE]', '@running', `#T-${ticket}`, `T-${reviewTicket}`],
    message: 'Mixed recipients', delivery: 'next_turn' }), { recipients: 6 });
  for (const member of [human, idle, absent, paused, running, outsider]) {
    const delivered = broadcasts(member.id).filter(n => n.body.endsWith('Mixed recipients'));
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].body, new RegExp(`T-${ticket}, T-${reviewTicket}`));
  }
  optIn(nextTurn.id, false);
  h.takeNotices(nextTurn.id);
  h.subscribe(nextTurn.id, 'ticket', String(reviewTicket));
  h.db.run('UPDATE tickets SET assignee_id=? WHERE id=?', nextTurn.id, reviewTicket);
  h.db.run("UPDATE sessions SET ticket_id=?, status='idle', prompt=NULL WHERE id=?", reviewTicket, nextTurnId);
  send({ recipients: [`#T-${ticket}`, `#T-${reviewTicket}`], message: 'Linked through the second watcher ticket' });
  host.tick();
  assert.equal(h.session(nextTurnId).status, 'queued');
  assert.match(h.session(nextTurnId).prompt!, /Linked through the second watcher ticket/);

  const reopened = new DB(join(dir, 'harness.db'));
  try {
    const recovered = new Harness(reopened);
    assert.equal(recovered.staff(running.id).broadcast_wake, 1);
  } finally {
    reopened.raw.close();
  }
  console.log('Broadcast audience, Inbox privacy, and host routing checks passed');
} finally {
  db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}
