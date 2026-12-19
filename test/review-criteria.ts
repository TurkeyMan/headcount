import { seedModelCatalog } from './fixtures/model-catalog.ts';
// Layered review criteria through identity-bound tool dispatch, without model calls.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'harness-review-criteria-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
h.hire({ handle: 'coder', kind: 'agent', position: 'coder', manager: 'boss' });
const boss = h.staff('boss').id, coder = h.staff('coder').id;
const call = (by: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId: by, home: dir }, name, args);
let n = 0;
const ok = (name: string) => console.log(`ok criteria ${++n} - ${name}`);
let commit = 0;
const make = (title: string, project?: string) => {
  call(boss, 'ticket_create', { title, assignee: 'coder', ...(project ? { project } : {}) });
  const id = h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', title)!.id;
  call(coder, 'review_request', { ticket: `T-${id}`, packet: { commit: String(++commit % 10).repeat(40) } });
  return id;
};
const prompt = (ticket: number) => h.db.get<{ summary: string }>('SELECT summary FROM events WHERE id=?', h.getReview(ticket).request_event_id)!.summary;
const submit = (ticket: number, value: Record<string, unknown>) => {
  const r = h.getReview(ticket);
  return call(h.staff(r.reviewer.slice(1)).id, 'review_submit', { ticket: `T-${ticket}`, round: r.round, source_id: r.source_id,
    verdict: 'pass', summary: 'Verified', findings: [], report: 'Evidence', ...value });
};
const rounds = () => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM review_rounds WHERE result_json IS NOT NULL')!.n;
try {
  call(boss, 'project_define', { slug: 'core', name: 'Core' });
  const minimal = { id: 'minimal-patch', text: 'The patch is minimal for the result, with no bloat.' };
  const series = { id: 'clean-series', text: 'The commit series is minimal and consolidated.' };

  // Settings: manager only, validated, ordered, project before a company record exists.
  assert.throws(() => call(coder, 'startup_guidance_set', { review_criteria: { company: [minimal] } }), /manager/i);
  assert.throws(() => call(boss, 'startup_guidance_set', { review_criteria: { company: [minimal] } }), /company startup guidance record/);
  assert.throws(() => call(boss, 'startup_guidance_set', { review_criteria: { projects: [{ slug: 'core', criteria: [minimal, minimal] }] } }), /unique/);
  assert.throws(() => call(boss, 'startup_guidance_set', { review_criteria: { projects: [{ slug: 'core', criteria: [{ id: 'Bad Id', text: 'x' }] }] } }), /Criterion id/);
  call(boss, 'startup_guidance_set', { review_criteria: { projects: [{ slug: 'core', criteria: [{ id: 'tests', text: 'Tests cover the change.' }] }] } });
  assert.deepEqual(h.reviewCriteria().projects.find(p => p.slug === 'core')!.criteria, [{ id: 'tests', text: 'Tests cover the change.' }]);
  ok('criteria are manager-only, validated (unique slug ids) and stored as an ordered list');

  // Without startup guidance the fallback prompt still carries the project checklist.
  const early = make('early', 'core');
  assert.match(prompt(early), /Additional review criteria[\s\S]*1\. \[ \] `core:tests` \(project core\): Tests cover the change\./);
  ok('fallback round prompt renders the project checklist');

  call(boss, 'startup_guidance_set', { company: { name: 'Acme', text: '' }, review_criteria: { company: [minimal, series] } });
  const t = make('criteria', 'core');
  const ask = prompt(t);
  assert.match(ask, /## Additional review criteria/);
  assert.match(ask, /1\. \[ \] `minimal-patch` \(company\): The patch is minimal[\s\S]*2\. \[ \] `clean-series` \(company\)[\s\S]*3\. \[ \] `core:tests` \(project core\)/);
  assert.deepEqual(h.getReview(t).criteria.map(c => c.id), ['minimal-patch', 'clean-series', 'core:tests']);
  ok('template round prompt numbers company criteria first, then the project, and review_get lists the snapshot');

  // Later edits do not change an existing round.
  call(boss, 'startup_guidance_set', { review_criteria: { company: [{ id: 'other', text: 'Changed later.' }] } });
  assert.deepEqual(h.getReview(t).criteria.map(c => c.id), ['minimal-patch', 'clean-series', 'core:tests']);
  ok('the round keeps its snapshot after the criteria are edited');

  const all = [{ id: 'minimal-patch', met: true }, { id: 'clean-series', met: true }, { id: 'core:tests', met: true }];
  const before = rounds();
  assert.throws(() => submit(t, {}), /unanswered: minimal-patch, clean-series, core:tests/);
  assert.throws(() => submit(t, { criteria: all.slice(0, 2) }), /unanswered: core:tests/);
  assert.throws(() => submit(t, { criteria: [...all, { id: 'other', met: true }] }), /not in this round: other/);
  assert.throws(() => submit(t, { criteria: [...all, all[0]] }), /answered twice: minimal-patch/);
  assert.throws(() => submit(t, { criteria: [{ ...all[0], met: false, note: 'Drop the unrelated refactor' }, ...all.slice(1)] }), /PASS requires every review criterion met/);
  assert.throws(() => submit(t, { verdict: 'changes_requested', criteria: [{ ...all[0], met: false }, ...all.slice(1)] }), /note/);
  assert.equal(rounds(), before);
  ok('review_submit refuses unanswered, unknown, duplicate, unmet-on-PASS and unexplained unmet criteria without recording');

  // An unmet criterion alone is enough for changes_requested (equivalent to a P2 finding).
  const changes = submit(t, { verdict: 'changes_requested', summary: 'Patch too large',
    criteria: [{ ...all[0], met: false, note: 'Drop the unrelated refactor' }, ...all.slice(1)] }) as string;
  assert.match(changes, /Review criteria \(2\/3 met\)/);
  assert.match(changes, /- \[ \] minimal-patch — Drop the unrelated refactor/);
  assert.match(changes, /- \[x\] core:tests/);
  const check = h.db.get<{ outcome: string; state: string }>('SELECT outcome,state FROM items WHERE id=?', h.getReview(t).check)!;
  assert.equal(check.state, 'open'); assert.match(check.outcome, /^CHANGES \[criteria 2\/3 met\]: Patch too large/);
  assert.match(h.renderTicket(t), /Review criteria \(2\/3 met\)/);
  ok('an unmet criterion alone requests changes; report, ticket view and review check show the criteria results');

  // Next round snapshots the edited list; PASS with all met.
  call(coder, 'ticket_update', { ticket: `T-${t}`, status: 'in_progress' });
  call(coder, 'review_request', { ticket: `T-${t}`, packet: { commit: 'a'.repeat(40) } });
  assert.deepEqual(h.getReview(t).criteria.map(c => c.id), ['other', 'core:tests']);
  const pass = submit(t, { criteria: [{ id: 'other', met: true }, { id: 'core:tests', met: true, note: 'New test covers it' }] }) as string;
  assert.match(pass, /PASS[\s\S]*Review criteria \(2\/2 met\)/);
  assert.match(h.db.get<{ outcome: string }>('SELECT outcome FROM items WHERE id=?', h.getReview(t).check)!.outcome, /^PASS \[criteria 2\/2 met\]/);
  ok('a new round snapshots the current list, and PASS records with every criterion met');

  // Review r1: a valid long project slug yields a long qualified id that must still be answerable.
  // New slugs are capped at 60 by slugify; existing or imported rows may be longer, so stretch one directly.
  const longSlug = 'p'.repeat(150);
  call(boss, 'project_define', { slug: 'long', name: 'Long' });
  h.db.run('UPDATE projects SET slug=? WHERE slug=?', longSlug, 'long');
  call(boss, 'startup_guidance_set', { review_criteria: { projects: [{ slug: longSlug, criteria: [{ id: 'x'.repeat(40), text: 'Long id' }] }] } });
  const long = make('long', longSlug), longId = `${longSlug}:${'x'.repeat(40)}`;
  assert.deepEqual(h.getReview(long).criteria.map(c => c.id), ['other', longId]);
  assert.match(submit(long, { verdict: 'changes_requested', summary: 'Long unmet',
    criteria: [{ id: 'other', met: true }, { id: longId, met: false, note: 'Needs work' }] }) as string, /CHANGES REQUESTED[\s\S]*1\/2 met/);
  call(coder, 'ticket_update', { ticket: `T-${long}`, status: 'in_progress' });
  call(coder, 'review_request', { ticket: `T-${long}`, packet: { commit: 'b'.repeat(40) } });
  assert.match(submit(long, { criteria: [{ id: 'other', met: true }, { id: longId, met: true }] }) as string, /PASS[\s\S]*2\/2 met/);
  ok('a long valid project slug gives qualified ids that both changes_requested and PASS can answer');

  // A ticket outside any project only gets company criteria; clearing them gives a plain round.
  const plain = make('plain');
  assert.deepEqual(h.getReview(plain).criteria.map(c => c.id), ['other']);
  call(boss, 'startup_guidance_set', { review_criteria: { company: [] } });
  const none = make('none');
  assert.deepEqual(h.getReview(none).criteria, []);
  assert.doesNotMatch(prompt(none), /Additional review criteria/);
  assert.match(submit(none, {}) as string, /PASS/);
  ok('no project means company criteria only; with none configured the round and verdict are unchanged');

  // T-315: the author sees the same criteria in ticket_get before review, derived live and never stored as items.
  const section = (ticket: number) => (call(coder, 'ticket_get', { ticket: `T-${ticket}` }) as string).match(/^Review criteria \(\d+; .*(?:\n  .*)*/m)?.[0];
  call(boss, 'project_define', { slug: 'side', name: 'Side' });
  call(boss, 'startup_guidance_set', { review_criteria: { company: [minimal], projects: [{ slug: 'side', criteria: [{ id: 'docs', text: 'Docs updated.' }] }] } });
  call(boss, 'ticket_create', { title: 'author view', assignee: 'coder', project: 'core' });
  const a = h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', 'author view')!.id;
  call(coder, 'ticket_update', { ticket: `T-${a}`, status: 'in_progress' });
  const items = h.db.get<{ n: number }>("SELECT COUNT(*) n FROM items WHERE owner_type='ticket' AND owner_id=?", a)!.n;
  assert.equal(section(a), 'Review criteria (2; every review round checks each by id. Self-check them and note evidence or gaps in the result before review_request)\n'
    + '  - minimal-patch (company): The patch is minimal for the result, with no bloat.\n  - core:tests (project core): Tests cover the change.');
  ok('an in-progress ticket shows company then project criteria, with ids and text, before any review');

  call(coder, 'ticket_update', { ticket: `T-${a}`, project: 'side' });
  assert.match(section(a)!, /minimal-patch[\s\S]*side:docs \(project side\): Docs updated\./);
  assert.doesNotMatch(section(a)!, /core:tests/);
  call(coder, 'review_request', { ticket: `T-${a}`, packet: { commit: 'c'.repeat(40) } });
  assert.deepEqual(h.getReview(a).criteria.map(c => `  - ${c.id} (${c.scope}): ${c.text}`), section(a)!.split('\n').slice(1));
  ok('a project change shows on the next read, and the round snapshots exactly the ids and text the author saw');

  call(boss, 'startup_guidance_set', { review_criteria: { company: [series] } });
  assert.match(section(a)!, /clean-series[\s\S]*side:docs[\s\S]*Changed since round 1, which keeps its own snapshot/);
  assert.deepEqual(h.getReview(a).criteria.map(c => c.id), ['minimal-patch', 'side:docs']);
  assert.equal(h.db.get<{ n: number }>("SELECT COUNT(*) n FROM items WHERE owner_type='ticket' AND owner_id=?", a)!.n, items + 1);   // only the review check
  ok('a policy edit shows at once and is flagged against the last round, whose snapshot is unchanged; no criteria items are stored');

  // A new assignee's first prompt carries the current criteria, so they shape the approach before any work.
  const { Host } = await import('../src/host.ts');
  h.defineAccount({ name: 'claude', provider: 'claude', kind: 'default' });
  const prompts: string[] = [];
  const host = new Host(h, { log: () => {}, accountProbes: false, backends: { query: ((args: any) => (async function* () {
    const next = await args.prompt.next(); prompts.push(JSON.stringify(next.value.message.content));
    yield { ...next.value, isReplay: true };
    yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [next.value.uuid] };
  })()) as any } });
  call(boss, 'ticket_create', { title: 'fresh assignment', assignee: 'coder', project: 'side' });
  const fresh = h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', 'fresh assignment')!.id;
  const sid = h.queuePrompt(coder, `You have been assigned ticket T-${fresh}.`, { ticket_id: fresh });
  h.db.run('UPDATE sessions SET runtime=?,account_id=?,model=? WHERE id=?', 'claude', h.account('claude').id, 'claude-opus-5-5', sid);
  await host.runTurn(sid);
  const first = JSON.parse(prompts.at(-1)!) as string;
  assert.match(first, /\[Review criteria for this ticket\. Every review round checks each by id, so let them shape your approach[^\]]*\]\n  - clean-series \(company\): The commit series is minimal and consolidated\.\n  - side:docs \(project side\): Docs updated\./);
  call(coder, 'review_request', { ticket: `T-${fresh}`, packet: { commit: 'd'.repeat(40) } });
  const startupCriteria = first.match(/\[Review criteria for this ticket[^\]]*\]\n((?:  - [^\n]+\n?)+)/)![1].trimEnd().split('\n');
  assert.deepEqual(h.getReview(fresh).criteria.map(c => `  - ${c.id} (${c.scope}): ${c.text}`), startupCriteria);
  assert.doesNotMatch(first, /"fresh assignment" filed by[^\n]*\nReview criteria/, 'the current ticket criteria appear only in the startup section');
  ok('a new assignee gets the current criteria in its first prompt, matching the snapshot when settings are unchanged');

  // Assignment to an agent whose session has already run: the assignment notice carries the criteria into its next turn.
  h.hire({ handle: 'lead', kind: 'agent', position: 'coder', manager: 'boss' });
  const lead = h.staff('lead').id;
  h.subscribe(lead, 'event_type', 'ticket.*');
  call(boss, 'ticket_create', { title: 'later assignment', project: 'side', owner: 'lead' });
  const later = h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', 'later assignment')!.id;
  h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", sid);
  h.db.run("UPDATE sessions SET status='done' WHERE id<>?", sid);   // reviewer sessions queued by earlier cases would otherwise take the turns
  call(boss, 'ticket_update', { ticket: `T-${later}`, assignee: 'coder' });
  assert.doesNotMatch(h.db.get<{ body: string }>('SELECT body FROM notices WHERE staff_id=? ORDER BY id DESC LIMIT 1', lead)!.body, /Review criteria/);
  const criteriaLines = '\\nReview criteria \\(2; [^\\n]*\\n  - clean-series \\(company\\)[^\\n]*\\n  - side:docs \\(project side\\): Docs updated\\.';
  const wake = async (title: string, who = coder) => {
    const find = () => prompts.map(p => JSON.parse(p) as string).find(p => p.includes(title.startsWith('assigned') ? title : `"${title}"`));
    // The host lets a fresh burst of notices settle before waking; age them so one tick delivers.
    h.db.run("UPDATE notices SET created_at='2000-01-01T00:00:00.000Z' WHERE staff_id=? AND delivered_at IS NULL", who);
    host.tick();
    for (let i = 0; i < 100 && !find(); i++) await new Promise(r => setTimeout(r, 20));
    return find() ?? '';
  };
  assert.match(await wake('later assignment'), new RegExp(`T-${later} "later assignment" — @boss: assigned to @coder${criteriaLines}`));
  ok('assignment to an already-started session delivers the criteria in its next turn; other watchers get the plain notice');

  h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", sid);
  call(boss, 'ticket_create', { title: 'created assigned', project: 'side', owner: 'lead', assignee: 'coder' });
  const created = h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', 'created assigned')!.id;
  assert.doesNotMatch(h.db.get<{ body: string }>('SELECT body FROM notices WHERE staff_id=? ORDER BY id DESC LIMIT 1', lead)!.body, /Review criteria/);
  assert.match(await wake('created assigned'), new RegExp(`Ticket T-${created} "created assigned" filed by @boss, assigned to @coder${criteriaLines}`));
  ok('a ticket created with an already-started assignee delivers the criteria the same way');

  // Agents with no session yet: their next session is not bound to the ticket, so the notice carries the criteria.
  h.definePosition({ slug: 'standing', title: 'Standing' });
  h.hire({ handle: 'standing-agent', kind: 'agent', position: 'standing', manager: 'boss' });
  call(boss, 'ticket_create', { title: 'first standing', project: 'side', assignee: 'standing-agent' });
  const firstStanding = h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', 'first standing')!.id;
  assert.equal(h.activeSession(h.staff('standing-agent').id), undefined);
  assert.match(await wake('first standing', h.staff('standing-agent').id),
    new RegExp(`Ticket T-${firstStanding} "first standing" filed by @boss, assigned to @standing-agent${criteriaLines}`));
  // A worker-pool agent is not woken by ticket traffic; its pending notice, criteria included, goes out with whatever starts it next.
  h.hire({ handle: 'newcomer', kind: 'agent', position: 'coder', manager: 'boss' });
  call(boss, 'ticket_update', { ticket: `T-${firstStanding}`, assignee: 'newcomer' });
  call(boss, 'conv_open', { members: ['newcomer'], message: 'Please pick this up.' });
  assert.match(await wake('assigned to @newcomer', h.staff('newcomer').id), new RegExp(`T-${firstStanding} "first standing" — @boss: assigned to @newcomer${criteriaLines}`));
  ok('agents assigned before they have any session get the criteria on their first host turn, ticket-bound or not');

  // A fresh spawn gets them once, in its first prompt, not again in the assignment notice.
  const spawned = JSON.parse(call(boss, 'worker_spawn', { position: 'coder', ticket: `T-${later}` }) as string).worker.slice(1);
  assert.doesNotMatch(h.db.get<{ body: string }>("SELECT body FROM notices WHERE staff_id=? ORDER BY id DESC LIMIT 1", h.staff(spawned).id)?.body ?? '', /Review criteria/);
  ok('a spawned worker is not sent the criteria twice');
  await host.stop(0);

  submit(a, { criteria: [{ id: 'minimal-patch', met: true }, { id: 'side:docs', met: true }] });
  call(boss, 'ticket_update', { ticket: `T-${a}`, status: 'done' });
  assert.equal(section(a), undefined);
  call(boss, 'startup_guidance_set', { review_criteria: { company: [], projects: [{ slug: 'core', criteria: [] }] } });
  assert.equal(section(make('bare', 'core')), undefined);
  ok('closed tickets and tickets with no applicable criteria show no section');

  h.definePosition({ slug: 'core', title: 'Core role', kind: 'worker' });
  const tests = { id: 'tests', text: 'Check the project tests.' };
  const roleTests = { id: 'tests', text: 'Exercise the role’s entry points.' };
  assert.throws(() => call(coder, 'startup_guidance_set', {
    review_criteria: { roles: [{ slug: 'coder', criteria: [roleTests] }] },
  }), /manager/i);
  call(boss, 'startup_guidance_set', { review_criteria: {
    company: [minimal], projects: [{ slug: 'core', criteria: [tests] }],
    roles: [{ slug: 'coder', criteria: [series] }, { slug: 'core', criteria: [roleTests] }],
  } });
  const solo = make('single assignee seat');
  assert.deepEqual(h.getReview(solo).criteria.map(c => c.id), ['minimal-patch', 'role:coder:clean-series']);
  assert.deepEqual(h.getReview(early).criteria.map(c => c.id), ['core:tests'], 'previous rounds keep their criteria');

  h.hire({ handle: 'multi', kind: 'agent', position: 'coder', manager: 'boss' });
  const multi = h.staff('multi').id;
  h.seat(multi, 'core');
  const layered = h.createTicket({ title: 'Role criteria', by: boss, assignee: 'multi', project: 'core' });
  const preview = () => h.renderReviewCriteria(h.ticket(layered)).join('\n');
  assert.doesNotMatch(preview(), /role:/, 'multiple seats alone are ambiguous');
  const unrelated = h.queuePrompt(multi, 'Other work', { position: 'core', ticket_id: solo });
  assert.doesNotMatch(preview(), /role:/, 'a role from a different ticket does not apply');
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", unrelated);
  const firstRole = h.queuePrompt(multi, 'Start the ticket', { position: 'coder', ticket_id: layered });
  assert.match(preview(), /role:coder:clean-series/);
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", firstRole);
  const lastRole = h.queuePrompt(multi, 'Continue the ticket', { position: 'core', ticket_id: layered });
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", lastRole);
  assert.match(preview(), /core:tests \(project core\)[\s\S]*role:core:tests \(role core\)/);
  call(boss, 'review_request', { ticket: `T-${layered}`, packet: { commit: 'e'.repeat(40) } });
  const layeredIds = ['minimal-patch', 'core:tests', 'role:core:tests'];
  assert.deepEqual(h.getReview(layered).criteria.map(c => c.id), layeredIds);
  assert.match(prompt(layered), /3\. \[ \] `role:core:tests` \(role core\)/);
  ok('a sole seat or the newest recorded ticket role supplies criteria, with distinct project and role ids');

  call(boss, 'position_clone', { source: 'core', slug: 'core-copy', title: 'Core copy' });
  call(boss, 'startup_guidance_set', { review_criteria: { roles: [{ slug: 'core', criteria: [] }] } });
  assert.deepEqual(h.reviewCriteria().roles.find(r => r.slug === 'core-copy')?.criteria, [roleTests]);
  assert.doesNotMatch(preview(), /role:/, 'clearing the selected role does not fall back to another seat');
  assert.deepEqual(h.getReview(layered).criteria.map(c => c.id), layeredIds);
  const answers = layeredIds.map(id => ({ id, met: true }));
  assert.throws(() => submit(layered, { criteria: answers.slice(0, 2) }), /unanswered: role:core:tests/);
  assert.match(submit(layered, { criteria: answers }) as string, /PASS[\s\S]*3\/3 met/);

  call(boss, 'ticket_update', { ticket: `T-${layered}`, status: 'in_progress', assignee: 'coder' });
  assert.match(preview(), /role:coder:clean-series/, 'a former assignee’s session does not select the new assignee’s role');
  call(boss, 'review_request', { ticket: `T-${layered}`, packet: { commit: 'f'.repeat(40) } });
  assert.deepEqual(h.getReview(layered).criteria.map(c => c.id), ['minimal-patch', 'core:tests', 'role:coder:clean-series']);
  ok('role cloning preserves criteria and later edits or reassignment only affect new rounds');
} finally {
  h.db.raw.close(); rmSync(dir, { recursive: true, force: true });
}
