// Model-free walk through the harness: no agent sessions are run, only the records and rules.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-test-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { callTool, TOOLS } = await import('../src/tools.ts');
const { buildSystemPrompt } = await import('../src/host.ts');

const h = new Harness();
const as = (handle: string, sessionId?: number, home?: string) => (tool: string, args: Record<string, unknown> = {}) =>
  callTool({ h, staffId: h.staff(handle).id, sessionId, home }, tool, args);
const notices = (handle: string) => h.takeNotices(h.staff(handle).id).map(n => n.body);
const throws = (fn: () => unknown, re: RegExp) => assert.throws(fn, re);
let step = 0;
const ok = (what: string) => console.log(`ok ${++step} - ${what}`);

// ── org: positions, seats, managers ──
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.definePosition({ slug: 'eng-manager', title: 'Engineering Manager', reports_to: 'principal', can_manage: true, role_prompt: 'Run delivery.' });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'eng-manager' });
h.hire({ handle: 'manu', kind: 'human', position: 'principal' });
h.hire({ handle: 'morgan', kind: 'agent', position: 'eng-manager' });
h.hire({ handle: 'sam', kind: 'agent', position: 'eng-manager' });           // two occupants of one position
const manu = as('manu'), morgan = as('morgan');
assert.deepEqual(h.managersOf(h.staff('morgan')).map(s => s.handle), ['manu']);
assert.match(h.orgChart(), /Engineering Manager \[eng-manager\]: @morgan, @sam/);
manu('seat_assign', { handle: 'manu', position: 'eng-manager', until: '2099-01-01' });   // a human takes a seat for a while
assert.equal(h.occupants(h.position('eng-manager').id).length, 3);
manu('seat_assign', { handle: 'manu', position: 'eng-manager', remove: true });
ok('positions, multiple occupants, temporary seats');

// ── side-context: personal and positional ──
morgan('context_set', { key: 'focus', value: 'uploader reliability' });
morgan('context_set', { scope: 'eng-manager', key: 'release-freeze', value: 'none until Jan' });
assert.equal(h.ctxList('position', h.position('eng-manager').id)[0].updated_by, '@morgan');
ok('side-context on staff and on position');

// ── a manager writes a ticket and spawns a worker ──
h.defineTemplate({ slug: 'bug', kind: 'task', tags: ['bug'], items: [{ kind: 'check', text: 'Regression test added' }] });
morgan('ticket_create', { title: 'Fix flaky uploader', template: 'bug', brief: 'Uploads fail ~1 in 20.', items: [
  { kind: 'scope', text: 'Reproduce the failure' }, { kind: 'risk', text: 'Stale cache may mask the bug' },
  { kind: 'consideration', text: 'Rewrite retry layer with exponential backoff and jitter' } ] });
const spawned = JSON.parse(morgan('worker_spawn', { position: 'coder', ticket: 'T-1' }));
assert.equal(spawned.worker, '@coder-1');
const session = h.activeSession(h.staff('coder-1').id)!;
assert.equal(session.status, 'queued');
const coder = as('coder-1', session.id);
throws(() => as('coder-1')('worker_spawn', { position: 'coder', brief: 'x' }), /not allowed to spawn/);
assert.deepEqual(h.managersOf(h.staff('coder-1')).map(s => s.handle), ['morgan']);
const prompt = buildSystemPrompt(h, session);
assert.match(prompt, /temporary worker/); assert.match(prompt, /T-1/);
assert.match(buildSystemPrompt(h, { ...session, staff_id: h.staff('morgan').id, position_id: h.position('eng-manager').id }), /release-freeze: none until Jan/);
notices('coder-1');
ok('template, items, worker spawn, session prompt carries role and side-context');

// ── quiet progress vs. loud changes ──
coder('ticket_update', { ticket: 'T-1', status: 'in_progress', now: 'reproducing under load' });
coder('item_set', { item: 2, state: 'done', outcome: 'repro: 3/50 fail in test/upload_stress' });
const heard = notices('morgan');
assert.equal(heard.filter(n => /open → in_progress/.test(n)).length, 1);
assert.equal(heard.filter(n => /#2/.test(n)).length, 0, 'ticking off items does not wake the owner');
ok('status changes notify the owner; item ticks stay quiet');

// ── a human reviews the ticket and trims it ──
throws(() => manu('item_set', { item: 4, state: 'struck' }), /needs an outcome/);
throws(() => manu('item_add', { on: 'T-1', kind: 'scope', text: 'Log the failing request id' }), /Give a short reason/);
manu('item_set', { item: 4, state: 'struck', outcome: 'excessive: a fixed 3x retry is enough for now' });
manu('item_add', { on: 'T-1', kind: 'scope', text: 'Log the failing request id', reason: 'support needs it to trace reports' });
const told = notices('coder-1');
assert.equal(told.length, 2);
assert.match(told[0], /revised the ticket.*excessive.*added check #5.*re-read it.*say so in a conversation/s);
assert.match(told[1], /why: support needs it/);
const view = h.renderTicket(1);
assert.match(view, /\[~\] #4 ~~Rewrite retry layer.*~~ — excessive/);
assert.match(view, /\[ \] #5 Nothing of struck #4 remains in the deliverable/);
console.log('\n' + view + '\n');
ok('human revision needs a reason, notifies the assignee, and a strike adds a removal check');

// ── the worker pushes back in a recorded conversation ──
coder('conv_open', { members: ['manu'], about: ['T-1'], message: 'A fixed 3x retry hammers the API during an outage. Propose capped backoff, ~10 lines.' });
assert.match(notices('manu').join('\n'), /@coder-1 in C-1.*capped backoff/);
assert.match(h.renderTicket(1), /Linked: C-1/);
ok('push-back happens in a conversation linked to the ticket');

// ── completion is proven against the checklist; the owner signs off ──
throws(() => coder('ticket_update', { ticket: 'T-1', status: 'review' }), /open items: #1 .*#3 .*#5 .*#6/);
coder('item_set', { item: 3, state: 'struck', outcome: 'ruled out: cache is bypassed on the upload path' });   // own misdirection
assert.match(notices('morgan').join('\n'), /✗ risk #3/);
throws(() => coder('item_set', { item: 1, state: 'done' }), /one line of proof/);
coder('item_set', { item: 1, state: 'done', outcome: 'test_upload_retry passes; fails on main' });
coder('item_set', { item: 5, state: 'done', outcome: 'grep backoff|jitter in src/: no matches' });
coder('item_set', { item: 6, state: 'done', outcome: 'request id in error log line' });
coder('item_set', { item: 7, state: 'done', outcome: 'grep cache in diff: nothing left from the cache theory' });
coder('ticket_update', { ticket: 'T-1', status: 'review', result: 'Branch fix/uploader-retry, 2 commits' });
throws(() => coder('ticket_update', { ticket: 'T-1', status: 'done' }), /Sign-off is not yours/);
assert.match(notices('morgan').join('\n'), /in_progress → review/);
morgan('ticket_update', { ticket: 'T-1', status: 'done' });
ok('review gate, proof on checks, sign-off by the owner');

// ── issues: out-of-charter findings go to the backlog ──
assert.match(coder('issue_file', { title: 'Download path has the same retry bug', detail: 'src/download.c:88' }), /T-2 in the backlog/);
const issue = h.ticket(2);
assert.deepEqual([issue.kind, issue.status, issue.origin_ticket_id, issue.owner_id], ['issue', 'backlog', 1, null]);
assert.match(notices('morgan').join('\n'), /Issue T-2.*found while working T-1/);
manu('ticket_update', { ticket: 'T-2', kind: 'task', status: 'open', owner: 'morgan' });
ok('issue filed with origin, triaged into a task');

// ── epics: scope items are sub-tickets ──
manu('project_define', { slug: 'uploader', name: 'Uploader hardening', lead: 'morgan' });
manu('milestone_set', { project: 'uploader', title: 'Reliable uploads', due_at: '2027-01-15' });
morgan('ticket_create', { title: 'Harden all transfer paths', kind: 'epic', project: 'uploader', milestone: 1 });
morgan('ticket_create', { title: 'Harden resume path', parent: 'T-3' });
morgan('ticket_update', { ticket: 'T-2', project: 'uploader' });
morgan('item_add', { on: 'T-3', kind: 'scope', text: 'Download path', sub_ticket: 'T-2' });
assert.match(h.renderTicket(3), /\[ \] #8 Harden resume path → T-4 \(open\)/);
morgan('ticket_update', { ticket: 'T-4', status: 'done', result: 'covered by shared helper' });
assert.match(h.renderTicket(3), /\[x\] #8 Harden resume path → T-4 \(done\) — covered by shared helper/);
manu('project_define', { slug: 'uploader', now: 'one path left', health: 'amber' });
manu('item_add', { on: 'P:uploader', kind: 'risk', text: 'API vendor rate limits unknown', reason: 'n/a' });
const proj = h.renderProject('uploader');
assert.match(proj, /amber/); assert.match(proj, /M-1 Reliable uploads · due 2027-01-15 · 1\/2 tickets done/); assert.match(proj, /API vendor rate limits/);
console.log('\n' + proj + '\n');
ok('epic follows its sub-tickets; project view shows milestones, risks and tickets');

// ── knowledge base, subscriptions, unified search ──
manu('subscribe', { target_type: 'tag', target: 'uploader' });
morgan('kb_write', { title: 'Uploader retry policy', body: 'Uploads retry 3 times with capped backoff. Decided in C-1.', tags: ['uploader', 'policy'], about: ['C-1', 'T-1'] });
assert.match(notices('manu').join('\n'), /kb:uploader-retry-policy.*created/);
morgan('kb_write', { slug: 'kb:uploader-retry-policy', body: 'Uploads retry 3 times with capped backoff (max 8s). Decided in C-1.', note: 'added cap' });
assert.equal(JSON.parse(morgan('kb_read', { slug: 'uploader-retry-policy' })).version, 2);
throws(() => morgan('kb_write', { title: 'x', body: 'y'.repeat(9000) }), /short by design/);
manu('conv_post', { conversation: 'C-1', message: 'Agreed, capped backoff it is.' });
manu('conv_edit', { conversation: 'C-1', title: 'Retry strategy for uploads', tags: ['uploader', 'decision'] });
manu('conv_conclude', { conversation: 'C-1', summary: 'Capped backoff replaces the fixed 3x retry.' });
const found = JSON.parse(morgan('search', { query: 'backoff retry' }));
assert.equal(found.articles[0].ref, 'kb:uploader-retry-policy');
assert.equal(found.conversations[0].ref, 'C-1');
assert.ok(found.messages.length >= 1);
assert.equal(JSON.parse(morgan('search', { tags: ['uploader'] })).conversations.length, 1);
coder('conv_post', { conversation: 'C-1', message: 'One more thing: the cap should be configurable.' });
assert.equal(h.conversation(1).status, 'open');
ok('KB revisions, tag subscription, search across articles and conversations, resuming a concluded conversation');

// ── conferences and mentions ──
morgan('conv_open', { title: 'Q1 transfer roadmap', agenda: 'Decide order of hardening work', members: ['manu', 'sam'], tags: ['roadmap'] });
morgan('conv_post', { conversation: 'C-2', message: 'Proposal: resume, then download. @coder-1 does that match what you saw?' });
assert.match(notices('coder-1').join('\n'), /Q1 transfer roadmap/);
manu('conv_invite', { conversation: 'C-2', members: ['coder-1'] });
assert.equal(h.members(2).length, 4);
ok('group chat with agenda, mention reaches a non-member, invite');

// ── escalation ──
const esc = JSON.parse(coder('escalate', { subject: 'Prod credentials needed', body: 'Cannot verify against prod.', ticket: 'T-2', to: 'human' }));
assert.equal(esc.escalated_to, '@manu');
assert.ok(h.takeNotices(h.staff('manu').id).some(n => n.urgent === 1));
assert.match(h.renderTicket(2), /Escalated to @manu in C-3/);
ok('escalation opens an urgent linked discussion');

// ── workspace and vault ──
const home = join(dir, 'homes', 'S-1'); mkdirSync(home, { recursive: true });
writeFileSync(join(home, 'report.md'), '# findings');
const inHome = as('coder-1', session.id, home);
assert.match(inHome('vault_store', { path: 'report.md', title: 'Uploader stress report', tags: ['uploader'], ticket: 'T-1' }), /V-1/);
throws(() => inHome('vault_store', { path: '../../outside.txt', title: 'x' }), /own home directory/);
assert.ok(existsSync(h.vaultPath(1)));
assert.match(inHome('vault_fetch', { item: 'V-1' }), /vault/);
inHome('session_end', { summary: 'Fixed and handed over.' });
assert.equal(h.session(session.id).end_requested, 1);
ok('vault store/fetch confined to the session home; session end requested');

// ── who knows what ──
manu('position_define', { slug: 'eng-manager', expertise: ['uploader', 'transfers'] });
morgan('expertise_set', { topics: ['retry-policy'] });
const known = JSON.parse(coder('who_knows', { topic: 'uploader retry' }));
assert.equal(known.already_written[0], 'kb:uploader-retry-policy "Uploader retry policy"');
assert.equal(known.people[0].who, '@morgan');
assert.ok(known.people[0].because.some((b: string) => /wrote kb:uploader-retry-policy/.test(b)) && known.people[0].because.some((b: string) => /covers "uploader"/.test(b)));
assert.ok(known.past_work.some((t: string) => /T-1/.test(t)));
assert.ok(!known.people.some((p: { who: string }) => p.who === '@coder-1'), 'the asker is not suggested to themselves');
ok('who_knows ranks people by expertise, authorship and past work, and points at what is written');

// ── accounts and models ──
throws(() => manu('account_define', { name: 'team-b', kind: 'api_key_env', value: 'sk-ant-secret' }), /not the key itself/);
manu('account_define', { name: 'team-b', kind: 'api_key_env', value: 'TEAM_B_KEY' });
manu('position_define', { slug: 'coder', model: 'claude-sonnet-5-5', account: 'team-b' });
const w2 = JSON.parse(morgan('worker_spawn', { position: 'coder', brief: 'hard one', model: 'claude-opus-5-5' })).worker;
const rt = h.runtimeFor(h.staff(w2));
assert.deepEqual([rt.model, rt.account?.name], ['claude-opus-5-5', 'team-b']);
manu('staff_set', { handle: 'sam', model: 'claude-haiku-5-5' });
assert.equal(h.runtimeFor(h.staff('sam')).model, 'claude-haiku-5-5');
assert.equal(h.runtimeFor(h.staff('morgan')).model, null);
ok('accounts hold references only; model and account resolve spawn > person > position > host default');

// ── accounts decide the runtime ──
assert.deepEqual(h.accounts().filter(a => a.kind === 'default').map(a => a.provider).sort(), ['claude', 'codex']);
throws(() => manu('account_define', { name: 'oai-b', provider: 'codex', kind: 'api_key_env', value: 'SOME_KEY' }), /sign-in/);
const oai = JSON.parse(manu('account_define', { name: 'oai-b', provider: 'codex', kind: 'config_dir' }));
assert.ok(/CODEX_HOME='.*oai-b'; codex login/.test(oai.sign_in));
const w3 = JSON.parse(morgan('worker_spawn', { position: 'coder', brief: 'on codex', account: 'oai-b' })).worker;
const rt3 = h.runtimeFor(h.staff(w3));
assert.deepEqual([rt3.provider, rt3.account?.name, rt3.model], ['codex', 'oai-b', null], 'a Claude model set on the pool does not carry over to a Codex account');
assert.equal(h.runtimeFor(h.staff('morgan')).provider, 'claude');
ok('accounts belong to a provider, which decides the runtime; models of the other provider are not inherited');

// ── decisions ──
throws(() => morgan('ask_decision', { working_on: 'Reviewing the uploader hardening work for the transfers project.', why_yours: 'It changes what we committed to the vendor.', context: 'c', question: 'q?', options: ['only one'] }), /two to four/);
throws(() => morgan('ask_decision', { working_on: 'stuff', why_yours: 'It changes what we committed to the vendor.', context: 'c', question: 'q?', options: ['a', 'b'] }), /too thin/);
const ask = JSON.parse(morgan('ask_decision', { working_on: 'Reviewing the uploader hardening work for the transfers project; two of three tickets are done.', why_yours: 'It changes what we committed to the vendor.', refs: ['T-1'], context: 'Uploader retries are capped at 3 but the vendor asks for 5.', question: 'Which cap do we ship?', options: ['Keep 3', 'Raise to 5'], to: 'manu' }));
assert.equal(ask.request, 'D-1');
assert.ok(h.inbox(h.staff('manu').id).some(n => /I need a decision from you \(D-1\)/.test(n.body)));
const card = JSON.parse(manu('decision_list')).asked_of_you[0];
assert.deepEqual([card.question, card.from_role, /hardening work/.test(card.working_on), /vendor asks for 5/.test(card.context)], ['Which cap do we ship?', 'Engineering Manager', true, true]);
assert.ok('from_does' in card && card.why_yours && card.refs[0].ref === 'T-1' && card.refs[0].title);
manu('conv_post', { conversation: ask.side_chat, message: 'Does the vendor cap apply to downloads too?' });
assert.ok(h.db.all<{ body: string }>('SELECT body FROM notices WHERE staff_id=?', h.staff('morgan').id).some(n => /apply to downloads/.test(n.body)), 'a question in the side-chat reaches the asker');
throws(() => manu('decision_answer', { request: 'D-1', choice: 'c' }), /No option/);
manu('decision_answer', { request: 'D-1', choice: 'b', answer: 'only for the vendor endpoint' });
assert.ok(h.db.all<{ body: string }>('SELECT body FROM notices WHERE staff_id=?', h.staff('morgan').id).some(n => /decided D-1.*b\) Raise to 5\. only for the vendor endpoint/.test(n.body)));
throws(() => manu('decision_answer', { request: 'D-1', choice: 'a' }), /already answered/);
assert.equal(h.db.get<{ status: string }>('SELECT status FROM conversations WHERE id=?', Number(ask.side_chat.slice(2)))!.status, 'concluded');
ok('a decision request carries what the asker is working on, the context, the question and options; the answer goes straight back to the asker');

assert.ok(TOOLS.length > 40);
h.db.raw.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\nall ${step} checks passed (${TOOLS.length} tools)`);
