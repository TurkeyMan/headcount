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
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const h = new Harness();
const hosts: InstanceType<typeof Host>[] = [];
try {
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  for (const handle of ['owner', 'watcher', 'other-merger', 'triage', 'global-triage']) h.hire({ handle, kind: 'human', position: 'manager' });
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

  const triage = id('triage'), globalTriage = id('global-triage');
  const subscribe = (staffId: number, options: { project?: string; unassigned_only?: boolean } = {}) =>
    call(staffId, 'subscribe', { target_type: 'event_type', target: 'ticket.created', ...options });
  const scoped = { project: 'P:workflow', unassigned_only: true };
  assert.match(subscribe(triage, scoped), /P:workflow \(unassigned only\)/);
  subscribe(triage, scoped);
  subscribe(globalTriage, { unassigned_only: true });
  subscribe(merger);
  for (const target of ['*', 'ticket.*', 'ticket.assigned'])
    assert.throws(() => call(triage, 'subscribe', { target_type: 'event_type', target, unassigned_only: true }), /exact ticket.created/);
  assert.throws(() => call(triage, 'subscribe', { target_type: 'project', target: 'P:workflow', unassigned_only: true }), /exact ticket.created/);

  const file = (staffId: number, tool: 'ticket_create' | 'issue_file', args: Record<string, unknown>) =>
    Number(call(staffId, tool, args).match(/\bT-(\d+)\b/)![1]);
  const createdCount = (staffId: number, ticketId: number) => count(staffId, ticketId, 'ticket.created');
  const create = (title: string, args: Record<string, unknown> = {}) =>
    file(author, 'ticket_create', { project: 'P:workflow', title, ...args });
  const unassigned = create('Unassigned task');
  const assigned = create('Task assigned at filing', { assignee: 'replacement' });
  const selfAssigned = create('Self-assigned task', { assignee: 'author' });
  const issue = file(author, 'issue_file', { title: 'Triage issue', project: 'P:workflow' });
  const outOfScope = create('Task in another project', { project: 'P:other' });
  const own = file(triage, 'ticket_create', { title: 'Triage watcher files a task', project: 'P:workflow' });
  const filed = [unassigned, assigned, selfAssigned, issue, outOfScope, own];
  assert.deepEqual(filed.map(t => createdCount(triage, t)), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(filed.map(t => createdCount(globalTriage, t)), [1, 0, 0, 1, 1, 1]);
  assert.deepEqual(filed.map(t => createdCount(watcher, t)), [1, 1, 1, 1, 0, 1]);
  assert.deepEqual(filed.map(t => createdCount(merger, t)), [1, 1, 1, 1, 1, 1]);
  assert.equal(createdCount(replacement, assigned), 1, 'the assignee receives its automatic notice');
  h.updateTicket(assigned, owner, { assignee: '' });
  assert.equal(createdCount(triage, assigned), 0, 'unassigning later does not create a filing notice');

  subscribe(triage, { project: 'P:workflow' });
  subscribe(triage, { project: 'P:workflow', unassigned_only: false });
  const watches = JSON.parse(call(triage, 'subscriptions', {}));
  assert.equal(watches.length, 2);
  assert.deepEqual(watches[0], {
    id: watches[0].id, target_type: 'event_type', target: 'ticket.created', ...scoped,
  });
  assert.deepEqual(watches[1], {
    id: watches[1].id, target_type: 'event_type', target: 'ticket.created', project: 'P:workflow',
  });
  assert.notEqual(watches[0].id, watches[1].id);
  assert.equal(createdCount(triage, create('Overlapping creation watches')), 1);
  assert.equal(createdCount(triage, create('Unfiltered watch also receives assigned tasks', { assignee: 'author' })), 1);
  call(triage, 'unsubscribe', { id: watches[1].id });
  assert.deepEqual(JSON.parse(call(triage, 'subscriptions', {})), [watches[0]]);
  assert.equal(createdCount(triage, create('Filtered watch survives removal')), 1);
  assert.equal(createdCount(triage, create('Assigned task after removal', { assignee: 'author' })), 0);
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

  {
    const first = h.createTicket({ by: owner, title: 'First prerequisite' });
    const last = h.createTicket({ by: owner, title: 'Last prerequisite' });
    h.hire({ handle: 'dependency-worker', kind: 'agent', position: 'coder', manager: 'owner' });
    const worker = id('dependency-worker');
    const dependent = h.createTicket({ by: owner, assignee: 'dependency-worker', title: 'Dependent work', depends_on: [first, last] });
    const closedDependent = h.createTicket({ by: owner, assignee: 'author', title: 'Closed dependent', depends_on: [last] });
    h.updateTicket(closedDependent, owner, { status: 'cancelled' });
    h.updateTicket(dependent, worker, { status: 'in_progress' });
    const status = (id: number, status: string) => h.updateTicket(id, owner, { status });
    const blockers = () => h.ticketBlocking(h.ticket(dependent));
    const unblockCount = () => count(worker, dependent, 'ticket.unblocked');
    flush();
    const waiting = h.queuePrompt(worker, 'waiting for prerequisites', { ticket_id: dependent });
    h.db.run("UPDATE sessions SET status='idle', prompt=NULL, updated_at='2025-01-01T00:00:00Z' WHERE id=?", waiting);
    assert.ok(!h.sweepable(1000).some(s => s.id === waiting), 'do not retire a worker waiting on a prerequisite');
    assert.ok(!h.nudgeCandidates(1000).some(s => s.id === waiting), 'do not nudge a worker about dependency-blocked work');
    h.db.run("UPDATE sessions SET status='done' WHERE id=?", waiting);
    const web = await new Promise<ReturnType<typeof startWeb>>(resolve => {
      const server = startWeb(h, { me: 'owner', port: 0, onListening: () => resolve(server) });
    });
    try {
      const detail = async () => {
        const response = await fetch(`${web.url}/api/ticket/${dependent}`);
        assert.equal(response.status, 200);
        return response.json();
      };
      const read = call(worker, 'ticket_get', { ticket: `T-${dependent}` });
      assert.match(read, /in_progress.*\n[\s\S]*Blocked by:/);
      assert.ok(read.includes(`T-${first} "First prerequisite" (open)`));
      const listing = await (await fetch(`${web.url}/api/tickets?filters=1&state=in_progress`)).json();
      const entry = listing.tickets.find((row: { ref: string }) => row.ref === `T-${dependent}`);
      assert.equal(entry.status, 'in_progress');
      assert.deepEqual(entry.blockers, blockers().blockers);
      assert.equal((await detail()).blocked, true);
      status(first, 'done');
      assert.equal(unblockCount(), 0);
      assert.deepEqual((await detail()).blockers.map((b: { ref: string }) => b.ref), [`T-${last}`]);

      h.updateTicket(dependent, worker, { status: 'blocked', now: 'Waiting for test credentials' });
      assert.deepEqual((await detail()).blockers.map((b: { kind: string }) => b.kind), ['explicit', 'dependency']);
      status(last, 'cancelled');
      assert.equal(unblockCount(), 0, 'cancellation clears the dependency but the explicit blocker remains');
      assert.deepEqual((await detail()).blockers, [{ kind: 'explicit', reason: 'Waiting for test credentials' }]);
      status(dependent, 'in_progress');
      assert.equal(unblockCount(), 1, 'clearing the explicit blocker releases the ticket');
      status(last, 'open');
      assert.equal((await detail()).blocked, true, 'reopening immediately restores the prerequisite');
      const unblockEvents = () => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM events
        WHERE type='ticket.unblocked' AND entity_type='ticket' AND entity_id=?`, dependent)!.n;
      const beforeEvents = unblockEvents(), beforeNotices = unblockCount();
      h.db.raw.exec(`CREATE TEMP TRIGGER refuse_unblock_notice BEFORE INSERT ON notices
        WHEN NEW.staff_id=${worker} AND EXISTS (SELECT 1 FROM events WHERE id=NEW.event_id
          AND type='ticket.unblocked' AND entity_type='ticket' AND entity_id=${dependent})
        BEGIN SELECT RAISE(ABORT, 'injected unblock notice failure'); END`);
      try {
        assert.throws(() => status(last, 'cancelled'), /injected unblock notice failure/);
        assert.equal(h.ticket(last).status, 'open');
        assert.equal(h.ticket(dependent).status, 'in_progress');
        assert.deepEqual(blockers().blockers, [{ kind: 'dependency', ref: `T-${last}`, title: 'Last prerequisite', status: 'open' }]);
        assert.equal(unblockEvents(), beforeEvents, 'failed notice writes leave no unblock event');
        assert.equal(unblockCount(), beforeNotices, 'failed notice writes leave no unblock notice');
      } finally { h.db.raw.exec('DROP TRIGGER refuse_unblock_notice'); }
      status(last, 'cancelled');
      assert.equal(unblockEvents(), beforeEvents + 1, 'retry records exactly one unblock event');
      assert.equal(unblockCount(), beforeNotices + 1, 'retry delivers exactly one assignee notice');
      status(last, 'cancelled');
      status(last, 'done');
      assert.equal(unblockEvents(), beforeEvents + 1);
      assert.equal(unblockCount(), 2, 'the final prerequisite clears once, including across duplicate or alternative terminal updates');
      assert.equal(count(author, closedDependent, 'ticket.unblocked'), 0);
      assert.equal(h.ticket(closedDependent).status, 'cancelled');
      assert.equal((await detail()).blocked, false);
      assert.equal(h.ticket(dependent).status, 'in_progress');

      const host = new Host(h, { maxConcurrent: 0, batchMs: 0, log: () => {}, accountProbes: false });
      hosts.push(host);
      host.tick();
      assert.match(h.activeSession(worker)?.prompt ?? '', /is unblocked because T-\d+ was cancelled/, 'an actionable notice wakes a parked worker');
      assert.equal(h.activeSession(worker)?.ticket_id, dependent);
    } finally { await web.close(); }
  }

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
  assert.match(guide, /unassigned_only=true.+ticket\.created/);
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
  const scopedPath = join(home, 'project-watches.db');
  const preFilter = new DB(scopedPath);
  preFilter.raw.exec(`DROP INDEX subscriptions_global_filter;
    DROP INDEX subscriptions_project_filter;
    ALTER TABLE subscriptions DROP COLUMN unassigned_only;
    CREATE UNIQUE INDEX subscriptions_global
      ON subscriptions(target_type, target, staff_id) WHERE project_id IS NULL;
    CREATE UNIQUE INDEX subscriptions_project
      ON subscriptions(target_type, target, project_id, staff_id) WHERE project_id IS NOT NULL;`);
  preFilter.run("INSERT INTO staff (id,handle,name,kind,created_at) VALUES (42,'legacy','Legacy','human',?)", new Date().toISOString());
  preFilter.run("INSERT INTO projects (id,slug,name,created_at,updated_at) VALUES (6,'workflow','Workflow',?,?)",
    new Date().toISOString(), new Date().toISOString());
  preFilter.run(`INSERT INTO subscriptions (id,staff_id,target_type,target,created_at,project_id)
    VALUES (40,42,'event_type','ticket.created',?,NULL), (41,42,'event_type','ticket.created',?,6)`,
    new Date().toISOString(), new Date().toISOString());
  preFilter.raw.close();

  const upgraded = new DB(scopedPath);
  try {
    const watches = () => upgraded.all('SELECT id, project_id, unassigned_only FROM subscriptions ORDER BY id').map(r => ({ ...r }));
    assert.deepEqual(watches(), [
      { id: 40, project_id: null, unassigned_only: 0 },
      { id: 41, project_id: 6, unassigned_only: 0 },
    ]);
    const add = (project: number | null) => upgraded.run(`INSERT OR IGNORE INTO subscriptions
      (staff_id,target_type,target,created_at,project_id,unassigned_only) VALUES (42,'event_type','ticket.created',?,?,1)`,
      new Date().toISOString(), project);
    for (const project of [null, 6]) {
      assert.equal(add(project).changes, 1);
      assert.equal(add(project).changes, 0);
    }
    assert.deepEqual(watches().map(w => w.id), [40, 41, 42, 43]);
  } finally { upgraded.raw.close(); }
  console.log('Subscription migrations preserve existing watch IDs and allow separate filtered watches.');
} finally {
  for (const host of hosts) await host.stop(0);
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true });
}

