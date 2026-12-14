import { seedModelCatalog } from './fixtures/model-catalog.ts';
// T-245: company and project review criteria, through identity-bound tool dispatch, no model calls.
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
} finally {
  h.db.raw.close(); rmSync(dir, { recursive: true, force: true });
}
