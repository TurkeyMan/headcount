import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const home = mkdtempSync(join(tmpdir(), 'harness-ticket-flow-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { Host } = await import('../src/host.ts');
const { callTool, TOOLS } = await import('../src/tools.ts');
const { startupDocuments } = await import('../src/startup-documents.ts');

const h = new Harness();
const hosts: InstanceType<typeof Host>[] = [];
try {
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  for (const handle of ['owner', 'watcher', 'other-merger']) h.hire({ handle, kind: 'human', position: 'manager' });
  for (const handle of ['author', 'replacement', 'parked']) h.hire({ handle, kind: 'agent', position: 'coder', manager: 'owner' });
  const id = (handle: string) => h.staff(handle).id;
  const owner = id('owner'), watcher = id('watcher'), merger = id('other-merger'), author = id('author'), replacement = id('replacement');
  const call = (staffId: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId, home }, name, args);
  const pending = (staffId: number, ticket: number) => h.peekNotices(staffId)
    .filter(n => n.entity_type === 'ticket' && n.entity_id === ticket);
  const count = (staffId: number, ticket: number, type: string) => pending(staffId, ticket).filter(n => n.type === type).length;
  const flush = () => { for (const person of h.staffList()) h.takeNotices(person.id); };
  const project = h.defineProject({ by: owner, slug: 'workflow', name: 'Workflow' });
  const otherProject = h.defineProject({ by: owner, slug: 'other', name: 'Other' });
  const watch = (staffId: number, event: string, scope?: string) => call(staffId, 'subscribe', {
    target_type: 'event_type', target: event, ...(scope === undefined ? {} : { project: scope }),
  });

  watch(watcher, 'ticket.created', 'P:workflow');
  watch(watcher, 'ticket.*', 'P:workflow');
  watch(watcher, '*', 'P:workflow');
  watch(watcher, 'ticket.created', 'P:workflow');
  watch(watcher, 'ticket.landed');
  watch(watcher, 'ticket.landed', 'P:workflow');
  assert.equal(h.subscriptions(watcher).length, 5, 'scoped and global watch IDs are distinct, retries deduplicate');
  assert.throws(() => watch(watcher, '*', 'P:missing'), /project/i);
  assert.throws(() => call(watcher, 'subscribe', { target_type: 'project', target: 'P:other', project: 'P:workflow' }), /event_type/);
  const ticket = h.createTicket({ by: merger, owner: 'owner', assignee: 'author', title: 'Author signed off', project: project.slug });
  const other = h.createTicket({ by: merger, owner: 'owner', title: 'Other project', project: otherProject.slug });
  assert.equal(count(watcher, ticket, 'ticket.created'), 1);
  assert.equal(count(watcher, other, 'ticket.created'), 0);
  assert.equal(count(owner, ticket, 'ticket.created'), 0);
  assert.equal(count(author, ticket, 'ticket.created'), 1);
  assert.equal(h.subscriptions(author).length, 0, 'assignment creates no watch');
  flush();

  h.updateTicket(ticket, author, { status: 'in_progress' });
  h.updateTicket(ticket, owner, { assignee: 'replacement', brief: 'Updated brief' });
  assert.equal(count(author, ticket, 'ticket.assigned'), 1);
  assert.equal(count(replacement, ticket, 'ticket.assigned'), 1);
  h.updateTicket(ticket, owner, { assignee: 'author' });
  h.noteTicket(ticket, author, 'Routine progress');
  assert.equal(count(owner, ticket, 'ticket.progress'), 0);
  h.updateTicket(ticket, author, { status: 'blocked' });
  assert.equal(pending(owner, ticket).at(-1)?.urgent, 0);
  h.updateTicket(ticket, owner, { priority: 'urgent', status: 'in_progress' });
  h.updateTicket(ticket, author, { status: 'blocked' });
  assert.equal(pending(owner, ticket).filter(n => n.urgent === 1).length, 1);
  h.updateTicket(ticket, author, { status: 'in_progress' });
  flush();

  const pr = 'https://github.com/example/headcount/pull/1';
  let head = 'a'.repeat(40);
  h.prHeadReader = () => ({ head, state: 'OPEN' });
  assert.throws(() => call(merger, 'ticket_sign_off', { ticket, reason: 'Readme only', prs: [pr] }), /assignee/);
  assert.throws(() => call(author, 'ticket_update', { ticket, status: 'signed_off' }), /ticket_sign_off/);
  call(author, 'ticket_sign_off', { ticket, reason: 'Readme only', prs: [pr] });
  assert.equal(h.ticket(ticket).status, 'signed_off');
  assert.equal(h.ticketSignOff(ticket)?.reason, 'Readme only');
  assert.deepEqual(h.ticketSignOff(ticket)?.heads, [{ pr, head }]);
  assert.throws(() => h.getReview(ticket), /No structured review/);
  assert.equal(count(owner, ticket, 'ticket.signed_off'), 1);
  assert.equal(count(watcher, ticket, 'ticket.signed_off'), 1);
  assert.equal(count(author, ticket, 'ticket.signed_off'), 0);
  head = 'b'.repeat(40);
  assert.equal(h.ticketSignOff(ticket)?.heads?.[0].head, 'a'.repeat(40), 'new commits never inherit the old author sign-off');
  h.updateTicket(ticket, author, { status: 'in_progress' });
  assert.equal(h.ticketSignOff(ticket), null);
  call(author, 'ticket_sign_off', { ticket, reason: 'Readme only', prs: [pr] });
  assert.deepEqual(h.ticketSignOff(ticket)?.heads, [{ pr, head }]);
  watch(merger, 'ticket.landed');
  flush();
  assert.throws(() => call(author, 'ticket_update', { ticket, status: 'done' }), /Only the owner or a manager/);
  call(merger, 'ticket_update', { ticket, status: 'done', result: 'Merged' });
  call(merger, 'ticket_update', { ticket, status: 'done' });
  assert.equal(count(owner, ticket, 'ticket.landed'), 1);
  assert.equal(count(author, ticket, 'ticket.landed'), 1);
  assert.equal(count(watcher, ticket, 'ticket.landed'), 1);
  assert.equal(count(merger, ticket, 'ticket.landed'), 0);

  const reviewed = h.createTicket({ by: owner, assignee: 'author', title: 'Independently reviewed', project: project.slug });
  h.updateTicket(reviewed, author, { status: 'in_progress' });
  const request = () => call(author, 'review_request', { ticket: reviewed, packet: { prs: [pr] } });
  request();
  const submit = (verdict: 'pass' | 'changes_requested') => {
    const round = h.getReview(reviewed);
    call(id(round.reviewer), 'review_submit', { ticket: reviewed, round: round.round, source_id: round.source_id, verdict,
      summary: 'Review completed', report: 'Inspected the change',
      findings: verdict === 'pass' ? [] : [{ priority: 'P2', location: 'readme.md', change: 'Cover the broken link' }] });
  };
  assert.throws(() => h.signOffTicket(author, reviewed, 'Attempt to skip a pending review'), /in-progress/);
  submit('changes_requested');
  h.updateTicket(reviewed, author, { status: 'in_progress' });
  assert.throws(() => h.signOffTicket(author, reviewed, 'Attempt to skip review findings'), /unresolved/);
  request();
  flush();
  submit('pass');
  assert.equal(h.ticket(reviewed).status, 'signed_off');
  assert.equal(h.getReview(reviewed).result?.verdict, 'pass');
  assert.equal(h.getReview(reviewed).superseded, false);
  assert.equal(count(owner, reviewed, 'ticket.signed_off'), 1);
  flush();

  const cancelled = h.createTicket({ by: owner, assignee: 'author', title: 'Cancelled work' });
  h.updateTicket(cancelled, owner, { status: 'cancelled' });
  const cancelNotice = pending(author, cancelled).find(n => n.type === 'ticket.status');
  assert.match(cancelNotice?.body ?? '', /Stop work.*Clean up.*session_end/);
  assert.equal(pending(owner, cancelled).length, 0, 'the actor does not get their own cancellation');
  flush();

  const startHost = () => {
    const host = new Host(h, { maxConcurrent: 0, log: () => {}, accountProbes: false });
    hosts.push(host);
    return host;
  };
  const idle = (staffId: number) => {
    const sid = h.queuePrompt(staffId, 'fixture');
    h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", sid);
    return sid;
  };
  const sid = idle(author);
  const emit = (staffId: number, summary: string, delivery: 'batched' | 'fyi', urgent = false) =>
    h.emit({ type: 'ticket.updated', entity: ['ticket', ticket], explicitOnly: true, notify: [staffId], summary, delivery, urgent });
  const age = (event: number, ms: number) =>
    h.db.run('UPDATE notices SET created_at=? WHERE event_id=?', new Date(Date.now() - ms).toISOString(), event);

  const firstHost = startHost();
  age(emit(author, 'lone batched notice', 'batched'), 301_000);
  firstHost.tick();
  assert.equal(h.session(sid).status, 'queued', 'one batched notice is enough when due');
  assert.match(h.session(sid).prompt!, /lone batched notice/);
  h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", sid);
  const oldest = emit(author, 'first batch notice', 'batched');
  h.markRead(author, [h.peekNotices(author)[0].id]);
  firstHost.tick();
  assert.equal(h.session(sid).status, 'idle', 'a fresh batch does not immediately wake');
  age(oldest, 301_000);
  emit(author, 'later batch notice', 'batched');
  emit(author, 'background information', 'fyi');
  const restarted = startHost();
  restarted.tick();
  assert.equal(h.session(sid).status, 'queued');
  assert.match(h.session(sid).prompt!, /first batch notice.*later batch notice.*background information/s);
  assert.equal(h.peekNotices(author).length, 0);

  h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", sid);
  age(emit(author, 'FYI alone', 'fyi'), 900_000);
  age(emit(id('parked'), 'Parked worker', 'batched'), 900_000);
  restarted.tick();
  assert.equal(h.session(sid).status, 'idle');
  assert.equal(h.activeSession(id('parked')), undefined);
  emit(author, 'urgent exception', 'fyi', true);
  restarted.tick();
  assert.match(h.session(sid).prompt!, /URGENT.*urgent exception/);
  assert.match(h.session(sid).prompt!, /FYI alone/);

  const early = emit(author, 'batch carried into an already queued turn', 'batched');
  emit(author, 'FYI carried into an already queued turn', 'fyi');
  const claim = h.db.tx(() => restarted['claimTurn'](h.session(sid), h.staff(author), '[fixture]'));
  assert.match(claim.prompt, /batch carried.*FYI carried/s);
  assert.ok(h.db.get('SELECT 1 FROM notices WHERE event_id=? AND delivered_at IS NOT NULL', early));
  h.db.run("UPDATE sessions SET status='idle', active_prompt=NULL WHERE id=?", sid);

  call(owner, 'startup_guidance_set', { company: { name: 'Notice workflow fixture', text: '' } });
  const guide = startupDocuments(h, { ...h.session(sid), ticket_id: reviewed }, h.staff(author), h.position('coder'))?.homeText ?? '';
  assert.equal(guide.match(/### Notification subscriptions/g)?.length, 1);
  assert.match(guide, /ticket\.created.+project="P:server"/);
  assert.match(guide, /ticket_sign_off/);
  assert.match(TOOLS.find(tool => tool.name === 'land_request')?.description ?? '', /legacy host landing mode only.*GitHub follower mode/);
  console.log('Ticket roles, project watches, sign-off, landing, durable batches and startup guidance passed.');

  const legacyPath = join(home, 'legacy.db');
  const legacy = new DB(legacyPath);
  legacy.run("INSERT INTO staff (id,handle,name,kind,created_at) VALUES (42,'legacy','Legacy','human',?)", new Date().toISOString());
  legacy.raw.exec('DROP TABLE subscriptions; CREATE TABLE subscriptions (id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), target_type TEXT NOT NULL, target TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(staff_id,target_type,target));');
  legacy.run("INSERT INTO subscriptions VALUES (28,42,'event_type','ticket.created',?)", new Date().toISOString());
  legacy.raw.close();
  const migrated = new DB(legacyPath);
  try {
    assert.deepEqual({ ...migrated.get<{ id: number; staff_id: number; project_id: number | null }>('SELECT id, staff_id, project_id FROM subscriptions') }, { id: 28, staff_id: 42, project_id: null });
    assert.throws(() => migrated.run("INSERT INTO subscriptions (staff_id,target_type,target,created_at) VALUES (42,'event_type','ticket.created',?)", new Date().toISOString()), /UNIQUE/);
  } finally { migrated.raw.close(); }
  console.log('Legacy subscription migration preserves watch IDs and global uniqueness.');
} finally {
  for (const host of hosts) await host.stop(0);
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true });
}

