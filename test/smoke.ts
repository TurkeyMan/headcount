import { seedModelCatalog } from './fixtures/model-catalog.ts';
// Model-free walk through the harness: no agent sessions are run, only the records and rules.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-test-'));
process.env.HARNESS_HOME = dir;
const { Harness, shortLabel } = await import('../src/harness.ts');
const { callTool, TOOLS } = await import('../src/tools.ts');
const { buildSystemPrompt } = await import('../src/host.ts');

const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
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
assert.match(h.orgChart(), /Engineering Manager @\[eng-manager\]: @morgan, @sam/);
manu('seat_assign', { handle: 'manu', position: 'eng-manager', until: '2099-01-01' });   // a human takes a seat for a while
assert.equal(h.occupants(h.position('eng-manager').id).length, 3);
manu('seat_assign', { handle: 'manu', position: 'eng-manager', remove: true });
ok('positions, multiple occupants, temporary seats');

// ── side-context: personal and positional ──
morgan('context_set', { key: 'focus', value: 'uploader reliability' });
morgan('context_set', { scope: 'eng-manager', key: 'release-freeze', value: 'none until Jan' });
assert.equal(h.ctxList('position', h.position('eng-manager').id)[0].updated_by, '@morgan');
throws(() => morgan('context_set', { key: 'too-long', value: 'x'.repeat(40000) }), /on the ticket or in the vault \(reusable knowledge in the knowledge base\)/);
throws(() => morgan('ticket_create', { title: 'x'.repeat(200) }), /Put detail on the ticket, in a conversation or in the vault/);
const roleContextNotices = (handle: string) =>
  h.inbox(h.staff(handle).id).filter(n => n.type === 'position.context_changed');
assert.equal(roleContextNotices('sam').length, 1);
assert.equal(roleContextNotices('manu').length, 0, 'former occupants do not receive role changes');
assert.equal(roleContextNotices('morgan').length, 0, 'the editor does not receive their own change');
morgan('context_set', { scope: 'eng-manager', key: 'release-freeze', value: 'none until Jan' });
morgan('context_set', { key: 'focus', value: 'private personal note' });
morgan('context_set', { scope: 'eng-manager', key: 'release-freeze', value: 'freeze lifted' });
morgan('context_set', { scope: 'eng-manager', key: 'scratch', value: 'private to this role' });
morgan('context_delete', { scope: 'eng-manager', key: 'scratch' });
morgan('context_delete', { scope: 'eng-manager', key: 'scratch' });
const changes = roleContextNotices('sam');
assert.equal(changes.length, 4, 'only actual shared additions, edits, and removals notify');
assert.ok(changes.some(n => /removed shared side-context/.test(n.body)));
assert.ok(changes.some(n => /updated shared side-context/.test(n.body)));
assert.ok(changes.every(n => n.urgent === 0 && !/private|freeze lifted|scratch/.test(n.body)));
const { Host: ContextNoticeHost } = await import('../src/host.ts');
const contextNoticeHost = new ContextNoticeHost(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
(contextNoticeHost as any).usageDue = Infinity;
contextNoticeHost.tick();
assert.equal(h.activeSession(h.staff('sam').id), undefined, 'role context notices do not start a session');
assert.equal(roleContextNotices('sam').length, 4, 'lazy notices remain in the inbox');
notices('sam');
morgan('context_set', { scope: 'eng-manager', key: 'release-freeze', value: 'none until Jan' });
notices('sam');
ok('role side-context changes quietly notify current peers and keep values out of notices');

// ── a manager writes a ticket and spawns a worker ──
h.defineTemplate({ slug: 'bug', kind: 'task', tags: ['bug'], items: [{ kind: 'check', text: 'Regression test added' }] });
morgan('ticket_create', { title: 'Fix flaky uploader', template: 'bug', brief: 'Uploads fail ~1 in 20.', items: [
  { kind: 'scope', text: 'Reproduce the failure' }, { kind: 'risk', text: 'Stale cache may mask the bug' },
  { kind: 'consideration', text: 'Rewrite retry layer with exponential backoff and jitter' } ] });
const spawned = JSON.parse(morgan('worker_spawn', { position: 'coder', ticket: 'T-1' }));
assert.equal(spawned.worker, '@coder-t1');
const session = h.activeSession(h.staff('coder-t1').id)!;
assert.equal(session.status, 'queued');
const coder = as('coder-t1', session.id);
throws(() => as('coder-t1')('worker_spawn', { position: 'coder', brief: 'x' }), /not allowed to spawn/);
assert.deepEqual(h.managersOf(h.staff('coder-t1')).map(s => s.handle), ['morgan']);
const prompt = buildSystemPrompt(h, session);
// T-210: the host adds only runtime facts; identity, role, lifecycle and side-context come from the startup templates.
assert.doesNotMatch(prompt, /temporary worker|Tickets are starting points|When your work is done|Your ticket/);
assert.ok(session.prompt);
assert.match(session.prompt, /assess the underlying issue before choosing an approach/);
for (const runtime of ['claude', 'codex'] as const) {
  const workerPrompt = buildSystemPrompt(h, { ...session, runtime });
  assert.match(workerPrompt, /push your ticket branch and open or update its pull request \(fixes, rebases\) without asking: use `git push` and `gh pr create --draft`\. Open it as a draft as soon as the branch is pushed; the host marks it ready when its review passes\. Record the PR URL in the ticket result\. Never push master\./);
}
assert.doesNotMatch(buildSystemPrompt(h, { ...session, staff_id: h.staff('morgan').id, position_id: h.position('eng-manager').id }), /release-freeze|git push/);
notices('coder-t1');
ok('template, items, worker spawn, session prompt carries role and side-context');

// ── quiet progress vs. loud changes ──
as('sam')('subscribe', { target_type: 'ticket', target: 'T-1' });
coder('ticket_update', { ticket: 'T-1', status: 'in_progress', now: 'reproducing under load' });
coder('item_set', { item: 2, state: 'done', outcome: 'repro: 3/50 fail in test/upload_stress' });
const heard = notices('morgan');
assert.equal(heard.filter(n => /open → in_progress/.test(n)).length, 0, 'the assignee starting work does not wake the owner');
assert.equal(notices('sam').filter(n => /open → in_progress/.test(n)).length, 1, 'subscribers still hear it');
assert.equal(heard.filter(n => /#2/.test(n)).length, 0, 'ticking off items does not wake the owner');
ok('starting work and item ticks stay quiet for the owner; subscribers still hear');

// ── a human reviews the ticket and trims it ──
throws(() => manu('item_set', { item: 4, state: 'struck' }), /needs an outcome/);
throws(() => manu('item_add', { on: 'T-1', kind: 'scope', text: 'Log the failing request id' }), /Give a short reason/);
manu('item_set', { item: 4, state: 'struck', outcome: 'excessive: a fixed 3x retry is enough for now' });
manu('item_add', { on: 'T-1', kind: 'scope', text: 'Log the failing request id', reason: 'support needs it to trace reports' });
const told = notices('coder-t1');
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
assert.match(notices('manu').join('\n'), /@coder-t1 in C-1.*capped backoff/);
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
throws(() => coder('ticket_update', { ticket: 'T-1', status: 'done' }), /Only the owner or a manager/);
assert.equal(notices('morgan').length, 0, 'review phase entry is not a sign-off notice');
morgan('ticket_update', { ticket: 'T-1', status: 'done' });
// a late assignee update on a signed-off ticket applies the result but cannot reopen it
const late = coder('ticket_update', { ticket: 'T-1', status: 'review', result: 'Branch fix/uploader-retry, 3 commits' });
assert.match(late, /status unchanged: T-1 is already signed off/);
assert.equal(h.ticket(1).status, 'done'); assert.equal(h.ticket(1).result, 'Branch fix/uploader-retry, 3 commits');
const lateHeard = notices('morgan');
assert.equal(lateHeard.filter(n => /done → review/.test(n)).length, 0, 'no status event for the dropped status');
assert.equal(lateHeard.length, 0, 'late incremental result does not notify the owner');
assert.match(coder('ticket_update', { ticket: 'T-1', status: 'done' }), /No changes/);   // same status: no-op
morgan('ticket_update', { ticket: 'T-1', status: 'in_progress' }); assert.equal(h.ticket(1).status, 'in_progress');   // owner reopens
morgan('ticket_update', { ticket: 'T-1', status: 'done' });
ok('review gate, proof on checks, sign-off by the owner, late update cannot reopen');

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
// T-48: the knowledge base tag count equals what its tag filter lists; archived articles are not counted
morgan('kb_write', { title: 'Uploader old note', body: 'Superseded by the retry policy.', tags: ['uploader', 'legacy'] });
morgan('kb_archive', { slug: 'uploader-old-note' });
const kbTags = JSON.parse(morgan('tags_list', { scope: 'kb' }));
const listed = JSON.parse(morgan('search', { tags: ['uploader'] }));
assert.equal(kbTags.find((t: { tag: string }) => t.tag === 'uploader').uses, listed.articles.length + listed.conversations.length);
assert.ok(!kbTags.some((t: { tag: string }) => t.tag === 'legacy'));
// T-48 boundary: past the default search limit (8) and the UI's old 30, the count still equals the rows a filter lists at the UI's limit of 200
for (let i = 1; i <= 31; i++) morgan('kb_write', { title: `Boundary ${i}`, body: 'boundary fixture', tags: ['boundary'] });
const boundary = JSON.parse(morgan('tags_list', { scope: 'kb' })).find((t: { tag: string }) => t.tag === 'boundary');
assert.equal(boundary.uses, 31);
assert.equal(JSON.parse(morgan('search', { tags: ['boundary'], limit: 200 })).articles.length, 31);
coder('conv_post', { conversation: 'C-1', message: 'One more thing: the cap should be configurable.' });
assert.equal(h.conversation(1).status, 'open');
ok('KB revisions, tag subscription, search across articles and conversations, resuming a concluded conversation');

// ── conferences and mentions ──
morgan('conv_open', { title: 'Q1 transfer roadmap', agenda: 'Decide order of hardening work', members: ['manu', 'sam'], tags: ['roadmap'] });
morgan('conv_post', { conversation: 'C-2', message: 'Proposal: resume, then download. @coder-t1 does that match what you saw?' });
assert.match(notices('coder-t1').join('\n'), /Q1 transfer roadmap/);
manu('conv_invite', { conversation: 'C-2', members: ['coder-t1'] });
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
const inHome = as('coder-t1', session.id, home);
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
assert.ok(!known.people.some((p: { who: string }) => p.who === '@coder-t1'), 'the asker is not suggested to themselves');
ok('who_knows ranks people by expertise, authorship and past work, and points at what is written');

// ── accounts and models ──
throws(() => manu('account_define', { name: 'team-b', kind: 'api_key_env', value: 'sk-ant-secret' }), /not the key itself/);
manu('account_define', { name: 'team-b', kind: 'api_key_env', value: 'TEAM_B_KEY' });
seedModelCatalog(h, 'team-b', 'claude-sonnet-5-5', 'claude-opus-5-5');
manu('position_define', { slug: 'coder', model: 'claude-sonnet-5-5', account: 'team-b' });
// T-222: an explicit model outside the role's default list is used, not refused.
const outsideList = JSON.parse(morgan('worker_spawn', { position: 'coder', brief: 'outside the list', model: 'claude-opus-5-5' })).worker;
assert.equal(h.runtimeFor(h.staff(outsideList)).model, 'claude-opus-5-5');
manu('position_define', { slug: 'coder', worker_model_pairs: [{ account_id: h.account('team-b').id, model: 'claude-opus-5-5' }] });
const w2 = JSON.parse(morgan('worker_spawn', { position: 'coder', brief: 'hard one', model: 'claude-opus-5-5' })).worker;
const rt = h.runtimeFor(h.staff(w2));
assert.deepEqual([rt.model, rt.account?.name], ['claude-opus-5-5', 'team-b']);
manu('staff_set', { handle: 'sam', model: 'claude-haiku-5-5' });
assert.equal(h.runtimeFor(h.staff('sam')).model, 'claude-haiku-5-5');
assert.equal(h.runtimeFor(h.staff('morgan')).model, null);
ok('accounts hold references only; explicit spawn choices are honoured outside the role list');

// ── accounts decide the runtime ──
assert.deepEqual(h.accounts().filter(a => a.kind === 'default').map(a => a.provider).sort(), ['claude', 'codex']);
throws(() => manu('account_define', { name: 'oai-b', provider: 'codex', kind: 'api_key_env', value: 'SOME_KEY' }), /sign-in/);
const oai = JSON.parse(manu('account_define', { name: 'oai-b', provider: 'codex', kind: 'config_dir' }));
assert.ok(/CODEX_HOME='.*oai-b'; codex login/.test(oai.sign_in));
seedModelCatalog(h, 'oai-b', 'gpt-6.1-sol');
manu('position_define', { slug: 'coder', worker_model_pairs: [{ account_id: h.account('oai-b').id, model: 'gpt-6.1-sol' }] });
const w3 = JSON.parse(morgan('worker_spawn', { position: 'coder', brief: 'on codex', account: 'oai-b' })).worker;
const rt3 = h.runtimeFor(h.staff(w3));
assert.deepEqual([rt3.provider, rt3.account?.name, rt3.model], ['codex', 'oai-b', null], 'a Claude model set on the pool does not carry over to a Codex account');
assert.equal(h.runtimeFor(h.staff('morgan')).provider, 'claude');
ok('accounts belong to a provider, which decides the runtime; models of the other provider are not inherited');
manu('position_define', { slug: 'coder', worker_model_pairs: [], account: '', model: '' });
manu('staff_set', { handle: 'sam', model: '' });

// ── worker names reflect their ticket ──
assert.equal(h.staff('coder-t1').name, 'Coder · T-1 Fix flaky uploader');
assert.match(w2, /^@coder-\d+$/, 'a spawn with no ticket keeps the counter naming');
const again = JSON.parse(morgan('worker_spawn', { position: 'coder', ticket: 'T-1' }));
assert.equal(again.worker, '@coder-t1-2', 'a respawn on the same ticket gets a suffix');
assert.equal(h.staff('coder-t1-2').name, 'Coder · T-1 Fix flaky uploader (#2)');
assert.equal(h.staff('coder-t1').name, 'Coder · T-1 Fix flaky uploader', 'existing staff are not renamed');
assert.match('@' + again.worker.slice(1), /^@[\w-]+$/, 'handle matches the mention charset');
ok('workers spawned on a ticket are named for it; collisions get a suffix; no-ticket spawns unchanged');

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
assert.ok(h.db.all<{ body: string }>('SELECT body FROM notices WHERE staff_id=?', h.staff('morgan').id).some(n => /apply to downloads[\s\S]*decision_revise \(D-1, expected_card [0-9a-f]{16}[\s\S]*that it stands/.test(n.body)), 'the asker is told to revise the card or say it stands');
throws(() => manu('decision_answer', { request: 'D-1', choice: 'b' }), /Pass expected_card/);
throws(() => manu('decision_answer', { request: 'D-1', choice: 'c', expected_card: card.card }), /No option/);
throws(() => manu('decision_revise', { request: 'D-1', expected_card: card.card, note: 'mine', question: 'Mine?' }), /Only the person who asked/);
throws(() => morgan('decision_revise', { request: 'D-1', expected_card: card.card, note: 'no change', question: 'Which cap do we ship?' }), /Nothing changed/);
const revised = JSON.parse(morgan('decision_revise', { request: 'D-1', expected_card: card.card, note: 'downloads too, per the vendor', question: 'Which cap do we ship for uploads and downloads?', options: ['Keep 3', 'Raise to 5', 'Raise to 5 for uploads only'] }));
assert.notEqual(revised.card, card.card);
throws(() => morgan('decision_revise', { request: 'D-1', expected_card: card.card, note: 'again', question: 'Stale edit?' }), /has changed since you read it/);
assert.ok(h.inbox(h.staff('manu').id).some(n => /D-1 revised by @morgan: downloads too/.test(n.body)), 'the decider hears of the revision');
assert.ok(h.db.all<{ body: string }>('SELECT body FROM messages WHERE conversation_id=?', Number(ask.side_chat.slice(2))).some(m => /I revised D-1[\s\S]*Previous version:\nQuestion: Which cap do we ship\?\na\) Keep 3\nb\) Raise to 5/.test(m.body)), 'the side-chat keeps the previous version');
const card2 = JSON.parse(manu('decision_get', { request: 'D-1' }));
assert.deepEqual([card2.card, card2.question, card2.revisions.length, card2.revisions[0].note, card2.revisions[0].previous.question], [revised.card, 'Which cap do we ship for uploads and downloads?', 1, 'downloads too, per the vendor', 'Which cap do we ship?']);
assert.equal(JSON.parse(manu('decision_list')).asked_of_you[0].revised_at, card2.revised_at);
throws(() => manu('decision_answer', { request: 'D-1', choice: 'a', expected_card: card.card }), /has changed since you read it/);
throws(() => manu('decision_answer', { request: 'D-1', answer: 'free text', expected_card: card.card }), /has changed since you read it/);
manu('decision_answer', { request: 'D-1', choice: 'b', answer: 'only for the vendor endpoint', expected_card: card2.card });
assert.ok(h.db.all<{ body: string }>('SELECT body FROM notices WHERE staff_id=?', h.staff('morgan').id).some(n => /decided D-1.*b\) Raise to 5\. only for the vendor endpoint/.test(n.body)));
throws(() => manu('decision_answer', { request: 'D-1', choice: 'a', expected_card: card2.card }), /already answered/);
throws(() => morgan('decision_revise', { request: 'D-1', expected_card: card2.card, note: 'late', question: 'Late?' }), /already answered/);
assert.equal(h.db.get<{ status: string }>('SELECT status FROM conversations WHERE id=?', Number(ask.side_chat.slice(2)))!.status, 'concluded');
ok('a decision request carries what the asker is working on, the context, the question and options; the answer goes straight back to the asker');
const ask2 = JSON.parse(morgan('ask_decision', { working_on: 'Reviewing the uploader hardening work for the transfers project; two of three tickets are done.', why_yours: 'It changes what we committed to the vendor.', context: 'Retries can be logged or silent.', question: 'Do we log retries?', options: ['Log them', 'Stay silent'], to: 'manu' }));
const open2 = JSON.parse(manu('decision_get', { request: ask2.request }));
throws(() => manu('decision_withdraw', { request: ask2.request }), /Only the person who asked/);
morgan('decision_withdraw', { request: ask2.request });
assert.ok(h.inbox(h.staff('manu').id).some(n => new RegExp(`withdrew ${ask2.request}`).test(n.body)), 'the decider hears of a withdrawal');
throws(() => manu('decision_answer', { request: ask2.request, choice: 'a', expected_card: open2.card }), /already withdrawn/);
assert.equal(JSON.parse(manu('decision_get', { request: ask2.request })).status, 'withdrawn');
ok('T-32: decisions are revised in place with their history kept; stale or withdrawn answers and edits are refused');

// ── a human typing into an agent's live session ──
const { deliveryText } = await import('../src/host.ts');
const { toolsFor } = await import('../src/tools.ts');
const morganId = h.staff('morgan').id;
h.takeNotices(morganId);
const live = h.queuePrompt(morganId, 'start');
h.db.run(`UPDATE sessions SET status='idle', prompt=NULL WHERE id=?`, live);
manu('conv_post', { conversation: ask.side_chat, message: 'ordinary chatter in the side-chat' });   // an ordinary notice in the same batch
assert.match(manu('session_input', { session: `S-${live}`, text: 'Stop and check T-1 first.' }), /Sent to S-\d+ \(@morgan\)/);
const batch = h.takeNotices(morganId);
assert.ok(batch.some(n => n.type === 'session.input' && n.entity_id === live && n.urgent === 1));
const delivered = deliveryText(batch, true, live);
assert.ok(delivered.startsWith('[@manu, typing in this session]\nStop and check T-1 first.'), 'typed text goes first, as written');
assert.equal(delivered.match(/Harness notices/g)?.length, 1, 'the ordinary notice is still wrapped');
assert.ok(!/\d\. .*Stop and check T-1/.test(delivered), 'typed text is never inside the notice wrapper');
assert.ok(/ordinary chatter/.test(delivered));
assert.equal(deliveryText(batch.filter(n => n.type === 'session.input'), false, live + 1), '', 'typed text aimed at another session is dropped, not delivered elsewhere');
assert.equal(JSON.parse(h.db.get<{ payload: string }>(`SELECT payload FROM events WHERE type='session.input'`)!.payload).text, 'Stop and check T-1 first.');
throws(() => morgan('session_input', { session: `S-${live}`, text: 'hi' }), /humans only/);
assert.ok(!toolsFor(h, morganId).some(t => t.name === 'session_input') && toolsFor(h, h.staff('manu').id).some(t => t.name === 'session_input'));
h.db.run(`UPDATE sessions SET status='done' WHERE id=?`, live);
throws(() => manu('session_input', { session: `S-${live}`, text: 'still there?' }), /not live/);
ok('a human types into a live session: delivered as written ahead of wrapped notices, recorded as an event, humans only, refused on a finished session');

// ── group chats: an agent's message wakes only who it names and whom it answers ──
{
  if (!h.staffList().some(x => x.handle === 'quinn')) h.hire({ handle: 'quinn', kind: 'agent', position: 'eng-manager' });
  const c = Number(String(manu('conv_open', { title: 'Group cost check', members: ['morgan', 'sam', 'quinn'], message: 'Kicking off.' })).match(/C-(\d+)/)![1]);
  for (const x of ['manu', 'morgan', 'sam', 'quinn']) assert.equal(notices(x).filter(n => /Group cost check/.test(n)).length, x === 'manu' ? 0 : 1, `a human's opening message reaches ${x}`);
  morgan('conv_post', { conversation: `C-${c}`, message: 'Status: all green.' });
  assert.equal(notices('sam').length + notices('quinn').length, 0, 'an unaddressed agent message wakes no other agent');
  assert.ok(notices('manu').some(n => /all green/.test(n)), 'humans still see everything');
  as('sam')('conv_post', { conversation: `C-${c}`, message: 'One question on that.' });
  assert.ok(notices('morgan').some(n => /One question/.test(n)), 'the author being answered is woken');
  assert.equal(notices('quinn').length, 0);
  morgan('conv_post', { conversation: `C-${c}`, message: '@quinn can you take the review?' });
  assert.ok(notices('quinn').some(n => /take the review/.test(n)), 'a mention wakes');
  assert.ok(h.unreadGroups(h.staff('quinn').id).some(g => g.id === c && g.unread >= 3), 'what quinn was not woken for shows as unread');
  morgan('conv_open', { members: ['sam'], message: 'just us' });
  assert.ok(notices('sam').some(n => /just us/.test(n)), 'a chat of two still wakes the other person');
  // an agent cannot join by posting; a human can; a retired worker leaves its conversations
  if (!h.staffList().some(x => x.handle === 'rex')) h.hire({ handle: 'rex', kind: 'agent', position: 'eng-manager' });
  throws(() => as('rex')('conv_post', { conversation: `C-${c}`, message: 'me too' }), /You are not in C-\d+.*conv_open/);
  assert.equal(h.members(c).length, 4, 'the refused post added nobody');
  manu('conv_invite', { conversation: `C-${c}`, members: ['rex'] });
  as('rex')('conv_post', { conversation: `C-${c}`, message: 'invited, so I can post' });
  h.retire(h.staff('rex').id);
  assert.ok(h.members(c).some(m => m.handle === 'rex'), 'retired workers retain their conversations');
  assert.ok(!h.messageAudience(c, h.staff('manu').id, 999999).includes(h.staff('rex').id), 'implicit audience excludes retirees');
  assert.ok(h.db.get('SELECT 1 FROM messages WHERE conversation_id=? AND author_id=?', c, h.staff('rex').id), 'their messages stay');
  // hard limits: an agent cannot open or grow a chat past MAX_AGENT_CHAT; agent-only bursts trip a breaker until a human posts
  const { MAX_AGENT_CHAT, AGENT_BURST } = await import('../src/harness.ts');
  for (let i = 0; i < MAX_AGENT_CHAT; i++) if (!h.staffList().some(x => x.handle === `extra${i}`)) h.hire({ handle: `extra${i}`, kind: 'agent', position: 'eng-manager' });
  const crowd = Array.from({ length: MAX_AGENT_CHAT }, (_, i) => `extra${i}`);
  throws(() => morgan('conv_open', { members: crowd, message: 'everyone in' }), /at most 5 people/);
  assert.match(String(manu('conv_open', { members: crowd, message: 'a human may' })), /Opened C-\d+/);
  throws(() => morgan('conv_invite', { conversation: `C-${c}`, members: crowd.slice(0, 2) }), /more than 5 members/);
  const before = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE conversation_id=?', c)!.n;
  manu('conv_post', { conversation: `C-${c}`, message: 'over to you two' });
  const reset = h.db.get<{ id: number; created_at: string }>(
    'SELECT id,created_at FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1', c)!;
  for (let i = 0; i < AGENT_BURST; i++) (i % 2 ? as('sam') : morgan)('conv_post', { conversation: `C-${c}`, message: `round ${i}` });
  // Agents can post in the same millisecond as the human who reset the limit.
  h.db.run('UPDATE messages SET created_at=? WHERE conversation_id=? AND id>?', reset.created_at, c, reset.id);
  throws(() => morgan('conv_post', { conversation: `C-${c}`, message: 'one more' }), /agents are paused there/);
  manu('conv_post', { conversation: `C-${c}`, message: 'carry on' });
  morgan('conv_post', { conversation: `C-${c}`, message: 'thanks, carrying on' });
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE conversation_id=?', c)!.n, before + AGENT_BURST + 3);
  // a mentioned outsider may answer once per mention, as a guest: no membership, not woken by replies
  for (const x of ['manu', 'morgan', 'sam', 'quinn', ...crowd]) notices(x);
  const guest = as('extra0');
  throws(() => guest('conv_post', { conversation: `C-${c}`, message: 'uninvited' }), /You are not in C-\d+\./);
  morgan('conv_post', { conversation: `C-${c}`, message: '@extra0 what is the retry count?' });
  const brief = notices('extra0');
  assert.equal(brief.length, 1, 'one notice for the outsider');
  const mentionPost = h.db.get<{ id: number }>('SELECT id FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1', c)!.id;
  assert.match(brief[0], new RegExp(`mentioned you in C-${c}:${mentionPost} .*a conversation you are not in`), 'T-314: the brief names the post itself');
  assert.match(brief[0], /The 5 messages before it:\n  @/, 'a short window of what led up to it');
  assert.match(brief[0], /→ @morgan: @extra0 what is the retry count\?/);
  assert.match(brief[0], new RegExp(`earlier messages are not shown: .*conv_read C-${c}:${mentionPost} and before .*conv_read C-${c} before_id \\d+ and a limit`), 'and how to read more around it or page back');
  assert.ok(brief[0].length < 2600, 'kept small');
  guest('conv_post', { conversation: `C-${c}`, message: 'Three, fixed.' });
  assert.ok(!h.isMember(c, h.staff('extra0').id), 'answering does not make them a member');
  assert.ok(notices('morgan').some(n => /Three, fixed/.test(n)), 'the person who asked hears the answer');
  throws(() => guest('conv_post', { conversation: `C-${c}`, message: 'and another thing' }), /already answered the mention/);
  const signals = (t: string) => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM events WHERE type=? AND entity_id=?', t, c)!.n;
  assert.equal(signals('mention.refused'), 1, 'a refused second post is counted');
  throws(() => guest('conv_read', { conversation: `C-${c}` }), /Say how much of C-\d+ to read/);   // T-313: agents choose the amount
  guest('conv_read', { conversation: `C-${c}`, before_id: 5, limit: 10 });
  assert.equal(signals('mention.paged'), 1, 'an outsider paging back is counted');
  morgan('conv_read', { conversation: `C-${c}`, limit: 5 });
  assert.equal(signals('mention.paged'), 1, 'members reading are not');
  as('sam')('conv_post', { conversation: `C-${c}`, message: 'Thanks, noted.' });
  assert.equal(notices('extra0').length, 0, 'a reply to the guest does not draw them back in');
  morgan('conv_post', { conversation: `C-${c}`, message: '@extra0 one more: is it per request?' });
  guest('conv_post', { conversation: `C-${c}`, message: 'Per request.' });
  for (const x of ['manu', 'morgan', 'sam', 'quinn', ...crowd]) notices(x);
  ok('group chats: an agent message wakes humans, mentions and the author it answers; agents cannot join by posting; retired workers retain membership; size cap and burst breaker; a mentioned outsider answers once per mention without joining');
}

// ── awareness, not review: experts hear in one quiet line what landed ──
{
  const { Host } = await import('../src/host.ts');
  const quinn = h.staff('quinn').id;
  h.setTags('staff', quinn, ['uploader-internals']);
  for (const st of h.staffList()) h.takeNotices(st.id);
  const tid = Number(String(morgan('ticket_create', { title: 'Tidy upload retry', brief: 'small', tags: ['uploader-internals'] })).match(/T-(\d+)/)![1]);
  morgan('ticket_update', { ticket: `T-${tid}`, status: 'done', result: 'Retry is a fixed 3x; logs carry the request id.' });
  const got = h.db.all<{ body: string; type: string }>(`SELECT n.body, e.type FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.delivered_at IS NULL`, quinn);
  assert.deepEqual(got.map(g => g.type), ['ticket.landed'], 'the expert gets exactly one landed line');
  assert.match(got[0].body, /^Landed: T-\d+ "Tidy upload retry" — Retry is a fixed 3x/);
  assert.equal(h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='ticket.landed' AND n.staff_id=?`, h.staff('morgan').id)!.n, 0, 'not the person who signed it off');
  const host = new Host(h, { log: () => {}, maxConcurrent: 0, debounceMs: 0 });   // maxConcurrent 0: nothing can launch
  host['usageDue'] = Infinity;
  const sessionsBefore = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions WHERE staff_id=?', quinn)!.n;
  host.tick();
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions WHERE staff_id=?', quinn)!.n, sessionsBefore, 'a quiet line wakes nobody');
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', quinn)!.n, 1, 'it waits for the next wake-up');
  morgan('conv_open', { members: ['quinn'], message: 'quick question for you' });   // something that does wake quinn
  const woke = h.takeNotices(quinn);
  assert.ok(woke.some(n => n.type === 'ticket.landed') && woke.some(n => /quick question/.test(n.body)), 'the line rides along with a real wake-up');
  for (let i = 0; i < 12; i++) h.emit({ type: 'ticket.landed', entity: ['ticket', tid], summary: `Landed: filler ${i}`, notify: [quinn] });
  host.tick();
  assert.equal(h.peekNotices(quinn).length, 12, 'FYI notices never wake by count');
  h.takeNotices(quinn);
  h.db.run(`UPDATE sessions SET status='done' WHERE staff_id=? AND status='queued'`, quinn);
  await host.stop();
  ok('a landed ticket gives subject experts one FYI line and FYIs never wake by count');
}

// ── a usage limit pauses the account instead of failing the session ──
{
  const { Host, afterTurn, isLimitError, LIMIT_RESUME } = await import('../src/host.ts');
  assert.ok(isLimitError("Claude Code returned an error result: You've hit your 5-hour limit · resets 9:50am (Australia/Brisbane)"));
  assert.ok(isLimitError('You have reached your usage limit for this period') && !isLimitError('Stream closed') && !isLimitError('aborted by host'));
  const base = { prompt: 'queued meanwhile', error: null, sdk_session_id: 'x', end_requested: 0, turns: 3 };
  const d = afterTurn({ error: "You've hit your 5-hour limit", limited: { reason: '5-hour limit' } }, base);
  assert.equal(d.kind, 'limited'); assert.equal(d.status, 'queued'); assert.equal(d.error, null, 'not counted as a session error');
  assert.ok(d.prompt!.startsWith(LIMIT_RESUME) && d.prompt!.endsWith('queued meanwhile'), 'what was waiting is kept');
  assert.equal(afterTurn({ error: "You've hit your 5-hour limit", limited: { reason: 'x' } }, { ...base, error: 'earlier' }).kind, 'limited', 'even after an earlier error');
  // no turn cap (C-14, T-54): a long session goes idle or carries on, and a runtime error still gets its one retry
  const long = { ...base, turns: 500 };   // turns is no longer read: kept to show the count does not matter
  assert.equal(afterTurn({}, long).kind, 'idle'); assert.equal(afterTurn({}, long).status, 'queued', 'what was waiting still runs');
  assert.equal(afterTurn({}, { ...long, prompt: null }).status, 'idle');
  assert.equal(afterTurn({ error: 'Stream closed' }, long).kind, 'retry', 'a long session is resumed after an error, not failed');
  // a paused account holds its queued sessions; the pause survives a usage reading and lifts itself at the reset time
  // only one queued session and no pending notices, so the tick below can start nothing real
  h.db.run(`UPDATE sessions SET status='done' WHERE status IN ('queued','running')`);
  for (const st of h.staffList()) h.takeNotices(st.id);
  const samId = h.staff('sam').id;
  const waiting = h.queuePrompt(samId, 'work');
  const host = new Host(h, { log: () => {} });
  host['usageDue'] = Infinity;   // no real usage probes from a test
  const acct = host.accountOf(h.session(waiting))!;
  h.setAccountUsage(acct.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [] });
  h.pauseAccount(acct.id, new Date(Date.now() + 60_000).toISOString(), '5-hour limit');
  h.setAccountUsage(acct.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [] });
  assert.equal(h.accountPause(h.account(acct.id))?.reason, '5-hour limit', 'a fresh reading keeps the pause');
  host.tick();
  await host.stop();
  assert.equal(host.busy, 0, 'nothing starts on a paused account');
  assert.equal(h.session(waiting).status, 'queued');
  h.pauseAccount(acct.id, new Date(Date.now() - 1000).toISOString(), '5-hour limit');
  seedModelCatalog(h, acct.name, acct.provider === 'claude' ? 'claude-opus-5-5' : 'gpt-6.1-sol');
  assert.equal(h.accountPause(h.account(acct.id)), null, 'a pause past its time is over');
  h.pauseAccount(acct.id, null);
  h.db.run(`UPDATE sessions SET status='done' WHERE id=?`, waiting);
  ok('a usage limit requeues the session and pauses its account until the reset; nothing on that account starts meanwhile');
}

// ── image attachments (T-22) ──
{
  const { callToolContent } = await import('../src/tools.ts');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
  const gif = Buffer.from('GIF89a' + 'x'.repeat(20), 'latin1');
  const conv = String(manu('conv_open', { members: ['morgan'], title: 'screens', message: 'see these' })).replace('Opened ', '');
  h.takeNotices(h.staff('morgan').id);
  const r = manu('conv_post', { conversation: conv, message: 'the error dialog', images: [{ name: 'err.png', data: png.toString('base64') }, { name: 'a]b\nc.gif', data: 'data:image/gif;base64,' + gif.toString('base64') }] });
  const [a1, a2] = [...r.matchAll(/A-(\d+)/g)].map(m => Number(m[1]));
  assert.ok(a1 && a2, r);
  const last = h.readConversation(Number(conv.slice(2)), h.staff('manu').id).messages.at(-1)!;
  assert.equal(last.body, `the error dialog\n[image A-${a1}: err.png]\n[image A-${a2}: a b c.gif]`, 'markers appended, names cannot break the marker');
  assert.ok(notices('morgan').some(n => n.includes(`[image A-${a1}: err.png]`) && !n.includes('iVBOR')), 'notices carry the marker, never the image');
  assert.ok((h.search({ query: 'err.png', in: ['conversations'] }).messages as { snippet: string }[]).some(m => /«err».«png»/.test(m.snippet)), 'search finds the marker');
  const row = h.attachment(a1);
  assert.equal(row.mime, 'image/png'); assert.equal(row.bytes, png.length); assert.equal(row.path, `attachments/A-${a1}.png`);
  assert.ok(existsSync(join(dir, 'attachments', `A-${a2}.gif`)));
  // the agent's view: text for CLI/web, MCP image content for a model
  assert.match(morgan('attachment_view', { attachment: `A-${a1}` }), /image\/png.*posted by @manu/);
  const content = callToolContent({ h, staffId: h.staff('morgan').id }, 'attachment_view', { attachment: `A-${a1}` });
  assert.deepEqual(content[1], { type: 'image', mimeType: 'image/png', data: png.toString('base64') });
  assert.equal(callToolContent({ h, staffId: h.staff('morgan').id }, 'whoami', {})[0].type, 'text');
  throws(() => morgan('attachment_view', { attachment: 'A-999' }), /No such attachment/);
  // limits: type by content, 5 MB, 4 per message; nothing is posted when refused
  const before = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages')!.n;
  throws(() => manu('conv_post', { conversation: conv, message: 'x', images: [{ name: 'fake.png', data: Buffer.from('<svg/>').toString('base64') }] }), /not a PNG, JPEG, GIF or WebP/);
  throws(() => manu('conv_post', { conversation: conv, message: 'x', images: Array(5).fill({ data: png.toString('base64') }) }), /At most 4 images/);
  const big = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]);
  throws(() => manu('conv_post', { conversation: conv, message: 'x', images: [{ data: big.toString('base64') }] }), /over 5 MB/);
  throws(() => h.post(Number(conv.slice(2)), h.staff('manu').id, 'x', false, [{ name: 'big.png', bytes: big }]), /limit is 5 MB/);
  throws(() => manu('conv_post', { conversation: conv, message: 'x', images: [{ data: 'not base64!' }] }), /not base64/);
  throws(() => manu('conv_post', { conversation: conv, message: 'x', images: [{ path: 'C:/Windows/win.ini' }] }), /for agent sessions/);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages')!.n, before, 'refused posts leave no message');
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM attachments')!.n, 2);
  // a failed transaction leaves neither rows nor files (temp files are cleaned up)
  throws(() => h.post(99999, h.staff('manu').id, 'x', false, [{ name: 'p.png', bytes: png }]), /C-99999|No such/);
  assert.deepEqual(readdirSync(join(dir, 'attachments')).sort(), [`A-${a1}.png`, `A-${a2}.gif`]);
  // a rename that fails part-way (the second image's destination is blocked) rolls back every row and removes every file of the post
  {
    const next = h.db.get<{ n: number }>('SELECT MAX(id) n FROM attachments')!.n + 1;
    const blocker = join(dir, 'attachments', `A-${next + 1}.png`);
    mkdirSync(blocker); writeFileSync(join(blocker, 'x'), 'x');   // a non-empty directory where the 2nd file must go
    const counts = () => ['messages', 'attachments', 'messages_fts', 'notices'].map(t => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${t}`)!.n).join(',');
    const was = counts();
    assert.throws(() => h.post(Number(conv.slice(2)), h.staff('manu').id, 'two', false, [{ name: 'one.png', bytes: png }, { name: 'two.png', bytes: png }]),
      (e: any) => e.syscall === 'rename' && e.dest?.endsWith(`A-${next + 1}.png`), 'it is the second rename that fails');
    assert.equal(counts(), was, 'no message, attachment, search row or notice survives');
    assert.deepEqual(readdirSync(join(dir, 'attachments')).sort(), [`A-${a1}.png`, `A-${a2}.gif`, `A-${next + 1}.png`], 'the first image, already renamed, is removed; no .tmp left');
    rmSync(blocker, { recursive: true });
  }
  // agents attach by path, only from their home or granted workdirs
  const home = join(dir, 'homes', 'img'), outside = join(dir, 'elsewhere');
  mkdirSync(home, { recursive: true }); mkdirSync(outside, { recursive: true });
  writeFileSync(join(home, 'shot.png'), png); writeFileSync(join(outside, 'secret.png'), png);
  const sid = h.queuePrompt(h.staff('morgan').id, 'start');
  h.db.run('UPDATE sessions SET home_dir=? WHERE id=?', home, sid);
  const asAgent = as('morgan', sid, home);
  assert.match(asAgent('conv_post', { conversation: conv, message: '', images: [{ path: 'shot.png' }] }), /Posted with A-\d+/);
  assert.match(h.readConversation(Number(conv.slice(2)), h.staff('manu').id).messages.at(-1)!.body, /^\[image A-\d+: shot\.png\]$/, 'an image-only message is just its marker');
  throws(() => asAgent('conv_post', { conversation: conv, message: 'x', images: [{ path: join(outside, 'secret.png') }] }), /only attach files from your home/);
  throws(() => asAgent('conv_post', { conversation: conv, message: 'x', images: [{ path: '../../elsewhere/secret.png' }] }), /only attach files from your home/);
  throws(() => asAgent('conv_post', { conversation: conv, message: 'x', images: [{ path: 'nope.png' }] }), /no such file/);
  throws(() => asAgent('conv_post', { conversation: conv, message: 'x', images: [{ path: '../../elsewhere/nope.png' }] }), /only attach files from your home/, );
  // opening a conversation with only an image
  assert.match(manu('conv_open', { members: ['sam'], images: [{ name: 'only.png', data: png.toString('base64') }] }), /Opened C-\d+/);
  // a tampered path on record is refused, not served
  h.db.run(`UPDATE attachments SET path='../harness.db' WHERE id=?`, a1);
  throws(() => h.attachment(a1), /bad path/);
  h.db.run(`UPDATE attachments SET path=? WHERE id=?`, `attachments/A-${a1}.png`, a1);
  ok('image attachments: markers in text, limits by content/size/count, attachment_view as MCP image, agent paths confined');
}

// ── T-37 / D-5: tickets carry an optional short label ──
{
  const r = morgan('ticket_create', { title: 'Web UI: short ticket label, ticket links, in-app back navigation', label: 'back-nav' });
  const tid = Number(/^T-(\d+)/.exec(r)![1]);
  assert.equal(h.ticket(tid).label, 'back-nav');
  assert.match(h.renderTicket(tid), /label "back-nav"/);
  assert.match(morgan('ticket_list', {}), new RegExp(`T-${tid} \\[task\\] Web UI.*\\(back-nav\\)`));
  assert.equal(shortLabel(h.ticket(tid)), 'back-nav');
  const w = JSON.parse(morgan('worker_spawn', { position: 'coder', ticket: `T-${tid}` }));
  assert.equal(h.staff(w.worker.slice(1)).name, `Coder · T-${tid} back-nav`);
  throws(() => morgan('ticket_update', { ticket: `T-${tid}`, label: 'far too many words for a label' }), /1–2 words/);
  assert.match(morgan('ticket_update', { ticket: `T-${tid}`, label: '' }), /label cleared/);
  assert.equal(h.ticket(tid).label, null);
  assert.equal(shortLabel(h.ticket(tid)), 'Web UI: short ticket…');   // falls back to a trimmed title
  assert.equal(shortLabel({ title: 'Fix it', label: null }), 'Fix it');
  ok('ticket label: set, listed, rendered, used in worker names, validated, cleared, title fallback');
}

// ── T-41: spend ledger ──
{
  const { claudeTurnSpend, claudeTotals, codexTurnSpend, NO_SPEND } = await import('../src/host.ts');
  const mu = (i: number, o: number, cr: number, cw: number) => ({ inputTokens: i, outputTokens: o, cacheReadInputTokens: cr, cacheCreationInputTokens: cw });
  const t1 = claudeTotals({ total_cost_usd: 0.5, modelUsage: { a: mu(100, 50, 1000, 200), b: mu(10, 5, 0, 0) } })!;
  assert.deepEqual(t1, { cost: 0.5, in: 110, out: 55, cache_read: 1000, cache_write: 200 }, 'modelUsage is summed over models');
  let r = claudeTurnSpend(t1, null, 0);
  assert.deepEqual(r.spend, { cost_usd: 0.5, tokens_in: 110, tokens_out: 55, cache_read: 1000, cache_write: 200 }, 'first turn of a new session: all of it');
  r = claudeTurnSpend({ cost: 0.8, in: 150, out: 60, cache_read: 3000, cache_write: 200 }, r.mark, 0.5);
  assert.ok(Math.abs(r.spend.cost_usd! - 0.3) < 1e-9 && r.spend.tokens_in === 40 && r.spend.cache_read === 2000 && r.spend.cache_write === 0, 'a resumed turn: the rise since the last reading');
  const fell = claudeTurnSpend({ cost: 0.1, in: 5, out: 5, cache_read: 0, cache_write: 0 }, r.mark, 0.8);
  assert.equal(fell.spend.cost_usd, 0.1, 'totals that fell restarted from zero: all of it is new');
  const crash = claudeTurnSpend({ cost: 0, in: 0, out: 0, cache_read: 0, cache_write: 0 }, r.mark, 0.8);
  assert.deepEqual(crash, { spend: NO_SPEND, mark: r.mark }, 'a zeroed crash result is no reading and keeps the mark');
  assert.deepEqual(claudeTurnSpend(undefined, r.mark, 0.8), { spend: NO_SPEND, mark: r.mark }, 'no result: unknown, not zero');
  const mixed = claudeTurnSpend({ cost: 0.05, in: 10, out: 4, cache_read: 3500, cache_write: 0 }, { cost: 0.8, in: 150, out: 60, cache_read: 3000, cache_write: 200 }, 0.8);
  assert.deepEqual(mixed.spend, { cost_usd: 0.05, tokens_in: 10, tokens_out: 4, cache_read: 3500, cache_write: 0 }, 'a restart is judged on the whole reading: no field subtracts a pre-restart baseline');
  const legacy = claudeTurnSpend({ cost: 1.2, in: 500, out: 80, cache_read: 0, cache_write: 0 }, null, 1.0);
  assert.ok(Math.abs(legacy.spend.cost_usd! - 0.2) < 1e-9 && legacy.spend.tokens_in === null, 'a session from before the ledger: its cost is the baseline, tokens unknown once');
  const ct = (i: number, c: number, o: number) => ({ inputTokens: i, cachedInputTokens: c, cacheWriteInputTokens: 0, outputTokens: o });
  // thread had 1000 in (800 cached) / 100 out before the turn; the turn's first call was 300 in (200 cached) / 20 out; it ended at 1600/1200/150
  assert.deepEqual(codexTurnSpend({ total: ct(1300, 1000, 120), last: ct(300, 200, 20) }, { total: ct(1600, 1200, 150) }),
    { cost_usd: null, tokens_in: 200, tokens_out: 50, cache_read: 400, cache_write: 0 }, 'Codex: rise in the thread total, cache split out, no cost');
  assert.deepEqual(codexTurnSpend(undefined, undefined), NO_SPEND, 'Codex without usage: null, not a guess');

  // conversations ride with the prompt; turns are charged to session, ticket and (split evenly) conversations
  const samId = h.staff('sam').id;
  h.db.run(`UPDATE sessions SET status='done' WHERE staff_id=? AND status IN ('queued','running','idle')`, samId);
  const tk = Number(String(morgan('ticket_create', { title: 'Ledger target', brief: 'x' })).match(/T-(\d+)/)![1]);
  const sid = h.queuePrompt(samId, 'first', { ticket_id: tk, conversations: [7, 8] });
  h.queuePrompt(samId, 'second', { conversations: [8, 9] });
  assert.deepEqual(JSON.parse(h.session(sid).prompt_convs), [7, 8, 9], 'conversations accumulate with the pending prompt');
  h.recordTurn(h.session(sid), { cost_usd: 0.3, tokens_in: 30, tokens_out: 6, cache_read: 300, cache_write: 0 }, [7, 8, 9]);
  h.recordTurn(h.session(sid), { cost_usd: 0.1, tokens_in: 10, tokens_out: 2, cache_read: 0, cache_write: 0 }, [8]);
  h.recordTurn(h.session(sid), NO_SPEND, []);
  const ss = h.spendOf('session', sid);
  assert.ok(ss.turns === 3 && Math.abs(ss.cost_usd! - 0.4) < 1e-9 && ss.tokens_in === 40 && ss.unpriced === 1 && ss.uncounted === 1, 'session: sum of its turns, unknowns counted apart');
  assert.equal(h.spendOf('ticket', tk).turns, 3, 'ticket: the session\'s ticket at each turn');
  const c8 = h.spendOf('conversation', 8), c7 = h.spendOf('conversation', 7);
  assert.ok(Math.abs(c8.cost_usd! - 0.2) < 1e-9 && c8.turns === 2 && c8.estimate, 'conversation: an even share of each turn that handled it');
  assert.ok(Math.abs(c7.cost_usd! - 0.1) < 1e-9 && c7.tokens_in === 10);
  assert.equal(h.spendOf('conversation', 999).turns, 0);
  h.db.run(`UPDATE sessions SET status='done' WHERE id=?`, sid);

  // host side: notices from a conversation reach a running turn by steering (charged to that turn) or, if the turn ended first,
  // become the next prompt with the conversation carried along
  const { Host } = await import('../src/host.ts');
  for (const accepted of [true, false]) {
    for (const st of h.staffList()) h.takeNotices(st.id);
    const run = h.queuePrompt(samId, 'busy');
    h.db.run(`UPDATE sessions SET status='running', prompt=NULL, prompt_convs='[]' WHERE id=?`, run);
    const host = new Host(h, { log: () => {}, maxConcurrent: 0, debounceMs: 0 });   // nothing can launch
    host['usageDue'] = Infinity;
    host['running'].set(run, { abort() {}, steer: async () => accepted });
    host['turnConvs'].set(run, new Set());
    const conv = Number(String(manu('conv_open', { members: ['sam'], message: `steer test ${accepted}` })).match(/C-(\d+)/)![1]);
    host.tick();
    await new Promise(r => setTimeout(r, 10));
    if (accepted) assert.deepEqual([...host['turnConvs'].get(run)!], [conv], 'a steered notice charges the running turn to its conversation');
    else assert.ok(JSON.parse(h.session(run).prompt_convs).includes(conv) && /steer test false/.test(h.session(run).prompt ?? ''), 'a refused steer requeues with its conversation');
    h.db.run(`UPDATE sessions SET status='done' WHERE id=?`, run);
    await host.stop();
  }

  // runTurn with a scripted Claude runtime: an accepted steer from C-y that no result answered goes back with the requeued text,
  // is not charged to this turn, and a later all-zero result never replaces the real totals
  {
    const { usable } = await import('../src/host.ts');
    assert.ok(!usable({ cost: 0, in: 0, out: 0, cache_read: 0, cache_write: 0 }) && !usable(undefined) && usable({ cost: 0.1 }));
    for (const st of h.staffList()) h.takeNotices(st.id);
    const run = h.queuePrompt(samId, 'work on it', { ticket_id: tk, conversations: [41] });
    h.db.run(`UPDATE sessions SET sdk_session_id='scripted', runtime='claude', usage_mark=?, cost_usd=0.5 WHERE id=?`, JSON.stringify({ cost: 0.5, in: 100, out: 10, cache_read: 0, cache_write: 0 }), run);
    const host = new Host(h, { log: () => {}, maxConcurrent: 0 });
    host['usageDue'] = Infinity;
    host['runClaude'] = async () => {
      host['turnConvs'].get(run)!.add(42);   // a steer from C-42 was accepted mid-turn ...
      return { totals: { cost: 0.7, in: 130, out: 20, cache_read: 0, cache_write: 0 }, unanswered: ['[notice from C-42 and C-41]'], unansweredConvs: [42, 41] };   // ... but never answered (C-41 is also in this turn's own prompt)
    };
    await host.runTurn(run);
    const row = h.db.get<{ conversation_ids: string; cost_usd: number; tokens_in: number }>('SELECT * FROM ledger WHERE session_id=? ORDER BY id DESC', run)!;
    assert.deepEqual(JSON.parse(row.conversation_ids), [41], 'the unanswered steer is not charged to this turn; C-41 still is, since its prompt was answered');
    assert.ok(Math.abs(row.cost_usd - 0.2) < 1e-9 && row.tokens_in === 30, 'the turn is charged the rise since the mark');
    const after = h.session(run);
    assert.ok(/C-42/.test(after.prompt ?? '') && [41, 42].every(c => JSON.parse(after.prompt_convs).includes(c)), 'its conversations go with the requeued text');
    assert.ok(Math.abs(after.cost_usd - 0.7) < 1e-9);
    // one steer from C-44 answered, a later one from C-44 not: C-44 is charged this turn and travels with the requeued text
    h.db.run(`UPDATE sessions SET status='queued', prompt='go', prompt_convs='[]' WHERE id=?`, run);
    host['runClaude'] = async () => { host['turnConvs'].get(run)!.add(44);
      return { totals: { cost: 0.75, in: 135, out: 22, cache_read: 0, cache_write: 0 }, unanswered: ['[second C-44]'], unansweredConvs: [44], answeredConvs: [44] }; };
    await host.runTurn(run);
    assert.deepEqual(JSON.parse(h.db.get<{ c: string }>('SELECT conversation_ids c FROM ledger WHERE session_id=? ORDER BY id DESC', run)!.c), [44], 'an answered steer charges its conversation even when a later one from it is carried');
    assert.ok(JSON.parse(h.session(run).prompt_convs).includes(44));
    // the T-33 recovery path (the decision's UPDATE throws) re-applies the same attribution with the requeued text
    h.db.run(`UPDATE sessions SET status='queued', prompt='again', prompt_convs='[]' WHERE id=?`, run);
    host['runClaude'] = async () => ({ totals: { cost: 0.8, in: 140, out: 25, cache_read: 0, cache_write: 0 }, unanswered: ['[late C-43]'], unansweredConvs: [43] });
    const realRun = h.db.run.bind(h.db);
    let thrown = false;
    h.db.run = ((sql: string, ...p: any[]) => { if (!thrown && sql.includes('turns=turns+1')) { thrown = true; throw new Error('injected'); } return realRun(sql, ...p); }) as typeof h.db.run;
    try { await host.runTurn(run); } finally { h.db.run = realRun; }
    const rec = h.session(run);
    assert.ok(thrown && /late C-43/.test(rec.prompt ?? '') && JSON.parse(rec.prompt_convs).includes(43), 'recovery keeps the conversations with the requeued text');
    assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM ledger WHERE session_id=?', run)!.n, 3, 'one ledger row per turn, recovery or not');
    h.db.run(`UPDATE sessions SET status='done' WHERE id=?`, run);
    await host.stop();
  }
  ok('spend ledger: per-turn rise from Claude totals, Codex tokens without cost, sums per session, ticket and conversation (split evenly)');
}

// ── pause and resume a team member (T-43, design C-26) ──
{
  const { Host, PAUSE_RESUME, afterTurn } = await import('../src/host.ts');
  h.db.run(`UPDATE sessions SET status='done' WHERE status IN ('queued','running','idle')`);
  for (const st of h.staffList()) h.takeNotices(st.id);
  h.hire({ handle: 'pat', kind: 'agent', manager: 'morgan' });
  const pat = h.staff('pat').id, morganId = h.staff('morgan').id;
  throws(() => as('sam')('staff_pause', { handle: 'pat' }), /Only a human or @pat's manager/);
  throws(() => manu('staff_pause', { handle: 'manu' }), /only agents can be paused/);
  throws(() => as('pat')('staff_pause', { handle: 'pat' }), /manager/);
  const sid = h.queuePrompt(pat, 'start work');
  assert.match(String(manu('staff_pause', { handle: 'pat' })), /Paused @pat\. No session/);
  assert.equal(h.staff('pat').status, 'paused');
  assert.ok(h.staffList().some(s => s.handle === 'pat'), 'a paused member is still on the team list');
  assert.match(String(manu('staff_pause', { handle: 'pat' })), /already paused/);
  const mgr = h.db.all<{ type: string }>(`SELECT e.type FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.delivered_at IS NULL`, morganId);
  assert.deepEqual(mgr.map(x => x.type), ['staff.paused'], 'the manager is told');
  morgan('conv_open', { members: ['pat'], message: 'while you are paused' });
  const started: number[] = [];
  const host = new Host(h, { log: () => {}, debounceMs: 0 });
  host['usageDue'] = Infinity;
  host['runTurn'] = (async (id: number) => { started.push(id); }) as typeof host.runTurn;
  host.tick();
  assert.equal(started.length, 0, 'no session of a paused member starts, and the quiet notice does not wake the manager');
  assert.equal(h.session(sid).status, 'queued');
  assert.ok(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', pat)!.n >= 1, 'notices to them wait unread');
  assert.match(String(manu('session_input', { session: `S-${sid}`, text: 'hello' })), /paused, so it is delivered when they are resumed/);
  // "Pause now" on a running turn: the host stops it, and the session is requeued (not failed) with the pause prompt
  assert.match(String(morgan('staff_pause', { handle: 'pat', paused: false })), /Resumed @pat/, 'their manager may resume them');
  h.db.run(`UPDATE sessions SET status='running' WHERE id=?`, sid);
  let aborted = 0;
  host['running'].set(sid, { abort: () => { aborted++; } });
  assert.match(String(manu('staff_pause', { handle: 'pat', now: true })), /being stopped now/);
  assert.equal(h.session(sid).pause_now, 1);
  host.tick();
  assert.equal(aborted, 1, 'the host stops the running turn');
  assert.equal(h.session(sid).pause_now, 0);
  host['running'].delete(sid);
  h.db.run(`UPDATE sessions SET status='queued', prompt='[original assignment]', prompt_convs='[77]' WHERE id=?`, sid);
  delete (host as any).runTurn;   // the real one, with the runtime stubbed: it returns as a stopped turn does
  host['runClaude'] = async () => ({ error: 'aborted by host', unanswered: ['[steer that never got answered]'] });
  await host.runTurn(sid);
  const after = h.session(sid);
  assert.equal(after.status, 'queued'); assert.equal(after.error, null, 'a pause is not an error, so no retry and no failure');
  assert.ok(after.prompt!.startsWith(PAUSE_RESUME) && after.prompt!.includes('[steer that never got answered]'), 'resumes on the pause prompt with what was unanswered');
  assert.ok(after.prompt!.includes('[original assignment]') && JSON.parse(after.prompt_convs).includes(77), 'stopped before the runtime had a session: the prompt it was given is carried, not lost (T-43 review)');
  // once the runtime has a resumable session, the prompt is in its transcript: not repeated
  h.db.run(`UPDATE sessions SET status='queued', prompt='second go', sdk_session_id='sdk-x' WHERE id=?`, sid);
  host['pausing'].add(sid);
  host['runClaude'] = async () => ({ error: 'aborted by host' });
  await host.runTurn(sid);
  assert.equal(h.session(sid).prompt, PAUSE_RESUME, 'a resumable session resumes on the pause prompt alone');
  assert.equal(afterTurn({ error: 'aborted by host' }, { prompt: null, error: null, sdk_session_id: 'x', end_requested: 0 }).prompt!.startsWith('Your last turn was interrupted when the host stopped'), true, 'a plain host stop keeps its own prompt');
  // resume: the session starts again and the manager hears of it, quietly
  host['runTurn'] = (async (id: number) => { started.push(id); }) as typeof host.runTurn;
  host.tick();
  assert.equal(started.length, 0, 'still paused');
  h.takeNotices(morganId);
  manu('staff_pause', { handle: 'pat', paused: false });
  assert.equal(h.staff('pat').status, 'active');
  assert.deepEqual(h.db.all<{ type: string }>(`SELECT e.type FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.delivered_at IS NULL`, morganId).map(x => x.type), ['staff.resumed']);
  host.tick();
  assert.deepEqual(started, [sid], 'resume picks up the same session');
  // pause notices never wake the manager, not even as a batch (T-43 review): many cycles, no session for them
  h.takeNotices(morganId);
  h.db.run(`UPDATE sessions SET status='done' WHERE staff_id=? AND status IN ('queued','running','idle')`, morganId);
  for (let i = 0; i < 6; i++) { manu('staff_pause', { handle: 'pat' }); manu('staff_pause', { handle: 'pat', paused: false }); }
  host.tick();
  assert.equal(h.activeSession(morganId), undefined, 'a pile of pause/resume notices wakes nobody');
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', morganId)!.n, 12, 'they wait for a real wake-up');
  h.takeNotices(morganId);
  h.db.run(`UPDATE sessions SET status='done' WHERE id=?`, sid);
  await host.stop();
  ok('pause/resume: paused agents start nothing and their notices wait; "Pause now" stops the turn and requeues it with a pause prompt; managers hear quietly');
}

// ── global pause (T-266): turns in progress finish, nothing new is delivered or started until resumed ──
{
  const { Host } = await import('../src/host.ts');
  h.db.run(`UPDATE sessions SET status='done' WHERE status IN ('queued','running','idle')`);
  for (const st of h.staffList()) h.takeNotices(st.id);
  h.hire({ handle: 'gp-run', kind: 'agent', manager: 'morgan' });
  h.hire({ handle: 'gp-idle', kind: 'agent', manager: 'morgan' });
  h.hire({ handle: 'gp-solo', kind: 'agent', manager: 'morgan' });
  const run = h.staff('gp-run').id, idle = h.staff('gp-idle').id, solo = h.staff('gp-solo').id;
  throws(() => as('gp-run')('host_pause', { paused: true }), /Only a human or a manager/);
  const runSid = h.queuePrompt(run, 'working'), idleSid = h.queuePrompt(idle, 'earlier');
  h.db.run(`UPDATE sessions SET status='running' WHERE id=?`, runSid);
  h.db.run(`UPDATE sessions SET status='idle' WHERE id=?`, idleSid);
  manu('staff_pause', { handle: 'gp-solo' });
  const started: number[] = [], steered: string[] = [];
  const host = new Host(h, { log: () => {}, debounceMs: 0 });
  host['usageDue'] = Infinity;
  host['runTurn'] = (async (id: number) => { started.push(id); }) as typeof host.runTurn;
  let aborted = 0;
  host['running'].set(runSid, { abort: () => { aborted++; }, steer: async (text: string) => { steered.push(text); return true; } });
  assert.match(String(manu('host_pause', { paused: true })), /Pausing all agents\. 1 turn in progress will finish/);
  assert.equal(h.hostHold()?.confirmed_at, null, 'only the host confirms a pause');
  assert.match(String(morgan('host_pause', { paused: true })), /already pausing \(by @manu/, 'a manager may use it too; idempotent');
  assert.equal(h.hostHold()?.paused_by, 'manu');
  morgan('conv_open', { members: ['gp-run'], message: 'mid-turn message', urgent: true });
  morgan('conv_open', { members: ['gp-idle'], message: 'wake up' });
  h.hire({ handle: 'gp-queued', kind: 'agent', manager: 'morgan' });
  const queued = h.queuePrompt(h.staff('gp-queued').id, 'queued work');
  const soloSid = h.queuePrompt(solo, 'waits for its own resume');
  manu('session_input', { session: `S-${idleSid}`, text: 'typed while held' });
  host.tick(); host.tick();
  assert.ok(h.hostHold()?.confirmed_at, 'the running host confirms it (nothing in flight)');
  assert.equal(aborted, 0, 'the turn in progress is not stopped');
  assert.equal(steered.length, 0, 'nothing is steered into the running turn');
  assert.equal(started.length, 0, 'no queued session starts and no idle agent is woken');
  assert.equal(h.session(idleSid).status, 'idle');
  assert.ok(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL AND claimed_session IS NULL', idle)!.n >= 2, 'their notices wait');
  // the hold is in the database, so a fresh host (a restart) keeps it
  const host2 = new Host(h, { log: () => {}, debounceMs: 0 });
  host2['usageDue'] = Infinity;
  host2['runTurn'] = (async (id: number) => { started.push(id); }) as typeof host2.runTurn;
  host2.tick();
  assert.equal(started.length, 0, 'a restarted host stays held');
  // resume: deliveries and starts go out; the agent paused on its own stays paused
  assert.match(String(manu('host_pause', { paused: false })), /Resumed all agents/);
  assert.match(String(manu('host_pause', { paused: false })), /not globally paused/);
  assert.equal(h.hostHold(), undefined);
  assert.equal(h.staff('gp-solo').status, 'paused', 'a per-agent pause survives the global resume');
  host.tick();
  assert.equal(steered.length, 1, 'the waiting message is steered into the running turn');
  assert.ok(started.includes(queued) && started.includes(idleSid), 'queued work starts and the idle agent wakes');
  assert.ok(!started.includes(soloSid), 'the individually paused agent still does not start');
  assert.equal(h.db.all<{ type: string }>(`SELECT type FROM events WHERE type IN ('host.paused','host.resumed') ORDER BY id`).map(e => e.type).join(), 'host.paused,host.resumed');
  // transition race (T-266 review): the pause commits after the tick's first read (as from the web or MCP process). Every
  // durable step re-checks inside its BEGIN IMMEDIATE transaction, so nothing is taken, steered, woken or claimed after it.
  host['running'].set(runSid, { abort: () => { aborted++; }, steer: async (text: string) => { steered.push(text); return true; } });
  h.db.run(`UPDATE sessions SET status='done' WHERE status IN ('queued','idle')`);
  const idle2 = h.queuePrompt(idle, 'earlier again'); h.db.run(`UPDATE sessions SET status='idle' WHERE id=?`, idle2);
  const queued2 = h.queuePrompt(h.staff('gp-queued').id, 'more queued work');
  for (const st of h.staffList()) h.takeNotices(st.id);
  morgan('conv_open', { members: ['gp-run'], message: 'racing steer', urgent: true });
  morgan('conv_open', { members: ['gp-idle'], message: 'racing wake', urgent: true });
  const realHold = h.hostHold.bind(h);
  let reads = 0;
  h.hostHold = () => {
    if (reads++ === 0) { h.db.run('INSERT INTO host_hold (singleton, paused_at, paused_by) VALUES (1, ?, ?)', new Date().toISOString(), h.staff('manu').id); return undefined; }
    return realHold();
  };
  let ran = 0;
  delete (host as any).runTurn;   // the real claim path, with the runtime stubbed
  host['runClaude'] = async () => { ran++; return {}; };
  host['runCodex'] = async () => { ran++; return {}; };
  const steeredBefore = steered.length;
  try { host.tick(); await Promise.all([...host['tasks']]); } finally { h.hostHold = realHold; }
  assert.equal(steered.length, steeredBefore, 'no steer after the pause committed');
  assert.equal(ran, 0, 'no queued turn is claimed after the pause committed');
  assert.equal(h.session(queued2).status, 'queued', 'the queued session waits, unclaimed');
  assert.equal(h.session(idle2).status, 'idle', 'the idle agent is not woken');
  for (const who of [run, idle]) assert.ok(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL AND claimed_session IS NULL', who)!.n >= 1, 'their notices stay pending and unclaimed');
  manu('host_pause', { paused: false });
  host['running'].delete(runSid);
  manu('staff_pause', { handle: 'gp-solo', paused: false });
  h.db.run(`UPDATE sessions SET status='done' WHERE status IN ('queued','running','idle')`);
  for (const st of h.staffList()) h.takeNotices(st.id);
  await host.stop();
  ok('global pause: running turns finish untouched, no steering, wake-ups or starts while held; survives a restart; resume delivers and leaves per-agent pauses alone');
}

// ── an epic lead spawns workers for its own epic's sub-tickets only (T-47) ──
{
  h.definePosition({ slug: 'epic-lead', title: 'Epic Lead', reports_to: 'eng-manager' });   // standing, no management rights
  h.hire({ handle: 'lee', kind: 'agent', position: 'epic-lead' });
  const lee = as('lee');
  const mk = (title: string, extra: Record<string, unknown> = {}) => {
    morgan('ticket_create', { title, ...extra });
    return h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', title)!.id;
  };
  const eid = mk('Lead epic', { kind: 'epic', assignee: 'lee' });
  const sub = mk('Lead sub by parent', { parent: `T-${eid}` });
  const farmed = mk('Lead sub by item');
  morgan('item_add', { on: `T-${eid}`, kind: 'scope', text: 'farmed out', sub_ticket: farmed, reason: 'more scope' });
  const other = mk('Not under the epic');
  throws(() => lee('worker_spawn', { position: 'coder', ticket: `T-${other}` }), /only for sub-tickets of an epic you own or are assigned/);
  throws(() => lee('worker_spawn', { position: 'coder', brief: 'x' }), /not allowed to spawn/);
  throws(() => lee('worker_spawn', { position: 'epic-lead', ticket: `T-${sub}` }), /standing position/);
  const w = JSON.parse(lee('worker_spawn', { position: 'coder', ticket: `T-${sub}` })).worker.slice(1);
  assert.deepEqual(h.managersOf(h.staff(w)).map(s => s.handle), ['lee'], 'the worker reports to the lead (failure notices)');
  assert.equal(h.ticket(sub).assignee_id, h.staff(w).id);
  const w2 = JSON.parse(lee('worker_spawn', { position: 'coder', ticket: `T-${farmed}` })).worker.slice(1);
  assert.equal(h.ticket(farmed).parent_id, eid, 'a farmed-out sub-ticket is put under the epic so its notices reach the lead');
  notices('lee');
  as(w2)('ticket_update', { ticket: `T-${farmed}`, status: 'review', result: 'done' });
  assert.ok(notices('lee').some(n => /→ review/.test(n)), 'the lead hears the review');
  // review (C-38): authority cannot be manufactured through fields or links the lead can write
  const refused = /only for sub-tickets of an epic you own or are assigned/;
  h.definePosition({ slug: 'helper', title: 'Helper' }); h.hire({ handle: 'kit', kind: 'agent', position: 'helper' });
  const kit = as('kit');
  const theirs = mk('Somebody else\'s epic', { kind: 'epic', assignee: 'sam' });
  const theirChild = mk('Their child', { parent: `T-${theirs}` });
  throws(() => kit('ticket_update', { ticket: `T-${theirs}`, assignee: 'kit', reason: 'mine now' }), /Only a manager can change an epic's owner, assignee or kind/);
  throws(() => kit('ticket_update', { ticket: `T-${theirs}`, owner: 'kit', reason: 'mine now' }), /Only a manager/);
  throws(() => kit('ticket_update', { ticket: `T-${other}`, kind: 'epic', reason: 'promote' }), /Only a manager/);
  throws(() => kit('worker_spawn', { position: 'coder', ticket: `T-${theirChild}` }), refused);
  // an epic a non-manager created for itself confers nothing
  kit('ticket_create', { title: 'Kit own epic', kind: 'epic', assignee: 'kit' });
  const kitEpic = h.db.get<{ id: number }>(`SELECT id FROM tickets WHERE title='Kit own epic'`)!.id;
  kit('ticket_create', { title: 'Kit own child', parent: `T-${kitEpic}` });
  throws(() => kit('worker_spawn', { position: 'coder', ticket: `T-${h.db.get<{ id: number }>(`SELECT id FROM tickets WHERE title='Kit own child'`)!.id}` }), refused);
  // the lead farming a foreign ticket into its own epic gains nothing and the ticket is left alone
  const foreign = mk('Foreign assigned ticket', { assignee: 'sam' });
  lee('item_add', { on: `T-${eid}`, kind: 'scope', text: 'grab', sub_ticket: foreign, reason: 'grab' });
  throws(() => lee('worker_spawn', { position: 'coder', ticket: `T-${foreign}` }), refused);
  assert.equal(h.ticket(foreign).parent_id, null); assert.equal(h.ticket(foreign).assignee_id, h.staff('sam').id);
  // a sub-epic is refused cleanly (a worker on it would become a lead), nothing changes
  const subEpic = mk('Sub epic', { kind: 'epic', parent: `T-${eid}` });
  throws(() => lee('worker_spawn', { position: 'coder', ticket: `T-${subEpic}` }), /is itself an epic\. A manager appoints its lead/);
  assert.equal(h.ticket(subEpic).assignee_id, null);
  // closed epics confer nothing
  const later = mk('Later child', { parent: `T-${eid}` });
  morgan('ticket_update', { ticket: `T-${eid}`, status: 'cancelled', reason: 'test' });
  throws(() => lee('worker_spawn', { position: 'coder', ticket: `T-${later}` }), refused);
  morgan('ticket_update', { ticket: `T-${eid}`, status: 'open', reason: 'test' });
  lee('worker_spawn', { position: 'coder', ticket: `T-${later}` });   // reopened: allowed again
  ok('epic lead: spawns coders for its epic\'s sub-tickets, refused elsewhere and for closed, self-made or self-assigned epics and self-farmed tickets; worker reports to the lead');
}

// ── review affinity (T-36, D-4, design C-9 / C-35) ──
{
  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker', reports_to: 'eng-manager', model: 'gpt-6.1-sol', account: 'codex' });
  const tid = (title: string) => h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=? ORDER BY id DESC', title)!.id;
  morgan('ticket_create', { title: 'Affinity A', tags: ['harness', 'host'], workdirs: ['D:/repo-a'], items: [{ kind: 'check', text: 'tests pass' }] });
  const A = tid('Affinity A');
  const cA = JSON.parse(morgan('worker_spawn', { position: 'coder', ticket: `T-${A}` })).worker.slice(1);
  const coderA = as(cA, h.activeSession(h.staff(cA).id)!.id);
  throws(() => coderA('review_request', { ticket: `T-${A}` }), /open items: #\d+ tests pass/);
  const testsItem = h.itemsOf('ticket', A).find(i => i.text === 'tests pass')!.id;
  coderA('item_set', { item: testsItem, state: 'done', outcome: 'npm test green' });
  throws(() => as('kit')('review_request', { ticket: `T-${A}` }), /Only the assignee or owner/);
  notices(cA); notices('morgan');
  const r1 = coderA('review_request', { ticket: `T-${A}`, note: 'Look at the gate first' });
  assert.match(r1, new RegExp(`Review round 1 of T-${A} → @reviewer-t${A} \\(new reviewer\\)`));
  const rev = h.staff(`reviewer-t${A}`), revSession = h.activeSession(rev.id)!;
  assert.equal(h.ticket(A).assignee_id, h.staff(cA).id, 'the assignee is not displaced (T-25)');
  assert.equal(h.ticket(A).status, 'review', 'review with the review check open');
  const check = h.itemsOf('ticket', A).find(i => i.reviewer_id === rev.id)!;
  assert.equal(check.state, 'open'); assert.equal(check.kind, 'check');
  assert.deepEqual(h.managersOf(rev).map(s => s.handle), ['morgan'], 'reports to the ticket owner');
  assert.equal(h.runtimeFor(rev).provider, 'codex'); assert.equal(h.runtimeFor(rev).model, 'gpt-6.1-sol');
  assert.equal(revSession.ticket_id, A); assert.match(revSession.prompt!, /Look at the gate first/);
  assert.equal(h.inbox(rev.id).length, 0, 'a new session takes the request as its prompt; the chat notice is not delivered twice');
  assert.ok(!h.writableDirs(revSession.id).includes('D:/repo-a'), 'reviewer gets no write access (T-25)');
  assert.ok(h.writableDirs(h.activeSession(h.staff(cA).id)!.id).includes('D:/repo-a'), 'the assignee keeps it');
  assert.doesNotMatch(buildSystemPrompt(h, revSession), /git push|You are a reviewer/, 'reviewers get no publication line; their lifecycle comes from lifecycle/reviewer.md');
  assert.match(buildSystemPrompt(h, h.activeSession(h.staff(cA).id)!), /git push/);
  const chat = Number(/C-(\d+)/.exec(r1.split('findings come in ')[1])![1]);
  assert.match(h.conversation(chat).title, new RegExp(`^Review: T-${A} `));
  throws(() => morgan('ticket_update', { ticket: `T-${A}`, status: 'done' }), /open items: #\d+ Reviewed by/);
  // the reviewer's verdict: no reason needed for its own check; the coder hears it
  h.db.run(`UPDATE sessions SET status='idle' WHERE id=?`, revSession.id);
  const reviewer = as(rev.handle, revSession.id);
  reviewer('item_set', { item: check.id, outcome: 'gate lets done through: fix updateTicket' });
  assert.match(notices(cA).join('\n'), /gate lets done through/);
  // round 2 goes back to the same reviewer, woken in the same chat
  notices(rev.handle);
  const r2 = coderA('review_request', { ticket: `T-${A}` });
  assert.match(r2, new RegExp(`round 2 of T-${A} → @${rev.handle} \\(reviewer of this ticket\\)`));
  assert.equal(h.activeSession(rev.id)!.id, revSession.id, 'same session, not a new one');
  const woke = h.takeNotices(rev.id);
  assert.ok(woke.some(n => n.urgent && n.entity_type === 'conversation' && n.entity_id === chat && /Review round 2/.test(n.body)));
  reviewer('item_set', { item: check.id, state: 'done', outcome: 'fixed, verified' });
  assert.match(notices('morgan').join('\n'), /fixed, verified/);
  morgan('ticket_update', { ticket: `T-${A}`, status: 'done' });
  assert.ok(notices(rev.handle).some(n => /^Landed:/.test(n)), 'the reviewer hears the close as FYI (#147)');
  // related work lands on the same reviewer; then the same area; else a fresh one
  morgan('ticket_create', { title: 'Affinity B', depends_on: [`T-${A}`] });
  assert.match(morgan('review_request', { ticket: `T-${tid('Affinity B')}` }), /→ @reviewer-t\d+ \(reviewer of a related ticket\)/);
  assert.equal(h.itemsOf('ticket', tid('Affinity B')).find(i => i.reviewer_id)!.reviewer_id, rev.id);
  morgan('ticket_create', { title: 'Affinity C', tags: ['host'] });
  assert.match(morgan('review_request', { ticket: `T-${tid('Affinity C')}` }), new RegExp(`→ @${rev.handle} \\(reviewer on the same area\\)`));
  morgan('ticket_create', { title: 'Affinity D', tags: ['web'] });
  const D = tid('Affinity D');
  assert.match(morgan('review_request', { ticket: `T-${D}` }), new RegExp(`→ @reviewer-t${D} \\(new reviewer\\)`));
  // the idle sweep: temporary workers idle over the limit, unless paused or waiting on someone; never standing seats
  notices(rev.handle);   // pending work would hold it back (C-41); nothing is waiting for it now
  const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
  h.db.run(`UPDATE sessions SET status='idle', updated_at=? WHERE status IN ('idle','queued')`, old);
  const swept = h.sweepable(24 * 3_600_000).map(s => h.staff(s.staff_id).handle);
  assert.ok(swept.includes(rev.handle));
  assert.ok(!swept.includes('morgan'), 'standing seats are never swept');
  morgan('ticket_create', { title: 'Affinity waiting', assignee: cA, items: [] });
  as(cA)('ticket_update', { ticket: `T-${tid('Affinity waiting')}`, status: 'review', result: 'x' });
  assert.ok(!h.sweepable(24 * 3_600_000).some(s => s.staff_id === h.staff(cA).id), 'a worker waiting on review is not swept');
  h.setPaused(h.staff('manu').id, `reviewer-t${D}`, true);
  assert.ok(!h.sweepable(24 * 3_600_000).some(s => s.staff_id === h.staff(`reviewer-t${D}`).id), 'paused staff are not swept');
  h.closeSession(h.activeSession(rev.id)!.id, 'Ended by the host after 24h without work');
  assert.equal(h.staff(rev.handle).status, 'retired');
  const grave = h.graveyard().find(g => g.handle === rev.handle)!;
  assert.ok(grave.swept && grave.ended_at);
  assert.deepEqual(grave.reviewed.map(t => t!.ref).sort(), [`T-${A}`, `T-${tid('Affinity B')}`, `T-${tid('Affinity C')}`].sort());
  // a retired reviewer is skipped for related work, but revived for another round of its own ticket (#146)
  morgan('ticket_create', { title: 'Affinity E', depends_on: [`T-${A}`] });
  assert.match(morgan('review_request', { ticket: `T-${tid('Affinity E')}` }), /\(new reviewer\)/);
  morgan('ticket_update', { ticket: `T-${A}`, status: 'in_progress' });
  const r3 = coderA('review_request', { ticket: `T-${A}` });
  assert.match(r3, new RegExp(`round 3 of T-${A} → @${rev.handle} \\(revived reviewer of this ticket\\)`));
  const back = h.activeSession(rev.id)!;
  assert.equal(h.staff(rev.handle).status, 'active'); assert.equal(back.status, 'queued'); assert.notEqual(back.id, revSession.id);
  assert.match(back.prompt!, new RegExp(`earlier findings are in C-${chat}`)); assert.ok(h.isMember(chat, rev.id));
  assert.equal(h.itemsOf('ticket', A).find(i => i.reviewer_id === rev.id)!.state, 'open', 'the check is reopened for the new round');
  // C-41 regression: a work notice still settling in the debounce window keeps a stale idle session alive through Host.tick;
  // awareness-only (quiet) notices do not
  const { Host, QUIET_TYPES } = await import('../src/host.ts');
  morgan('ticket_create', { title: 'Affinity sweep race' });
  const racer = JSON.parse(morgan('worker_spawn', { position: 'coder', ticket: `T-${tid('Affinity sweep race')}` })).worker.slice(1);
  const rs = h.activeSession(h.staff(racer).id)!.id;
  notices(racer);
  const stale = () => h.db.run(`UPDATE sessions SET status='idle', updated_at=? WHERE id=?`, new Date(Date.now() - 25 * 3_600_000).toISOString(), rs);
  const tickOnce = () => { const host = new Host(h, { maxConcurrent: 0, log: () => {} }); (host as any).usageDue = Infinity; host.tick(); };
  stale();
  morgan('conv_open', { members: [racer], message: 'One more thing on your ticket' });   // non-urgent, inside the debounce window
  tickOnce();
  assert.equal(h.session(rs).status, 'idle', 'not swept with work pending'); assert.equal(h.staff(racer).status, 'active');
  notices(racer);
  h.emit({ type: QUIET_TYPES[0], entity: ['ticket', A], summary: 'Landed: something', notify: [h.staff(racer).id] });
  stale(); tickOnce();
  assert.equal(h.session(rs).status, 'done', 'an awareness-only notice does not hold it back'); assert.equal(h.staff(racer).status, 'retired');
  ok('review affinity: review_request routes same ticket → lineage → area → fresh, keeps the assignee, grants no writes, gates done not review, idle sweep skips the waiting, graveyard, revival');
}

// T-64: retirement is reversible without losing identity, memberships or prior sessions.
{
  h.hire({ handle: 'retirement-peer', kind: 'agent', position: 'coder' });
  const worker = h.hire({ handle: 'retirement-coder', kind: 'agent', position: 'coder', manager: 'morgan' });
  const first = h.queuePrompt(worker.id, 'original work');
  const dm = h.openConversation({ by: h.staff('retirement-peer').id, members: [worker.handle], message: 'hello' });
  h.closeSession(first, 'signed off');
  assert.ok(h.isMember(dm, worker.id));
  assert.equal(h.activeSession(worker.id), undefined);
  const group = h.openConversation({ by: h.staff('retirement-peer').id, members: ['morgan', worker.handle], message: 'routine group message' });
  assert.equal(h.staff(worker.id).status, 'retired', 'implicit group messages do not revive');
  const reply = as('retirement-peer')('conv_post', { conversation: `C-${group}`, message: '@retirement-coder was the author' });
  assert.match(String(reply), /is retired; ask a manager/);
  assert.equal(h.staff(worker.id).status, 'retired', 'ordinary agent mentions do not revive');
  h.post(dm, h.staff('retirement-peer').id, 'follow-up question');
  const second = h.activeSession(worker.id)!;
  assert.equal(h.staff(worker.id).status, 'active');
  assert.notEqual(first, second.id);
  assert.match(second.prompt!, new RegExp(`Earlier session: S-${first}`));
  assert.equal(h.session(first).status, 'done');
  assert.ok(h.seatsOf(worker.id).some(p => p.slug === 'coder'));
  h.closeSession(second.id, 'answered');
  h.post(group, h.staff('manu').id, '@retirement-coder please answer');
  assert.equal(h.staff(worker.id).status, 'active', 'human mention revives');
  h.closeSession(h.activeSession(worker.id)!.id, 'answered');
  h.post(group, h.staff('morgan').id, '@retirement-coder please answer');
  assert.equal(h.staff(worker.id).status, 'active', 'manager mention revives');
  h.closeSession(h.activeSession(worker.id)!.id, 'answered');
  const follow = h.createTicket({ by: h.staff('morgan').id, title: 'retire follow-up', assignee: worker.handle });
  assert.equal(h.activeSession(worker.id)!.ticket_id, follow, 'new assigned ticket revives with correct ticket');
  h.closeSession(h.activeSession(worker.id)!.id, 'done');
  const other = h.createTicket({ by: h.staff('morgan').id, title: 'retire reassignment' });
  h.updateTicket(other, h.staff('morgan').id, { assignee: worker.handle });
  assert.equal(h.activeSession(worker.id)!.ticket_id, other, 'reassignment revives too');
  assert.ok(h.db.get('SELECT 1 FROM messages WHERE conversation_id=?', dm));
  ok('retirement retains history; DM, human/manager mention and follow-up assignment revive a fresh coder session');
}

// ── T-56: rest notes, assistance requests, the idle nudge (design C-44) ──
{
  const { Host } = await import('../src/host.ts');
  const { waitInputs, waitingOn, restOf } = await import('../src/waiting.ts');
  const tidOf = (title: string) => h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=? ORDER BY id DESC', title)!.id;
  const spawn = (title: string) => {
    morgan('ticket_create', { title });
    const t = tidOf(title), w = JSON.parse(morgan('worker_spawn', { position: 'coder', ticket: `T-${t}` })).worker.slice(1) as string;
    const sid = h.activeSession(h.staff(w).id)!.id;
    as(w, sid)('ticket_update', { ticket: `T-${t}`, status: 'in_progress' });
    notices(w); notices('morgan'); notices('manu');
    return { t, w, sid, call: as(w, sid) };
  };
  /** The session finished `turns` turns and has sat idle for `mins` minutes. */
  const idle = (sid: number, mins: number, turns?: number) => h.db.run(`UPDATE sessions SET status='idle', updated_at=?, turns=COALESCE(?,turns) WHERE id=?`, new Date(Date.now() - mins * 60_000).toISOString(), turns ?? null, sid);
  const nudge = () => new Host(h, { maxConcurrent: 0, log: () => {} }).nudge(true);
  const events = (type: string, sid: number) => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM events WHERE type=? AND entity_type='session' AND entity_id=?`, type, sid)!.n;

  // Part 2: assistance requests reuse the decision records, with outcomes as buttons
  const A = spawn('Flash the test board');
  throws(() => A.call('ask_assistance', { working_on: 'Flashing firmware to the test board for T-x.', summary: 'Plug in the board', instructions: 'Plug it in.', outcomes: ['a', 'b', 'c', 'd', 'e'] }), /at most four/);
  const help = JSON.parse(A.call('ask_assistance', { working_on: 'Flashing firmware onto the test board for the uploader project.', summary: 'Plug the test board into the build machine', instructions: '1. Take the board from the shelf.\n2. Plug it into USB port 3.\n3. The green LED should blink.' }));
  assert.equal(help.asked, '@manu', 'the nearest human by default');
  const helpCard = JSON.parse(manu('decision_list')).asked_of_you.find((r: any) => r.id === help.request);
  assert.deepEqual([helpCard.kind, helpCard.options, helpCard.question], ['assistance', ['I did it'], 'Plug the test board into the build machine']);
  assert.ok(notices('manu').some(b => /needs your help/.test(b)));
  let w = waitInputs(h);
  assert.deepEqual(waitingOn(h.staff(A.w), 'stopped', w).map(x => [x.who, x.why]), [['@manu', 'assistance']], 'the asker shows as waiting on the human');
  throws(() => A.call('decision_revise', { request: help.request, expected_card: helpCard.card, note: 'x', why_yours: 'no' }), /no why_yours/);
  const helpRevised = JSON.parse(A.call('decision_revise', { request: help.request, expected_card: helpCard.card, note: 'port 2 works too', context: '1. Take the board from the shelf.\n2. Plug it into USB port 2 or 3.\n3. The green LED should blink.' }));
  throws(() => manu('decision_answer', { request: help.request, choice: 'a', expected_card: helpCard.card }), /has changed since you read it/);
  manu('decision_answer', { request: help.request, choice: 'a', expected_card: helpRevised.card });
  assert.ok(notices(A.w).some(b => /answered your assistance request .*a\) I did it/.test(b)), 'the answer wakes the asker');
  const help2 = JSON.parse(A.call('ask_assistance', { working_on: 'Flashing firmware onto the test board for the uploader project.', summary: 'Approve the board purchase', instructions: 'Approve PO 12 in the portal.', outcomes: ['Approved', 'Rejected'] }));
  manu('decision_answer', { request: help2.request, answer: 'The portal is down today, try tomorrow', expected_card: JSON.parse(manu('decision_get', { request: help2.request })).card });
  assert.ok(notices(A.w).some(b => /portal is down/.test(b)), 'a text-only answer (why they could not) goes back too');
  ok('assistance requests: instructions, outcome buttons (default "I did it"), text answers, waiting on the human, answer wakes the asker');

  // Part 1: rest notes
  const B = spawn('Wire the retry metrics');
  throws(() => B.call('rest_note', { category: 'bored' }), /Invalid|Unknown category/);
  throws(() => B.call('rest_note', { category: 'blocked', on: '@riley' }), /needs a reason/);
  throws(() => B.call('rest_note', { category: 'blocked', reason: 'no staging DB' }), /needs `on`/);
  throws(() => B.call('rest_note', { category: 'waiting' }), /needs `on`/);
  throws(() => B.call('rest_note', { category: 'blocked', reason: 'x', on: '@morgan', ticket: `T-${A.t}` }), /not assigned to you/);
  assert.match(B.call('rest_note', { category: 'needs-human', reason: 'needs a device' }), /use ask_assistance/);
  idle(B.sid, 1, 0);
  B.call('rest_note', { category: 'blocked', reason: 'staging DB credentials expired', on: '@morgan' });
  assert.equal(h.ticket(B.t).status, 'blocked', 'blocked sets the own ticket to blocked');
  assert.match(h.ticket(B.t).now, /staging DB credentials expired \(can resolve: @morgan\)/);
  assert.ok(notices('morgan').some(b => new RegExp(`T-${B.t} .*in_progress → blocked`).test(b)), 'the owner hears it through the normal loud status change');
  w = waitInputs(h);
  assert.deepEqual(restOf(h.staff(B.w), 'stopped', w), { category: 'blocked', reason: 'staging DB credentials expired', on: '@morgan', ticket: `T-${B.t}`, at: restOf(h.staff(B.w), 'stopped', w)!.at });
  h.db.run('UPDATE sessions SET turns=turns+1 WHERE id=?', B.sid);   // the turn the note was written in ends: still fresh
  assert.ok(restOf(h.staff(B.w), 'stopped', waitInputs(h)), 'fresh until another turn finishes');
  h.db.run('UPDATE sessions SET turns=turns+1 WHERE id=?', B.sid);   // a later turn: stale
  assert.equal(restOf(h.staff(B.w), 'stopped', waitInputs(h)), null, 'stale once the agent has worked again');
  const stop = JSON.parse(morgan('stoppages'));
  assert.deepEqual(stop.blocked.filter((b: any) => b.ticket === `T-${B.t}`).map((b: any) => [b.reason, b.resolve]), [['staging DB credentials expired', '@morgan']]);
  assert.ok(stop.counts.some((c: any) => c.category === 'blocked' && c.total === 1) && stop.counts.some((c: any) => c.category === 'needs-human'));
  assert.doesNotMatch(buildSystemPrompt(h, h.session(B.sid)), /How this organisation works|Say why you stop/, 'standing workflow comes from the startup templates, not a hard-coded host block');
  // T-65: legacy rows remain intact while all read paths use the minimal category set.
  assert.deepEqual(stop.categories.map((c: any) => c.category), ['waiting', 'blocked', 'needs-human', 'done', 'other']);
  for (const category of ['waiting-on-agent', 'done-for-now', 'needs-restart', 'waiting-on-limit', 'toString'])
    throws(() => h.restNote({ by: h.staff(B.w).id, category }), /Unknown category/);
  B.call('rest_note', { category: 'waiting', on: help.request });
  B.call('rest_note', { category: 'waiting', on: `T-${B.t}` });
  throws(() => B.call('rest_note', { category: 'waiting', on: 'C-1' }), /needs `on`/);
  throws(() => B.call('rest_note', { category: 'other' }), /needs a reason/);
  const legacy = (category: string, at: string, reason = '') => h.db.insert(
    'INSERT INTO rest_notes (staff_id,session_id,ticket_id,category,reason,on_ref,turns,created_at) VALUES (?,?,?,?,?,?,?,?)',
    h.staff(B.w).id, B.sid, B.t, category, reason, '@morgan', h.session(B.sid).turns, at);
  for (const [old, category] of [['done-for-now', 'done'], ['waiting-on-agent', 'waiting'], ['waiting-on-review', 'waiting'], ['waiting-on-decision', 'waiting'], ['needs-restart', 'other'], ['waiting-on-limit', 'other']]) {
    const id = legacy(old, '2026-01-04T23:59:59.000Z', 'restart the host');
    assert.equal(h.freshRest(h.staff(B.w).id)!.category, category);
    assert.equal(restOf(h.staff(B.w), 'stopped', waitInputs(h))!.category, category);
    assert.equal(h.db.get<{ category: string }>('SELECT category FROM rest_notes WHERE id=?', id)!.category, old);
  }
  legacy('other', '2026-01-05T00:00:00.000Z', 'restart the host');
  legacy('other', '2026-01-12T00:00:00.000Z', 'restart the host');
  const stats = h.stoppages();
  assert.equal(stats.weekly.find(w => w.week === '2025-12-29')!.counts.find(c => c.category === 'waiting')!.count, 3);
  assert.equal(stats.weekly.find(w => w.week === '2026-01-05')!.counts.find(c => c.category === 'other')!.count, 1);
  assert.equal(stats.weekly.find(w => w.week === '2026-01-12')!.counts.find(c => c.category === 'other')!.count, 1);
  assert.deepEqual(stats.otherReasons.find(r => r.reason === 'restart the host'), { reason: 'restart the host', week: 0, total: 4 });
  assert.equal(stats.counts.find(c => c.category === 'waiting')!.total, 5);
  ok('rest notes: categories, blocked needs a reason and who can resolve it and blocks the own ticket, freshness by turns, stoppage counts');

  // Part 3: the nudge sweep
  const C = spawn('Tune the upload chunk size');
  idle(C.sid, 3, 2); nudge();
  assert.equal(events('staff.nudged', C.sid), 0, 'not before 5 minutes');
  idle(C.sid, 6, 2); nudge();
  assert.equal(events('staff.nudged', C.sid), 1);
  const nb = notices(C.w);
  assert.ok(nb.some(b => /idle over 5 minutes with T-\d+ in progress.*rest_note/.test(b)));
  assert.equal(h.db.get<{ urgent: number }>(`SELECT n.urgent FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type='staff.nudged' ORDER BY n.id DESC LIMIT 1`)!.urgent, 0, 'a normal notice, never urgent');
  nudge();
  assert.equal(events('staff.nudged', C.sid), 1, 'one nudge per idle spell');
  idle(C.sid, 6, 3); nudge();   // the nudge turn ran, and still no rest note
  assert.equal(events('staff.silent', C.sid), 1);
  assert.ok(notices('morgan').some(b => new RegExp(`@${C.w} is idle on T-${C.t}.*no reason after a nudge`).test(b)), 'the owner is told');
  idle(C.sid, 6, 4); nudge();
  assert.equal(events('staff.silent', C.sid) + events('staff.nudged', C.sid), 2, 'told once; no more nudges until a rest note');
  assert.ok(JSON.parse(morgan('stoppages')).silent.some((x: any) => x.who === '@' + C.w));
  C.call('rest_note', { category: 'waiting', on: '@morgan', reason: 'needs the target chunk size' });
  assert.ok(!JSON.parse(morgan('stoppages')).silent.some((x: any) => x.who === '@' + C.w), 'a rest note clears the silent flag');
  idle(C.sid, 6, 5); nudge();
  assert.equal(events('staff.nudged', C.sid), 1, 'a fresh rest note holds the nudge off');
  idle(C.sid, 6, 7); nudge();
  assert.equal(events('staff.nudged', C.sid), 2, 'once stale, a new idle spell can be nudged again');
  notices(C.w);

  // never nudged: someone visibly waiting (an open request, or T-49's question signal), standing seats, paused staff
  const D = spawn('Pick the retry backoff');
  D.call('ask_decision', { working_on: 'Choosing the retry backoff for the uploader project.', why_yours: 'It changes the vendor contract.', context: 'Linear or exponential.', question: 'Which backoff?', options: ['Linear', 'Exponential'] });
  idle(D.sid, 10, 1); nudge();
  assert.equal(events('staff.nudged', D.sid), 0, 'an open decision is a reason');
  const E = spawn('Measure upload latency');
  E.call('conv_open', { members: ['sam'], message: '@sam which percentile do you want, p95 or p99?' });
  idle(E.sid, 10, 1); nudge();
  assert.equal(events('staff.nudged', E.sid), 0, 'waiting on an unanswered question (T-49) is a reason');
  const F = spawn('Document the uploader');
  manu('staff_pause', { handle: F.w });
  idle(F.sid, 10, 1); nudge();
  assert.equal(events('staff.nudged', F.sid), 0, 'paused staff are left alone');
  morgan('ticket_create', { title: 'Standing work', assignee: 'sam' });
  as('sam')('ticket_update', { ticket: `T-${tidOf('Standing work')}`, status: 'in_progress' });
  const samS = h.queuePrompt(h.staff('sam').id, 'go');
  const ss = h.activeSession(h.staff('sam').id)!.id;
  idle(ss, 10, 1); nudge();
  assert.equal(events('staff.nudged', ss), 0, 'standing seats are never nudged (C-44)');
  void samS;
  // C-47 review: anything written between reading the candidates and nudging holds the nudge off (re-checked inside the transaction)
  const { waitInputs: wi, waitingOn: wo } = await import('../src/waiting.ts');
  const recheck = { idleMs: 5 * 60_000, awarenessTypes: [] as string[], waiting: (s: any) => wo(s, 'stopped', wi(h)).length > 0 };
  const race = (title: string, meddle: (x: ReturnType<typeof spawn>) => void) => {
    const X = spawn(title);
    idle(X.sid, 10, 1);
    const c = h.nudgeCandidates(5 * 60_000, []).find(s => s.id === X.sid)!;
    assert.ok(c, `${title}: a candidate before the race`);
    meddle(X);
    assert.equal(h.nudgeStep(c, recheck), null, `${title}: not nudged`);
    assert.equal(events('staff.nudged', X.sid), 0);
    return X;
  };
  race('Race: fresh note', X => X.call('rest_note', { category: 'done' }));
  const RP = race('Race: paused', X => manu('staff_pause', { handle: X.w }));
  race('Race: queued prompt', X => h.queuePrompt(h.staff(X.w).id, 'go on'));
  race('Race: work notice', X => morgan('conv_open', { members: [X.w], message: 'one more thing' }));
  race('Race: now waiting', X => X.call('conv_open', { members: ['sam'], message: '@sam p95 or p99?' }));
  void RP;
  ok('idle nudge: 5 minutes, one per spell, non-urgent, silent → owner once, reset by a rest note; skips the waiting, paused and standing; re-checked at write time');
}

// T-58: state reflects the current session, independent of defaults edited for the next one.
{
  const { startWeb } = await import('./fixtures/web-authenticated.ts');
  h.hire({ handle: 'model-check', kind: 'agent' });
  h.setStaff('model-check', { model: 'claude-sonnet-5-5' });
  const staffId = h.staff('model-check').id;
  const web = await new Promise<ReturnType<typeof startWeb>>(ready => {
    const app = startWeb(h, { me: 'manu', port: Number(process.env.HARNESS_TEST_PORT ?? 0), onListening: () => ready(app) });
  });
  type Model = { name: string | null; runtime: string | null; source: string };
  const model = async (handle = 'model-check'): Promise<Model | null> => {
    const state = await (await fetch(web.url + '/api/state')).json() as { staff: { handle: string; model: Model | null }[] };
    return state.staff.find(s => s.handle === handle)!.model;
  };
  try {
    assert.deepEqual(await model(), { name: 'claude-sonnet-5-5', runtime: 'claude', source: 'default' });
    assert.equal(await model('manu'), null, 'humans have no model');
    const sid = h.db.insert(`INSERT INTO sessions (staff_id,status,model,runtime,created_at,updated_at) VALUES (?,'running','gpt-6.1-astra','codex',?,?)`, staffId, new Date().toISOString(), new Date().toISOString());
    for (const status of ['running', 'idle', 'queued']) {
      h.db.run('UPDATE sessions SET status=? WHERE id=?', status, sid);
      assert.deepEqual(await model(), { name: 'gpt-6.1-astra', runtime: 'codex', source: 'session' });
    }
    h.db.run("UPDATE staff SET status='paused' WHERE id=?", staffId);
    assert.equal((await model())!.name, 'gpt-6.1-astra', 'pause retains session model');
    h.db.run('UPDATE sessions SET model=NULL WHERE id=?', sid);
    assert.equal((await model())!.name, null, 'unreported live model never substitutes next-session default');
    h.db.run("UPDATE sessions SET status='failed' WHERE id=?", sid);
    assert.equal((await model())!.name, 'claude-sonnet-5-5', 'ended session uses default');
    h.db.run("UPDATE staff SET status='active' WHERE id=?", staffId);
    h.db.run("INSERT INTO sessions (staff_id,status,model,runtime,created_at,updated_at) VALUES (?,'idle','claude-haiku-5-5','claude',?,?)", staffId, new Date().toISOString(), new Date().toISOString());
    assert.equal((await model())!.name, 'claude-haiku-5-5', 'next session updates model');
    const last = h.activeSession(staffId)!;
    const finishedTicket = h.createTicket({ by: h.staff('morgan').id, title: 'Finished model work', label: 'model work' });
    h.db.run('UPDATE sessions SET ticket_id=? WHERE id=?', finishedTicket, last.id);
    h.closeSession(last.id, 'finished');
    h.retire(staffId);
    assert.deepEqual(await model(), { name: 'claude-haiku-5-5', runtime: 'claude', source: 'session' }, 'retired row retains last model');
    const retired = (await (await fetch(web.url + '/api/state')).json()).staff.find((s: any) => s.handle === 'model-check');
    assert.equal(retired.state, 'retired');
    assert.equal(retired.ticket, `T-${finishedTicket}`);
    assert.equal(retired.ticket_label, 'model work');
    assert.ok(retired.since && retired.finished_at);

  } finally { web.close(); }
  ok('web staff model: live session wins, unreported stays unknown, defaults only without live session, updates across sessions');
}

// T-57 / T-61: exact early usage-table shape upgrades before archive indexes and allows history detachment.
{
  const { DatabaseSync } = await import('node:sqlite');
  const { DB } = await import('../src/db.ts');
  const legacyPath = join(dir, 'legacy-usage.db');
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, provider TEXT NOT NULL DEFAULT 'claude',
    kind TEXT NOT NULL DEFAULT 'default', value TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    INSERT INTO accounts (id,name,provider,created_at) VALUES (1,'legacy-account','codex','2026-01-01T00:00:00.000Z');
    CREATE TABLE usage_samples (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, window_key TEXT NOT NULL, label TEXT NOT NULL,
      used_pct REAL NOT NULL, resets_at TEXT, sampled_at TEXT NOT NULL, duration_ms INTEGER, source TEXT NOT NULL, period_started_at TEXT NOT NULL);
    CREATE TABLE usage_resets (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, window_key TEXT NOT NULL, label TEXT NOT NULL,
      previous_used_pct REAL NOT NULL, unused_pct REAL NOT NULL, previous_resets_at TEXT, resets_at TEXT,
      previous_sampled_at TEXT NOT NULL, detected_at TEXT NOT NULL, period_started_at TEXT NOT NULL, timing TEXT NOT NULL, reason TEXT NOT NULL,
      awaiting_drop INTEGER NOT NULL DEFAULT 0);
    INSERT INTO usage_samples VALUES (7,1,'weekly','Weekly',5,NULL,'2026-01-02T00:00:00.000Z',604800000,'source','2026-01-01T00:00:00.000Z');
    INSERT INTO usage_resets (id,account_id,window_key,label,previous_used_pct,unused_pct,previous_sampled_at,detected_at,period_started_at,timing,reason)
      VALUES (9,1,'weekly','Weekly',90,10,'2026-01-01T00:00:00.000Z','2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z','unknown','drop');`);
  raw.close();
  const migrated = new DB(legacyPath);
  for (const table of ['usage_samples', 'usage_resets']) {
    const row = migrated.get<any>(`SELECT * FROM ${table}`)!;
    assert.equal(row.account_name, 'legacy-account'); assert.equal(row.provider, 'codex');
    assert.equal(migrated.all<any>(`PRAGMA table_info(${table})`).find(c => c.name === 'account_id').notnull, 0);
    assert.ok(migrated.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", `${table}_archive`));
  }
  const legacyHarness = new Harness(migrated);
  assert.equal(legacyHarness.usageHistory(1).windows[0].periods, 1);
  legacyHarness.deleteAccount('legacy-account');
  assert.equal(legacyHarness.archivedUsage()[0].windows[0].resets[0].id, 9);
  assert.equal(migrated.get<any>('SELECT * FROM usage_samples WHERE id=7')!.account_id, null);
  migrated.raw.close();
  const reopened = new DB(legacyPath);
  assert.equal(reopened.get<any>('SELECT * FROM usage_resets WHERE id=9')!.unused_pct, 10);
  assert.equal(reopened.get<any>('PRAGMA integrity_check')!.integrity_check, 'ok');
  reopened.raw.close();
  ok('legacy usage migration: snapshot backfill before indexes, nullable archive detach, data preserved and restart idempotent');
}

// ── T-7: session records, model switch, handover ──
{
  const R = await import('../src/records.ts');
  const { Host } = await import('../src/host.ts');
  h.hire({ handle: 'rec', kind: 'agent', position: 'coder', manager: 'morgan' });
  const rec = h.staff('rec');
  const mkSession = (runtime: 'claude' | 'codex', nid: string | null, account: string) => h.db.insert(
    `INSERT INTO sessions (staff_id,status,sdk_session_id,runtime,account_id,model,token,home_dir,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    rec.id, 'idle', nid, runtime, h.account(account).id, runtime === 'claude' ? 'claude-opus-5-5' : 'gpt-6-sol', 'tok', join(dir, 'homes', 'rec'), new Date().toISOString(), new Date().toISOString());

  // Claude: the record is the SessionStore. Entries dedupe on uuid (or content, for the few without one); load serves them back.
  const S1 = mkSession('claude', 'c-1', 'team-b');
  const ce = (type: string, uuid: string, content: unknown) => ({ type, uuid, sessionId: 'c-1', message: { role: type, content } });
  const store = R.claudeStore(S1);
  await store.append({ sessionId: 'c-1' }, [ce('user', 'u1', 'Fix the uploader.'), { type: 'mode', mode: 'x' }]);
  await store.append({ sessionId: 'c-1' }, [ce('user', 'u1', 'Fix the uploader.'), { type: 'mode', mode: 'x' },   // a retried batch
    ce('assistant', 'a1', [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }]),
    ce('user', 'u2', [{ type: 'tool_result', tool_use_id: 't1', content: '3 passing' }]),
    ce('assistant', 'a2', [{ type: 'text', text: 'Tests pass; the uploader retries now.' }])]);
  await store.append({ sessionId: 'c-1', subpath: 'subagents/agent-x' }, [ce('user', 's1', 'sub')]);
  const loaded = (await store.load({ sessionId: 'c-1' }))!;
  assert.equal(loaded.length, 5);
  assert.equal((loaded[2] as any).message.content[0].signature, 'sig');   // thinking signatures kept as they were
  assert.deepEqual(await store.listSubkeys({ sessionId: 'c-1' }), ['subagents/agent-x']);
  assert.equal(await store.load({ sessionId: 'other' }), null);
  const hc = R.history(S1, 'c-1');
  assert.deepEqual(hc.map(t => t.kind), ['text', 'call', 'result', 'text']);
  assert.equal((hc[2] as any).name, 'Bash');
  ok('records: Claude entries mirrored losslessly, deduplicated, served back for resume; history reads them');

  // Codex: rollout lines copied as written, incrementally; items come back for inject_items, compaction respected.
  const S2 = mkSession('codex', 'x-1', 'oai-b');
  const roll = join(dir, 'rollout-x-1.jsonl');
  const line = (payload: unknown, type = 'response_item') => JSON.stringify({ type, payload }) + '\n';
  writeFileSync(roll, line({ type: 'session_meta' }, 'session_meta') + line({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] })
    + line({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }] })
    + line({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review T-9.' }] }));
  assert.equal(R.captureCodex(S2, 'x-1', roll), 4);
  writeFileSync(roll, line({ type: 'reasoning', encrypted_content: 'enc' }) + line({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"git diff"}', call_id: 'k1' })
    + line({ type: 'function_call_output', call_id: 'k1', output: 'diff --git' }) + line({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Looks right.' }] }), { flag: 'a' });
  assert.equal(R.captureCodex(S2, 'x-1', roll), 4);
  assert.equal(R.captureCodex(S2, 'x-1', roll), 0);   // nothing new
  assert.equal(R.codexItems(S2, 'x-1').length, 7);
  assert.equal(R.codexItems(S2, 'x-1', { strip: true, reasoning: false }).length, 4);   // a new thread writes its own rules and environment
  assert.deepEqual(R.history(S2, 'x-1').map(t => t.kind), ['text', 'call', 'result', 'text']);
  ok('records: Codex rollouts captured incrementally; reseed items without the old prefix or unreadable reasoning');

  // Translation: alternating dialogue, tool calls written out; a Claude session built from it is a chained transcript.
  const dlg = R.asDialogue(hc);
  assert.deepEqual(dlg.map(d => d.role), ['user', 'assistant', 'user', 'assistant']);
  assert.match(dlg[1].text, /\[called Bash/);
  const { nid, entries } = R.toClaudeEntries(R.history(S2, 'x-1'), { cwd: dir, model: 'claude-sonnet-5-5' });
  assert.equal((entries[0] as any).parentUuid, null);
  assert.equal((entries[1] as any).parentUuid, entries[0].uuid);
  assert.ok(entries.every(e => (e as any).sessionId === nid));
  assert.equal(entries[entries.length - 1].type, 'assistant');
  assert.equal((R.toCodexItems(hc)[0] as any).content[0].type, 'input_text');
  assert.match(R.renderHistory(hc, { find: 'npm' }).lines[0], /^#2 call Bash/);
  ok('records: history translates both ways (dialogue for Codex, a chained transcript for Claude)');

  // session_switch: who may ask; applied by the host at the next turn
  throws(() => as('sam')('session_switch', { session: `S-${S1}`, model: 'claude-sonnet-5-5' }), /Only a human, @rec or their manager/);
  throws(() => morgan('session_switch', { session: `S-${S1}`, model: 'gpt-6-sol' }), /not a claude model/);
  assert.match(String(morgan('session_switch', { session: `S-${S1}`, model: 'claude-sonnet-5-5' })), /next turn starts/);
  const host = new Host(h, { log: () => {}, maxConcurrent: 0 });
  const apply = (id: number) => (host as any).applySwitch(h.session(id), dir, rec) as Promise<string | undefined>;
  assert.match((await apply(S1))!, /full history came with it/);
  assert.equal(h.session(S1).model, 'claude-sonnet-5-5');
  assert.equal(h.session(S1).sdk_session_id, 'c-1');           // same session, resumed on the new model
  assert.equal(h.switchState(h.session(S1)).pending, undefined);
  assert.equal(await apply(S1), undefined);                     // nothing pending: nothing happens
  // Claude → Codex: translated; the new thread is seeded on its first turn
  manu('session_switch', { session: `S-${S1}`, account: 'oai-b', model: 'gpt-6-sol' });
  assert.match((await apply(S1))!, /carried over as text/);
  let s1 = h.session(S1);
  assert.equal(s1.runtime, 'codex'); assert.equal(s1.sdk_session_id, null);
  assert.deepEqual(h.switchState(s1).seed, { from_nid: 'c-1', mode: 'translated' });
  // Codex → Claude: a new Claude session written into the record, resumable from it
  manu('session_switch', { session: `S-${S2}`, account: 'team-b', model: 'claude-sonnet-5-5' });
  await apply(S2);
  const s2 = h.session(S2);
  assert.equal(s2.runtime, 'claude'); assert.notEqual(s2.sdk_session_id, 'x-1');
  assert.equal(((await R.claudeStore(S2).load({ sessionId: s2.sdk_session_id! })) ?? []).length, 4);
  assert.deepEqual(R.segments(S2).map(x => x.src), ['codex', 'claude']);
  assert.ok(R.readRecord(S2).some(l => l.src === 'harness' && l.e.type === 'switch' && l.e.mode === 'translated'));
  ok('session_switch: permission, same-runtime resume on a new model, Claude→Codex seed, Codex→Claude transcript in the record');

  // handover: asked for, brief given, a fresh session takes over (home kept, waiting prompt carried); the old one closes
  h.db.run(`UPDATE sessions SET status='done' WHERE id IN (?,?)`, S1, S2);
  const S3 = mkSession('claude', 'c-3', 'team-b');
  h.db.run(`UPDATE sessions SET prompt='a notice' WHERE id=?`, S3);
  assert.match(String(morgan('session_handover', { session: '@rec', account: 'oai-b', model: 'gpt-6-sol', note: 'cheaper' })), /Asked @rec to hand over/);
  assert.match(h.session(S3).prompt!, /Handover requested by @morgan[\s\S]*handover_give/);
  throws(() => as('rec', S3)('handover_give', { brief: 'too short' }), /too short/);
  const brief = 'Uploader retry is done and tested; T-9 is in review with reviewer-t9. Next: answer the review, then end. Files: src/upload.ts.';
  assert.match(String(as('rec', S3)('handover_give', { brief })), /Handed over to S-\d+/);
  const old = h.session(S3), fresh = h.activeSession(rec.id)!;
  assert.equal(old.status, 'done'); assert.equal(old.keep_home, 0); assert.equal(old.prompt, null);
  assert.notEqual(fresh.id, S3);
  assert.equal(fresh.home_dir, old.home_dir);
  assert.match(fresh.prompt!, new RegExp(`taking over from your own previous session \\(S-${S3}\\)[\\s\\S]*Uploader retry[\\s\\S]*a notice`));
  assert.deepEqual(h.switchState(fresh).pending?.model, 'gpt-6-sol');
  assert.equal(h.staff('rec').status, 'active');           // a worker whose session handed over has not left
  throws(() => as('rec', S3)('handover_give', { brief }), /already handed over/);
  // the successor's first turn starts on the target
  await apply(fresh.id);
  assert.equal(h.session(fresh.id).runtime, 'codex'); assert.equal(h.session(fresh.id).model, 'gpt-6-sol');
  ok('handover: requested, brief given, successor queued with brief and waiting work on the target; old session closed; worker stays');

  // record_read: humans, the agent itself and its managers
  assert.match(String(as('rec')('record_read', { session: `S-${S1}` })), /S-\d+: 4 entries/);
  assert.match(String(manu('record_read', { session: `S-${S2}`, find: 'diff' })), /matching "diff"/);
  throws(() => as('sam')('record_read', { session: `S-${S1}` }), /Only a human, @rec or their manager/);
  ok('record_read: pages a record across runtimes, for the agent, its managers and humans');

  // compression sweep: dormant records become one zstd frame; a woken session appends plain again; a later sweep folds it in
  const { readFileSync: rf, utimesSync, copyFileSync } = await import('node:fs');
  const lines0 = R.readRecord(S2), plain0 = rf(R.recordPath(S2), 'utf8');
  assert.deepEqual(R.dormantRecords(R.RECORD_DORMANT_MS).includes(S2), false);
  const old6h = new Date(Date.now() - R.RECORD_DORMANT_MS - 60_000);
  utimesSync(R.recordPath(S2), old6h, old6h);
  assert.ok(R.dormantRecords(R.RECORD_DORMANT_MS).includes(S2));
  const r1 = R.compressRecord(S2)!;
  assert.ok(r1.after < r1.before);
  assert.ok(!existsSync(R.recordPath(S2)) && existsSync(R.compressedPath(S2)));
  assert.equal((await import('node:zlib')).zstdDecompressSync(rf(R.compressedPath(S2))).toString(), plain0);   // byte for byte as stored
  assert.deepEqual(R.readRecord(S2), lines0);
  R.forgetRecord(S2);
  const nid2 = h.session(S2).sdk_session_id!;
  await R.claudeStore(S2).append({ sessionId: nid2 }, [{ type: 'user', uuid: 'late-1', message: { role: 'user', content: 'woke up' } }]);
  await R.claudeStore(S2).append({ sessionId: nid2 }, [{ type: 'user', uuid: 'late-1', message: { role: 'user', content: 'woke up' } }]);   // still deduplicated across the archive
  assert.equal(R.readRecord(S2).length, lines0.length + 1);
  assert.equal(R.readRecord(S2).at(-1)!.seq, lines0.at(-1)!.seq + 1);
  copyFileSync(R.recordPath(S2), join(dir, 'tail-copy'));
  R.compressRecord(S2);
  copyFileSync(join(dir, 'tail-copy'), R.recordPath(S2));   // a sweep cut off between the rename and removing the plain part
  assert.equal(R.readRecord(S2).length, lines0.length + 1);
  assert.equal(((await R.claudeStore(S2).load({ sessionId: nid2 })) ?? []).length, 5);
  ok('records: dormant ones compress to one zstd frame (as stored), wake back to plain appends, fold in again; duplicates dropped by seq');
}

// ── T-78: observed cache reuse of the last completed turn, history only ──
{
  const { cacheView, resumability } = await import('./fixtures/web-authenticated.ts');
  const row = (o: object) => ({ at: '2026-12-12T06:00:00.000Z', runtime: 'claude', model: 'm', tokens_in: 100, tokens_out: 50, cache_read: 800, cache_write: 100, ...o });
  assert.equal(cacheView(undefined), null, 'no completed turn: nothing to show');
  const claude = cacheView(row({}))!;
  assert.ok(Math.abs(claude.share! - 0.8) < 1e-9 && claude.input_total === 1000 && claude.scope === 'turn aggregate' && /helper models/.test(claude.notes[0]), 'Claude: share of all input, whole-turn scope');
  const codex = cacheView(row({ runtime: 'codex', cache_write: 0 }))!;
  assert.ok(Math.abs(codex.share! - 800 / 900) < 1e-9 && /may only mean Codex did not report/.test(codex.notes[0]), 'Codex: zero cache write carries its caveat');
  const missing = cacheView(row({ cache_write: null }))!;
  assert.ok(missing.share === null && missing.input_total === null && missing.unreported.join() === 'cache_write', 'a missing count is unreported, never taken as zero');
  const none = cacheView(row({ tokens_in: null, cache_read: null, cache_write: null }))!;
  assert.equal(none.unreported.length, 3);
  const zero = cacheView(row({ tokens_in: 0, cache_read: 0, cache_write: 0 }))!;
  assert.ok(zero.share === null && zero.unreported.length === 0, 'all-zero input: no share rather than 0%');
  const cold = cacheView(row({ cache_read: 0 }))!;
  assert.ok(cold.share === 0 && /does not mean caching is off/.test(cold.notes[1]), 'a zero read is shown with its caveat');
  assert.equal(resumability({ status: 'idle', sdk_session_id: 'x' }), 'resumable');
  assert.equal(resumability({ status: 'done', sdk_session_id: 'x' }), 'ended');
  assert.equal(resumability({ status: 'failed', sdk_session_id: 'x' }), 'ended');
  assert.equal(resumability({ status: 'queued', sdk_session_id: null }), 'not_started');
  ok('cache view: last turn share only from reported counts, turn-aggregate scope, runtime caveats; resumability kept apart from cache');

}

await (await import('./outage.ts')).outageChecks(join(dir, 'outage'));
ok('runtime outages: durable backoff, preserved input, transactional history and adapter error preservation');
// ── T-4: delegation awareness waits for managers, while work still wakes its recipient ──
{
  const { DB } = await import('../src/db.ts');
  const { Host, QUIET_TYPES, LAZY_TYPES } = await import('../src/host.ts');
  const nh = new Harness(new DB(join(dir, 'notice-policy.db')));
  seedModelCatalog(nh, 'claude', 'claude-opus-5-5');
  seedModelCatalog(nh, 'codex', 'gpt-6.1-sol');
  nh.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  nh.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  nh.hire({ handle: 'boss', kind: 'agent', position: 'manager' });
  nh.hire({ handle: 'peer', kind: 'agent', position: 'coder', manager: 'boss' });
  nh.hire({ handle: 'worker', kind: 'agent', position: 'coder', manager: 'boss' });
  const boss = nh.staff('boss').id, peer = nh.staff('peer').id, worker = nh.staff('worker').id;
  const tid = nh.createTicket({ by: boss, title: 'Delegation', assignee: 'worker', priority: 'urgent' });
  nh.subscribe(peer, 'ticket', String(tid));
  nh.subscribe(boss, 'event_type', 'session.started');
  for (const s of nh.staffList()) nh.takeNotices(s.id);
  const host = new Host(nh, { maxConcurrent: 0, debounceMs: 0, batchMs: 0, log: () => {} });
  host['usageDue'] = Infinity;
  const idle = (id: number) => { const sid = nh.queuePrompt(id, 'work'); nh.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", sid); return sid; };
  const bs = idle(boss), ps = idle(peer), ws = idle(worker);
  nh.emit({ type: 'session.started', entity: ['session', ws], actor: worker, lazyForManagers: true, summary: 'started' });
  nh.updateTicket(tid, worker, { status: 'in_progress' });
  nh.noteTicket(tid, worker, 'routine progress');
  host.tick();
  assert.equal(nh.session(bs).status, 'idle', 'ownership does not route routine notices');
  assert.equal(nh.session(ps).status, 'idle', 'subscribed progress is FYI');
  assert.equal(nh.peekNotices(boss).length, 1, 'delegation session start still rides along');
  assert.equal(nh.peekNotices(peer).length, 2, 'explicit ticket watch retains progress and start');
  const reset = () => { nh.takeNotices(boss); nh.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", bs); };
  const wakes = (act: () => void, why: string) => { reset(); act(); host.tick(); assert.equal(nh.session(bs).status, 'queued', why); };
  wakes(() => nh.updateTicket(tid, worker, { status: 'blocked' }), 'a blocker on urgent work wakes its owner');
  assert.match(nh.session(bs).prompt!, /URGENT.*blocked/);
  const ownIssue = nh.createTicket({ by: worker, kind: 'issue', title: 'Owned issue', owner: 'boss' });
  assert.equal(nh.peekNotices(boss).some(n => n.entity_id === ownIssue && n.type === 'ticket.created'), false,
    'ownership alone does not subscribe to creation');
  wakes(() => nh.createTicket({ by: worker, kind: 'issue', title: 'Urgent follow-up', priority: 'urgent', origin_ticket: tid }), 'urgent issue wakes');
  for (const type of ['session.failed', 'decision.requested', 'escalation.raised', 'session.input']) {
    wakes(() => nh.emit({ type, entity: ['session', bs], actor: worker, notify: [boss], urgent: true, lazyForManagers: true, summary: type }), `${type} urgency overrides lazy metadata`);
  }
  reset();
  nh.closeSession(ws, 'done');
  host.tick();
  assert.equal(nh.session(bs).status, 'idle', 'normal session end never wakes the manager');
  nh.emit({ type: 'message.posted', entity: ['conversation', 1], notify: [boss], summary: 'question' });
  host.tick();
  assert.equal(nh.session(bs).status, 'queued', 'conversation wakes and drains session end');
  assert.match(nh.session(bs).prompt!, /finished/);
  nh.takeNotices(boss);
  nh.updateTicket(ownIssue, boss, { result: 'self edit' });
  assert.equal(nh.takeNotices(boss).length, 0, 'actor exclusion still prevents self notices');

  // An epic lead can be a temporary worker: awareness must not suppress its nudge or retirement.
  nh.hire({ handle: 'child', kind: 'agent', position: 'coder', manager: 'peer' });
  const child = nh.staff('child').id;
  nh.updateTicket(tid, boss, { status: 'cancelled' }); // clear the earlier blocked assignment to peer
  const leadTicket = nh.createTicket({ by: boss, title: 'Lead work', assignee: 'peer' });
  nh.updateTicket(leadTicket, peer, { status: 'in_progress' });
  nh.takeNotices(peer);
  nh.db.run("UPDATE sessions SET status='idle', prompt=NULL, updated_at='2020-01-01' WHERE id=?", ps);
  nh.emit({ type: 'session.ended', entity: ['session', ws], actor: child, notify: [peer], lazyForManagers: true, summary: 'child done' });
  const awareness = [...QUIET_TYPES, ...LAZY_TYPES];
  assert.ok(nh.nudgeCandidates(1, awareness).some(s => s.id === ps), 'lazy manager notices do not suppress nudges');
  assert.ok(nh.sweepable(1, awareness).some(s => s.id === ps), 'lazy manager notices do not prevent retirement');
  nh.emit({ type: 'staff.paused', entity: ['staff', child], notify: [peer], urgent: true, summary: 'urgent work' });
  assert.ok(!nh.nudgeCandidates(1, awareness).some(s => s.id === ps), 'urgent awareness holds off nudges');
  assert.ok(!nh.sweepable(1, awareness).some(s => s.id === ps), 'urgent awareness holds off retirement');
  nh.definePosition({ slug: 'retire-fixture', title: 'Retirement fixture', kind: 'worker' });
  const admin = nh.hire({ handle: 'admin', kind: 'human' });
  const retiree = nh.hire({ handle: 'admin-child', kind: 'agent', position: 'retire-fixture', manager: 'boss' });
  const retiringSession = idle(retiree.id);
  nh.db.run('UPDATE sessions SET summary=? WHERE id=?', 'private retirement summary', retiringSession);
  reset();
  callTool({ h: nh, staffId: admin.id }, 'position_delete', { slug: 'retire-fixture', expected_occupants: ['admin-child'] });
  host.tick();
  assert.equal(nh.session(bs).status, 'queued', 'administrative retirement preserves its actionable manager notice');
  assert.match(nh.session(bs).prompt!, /administrative retirement/);
  assert.doesNotMatch(nh.session(bs).prompt!, /private retirement summary/);
  assert.equal(nh.db.get<{ actor_id: number }>("SELECT actor_id FROM events WHERE type='session.ended' AND entity_id=?", retiringSession)!.actor_id, admin.id);
  nh.db.raw.close();
  ok('delegation notices: recipient-specific lazy delivery, bulk retention, actionable/urgent wakes, and shared idle guards');
}

{
  const role = 'fixture-helper';
  const args = { slug: role, expected_occupants: ['fixture-idle', '@fixture-unstarted'] };
  morgan('position_define', { slug: role, title: 'Fixture Helper', kind: 'worker', reports_to: 'eng-manager' });
  const position = h.position(role);
  const older = h.hire({ handle: 'fixture-older', kind: 'agent', position: role, manager: 'morgan' });
  h.retire(older.id);
  const idle = h.hire({ handle: 'fixture-idle', kind: 'agent', position: role, manager: 'morgan' });
  const unstarted = h.hire({ handle: 'fixture-unstarted', kind: 'agent', position: role, manager: 'morgan' });
  const chat = h.openConversation({ by: h.staff('manu').id, members: [idle.handle, older.handle], message: 'Historical message' });
  h.takeNotices(idle.id);
  const sid = h.queuePrompt(idle.id, 'Prior assignment');
  const home = join(dir, 'fixture-idle-home');
  mkdirSync(home);
  writeFileSync(join(home, 'retained.txt'), 'retained');
  const records = await import('../src/records.ts');
  records.appendClaude(sid, 'fixture-native', [{ type: 'assistant', uuid: 'fixture-history',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Retained session history' }] } }]);
  h.db.run("UPDATE sessions SET home_dir=? WHERE id=?", home, sid);

  throws(() => as(idle.handle)('position_delete', args), /management rights/);
  throws(() => morgan('position_delete', { slug: role }), /differ from the expected list/);
  throws(() => morgan('position_delete', args), /not quiescent/);
  h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", sid);
  const ticket = h.createTicket({ by: h.staff('morgan').id, title: 'Pool removal must preserve open work', assignee: unstarted.handle });
  throws(() => morgan('position_delete', args), /before retirement/);
  morgan('ticket_update', { ticket, status: 'cancelled' });
  h.takeNotices(unstarted.id);
  h.sessionInput(h.staff('manu').id, sid, 'A pending turn');
  throws(() => morgan('position_delete', args), /pending work/);
  assert.equal(h.session(sid).status, 'idle');
  assert.deepEqual(h.occupants(position.id).map(s => s.id), [idle.id, unstarted.id]);
  h.takeNotices(idle.id);
  morgan('position_define', { slug: 'fixture-child', title: 'Fixture Child', reports_to: role });
  throws(() => morgan('position_delete', args), /reporting line/);
  morgan('position_define', { slug: 'fixture-child', reports_to: 'eng-manager' });

  const retired = JSON.parse(morgan('position_delete', args));
  assert.deepEqual(retired.retired, ['@fixture-idle', '@fixture-unstarted']);
  assert.deepEqual(retired.closed_sessions, [`S-${sid}`]);
  assert.equal(h.session(sid).status, 'done');
  assert.equal(h.session(sid).keep_home, 0, 'the home is erased by the host sweep');
  assert.ok(h.session(sid).ended_at);
  assert.equal(h.session(sid).position_id, position.id);
  assert.ok(existsSync(join(home, 'retained.txt')));
  assert.match(manu('record_read', { session: sid }), /Retained session history/);
  assert.doesNotMatch(morgan('org_chart'), /fixture-helper/);
  assert.doesNotMatch(morgan('staff_list'), /fixture-idle|fixture-unstarted/);
  const roster: { handle: string; status: string }[] = JSON.parse(morgan('staff_list', { include_retired: true }));
  assert.equal(roster.find(s => s.handle === '@fixture-idle')?.status, 'retired');
  assert.match(manu('conv_read', { conversation: chat }), /Historical message/);
  assert.equal(h.ticket(ticket).assignee_id, unstarted.id);
  assert.deepEqual(h.db.all('PRAGMA foreign_key_check'), []);
  assert.equal(JSON.parse(morgan('position_delete', args)).already_deleted, true);

  throws(() => morgan('worker_spawn', { position: role, brief: 'No new sessions' }), /No such position/);
  throws(() => morgan('seat_assign', { handle: 'morgan', position: role }), /No such position/);
  // The slug is free again, but the new pool is a different role: the old pool's history and workers stay with the old ID.
  morgan('position_define', { slug: 'Fixture Helper', title: 'Fixture Helper reborn', kind: 'worker', reports_to: 'eng-manager' });
  const reborn = h.position(role);
  assert.notEqual(reborn.id, position.id);
  assert.equal(h.position(position.id).title, 'Fixture Helper');
  assert.ok(h.position(position.id).deleted_at);
  assert.equal(h.session(sid).position_id, position.id);
  assert.deepEqual(h.occupants(reborn.id), []);
  throws(() => morgan('seat_assign', { handle: idle.handle, position: role }), /administratively retired/);
  throws(() => morgan('seat_assign', { handle: idle.handle, position: 'coder' }), /administratively retired/);
  throws(() => h.queuePrompt(idle.id, 'Direct queue should fail'), /is retired/);
  manu('conv_post', { conversation: chat, message: '@fixture-idle @fixture-older archived mentions' });
  assert.equal(h.activeSession(idle.id), undefined);
  assert.equal(h.activeSession(older.id), undefined);
  assert.deepEqual(h.occupants(reborn.id), [], 'mentions do not revive the old pool\'s workers into the new one');

  const reassignment = h.createTicket({ by: h.staff('morgan').id, title: 'Verify assignment after pool removal', assignee: 'morgan' });
  const before = h.ticket(reassignment);
  const ticketCount = h.db.get<{ n: number }>('SELECT count(*) AS n FROM tickets')!.n;
  for (const worker of [idle, older]) {
    for (const field of ['owner', 'assignee']) {
      const rejection = new RegExp(`Choose another ticket ${field}`);
      throws(() => morgan('ticket_create', { title: 'Must not be created', [field]: worker.handle }), rejection);
      throws(() => morgan('ticket_update', { ticket: reassignment, title: 'Must roll back', [field]: worker.handle }), rejection);
      assert.deepEqual(h.ticket(reassignment), before);
      assert.equal(h.db.get<{ n: number }>('SELECT count(*) AS n FROM tickets')!.n, ticketCount);
      assert.equal(h.activeSession(worker.id), undefined);
    }
  }
  ok('pool removal preserves history, frees the slug for a new pool, and rejects revival or new assignments to its retired workers');
}

{
  // T-236: Retire from the worker menu (staff_retire). Sticky administrative retirement of one worker (C-743 #6391).
  const w = h.hire({ handle: 'menu-retiree', kind: 'agent', position: 'coder', manager: 'morgan' });
  const retire = (by: string) => as(by)('staff_retire', { handle: w.handle });
  const chat = h.openConversation({ by: h.staff('manu').id, members: [w.handle], message: 'Kept as history' });
  h.takeNotices(w.id);
  as(w.handle)('subscribe', { target_type: 'event_type', target: 'kb.*' });
  const sid = h.queuePrompt(w.id, 'Earlier work');
  const home = join(dir, 'menu-retiree-home');
  mkdirSync(home);
  writeFileSync(join(home, 'kept.txt'), 'kept');
  h.db.run("UPDATE sessions SET status='running', home_dir=? WHERE id=?", home, sid);
  const unchanged = () => {
    assert.equal(h.staff(w.id).status, 'active');
    assert.equal(h.staff(w.id).admin_retired_at, null);
    assert.equal(h.session(sid).status === 'done', false);
  };

  throws(() => retire('sam'), /Only a human or @menu-retiree's manager/);
  throws(() => as(w.handle)('staff_retire', { handle: w.handle }), /cannot retire yourself/);
  throws(() => manu('staff_retire', { handle: 'manu' }), /is a human/);
  throws(() => manu('staff_retire', { handle: 'sam' }), /standing role eng-manager/);
  throws(() => retire('morgan'), /is working in S-\d+/);
  h.db.run("UPDATE sessions SET status='queued' WHERE id=?", sid);
  throws(() => retire('morgan'), /queued turn/);
  h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", sid);
  const ticket = h.createTicket({ by: h.staff('morgan').id, title: 'Retire must wait for open work', assignee: w.handle });
  throws(() => retire('morgan'), new RegExp(`assigned to open ticket T-${ticket}\\. Reassign it`));
  morgan('ticket_update', { ticket, status: 'cancelled' });
  h.emit({ type: 'ticket.updated', entity: ['ticket', ticket], summary: 'claimed', notify: [w.id] });
  h.takeNotices(w.id, sid);
  throws(() => retire('morgan'), /delivery to @menu-retiree is in progress/);
  h.db.run('UPDATE notices SET delivered_at=? WHERE staff_id=? AND claimed_session=?', new Date().toISOString(), w.id, sid);
  h.emit({ type: 'ticket.updated', entity: ['ticket', ticket], summary: 'actionable', notify: [w.id] });
  throws(() => retire('morgan'), /notices waiting to be delivered/);
  unchanged();
  h.takeNotices(w.id);
  // Awareness-only notices never wake anyone: retirement clears them instead of letting them wait forever.
  h.emit({ type: 'staff.paused', entity: ['staff', w.id], summary: 'lazy', notify: [w.id] });
  h.emit({ type: 'ticket.landed', entity: ['ticket', ticket], summary: 'quiet', notify: [w.id] });

  const result = JSON.parse(retire('morgan'));
  assert.deepEqual(result, { retired: '@menu-retiree', closed_session: `S-${sid}` });
  const after = h.staff(w.id);
  assert.equal(after.status, 'retired');
  assert.ok(after.admin_retired_at);
  assert.equal(h.session(sid).status, 'done');
  assert.equal(h.session(sid).keep_home, 0, 'the home is erased by the host sweep');
  assert.ok(existsSync(join(home, 'kept.txt')));
  assert.deepEqual(h.seatsOf(w.id), []);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM subscriptions WHERE staff_id=?', w.id)!.n, 0);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', w.id)!.n, 0);
  assert.ok(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=?', w.id)!.n >= 4, 'notices are kept as history');
  assert.match(h.db.get<{ summary: string }>("SELECT summary FROM events WHERE type='staff.retired' AND entity_id=? ORDER BY id DESC", w.id)!.summary,
    /@morgan retired @menu-retiree and closed S-\d+\. They will not be revived/);
  assert.deepEqual(JSON.parse(retire('manu')), { retired: '@menu-retiree', closed_session: null, already_retired: true });

  // Sticky: none of the T-64/T-221 contact paths bring them back, and they receive nothing new.
  manu('conv_post', { conversation: chat, message: 'Are you there?' });
  manu('conv_post', { conversation: chat, message: '@menu-retiree a direct mention' });
  morgan('conv_open', { members: [w.handle], message: '@menu-retiree a manager 1:1' });
  throws(() => morgan('ticket_create', { title: 'No reassignment', assignee: w.handle }), /Choose another ticket assignee/);
  throws(() => morgan('seat_assign', { handle: w.handle, position: 'coder' }), /administratively retired/);
  throws(() => h.queuePrompt(w.id, 'Direct queue should fail'), /is retired/);
  assert.equal(h.activeSession(w.id), undefined);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', w.id)!.n, 0);
  assert.match(manu('conv_read', { conversation: chat }), /Kept as history/);
  assert.equal(h.ticket(ticket).assignee_id, w.id);
  assert.deepEqual(h.db.all('PRAGMA foreign_key_check'), []);

  // Active reports block retirement, both explicit (manager_id) and derived from the positions above (review T-236 r1 #1).
  const snapshot = (id: number) => JSON.stringify(['staff', 'seats', 'sessions', 'subscriptions', 'notices'].map(table =>
    h.db.all(`SELECT * FROM ${table} WHERE ${table === 'staff' ? 'id' : 'staff_id'}=? ORDER BY id`, id)));
  const leadWithReport = (lead: { id: number; handle: string }, blocked: RegExp, reassign: () => void) => {
    as(lead.handle)('subscribe', { target_type: 'event_type', target: 'ticket.*' });
    const leadSession = h.queuePrompt(lead.id, 'Lead work');
    h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", leadSession);
    h.takeNotices(lead.id);
    h.emit({ type: 'staff.paused', entity: ['staff', lead.id], summary: 'lazy', notify: [lead.id] });
    const before = snapshot(lead.id);
    throws(() => morgan('staff_retire', { handle: lead.handle }), blocked);
    assert.equal(snapshot(lead.id), before, 'a refused retirement changes nothing');
    reassign();
    assert.deepEqual(JSON.parse(morgan('staff_retire', { handle: lead.handle })), { retired: '@' + lead.handle, closed_session: `S-${leadSession}` });
  };
  const explicitLead = h.hire({ handle: 'menu-lead', kind: 'agent', position: 'coder', manager: 'morgan' });
  const explicitReport = h.hire({ handle: 'menu-report', kind: 'agent', position: 'coder', manager: explicitLead.handle });
  leadWithReport(explicitLead, /@menu-report reports to @menu-lead\. Give them another manager before/,
    () => h.db.run('UPDATE staff SET manager_id=? WHERE id=?', h.staff('morgan').id, explicitReport.id));
  morgan('position_define', { slug: 'menu-lead-pool', title: 'Lead pool', kind: 'worker', reports_to: 'eng-manager' });
  morgan('position_define', { slug: 'menu-sub-pool', title: 'Sub pool', kind: 'worker', reports_to: 'menu-lead-pool' });
  const poolLead = h.hire({ handle: 'menu-pool-lead', kind: 'agent', position: 'menu-lead-pool', manager: 'morgan' });
  const poolReport = h.hire({ handle: 'menu-pool-report', kind: 'agent', position: 'menu-sub-pool' });
  assert.deepEqual(h.managersOf(h.staff(poolReport.id)).map(s => s.handle), ['menu-pool-lead'], 'report derived through positions');
  leadWithReport(poolLead, /@menu-pool-report reports to @menu-pool-lead\. Give them another manager or reporting line/,
    () => morgan('position_define', { slug: 'menu-sub-pool', reports_to: 'eng-manager' }));

  // A worker with no session and nothing pending retires without any session change.
  const quiet = h.hire({ handle: 'menu-quiet', kind: 'agent', position: 'coder', manager: 'morgan' });
  assert.deepEqual(JSON.parse(manu('staff_retire', { handle: quiet.handle })), { retired: '@menu-quiet', closed_session: null });
  ok('staff_retire: sticky single-worker retirement, blocked while working, queued, delivering or holding open work');
}

{
  // Requests a retiring worker asked are withdrawn with the retirement, never before it; one waiting on their answer still blocks.
  const asker = h.hire({ handle: 'menu-asker', kind: 'agent', position: 'coder', manager: 'morgan' });
  const other = h.hire({ handle: 'menu-other', kind: 'agent', position: 'coder', manager: 'morgan' });
  const A = as(asker.handle);
  const decision = JSON.parse(A('ask_decision', { to: 'manu', working_on: 'Choosing the retry policy for the uploader hardening work in transfers.',
    why_yours: 'It changes what we committed to the vendor.', context: 'Retries are capped at 3; the vendor asks for 5.', question: 'Which cap do we ship?', options: ['Keep 3', 'Raise to 5'] }));
  const help = JSON.parse(A('ask_assistance', { to: 'sam', working_on: 'Flashing firmware onto the test board for the uploader project.',
    summary: 'Plug the test board into the build machine', instructions: 'Plug it into USB port 3.' }));
  const incoming = JSON.parse(as(other.handle)('ask_decision', { to: asker.handle, working_on: 'Splitting the uploader retry work between two workers.',
    why_yours: 'You own the retry design.', context: 'Both halves touch the same queue.', question: 'Which half do you take?', options: ['Queue', 'Policy'] }));
  const id = (ref: string) => Number(ref.slice(2));
  const asked = [decision, help].map(r => ({ id: id(r.request), conv: id(r.side_chat) }));
  const status = (rid: number) => h.request(rid).status;
  const convStatus = (cid: number) => h.conversation(cid).status;
  const untouched = () => {
    for (const r of asked) { assert.equal(status(r.id), 'open'); assert.equal(convStatus(r.conv), 'open'); }
    assert.equal(h.staff(asker.id).admin_retired_at, null);
  };
  h.takeNotices(asker.id);

  // A refused retirement (open ticket, then a request waiting on their answer) withdraws nothing: the transaction rolls back.
  const ticket = h.createTicket({ by: h.staff('morgan').id, title: 'Asker still holds work', assignee: asker.handle });
  throws(() => morgan('staff_retire', { handle: asker.handle }), new RegExp(`assigned to open ticket T-${ticket}`));
  untouched();
  morgan('ticket_update', { ticket, status: 'cancelled' });
  h.takeNotices(asker.id);
  throws(() => morgan('staff_retire', { handle: asker.handle }), new RegExp(`open request ${incoming.request} waiting on their answer`));
  untouched();
  as(other.handle)('decision_withdraw', { request: incoming.request });
  h.takeNotices(asker.id);
  const requestNoticesFor = (handle: string, rid: number, delivered: boolean) => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM notices n JOIN events e ON e.id=n.event_id
    WHERE n.staff_id=? AND e.entity_type='request' AND e.entity_id=? AND e.type LIKE '%.requested' AND (n.delivered_at IS NOT NULL)=?`, h.staff(handle).id, rid, Number(delivered))!.n;
  assert.ok(requestNoticesFor('sam', asked[1].id, false) > 0, 'the decider has an undelivered request notice');

  const result = JSON.parse(morgan('staff_retire', { handle: asker.handle }));
  assert.deepEqual(result, { retired: '@menu-asker', closed_session: null, withdrawn: [decision.request, help.request] });
  for (const r of asked) {
    assert.equal(status(r.id), 'withdrawn');
    assert.equal(convStatus(r.conv), 'concluded');
    assert.equal(h.conversation(r.conv).summary, 'Withdrawn automatically when @menu-asker retired.');
  }
  assert.equal(status(id(incoming.request)), 'withdrawn', 'the request they were asked keeps its own withdrawal');
  assert.equal(requestNoticesFor('sam', asked[1].id, false), 0, 'stale request notices are cleared for the decider');
  assert.ok(notices('manu').some(b => b.includes(`${decision.request} ("Which cap do we ship?") no longer needs an answer. Withdrawn automatically when @menu-asker retired.`)));
  assert.ok(notices('sam').some(b => b.includes(`${help.request} ("Plug the test board into the build machine") no longer needs an answer.`)));
  const retired = h.db.get<{ summary: string; payload: string }>("SELECT summary, payload FROM events WHERE type='staff.retired' AND entity_id=? ORDER BY id DESC", asker.id)!;
  assert.match(retired.summary, new RegExp(`@morgan retired @menu-asker, withdrawing ${decision.request}, ${help.request}\\.`));
  assert.deepEqual(JSON.parse(retired.payload).withdrawn, [decision.request, help.request]);
  throws(() => manu('decision_answer', { request: decision.request, choice: 'a', expected_card: 'x' }), /already withdrawn/);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', asker.id)!.n, 0);
  ok('staff_retire: withdraws the open requests the worker asked, atomically with the retirement');
}

assert.ok(TOOLS.length > 40);
const { checkClock } = await import('./clock.ts');
checkClock();
ok('clock thresholds, durable daily dedup, activity, waiting, pause and recipient routing');
h.db.raw.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\nall ${step} checks passed (${TOOLS.length} tools)`);
