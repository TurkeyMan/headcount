import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_HOME_IMPORT, HOME_PENDING, prepareSessionHome } from '../src/home-bootstrap.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = fs.mkdtempSync(join(tmpdir(), 'harness-home-bootstrap-'));
process.env.HARNESS_HOME = root;
process.env.HARNESS_CODEX_BIN = fileURLToPath(new URL('./fixtures/home-bootstrap-codex.mjs', import.meta.url));
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { startupDocuments } = await import('../src/startup-documents.ts');
let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);

function fixture(runtime: 'claude' | 'codex' = 'claude') {
  const base = fs.mkdtempSync(join(root, 'company-')), database = join(base, 'harness.db');
  const h = new Harness(new DB(database));
  const model = runtime === 'claude' ? 'claude-opus-5-5' : 'gpt-5.4';
  h.defineAccount({ name: runtime, default_model: model });
  seedModelCatalog(h, runtime, model);
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager', role_prompt: 'Implement the assigned ticket. Preserve other people’s changes.' });
  h.hire({ handle: 'owner', kind: 'human', position: 'manager' });
  h.hire({ handle: 'worker', kind: 'agent', position: 'coder' });
  h.setStaff('worker', { account: runtime });
  const home = join(base, 'homes', 'S-1-worker'), role = h.position('coder');
  const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {}, sharedWorkdirs: [] });
  const sid = h.queuePrompt(h.staff('worker').id, 'original queued work', { conversations: [146] });
  return { h, base, home, role, host, sid };
}

{
  const f = fixture(), docs = { homeText: '# Protected fixture\n' };
  assert.equal(prepareSessionHome(f.home, docs).snapshot, docs.homeText);
  assert.equal(fs.readFileSync(join(f.home, 'CLAUDE.md'), 'utf8'), CLAUDE_HOME_IMPORT);
  assert.equal(prepareSessionHome(f.home, docs).created, false);
  assert.equal(prepareSessionHome(f.home, { homeText: 'New bytes' }).snapshot, undefined);
  assert.equal(fs.readFileSync(join(f.home, 'AGENTS.md'), 'utf8'), docs.homeText);
  fs.writeFileSync(join(f.home, 'CLAUDE.md'), '@some-other-file\n');
  assert.equal(prepareSessionHome(f.home, docs).snapshot, undefined);
  fs.writeFileSync(join(f.home, HOME_PENDING), 'Incomplete');
  assert.throws(() => prepareSessionHome(f.home, docs), /Incomplete home bootstrap/);
  const blank = join(f.base, 'existing-blank');
  fs.mkdirSync(blank);
  assert.equal(prepareSessionHome(blank, docs).snapshot, undefined);
  assert.deepEqual(fs.readdirSync(blank), []);
  f.h.db.raw.close();
  ok('fresh homes publish exclusively; automatic reuse preserves existing files and refuses a partial scaffold');
}

for (const runtime of ['claude', 'codex'] as const) {
  const f = fixture(runtime), worker = f.h.staff('worker');
  f.h.setStartupGuidance(f.h.staff('owner').id, { company: { name: 'Launch fixture', text: 'Company launch marker' } });
  f.h.ctxSet(worker, 'me', 'next', 'Literal note');
  let calls = 0;
  const proof = join(f.base, 'codex-launch.json');
  if (runtime === 'codex') process.env.HOME_BOOTSTRAP_TEST_PROOF = proof;
  else f.host['claudeQuery'] = (({ prompt, options }: any) => (async function* () {
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.resume, calls ? 'fixture-claude' : undefined);
    const sent = await prompt.next();
    const content = sent.value.message.content;
    assert.match(content, /Company launch marker/);
    assert.match(content, calls ? /next turn$/ : /Literal note$/);
    calls++;
    yield { type: 'system', subtype: 'init', session_id: 'fixture-claude', model: 'fixture' };
    yield { type: 'result', subtype: 'success', is_error: false, user_message_uuids: [sent.value.uuid] };
  })()) as typeof f.host['claudeQuery'];
  await f.host.runTurn(f.sid);
  const home = f.h.session(f.sid).home_dir!;
  assert.match(fs.readFileSync(join(home, 'AGENTS.md'), 'utf8'), /Company launch marker/);
  if (runtime === 'codex') {
    const launch = JSON.parse(fs.readFileSync(proof, 'utf8'));
    assert.equal(launch.cwd, home);
    assert.match(launch.agents, /Company launch marker/);
    assert.match(launch.input, /Literal note/);
    assert.doesNotMatch(launch.input, /Company launch marker/);
  }
  f.h.queuePrompt(worker.id, 'next turn');
  await f.host.runTurn(f.sid);
  assert.equal(f.h.session(f.sid).first_prompt_state, 2);
  if (runtime === 'codex') {
    assert.equal(JSON.parse(fs.readFileSync(proof, 'utf8')).input, 'next turn');
    delete process.env.HOME_BOOTSTRAP_TEST_PROOF;
  } else assert.equal(calls, 2);
  f.h.db.raw.close();
  ok(`${runtime} transport sees current home guidance and literal first notes, then resumes without reapplying the first message`);
}

{
  const f = fixture();
  const worker = f.h.staff('worker'), owner = f.h.staff('owner');
  const call = (staffId: number, name: string, args: Record<string, unknown>) =>
    JSON.parse(callTool({ h: f.h, staffId }, name, args));
  assert.throws(() => call(worker.id, 'startup_guidance_set', { company: { name: 'Other', text: '' } }), /management rights/);
  const project = f.h.defineProject({ by: owner.id, slug: 'example', name: 'Project fixture' });
  const ticket = f.h.createTicket({ by: owner.id, title: 'Follow the ticket', assignee: worker.handle, project: project.slug });
  f.h.db.run('UPDATE sessions SET ticket_id=? WHERE id=?', ticket, f.sid);
  f.h.kbWrite({ by: owner.id, slug: 'kb:parent', title: 'Parent', body: 'Parent guidance\n\n@include(kb:child)' });
  f.h.kbWrite({ by: owner.id, slug: 'kb:child', title: 'Child', body: 'Child guidance\n\n@include(kb:parent)' });
  f.h.kbWrite({ by: owner.id, slug: 'kb:child', body: 'Child guidance v2\n\n@include(kb:parent)' });
  const other = fixture();
  other.h.kbWrite({ by: other.h.staff('owner').id, slug: 'kb:missing', title: 'Foreign article', body: 'Foreign company bytes' });
  other.h.db.raw.close();
  call(owner.id, 'startup_guidance_set', {
    company: { name: 'Fixture company', text: '## Company standards\n\n@include(kb:parent)' },
    projects: [{ slug: project.slug, text: '## Project standards\n\n@include(kb:missing)' }],
    roles: [{ slug: 'coder', text: 'Test role guidance. {{value agent.handle}}\n\n```md\n@include(kb:child)\n```' }],
  });
  f.h.ctxSet(worker, 'me', 'focus', 'Personal fixture {{include headcount:workflow}}');
  f.h.ctxSet(owner, 'coder', 'memory', 'Shared role fixture');
  const assemble = () => startupDocuments(f.h, f.h.session(f.sid), worker, f.h.position('coder'))!;
  const initial = assemble();
  assert.match(initial.homeText, /## Working a ticket/);
  assert.match(initial.homeText, /Project fixture/);
  assert.match(initial.homeText, /Child guidance v2/);
  assert.match(initial.homeText, /kb:child v2/);
  assert.match(initial.homeText, /@kb:missing/);
  assert.doesNotMatch(initial.homeText, /Foreign company bytes/);
  assert.match(initial.homeText, /```md\n@include\(kb:child\)\n```/);
  assert.match(initial.homeText, /\{\{value agent.handle\}\}/);
  const checker = f.h.hire({ handle: 'checker', kind: 'agent', position: 'coder' });
  const check = f.h.addItem({ on: `T-${ticket}`, by: owner.id, kind: 'check', text: 'Review this test', reason: 'Exercise review assignment guidance' });
  f.h.db.run('UPDATE items SET reviewer_id=? WHERE id=?', checker.id, check);
  const reviewHome = startupDocuments(f.h, f.h.session(f.sid), checker, f.h.position('coder'))!.homeText;
  assert.match(reviewHome, /## Complete a review/);
  assert.doesNotMatch(reviewHome, /## Working a ticket/);
  assert.ok(initial.diagnostics.has('Include limit or cycle: kb:parent'));
  assert.doesNotMatch(initial.homeText, /Personal fixture|Shared role fixture/);
  const projectRoot = join(f.base, 'homes'), home = join(projectRoot, `S-${f.sid}-worker`);
  fs.mkdirSync(home, { recursive: true });
  f.h.db.run('UPDATE sessions SET home_dir=? WHERE id=?', home, f.sid);
  assert.throws(() => call(worker.id, 'startup_homes_backfill', {}), /management rights/);
  assert.deepEqual(call(owner.id, 'startup_homes_backfill', {}).results, [{ session: `S-${f.sid}`, outcome: 'ready' }]);
  assert.deepEqual(fs.readdirSync(home), []);
  assert.deepEqual(call(owner.id, 'startup_homes_backfill', { apply: true }).results,
    [{ session: `S-${f.sid}`, outcome: 'created' }]);
  const before = fs.readFileSync(join(home, 'AGENTS.md'), 'utf8');
  f.h.kbWrite({ by: owner.id, slug: 'kb:child', body: 'Child guidance v3' });
  assert.match(assemble().homeText, /Child guidance v3/);
  assert.deepEqual(call(owner.id, 'startup_homes_backfill', { apply: true }).results,
    [{ session: `S-${f.sid}`, outcome: 'instruction file already exists' }]);
  assert.equal(fs.readFileSync(join(home, 'AGENTS.md'), 'utf8'), before);
  const configuredHost = new Host(f.h, { maxConcurrent: 0, log: () => {} });
  configuredHost['runClaude'] = async ({ prompt, workspaceInstructions }) => {
    assert.equal(workspaceInstructions, undefined, 'an older home rendering is preserved');
    assert.match(prompt, /^original queued work/);
    assert.match(prompt, /Personal fixture \{\{include headcount:workflow\}\}/);
    assert.match(prompt, /Shared role fixture/);
    const session = f.h.session(f.sid);
    assert.deepEqual(JSON.parse(session.active_prompt!), { text: prompt, convs: [146] });
    assert.equal(f.h.canViewBroadcastRecord(owner.id, session), false);
    return { error: 'startup interrupted' };
  };
  await configuredHost.runTurn(f.sid);
  const retry = f.h.session(f.sid).prompt;
  assert.ok(retry?.includes('Personal fixture'));
  f.h.ctxSet(worker, 'me', 'focus', 'Newer note');
  configuredHost['runClaude'] = async ({ prompt }) => {
    assert.equal(prompt, retry);
    assert.doesNotMatch(prompt, /Newer note/);
    return {};
  };
  await configuredHost.runTurn(f.sid);
  assert.equal(f.h.session(f.sid).first_prompt_state, 2);
  f.h.db.raw.close();
  ok('repository guidance is scoped, dynamically composed and backfilled without overwrite; private seat notes survive an exact retry');
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`all ${count} home bootstrap checks passed (model-free launch fixtures; no live provider attestation)`);
