import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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
const { Host, buildSystemPrompt } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { renderEntry, startupDocuments } = await import('../src/startup-documents.ts');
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
    assert.match(options.systemPrompt.append, /Company launch marker/, 'standing guidance is in the system prompt (D-106)');
    assert.match(options.systemPrompt.append, /When opening human collaboration.*supply a stable `collaboration_id`/, 'Claude receives the explicit alert opt-in route');
    assert.doesNotMatch(content, /Company launch marker/, 'and not pasted into the user message');
    assert.match(content, calls ? /next turn$/ : /Literal note$/);
    calls++;
    yield { type: 'system', subtype: 'init', session_id: 'fixture-claude', model: 'fixture' };
    yield { type: 'result', subtype: 'success', is_error: false, user_message_uuids: [sent.value.uuid] };
  })()) as typeof f.host['claudeQuery'];
  await f.host.runTurn(f.sid);
  const home = f.h.session(f.sid).home_dir!;
  assert.match(fs.readFileSync(join(home, 'AGENTS.md'), 'utf8'), /Company launch marker/);
  assert.match(fs.readFileSync(join(home, 'AGENTS.md'), 'utf8'), /Ordinary chats omit it/, 'shared home guidance preserves ordinary chat');
  if (runtime === 'codex') {
    const launch = JSON.parse(fs.readFileSync(proof, 'utf8'));
    assert.equal(launch.cwd, home);
    assert.match(launch.agents, /Company launch marker/);
    assert.match(launch.input, /Literal note/);
    assert.doesNotMatch(launch.input, /Company launch marker/);
    assert.match(launch.developer, /Company launch marker/, 'standing guidance is in developerInstructions (D-106)');
    assert.match(launch.developer, /When opening human collaboration.*supply a stable `collaboration_id`/, 'Codex receives the explicit alert opt-in route');
    assert.ok(launch.argv.includes('project_doc_max_bytes=0'), 'native AGENTS.md loading is off so the guidance is not doubled');
  }
  f.h.queuePrompt(worker.id, 'next turn');
  await f.host.runTurn(f.sid);
  assert.equal(f.h.session(f.sid).first_prompt_state, 2);
  if (runtime === 'codex') {
    const resumed = JSON.parse(fs.readFileSync(proof, 'utf8'));
    assert.equal(resumed.input, 'next turn');
    assert.match(resumed.developer, /Company launch marker/, 'a resumed thread gets the guidance again');
    delete process.env.HOME_BOOTSTRAP_TEST_PROOF;
  } else assert.equal(calls, 2);
  f.h.db.raw.close();
  ok(`${runtime} transport sees current home guidance and literal first notes, then resumes without reapplying the first message`);
}

{
  // Review T-210 r1/r2: an oversized role prompt must stop the worker (never run it with the role guidance dropped), be visible
  // to its manager once, not be retried every scheduler tick, and start normally once the guidance is corrected.
  const f = fixture();
  const owner = f.h.staff('owner');
  f.h.setStartupGuidance(owner.id, { company: { name: 'Oversize fixture', text: '' } });
  f.h.db.run('UPDATE positions SET role_prompt=? WHERE slug=?', 'Role rule. '.repeat(2000), 'coder');   // ~22 KiB, as an existing record could be
  const logs: string[] = [];
  const host = new Host(f.h, { maxConcurrent: 1, debounceMs: 0, log: line => logs.push(line), sharedWorkdirs: [] });
  let launches = 0;
  host['claudeQuery'] = (({ prompt, options }: any) => (async function* () {
    launches++;
    assert.match(options.systemPrompt.append, /Implement the assigned ticket/, 'the corrected role guidance is delivered');
    const sent = await prompt.next();
    assert.match(sent.value.message.content, /original queued work/, 'the queued input survived the block');
    yield { type: 'system', subtype: 'init', session_id: 'fixture-claude', model: 'fixture' };
    yield { type: 'result', subtype: 'success', is_error: false, user_message_uuids: [sent.value.uuid] };
  })()) as typeof host['claudeQuery'];
  let claims = 0;
  const claim = host['claimTurn'].bind(host);
  host['claimTurn'] = ((...args: Parameters<typeof claim>) => { claims++; return claim(...args); }) as typeof claim;
  host['usageDue'] = Infinity;   // no account usage probes (they spawn runtime processes) in this model-free test
  const tick = async () => { host.tick(); await Promise.all([...host['tasks']]); };
  const blockedEvents = () => f.h.db.get<{ n: number }>("SELECT count(*) n FROM events WHERE type='session.guidance_blocked'")!.n;
  for (let i = 0; i < 4; i++) await tick();
  let session = f.h.session(f.sid);
  assert.equal(launches, 0, 'no provider session starts without the role guidance');
  assert.equal(session.status, 'queued', 'the session is held, not failed or lost');
  assert.match(session.prompt ?? '', /original queued work/, 'its queued input is kept');
  assert.match(session.error ?? '', /Cannot start: Startup guidance for role coder is over 16 KiB/, 'the reason is on the session');
  assert.equal(claims, 1, 'one start attempt; later ticks skip the held session');
  assert.equal(blockedEvents(), 1, 'reported once, not on every tick');
  assert.equal(logs.filter(l => /cannot start/.test(l)).length, 1, 'logged once');
  assert.equal(f.h.db.get<{ n: number }>("SELECT count(*) n FROM notices x JOIN events e ON e.id=x.event_id WHERE e.type='session.guidance_blocked' AND x.staff_id=?", owner.id)!.n, 1, 'the manager is told');
  assert.throws(() => buildSystemPrompt(f.h, session), /role coder is over 16 KiB/);
  f.h.db.run('UPDATE positions SET role_prompt=? WHERE slug=?', 'Implement the assigned ticket.', 'coder');
  await tick();
  session = f.h.session(f.sid);
  assert.equal(launches, 1, 'starts once the guidance is corrected');
  assert.notEqual(session.status, 'queued');
  assert.equal(session.error, null, 'the block clears on a successful turn');
  await host.stop(0);
  f.h.db.raw.close();
  ok('oversized role guidance holds the session visibly without retry churn, then starts once corrected');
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
  assert.match(initial.homeText, /run focused checks in your clone/);
  const assignment = renderEntry('assignment', { 'task.ticket': `T-${ticket}`, 'task.additionalbrief': '' });
  const assignmentPrompt = startupDocuments(f.h, f.h.session(f.sid), worker, f.h.position('coder'), {
    message: assignment, startingPoints: '',
  })!.taskPrompt;
  assert.match(assignmentPrompt!, /run focused checks in your clone/);
  assert.doesNotMatch(assignmentPrompt!, /read the diff and inspect the CI results/);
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
  assert.match(reviewHome, /read the diff and inspect the CI results/);
  const reviewValues = {
    'task.ticket': `T-${ticket}`, 'task.round': '1', 'task.requester': 'owner', 'task.sourceid': 'fixture-source',
    'task.packet': 'Fixture packet', 'task.criteria': '', 'task.earlierreview': '', 'task.title': 'Review fixture',
    'task.conversation': 'C-1', 'task.reviewnote': '', 'task.reviewer': 'checker',
    'task.revisioncue': '', 'task.check': String(check),
  };
  for (const entry of ['review', 'review-legacy'] as const) {
    const reviewPrompt = startupDocuments(f.h, f.h.session(f.sid), checker, f.h.position('coder'), {
      message: renderEntry(entry, reviewValues), startingPoints: '',
    })!.taskPrompt;
    assert.match(reviewPrompt!, /Return missing or insufficient testing as a review finding/);
    assert.doesNotMatch(reviewPrompt!, /run focused checks in your clone/);
  }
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
  configuredHost['runClaude'] = async ({ s, prompt }) => {
    assert.match(buildSystemPrompt(f.h, s), /Child guidance v3/, 'the system prompt carries the current rendering even when the home keeps an older copy');
    assert.doesNotMatch(prompt, /Verified session-home/, 'guidance is not pasted into the first message');
    assert.match(prompt, /^original queued work/);
    assert.match(prompt, /Personal fixture \{\{include headcount:workflow\}\}/);
    assert.match(prompt, /Shared role fixture/);
    const session = f.h.session(f.sid);
    assert.deepEqual(JSON.parse(session.active_prompt!), { text: prompt, convs: [146] });
    assert.equal(f.h.mayReadRecord(owner.id, session), true, 'personal notes never hide a record from its human owner');
    return { error: 'aborted by host' };
  };
  await configuredHost.runTurn(f.sid);
  assert.equal(f.h.session(f.sid).status, 'queued');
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

{
  const f = fixture(), owner = f.h.staff('owner');
  f.h.definePosition({ slug: 'standing', title: 'Standing' });
  const worker = f.h.hire({ handle: 'standing-worker', kind: 'agent', position: 'standing' });
  const ticket = f.h.createTicket({ by: owner.id, title: 'Recover prepared work' });
  f.h.setStartupGuidance(owner.id, { company: { name: 'Fixture', text: '' } });
  f.h.ctxSet(worker, 'me', 'latest', 'Original personal note');
  f.h.ctxSet(owner, 'standing', 'latest', 'Original shared note');
  f.h.whoKnows = () => ({ already_written: ['kb:original-discovery'], past_work: [], people: [] });
  const first = f.h.queuePrompt(worker.id, 'Original prompt', { conversations: [221], ticket_id: ticket });
  let prepared = '';
  f.host['runClaude'] = async ({ prompt }) => {
    prepared = prompt;
    assert.equal(f.h.session(first).sdk_session_id, null);
    assert.match(prepared, /kb:original-discovery[\s\S]*Original personal note[\s\S]*Original shared note/);
    f.h.queuePrompt(worker.id, 'Message queued meanwhile', { conversations: [222] });
    return { error: 'Provider failed before creating its session' };
  };
  await f.host.runTurn(first);
  const successor = f.h.activeSession(worker.id)!;
  const replay = prepared + '\n\nMessage queued meanwhile';
  assert.equal(f.h.session(first).status, 'failed');
  assert.notEqual(successor.id, first);
  assert.equal(successor.prompt, replay);
  assert.equal(successor.first_prompt_state, 1);
  assert.deepEqual(JSON.parse(successor.prompt_convs).sort(), [221, 222]);
  f.h.ctxSet(worker, 'me', 'latest', 'Changed personal note');
  f.h.ctxSet(owner, 'standing', 'latest', 'Changed shared note');
  f.h.whoKnows = () => { throw new Error('A prepared successor must not rediscover'); };
  f.host['runClaude'] = async ({ prompt }) => {
    assert.equal(prompt, replay);
    assert.equal(f.h.session(successor.id).sdk_session_id, null);
    return {};
  };
  await f.host.runTurn(successor.id);
  assert.equal(f.h.session(successor.id).first_prompt_state, 2);
  f.h.db.raw.close();
  ok('a standing-seat successor preserves prepared bytes, conversation attribution, and privacy after a pre-native failure');
}

{
  const f = fixture(), owner = f.h.staff('owner');
  f.h.setStartupGuidance(owner.id, { company: { name: 'Fixture', text: 'Company guidance' } });
  fs.mkdirSync(f.home, { recursive: true });
  f.h.db.run('UPDATE sessions SET home_dir=? WHERE id=?', f.home, f.sid);
  const other = new Harness(new DB(join(f.base, 'harness.db')));
  other.db.raw.exec('PRAGMA busy_timeout=0');
  const launcher = new Host(other, { maxConcurrent: 0, log: () => {} });
  const backfill = (apply: boolean) => JSON.parse(callTool({ h: f.h, staffId: owner.id }, 'startup_homes_backfill', { apply }));
  const write = fs.writeFileSync;
  let raced: Promise<unknown> | undefined;
  let launches = 0;
  launcher['runClaude'] = async () => {
    launches++;
    assert.equal(other.session(f.sid).status, 'running');
    assert.equal(backfill(true).results[0].outcome, 'running session');
    assert.equal(fs.readFileSync(join(f.home, 'CLAUDE.md'), 'utf8'), CLAUDE_HOME_IMPORT);
    return {};
  };
  fs.writeFileSync = (...args: Parameters<typeof fs.writeFileSync>) => {
    write(...args);
    if (args[0] === join(f.home, HOME_PENDING)) {
      // A distinct company DB connection tries to claim startup while only the backfill marker exists.
      raced = launcher.runTurn(f.sid).then(() => null, (error: Error) => error);
    }
  };
  syncBuiltinESMExports();
  try {
    assert.equal(backfill(true).results[0].outcome, 'created');
  } finally {
    fs.writeFileSync = write;
    syncBuiltinESMExports();
  }
  assert.ok(raced);
  assert.match(String(await raced), /database is locked/i);
  assert.equal(launches, 0);
  assert.equal(other.session(f.sid).status, 'queued');
  await launcher.runTurn(f.sid);
  assert.equal(launches, 1);
  assert.equal(other.session(f.sid).status, 'idle');
  other.db.raw.close();
  f.h.db.raw.close();
  ok('backfill publication and queued-to-running startup serialize across database connections');
}

fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
console.log(`all ${count} home bootstrap checks passed (model-free launch fixtures; no live provider attestation)`);
