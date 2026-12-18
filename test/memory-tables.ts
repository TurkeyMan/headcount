// Side-context memories in three scopes (personal, role, project): CRUD with summaries and the raised body cap, write and
// read permissions, context_get, the index-only whoami and startup prompt, legacy short notes, and the company web route.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { CTX_MAX, Harness } from '../src/harness.ts';
import { callTool } from '../src/tools.ts';
import { startupDocuments } from '../src/startup-documents.ts';
import { INDEX_SCOPE_MAX, INDEX_TOTAL_MAX } from '../src/memory-index.ts';
import { startWeb } from './fixtures/web-authenticated.ts';
import { registerCompany } from '../src/company-registration.ts';
import { openWebCompanies } from '../src/web-companies.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-memory-tables-'));
let step = 0;
const ok = (what: string) => console.log(`ok ${++step} - ${what}`);
let h!: Harness;
try {
  h = new Harness(new DB(new CompanyContext(join(root, 'headcount'), 'headcount')));
  h.defineAccount({ name: 'claude', default_model: 'claude-opus-5-5' });
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
  h.hire({ handle: 'operator', name: 'Operator', kind: 'human', position: 'operator' });
  const op = h.staff('operator');
  h.defineProject({ by: op.id, slug: 'ifrit', name: 'IfritView', lead: 'operator' });
  h.defineProject({ by: op.id, slug: 'other', name: 'Other', lead: 'operator' });
  h.definePosition({ slug: 'builder', title: 'Builder', reports_to: 'operator', project: 'ifrit' });
  h.definePosition({ slug: 'outsider', title: 'Outsider', reports_to: 'operator' });
  h.hire({ handle: 'ada', kind: 'agent', position: 'builder' });
  h.hire({ handle: 'bob', kind: 'agent', position: 'outsider' });
  const ada = h.staff('ada'), bob = h.staff('bob');
  const as = (who: { id: number }, sessionId?: number) => (tool: string, args: Record<string, unknown> = {}): unknown => {
    const out = callTool({ h, staffId: who.id, sessionId }, tool, args);
    try { return JSON.parse(out); } catch { return out; }
  };

  // ── three scopes, summary, cap ──
  const long = '# Build notes\n\n' + 'x'.repeat(30_000);
  as(ada)('context_set', { key: 'focus', value: 'finish the importer' });                                    // legacy caller: no summary
  as(ada)('context_set', { scope: 'builder', key: 'ci', value: '## CI\n\nRun the full suite.\n', summary: 'How CI runs for builders' });
  as(ada)('context_set', { scope: 'P:ifrit', key: 'build', value: long, summary: 'Build and packaging notes' });
  const rows = (type: 'staff' | 'position' | 'project', id: number) => h.ctxList(type, id).map(r => [r.key, r.summary, r.value.length]);
  assert.deepEqual(rows('staff', ada.id), [['focus', '', 19]]);
  assert.deepEqual(rows('position', h.position('builder').id), [['ci', 'How CI runs for builders', 27]]);
  assert.deepEqual(rows('project', h.project('ifrit').id), [['build', 'Build and packaging notes', long.length]]);
  assert.throws(() => as(ada)('context_set', { scope: 'P:ifrit', key: 'huge', value: 'y'.repeat(CTX_MAX + 1) }), /capped at 32768 characters/);
  assert.throws(() => as(ada)('context_set', { key: 'k', value: 'v', summary: 's'.repeat(161) }), /one line for the index/);
  assert.throws(() => as(ada)('context_set', { key: 'k', value: '  ' }), /needs a body/);
  // An omitted summary keeps the stored one; "" clears it.
  as(ada)('context_set', { scope: 'builder', key: 'ci', value: '## CI\n\nRun the full suite twice.\n' });
  assert.equal(h.ctxList('position', h.position('builder').id)[0].summary, 'How CI runs for builders');
  as(ada)('context_set', { scope: 'builder', key: 'ci', value: '## CI\n\nRun the full suite twice.\n', summary: '' });
  assert.equal(h.ctxList('position', h.position('builder').id)[0].summary, '');
  as(ada)('context_set', { scope: 'builder', key: 'ci', value: '## CI\n\nRun the full suite twice.\n', summary: 'How CI runs for builders' });
  ok('personal, role and project memories store key, summary and bodies up to the cap; omitted summaries are kept');

  // ── permissions ──
  assert.throws(() => as(bob)('context_set', { scope: 'P:ifrit', key: 'x', value: 'y' }), /do not work on P:ifrit/);
  assert.throws(() => as(bob)('context_set', { scope: 'builder', key: 'x', value: 'y' }), /not seated in builder/);
  assert.throws(() => as(bob)('context_delete', { scope: 'P:ifrit', key: 'build' }), /do not work on P:ifrit/);
  assert.throws(() => as(bob)('context_get', { scope: '@ada', key: 'focus' }), /private to them and their managers/);
  assert.throws(() => as(bob)('context_set', { scope: '@ada', key: 'x', value: 'y' }), /private to them and their managers/);
  // Role and project memories are readable company-wide; personal memories by their owner and humans.
  assert.ok((as(bob)('context_get', { scope: 'P:ifrit', key: 'build' }) as { value: string }).value === long, 'project body read in full');
  assert.match((as(bob)('context_get', { scope: 'builder', key: 'ci' }) as { value: string }).value, /twice/);
  assert.equal((as(op)('context_get', { scope: '@ada', key: 'focus' }) as { value: string }).value, 'finish the importer');
  // An assigned open ticket in the project grants write access; the project lead and managers always have it.
  const ticket = h.createTicket({ by: op.id, title: 'Importer', project: 'ifrit', assignee: 'bob' });
  as(bob)('context_set', { scope: 'P:ifrit', key: 'importer', value: 'Importer quirks', summary: 'Importer quirks' });
  as(op)('context_set', { scope: 'P:other', key: 'lead-note', value: 'From the lead' });
  as(op)('context_set', { scope: '@ada', key: 'from-manager', value: 'Check the importer first' });
  assert.throws(() => as(ada)('context_get', { scope: 'P:ifrit', key: 'missing' }), /No memory "missing" in P:ifrit\. Keys: build, importer/);
  ok('writes need a seat, project work or management; role and project reads are company-wide; personal reads are private');

  // ── context_get without a key: the scope's full index ──
  const index = as(bob)('context_get', { scope: 'P:ifrit' }) as { scope: string; entries: { key: string; summary: string; chars: number; more: boolean }[] };
  assert.equal(index.scope, 'P:ifrit');
  assert.deepEqual(index.entries.map(e => [e.key, e.summary, e.more]), [['build', 'Build and packaging notes', true], ['importer', 'Importer quirks', false]]);
  ok('context_get lists a scope index or returns one body');

  // ── whoami and startup show the index only ──
  const sid = h.queuePrompt(ada.id, 'work', { ticket_id: ticket });
  const who = as(ada, sid)('whoami') as Record<string, unknown>;
  assert.deepEqual(who.my_context, ['focus: finish the importer', 'from-manager: Check the importer first']);
  assert.deepEqual(who.position_context, { builder: ['ci — How CI runs for builders (33 chars)'] });
  assert.deepEqual(who.project_context, { 'P:ifrit': ['build — Build and packaging notes (' + long.length + ' chars)', 'importer: Importer quirks'] });
  assert.match(String(who.memory_fetch), /context_get\(scope, key\)/);
  assert.ok(!JSON.stringify(who).includes('x'.repeat(100)), 'bodies stay out of whoami');
  assert.ok(!('P:other' in (who.project_context as object)), 'projects outside the seat and ticket are not listed');
  // The ticket's project is listed for a session on it even when the role has none.
  const bobSession = h.queuePrompt(bob.id, 'work', { ticket_id: ticket });
  assert.deepEqual(Object.keys((as(bob, bobSession)('whoami') as { project_context: object }).project_context), ['P:ifrit']);
  assert.deepEqual(Object.keys((as(bob)('whoami') as { project_context: object }).project_context), []);
  // A second seat in another project's role: a session in one role indexes only that role's and its ticket's projects.
  h.definePosition({ slug: 'other-role', title: 'Other role', reports_to: 'operator', project: 'other' });
  h.seat(ada.id, 'other-role');
  const roleSession = h.queuePrompt(h.hire({ handle: 'cy', kind: 'agent', position: 'builder' }).id, 'work', { position: 'builder' });
  h.seat(h.staff('cy').id, 'other-role');
  assert.deepEqual(Object.keys((as(h.staff('cy'), roleSession)('whoami') as { project_context: object }).project_context), ['P:ifrit']);
  assert.deepEqual(Object.keys((as(ada)('whoami') as { project_context: object }).project_context), ['P:ifrit', 'P:other'], 'no session: every seat');
  h.unseat(ada.id, 'other-role');
  callTool({ h, staffId: op.id }, 'startup_guidance_set', { company: { name: 'Fixture', text: 'Company text.' } });
  const docs = startupDocuments(h, h.session(sid), ada, h.position('builder'), { message: 'Entry.', startingPoints: '' })!;
  const prompt = docs.taskPrompt!;
  assert.match(prompt, /### Personal side-context\n\n- focus: finish the importer\n- from-manager: Check the importer first/);
  assert.match(prompt, /### Shared role side-context\n\n\*\*Builder\*\* \(`builder`\)\n\n- ci — How CI runs for builders \(33 chars\)/);
  assert.match(prompt, /### Project memories\n\n\*\*IfritView\*\* \(`P:ifrit`\)\n\n- build — Build and packaging notes/);
  assert.match(prompt, /read one with context_get\(scope, key\)/);
  assert.ok(!prompt.includes('x'.repeat(100)) && !docs.homeText.includes('x'.repeat(100)), 'bodies stay out of startup');
  assert.ok(!/\n{3,}/.test(prompt), 'no blank-line runs');
  ok('whoami and the startup prompt carry the aggregated index, not bodies');

  // ── a session's ticket adds its project only while the ticket is open and still assigned to that person ──
  const bobProjects = () => ({
    whoami: Object.keys((as(bob, bobSession)('whoami') as { project_context: object }).project_context),
    startup: /### Project memories/.test(startupDocuments(h, h.session(bobSession), bob, h.position('outsider'), { message: 'Entry.', startingPoints: '' })!.taskPrompt!),
  });
  const original = h.ticket(ticket);
  assert.deepEqual(bobProjects(), { whoami: ['P:ifrit'], startup: true }, 'active assignment');
  h.updateTicket(ticket, op.id, { assignee: 'ada' });
  assert.deepEqual(bobProjects(), { whoami: [], startup: false }, 'reassigned');
  h.updateTicket(ticket, op.id, { assignee: 'bob' });
  assert.deepEqual(bobProjects(), { whoami: ['P:ifrit'], startup: true }, 'assigned back');
  for (const status of ['done', 'cancelled']) {
    h.db.run('UPDATE tickets SET status=? WHERE id=?', status, ticket);
    assert.deepEqual(bobProjects(), { whoami: [], startup: false }, status);
  }
  h.db.run('UPDATE tickets SET status=? WHERE id=?', original.status, ticket);
  ok('a closed or reassigned ticket no longer adds its project to the index');

  // ── legacy short notes keep their old one-line form; long legacy notes index by their first line ──
  h.db.run(`INSERT INTO context (owner_type,owner_id,key,value,updated_by,updated_at) VALUES ('staff',?,'legacy','Line one of an old note\nline two',?,?)`, ada.id, ada.id, new Date().toISOString());
  const legacy = h.ctxIndex('staff', ada.id).find(e => e.key === 'legacy')!;
  assert.deepEqual([legacy.summary, legacy.more], ['Line one of an old note', true]);
  const onlyShort = startupDocuments(h, h.session(sid), ada, h.position('builder'), { message: 'Entry.', startingPoints: '' })!.taskPrompt!;
  assert.match(onlyShort, /- legacy — Line one of an old note \(32 chars\)/);
  ok('legacy notes without a summary index by their first line and stay readable');

  // ── a large scope is cut deterministically, with a pointer to the full index ──
  for (let i = 0; i < INDEX_SCOPE_MAX + 5; i++) as(bob)('context_set', { key: `n${String(i).padStart(2, '0')}`, value: `note ${i}` });
  const many = (as(bob)('whoami') as { my_context: string[] }).my_context;
  assert.equal(many.length, INDEX_SCOPE_MAX + 1);
  assert.equal(many.at(-1), `… 5 more; context_get with scope "me" and no key lists them all`);
  ok('index size per scope is bounded');

  // ── many populated seats: whoami and startup stay within one overall budget, in a fixed order ──
  const busy = h.hire({ handle: 'busy', kind: 'agent', position: 'builder' });
  const emptySeat = (r: number) => { h.definePosition({ slug: `empty-${r}`, title: `Empty ${r}`, reports_to: 'operator' }); h.seat(busy.id, `empty-${r}`); };
  for (let r = 0; r < 30; r++) emptySeat(r);   // empty seats before the populated ones
  for (let r = 0; r < 6; r++) {
    h.definePosition({ slug: `seat-${r}`, title: `Seat ${r}`, reports_to: 'operator' });
    h.seat(busy.id, `seat-${r}`);
    for (let i = 0; i < 30; i++) h.ctxSet(op, `seat-${r}`, `k${String(i).padStart(2, '0')}`, `Role ${r} note ${i}`, `Summary ${r}.${i} ` + 's'.repeat(120));
  }
  for (let i = 0; i < 30; i++) h.ctxSet(busy, 'me', `p${String(i).padStart(2, '0')}`, `Personal ${i}`);
  // Empty seats after the budget has run out add nothing either.
  for (let r = 30; r < 60; r++) emptySeat(r);
  const idle = h.hire({ handle: 'idle', kind: 'agent', position: 'empty-0' });
  for (let r = 1; r < 60; r++) h.seat(idle.id, `empty-${r}`);
  const idleWho = as(idle)('whoami') as { my_context: string[]; position_context: object; project_context: object; memory_omitted?: string };
  assert.deepEqual([idleWho.my_context, idleWho.position_context, idleWho.project_context, idleWho.memory_omitted], [[], {}, {}, undefined], 'many empty roles add nothing');
  const busySession = h.queuePrompt(busy.id, 'work', { position: 'builder' });
  const busyWho = () => as(busy, busySession)('whoami') as { my_context: string[]; position_context: Record<string, string[]>; project_context: Record<string, string[]>; memory_omitted?: string };
  const w = busyWho();
  const entries = [w.my_context, ...Object.values(w.position_context), ...Object.values(w.project_context)].flat().filter(l => !l.startsWith('…'));
  assert.equal(entries.length, INDEX_TOTAL_MAX, 'entries across all scopes are capped');
  assert.equal(w.my_context.length, 30);
  assert.deepEqual(Object.keys(w.position_context), ['builder', 'seat-0', 'seat-1'], 'seat order; later scopes are left out');
  assert.deepEqual(w.project_context, {}, 'projects come last and are left out once the budget is spent');
  assert.equal(w.position_context['seat-1'].at(-1), '… 11 more; context_get with scope "seat-1" and no key lists them all');
  assert.equal(w.memory_omitted, '… 122 more memories in 5 more scopes ("seat-2", "seat-3", "seat-4", "seat-5", "P:ifrit"); context_get with a scope and no key lists its memories');
  assert.deepEqual(busyWho(), w, 'deterministic');
  assert.ok(JSON.stringify(w).length < 24_000, `whoami stays bounded with 60 empty seats (${JSON.stringify(w).length} chars)`);
  const busyPrompt = startupDocuments(h, h.session(busySession), busy, h.position('builder'), { message: 'Entry.', startingPoints: '' })!.taskPrompt!;
  assert.equal((busyPrompt.match(/^- (?!…)/gm) ?? []).length, INDEX_TOTAL_MAX, 'startup lists the same budget');
  assert.ok(busyPrompt.includes(w.memory_omitted!), 'startup names the omitted scopes');
  assert.ok(Buffer.byteLength(busyPrompt) < 24_000, `startup stays bounded (${Buffer.byteLength(busyPrompt)} bytes)`);
  ok('overall index budget across many populated seats');

  // ── delete, role notices, project events ──
  as(ada)('context_delete', { scope: 'P:ifrit', key: 'importer' });
  assert.deepEqual(h.ctxList('project', h.project('ifrit').id).map(r => r.key), ['build']);
  const events = h.db.all<{ summary: string }>(`SELECT summary FROM events WHERE type='project.context_changed' ORDER BY id`).map(e => e.summary);
  assert.deepEqual(events, ['@ada added project memory "build" in P:ifrit.', '@bob added project memory "importer" in P:ifrit.',
    '@operator added project memory "lead-note" in P:other.', '@ada removed project memory "importer" in P:ifrit.']);
  ok('deletes and project memory events');

  // ── company web route: index and body, with the same permissions ──
  registerCompany(h.db, { name: 'Headcount', owner: 'operator' });
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, companies: openWebCompanies(h, 'operator', undefined), onListening }); });
  try {
    const get = async (query: string) => { const r = await fetch(`${web.url}/api/company/headcount/memory?${query}`); return { status: r.status, body: await r.json() }; };
    const projectIndex = await get('scope=' + encodeURIComponent('P:ifrit'));
    assert.equal(projectIndex.status, 200);
    assert.deepEqual(projectIndex.body.entries.map((e: { key: string }) => e.key), ['build']);
    assert.ok((await get('scope=' + encodeURIComponent('P:ifrit') + '&key=build')).body.value === long, 'web body read in full');
    assert.equal((await get('scope=' + encodeURIComponent('@ada') + '&key=focus')).body.value, 'finish the importer');
    assert.match((await get('scope=builder&key=nope')).body.error, /No memory "nope" in builder/);
    const staff = await (await fetch(`${web.url}/api/company/headcount/staff/ada`)).json();
    assert.deepEqual(staff.context.projects.map((p: { slug: string }) => p.slug), ['ifrit']);
    assert.ok(!JSON.stringify(staff.context).includes('x'.repeat(100)), 'the member page receives the index only');
    const positions = await (await fetch(`${web.url}/api/company/headcount/positions`)).json();
    assert.deepEqual(positions.find((p: { slug: string }) => p.slug === 'builder').context.map((e: { key: string; summary: string }) => [e.key, e.summary]), [['ci', 'How CI runs for builders']]);
    ok('GET /api/memory serves indexes and bodies; member and role reads carry indexes only');
  } finally { await web.close(); }
  console.log(`all ${step} memory table checks passed`);
} finally {
  try { h?.db.raw.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
