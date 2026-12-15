// The dormant secondary-company pilot runtime beside a Serve company: disposable homes, a model-free Claude backend and a
// stub Codex app-server child only. Both companies have colliding local IDs (@worker, T-1, S-1, project "same").
// It also proves ordinary Serve never constructs the pilot, whatever activation input it is given.
import { FIXTURE_MARKER } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'headcount-pilot-'));
for (const k of Object.keys(process.env)) {
  if ((/^HARNESS_/i.test(k) && k !== FIXTURE_MARKER) || /^(CLAUDE_CONFIG_DIR|CODEX_HOME|NODE_OPTIONS)$/i.test(k)) delete process.env[k];
}
process.env.HARNESS_HOME = join(root, 'default');
const { CompanyContext } = await import('../src/company.ts');
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { registerCompany } = await import('../src/company-registration.ts');
const { openWebCompanies } = await import('../src/web-companies.ts');
const { SecondaryPilot, writePilotRequest, writePilotEnrollment, readPilotBinding, releasePilotSession } = await import('../src/pilot.ts');
type Harness = InstanceType<typeof Harness>;

assert.equal(process.env[FIXTURE_MARKER], '1');
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

const work = (name: string) => { const d = join(root, name); mkdirSync(d, { recursive: true }); return d; };
function company(id: string, name: string) {
  const context = new CompanyContext(join(root, id), id), h = new Harness(new DB(context));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
  h.hire({ handle: 'operator', name: `${name} operator`, kind: 'human', position: 'manager' });
  h.hire({ handle: 'worker', name: `${name} worker`, kind: 'agent', position: 'coder' });
  const by = h.staff('operator').id;
  h.setStartupGuidance(by, { company: { name, text: `${name} standing guidance` } });
  h.defineProject({ slug: 'same', name: `${name} project`, by });
  registerCompany(h.db, { name, owner: 'operator' });
  return { context, h, by };
}

const hc = company('headcount', 'Headcount'), bc = company('beautifulcode', 'BeautifulCode');
const bcWork = work('bc-repo'), hcWork = work('hc-repo');
hc.h.createTicket({ by: hc.by, title: 'Headcount T-1', project: 'same', assignee: 'worker', workdirs: [hcWork] });
bc.h.createTicket({ by: bc.by, title: 'BeautifulCode T-1', project: 'same', assignee: 'worker', workdirs: [bcWork] });
// Headcount's own @worker already has S-1.
const hcSession = hc.h.db.insert(`INSERT INTO sessions (staff_id,status,prompt,prompt_convs,ticket_id,account_id,runtime,model,created_at,updated_at)
  VALUES (?,'queued','Headcount work','[]',1,?,'claude','claude-fixture',datetime(),datetime())`, hc.h.staff('worker').id, hc.h.accounts().find(a => a.name === 'claude')!.id);
assert.equal(hcSession, 1);
const hcSignIn = work('hc-signin'), bcSignIn = work('bc-signin');
hc.h.defineAccount({ name: 'shared', kind: 'config_dir', value: hcSignIn });
bc.h.defineAccount({ name: 'pilot', kind: 'config_dir', value: bcSignIn });
bc.h.defineAccount({ name: 'reused', kind: 'config_dir', value: hcSignIn });

const companies = openWebCompanies(hc.h, 'operator', { version: 2, revision: 'pilot-fixture',
  companies: [{ id: 'headcount', home: hc.context.home, operator: 'operator' }, { id: 'beautifulcode', home: bc.context.home, operator: 'operator' }] });
const operatorDir = work('operator');
const pinned = { version: 1, company: 'beautifulcode', operator: 'operator', worker: 'worker', ticket: 1, project: 'same', workdir: bcWork, account: 'pilot', model: 'claude-fixture', enrollment: '0'.repeat(32) };
const bind = (over: Record<string, unknown> = {}) => writeFileSync(join(operatorDir, 'pilot.json'), JSON.stringify({ ...pinned, ...over }));
const log = () => readFileSync(join(operatorDir, 'pilot-log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const lastEvents = (n: number) => log().slice(-n).map(e => e.event);
const outcome = (request: string) => log().filter(e => e.request === request).pop();
const sessions = (h: Harness) => h.db.all<{ id: number; staff_id: number; status: string; turns: number; home_dir: string | null; account_id: number | null; error: string | null; switch_json: string | null }>('SELECT * FROM sessions ORDER BY id');
const spent = (enrollment: string) => existsSync(join(operatorDir, 'enrollments', `${enrollment}.json`));
const occupied = () => existsSync(join(operatorDir, 'occupied')) ? readdirSync(join(operatorDir, 'occupied')) : [];
/** A fresh enrollment and one request under it, as the operator commands do. */
const request = () => { const { enrollment } = writePilotEnrollment(operatorDir); return { ...writePilotRequest(operatorDir), enrollment }; };

// A model-free Claude backend. Each call records what the runtime would have been given; `gate` holds a turn open.
const calls: { cwd: string; dirs: string[]; append: string; env: Record<string, string | undefined> }[] = [];
let gate: Promise<void> | undefined, failNext: string | undefined;
const query = (({ options, prompt }: any) => (async function* () {
  calls.push({ cwd: options.cwd, dirs: options.additionalDirectories, append: options.systemPrompt.append, env: options.env });
  const input = (await prompt[Symbol.asyncIterator]().next()).value;
  yield { type: 'system', subtype: 'init', model: options.model, session_id: `native-${calls.length}` };
  yield { ...input, isReplay: true };
  if (gate) {
    const signal: AbortSignal | undefined = options.abortController?.signal;
    await Promise.race([gate, new Promise(r => signal?.addEventListener('abort', r))]);
    if (signal?.aborted) return;   // stopped by the host before any result
  }
  if (failNext) { const errors = [failNext]; failNext = undefined; yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors, user_message_uuids: [input.uuid] }; return; }
  yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [input.uuid] };
})()) as any;

let primaryBusy = 0;
const pilotLogs: string[] = [];
const open = () => new SecondaryPilot({ dir: operatorDir, companies, primaryLoad: () => primaryBusy, primaryHold: () => !!hc.h.hostHold(), maxConcurrent: 2,
  log: line => pilotLogs.push(line), host: { backends: { query } } });
type Pilot = InstanceType<typeof SecondaryPilot>;
const poll = (p: Pilot) => (p as any).poll();
const settle = async (p: Pilot) => { while ((p as any).turn) await (p as any).turn; };

try {
  // 1. Binding validation happens before any runtime handle exists.
  bind({ company: 'headcount' });
  assert.throws(open, /registered secondary company/);
  bind({ operator: 'someone' });
  assert.throws(open, /registered operator/);
  bind();
  assert.throws(() => new SecondaryPilot({ dir: bc.context.home, companies, primaryLoad: () => 0, primaryHold: () => false, maxConcurrent: 2 }), /outside every company home/);
  pass('pilot binds only a registered secondary company, its registered operator and a directory outside every company home');

  // 2. Disarmed at startup: a request already waiting is consumed as stale and never launches or spends its enrollment.
  const early = request();
  let pilot = open();
  assert.ok(existsSync(join(operatorDir, 'consumed', `${early.request}.json`)));
  assert.ok(!existsSync(early.path));
  assert.deepEqual(lastEvents(2), ['stale', 'enabled']);
  poll(pilot);
  assert.equal(calls.length, 0);
  assert.equal(sessions(bc.h).length, 0);
  assert.ok(!spent(early.enrollment));
  pass('startup disarms: a request present before Serve started is consumed without a launch');

  // 3. One explicit start: one BeautifulCode turn, company-scoped home, guidance, writes and events; Headcount untouched.
  const hcBefore = JSON.stringify([sessions(hc.h), hc.h.db.all('SELECT id, type FROM events ORDER BY id')]);
  const start = writePilotRequest(operatorDir);
  poll(pilot);
  assert.equal(pilot.load(), 1, 'a running pilot turn holds the shared cap synchronously');
  assert.ok(spent(start.enrollment), 'enrollment spent before the runtime runs');
  assert.deepEqual(occupied(), ['beautifulcode-S-1.json']);
  await settle(pilot);
  assert.equal(calls.length, 1);
  const [bcS] = sessions(bc.h);
  assert.equal(bcS.id, 1, 'colliding S-1');
  assert.equal(bcS.staff_id, bc.h.staff('worker').id);
  assert.equal(bcS.turns, 1);
  assert.equal(bcS.status, 'idle');
  assert.equal(bcS.account_id, bc.h.accounts().find(a => a.name === 'pilot')!.id);
  assert.equal(JSON.parse(bcS.switch_json!).explicit, true, 'pinned as an explicit pair');
  assert.ok(bcS.home_dir!.startsWith(bc.context.homesDir), 'child home in the BeautifulCode company');
  assert.equal(calls[0].cwd, bcS.home_dir);
  assert.ok(calls[0].append.includes('BeautifulCode standing guidance') && !calls[0].append.includes('Headcount standing guidance'));
  assert.equal(calls[0].env.CLAUDE_CONFIG_DIR, bcSignIn, 'pinned pilot sign-in');
  assert.ok(!Object.keys(calls[0].env).some(k => k.startsWith('HARNESS_')));
  assert.ok(existsSync(join(bc.context.logsDir, 'S-1.log')));
  const events = bc.h.db.all<{ type: string; payload: string }>(`SELECT type, payload FROM events WHERE type LIKE 'pilot.%' ORDER BY id`);
  assert.deepEqual(events.map(e => e.type), ['pilot.started', 'pilot.finished']);
  assert.equal(JSON.parse(events[0].payload).session, 'beautifulcode/S-1');
  assert.equal(JSON.stringify([sessions(hc.h), hc.h.db.all('SELECT id, type FROM events ORDER BY id')]), hcBefore, 'Headcount records unchanged');
  const started = log().find(e => e.event === 'started' && e.request === start.request);
  assert.deepEqual([started.session, started.ticket, started.worker], ['beautifulcode/S-1', 'beautifulcode/T-1', 'beautifulcode/@worker']);
  assert.equal(outcome(start.request).event, 'finished');
  assert.deepEqual(occupied(), [], 'a turn at rest frees its occupancy');
  assert.ok(pilotLogs.some(l => l.startsWith('[beautifulcode] [S-1 @worker]')), 'host log lines carry the company');
  pass('one explicit start runs one turn on the colliding BeautifulCode S-1 with its own home, guidance, sign-in and events; Headcount unchanged');

  // 4. One attempt per enrollment: a fresh request id cannot rearm it, a replayed request does nothing, a notice wakes nothing.
  assert.throws(() => writePilotRequest(operatorDir), /already used/);
  const forged = '1'.repeat(32);
  mkdirSync(join(operatorDir, 'requests'), { recursive: true });
  writeFileSync(join(operatorDir, 'requests', `${forged}.json`), JSON.stringify({ ...readPilotBinding(operatorDir), request: forged, requested_at: new Date().toISOString() }));
  poll(pilot);
  assert.equal(outcome(forged).event, 'denied');
  assert.match(outcome(forged).reason, /enrollment already used/);
  writeFileSync(start.path, '{}');
  poll(pilot);
  assert.equal(outcome(start.request).event, 'replayed');
  bc.h.openConversation({ by: bc.by, members: ['worker'], message: 'Are you there?' });
  poll(pilot);
  await settle(pilot);
  assert.equal(calls.length, 1);
  pass('an enrollment allows one attempt: a fresh request id, a replayed request or a new notice starts nothing');

  // 5. Refusals consume the request but not the enrollment, and change no session: they are recorded by kind.
  const refused = async (kind: string, why: RegExp) => {
    const r = writePilotRequest(operatorDir);
    const turns = sessions(bc.h)[0].turns, before = calls.length;
    poll(pilot);
    await settle(pilot);
    const entry = outcome(r.request);
    assert.equal(entry.event, kind, JSON.stringify(entry));
    assert.match(entry.reason, why);
    assert.equal(sessions(bc.h)[0].turns, turns);
    assert.equal(calls.length, before);
    assert.ok(!spent(r.enrollment), 'a refusal spends no enrollment');
  };
  writePilotEnrollment(operatorDir);
  const current = readPilotBinding(operatorDir);
  const rebind = (over: Record<string, unknown> = {}) => bind({ enrollment: current.enrollment, ...over });
  { const r = writePilotRequest(operatorDir); rebind({ worker: 'operator' }); poll(pilot); assert.match(outcome(r.request).reason, /worker differs/); rebind(); }
  rebind({ account: 'reused' }); await refused('denied', /another launcher/);
  rebind({ account: 'claude' }); await refused('denied', /own config directory/);
  rebind({ model: 'claude-other' }); await refused('denied', /not the enrolled claude-other/);
  rebind();
  primaryBusy = 2; await refused('capacity', /shared Serve cap is full/); primaryBusy = 0;
  hc.h.setHostPaused(hc.by, true); await refused('held', /operator pause/); hc.h.setHostPaused(hc.by, false);
  bc.h.db.run('UPDATE tickets SET workdirs=? WHERE id=1', JSON.stringify([hcWork])); await refused('denied', /must grant exactly/);
  bc.h.db.run('UPDATE tickets SET workdirs=? WHERE id=1', JSON.stringify([bcWork]));
  pass('refusals spend no enrollment and are recorded by kind: field mismatch, model mismatch, shared or machine sign-in, full cap, Serve pause, wrong workdir');

  // 6. The explicit pair's account semantics: held or known exhausted refuses; nothing probes usage.
  const pilotAccount = bc.h.accounts().find(a => a.name === 'pilot')!;
  bc.h.pauseAccount(pilotAccount.id, new Date(Date.now() + 3_600_000).toISOString(), 'fixture limit');
  await refused('denied', /is held until/);
  bc.h.pauseAccount(pilotAccount.id, null);
  const resets = new Date(Date.now() + 3_600_000).toISOString();
  bc.h.db.run('UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?', JSON.stringify({ ok: true, checked_at: new Date().toISOString(),
    windows: [{ key: 'five_hour', label: '5h', used_pct: 100, resets_at: resets }], models: [{ id: 'claude-fixture' }] }), new Date().toISOString(), pilotAccount.id);
  await refused('denied', /has used all of five_hour/);
  bc.h.db.run('UPDATE accounts SET usage_json=NULL, usage_at=NULL WHERE id=?', pilotAccount.id);
  // A usage limit mid-turn holds the account without a refresh probe; the next request is refused, not retried.
  failNext = "You've hit your usage limit";
  const limited = writePilotRequest(operatorDir);
  poll(pilot);
  await settle(pilot);
  assert.equal(outcome(limited.request).event, 'unresolved', 'a limited turn is not a normal finish');
  assert.deepEqual(occupied(), ['beautifulcode-S-1.json'], 'its occupancy stays');
  assert.ok(bc.h.accountPause(bc.h.account(pilotAccount.id)), 'the account is held after the limit');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(JSON.parse(bc.h.account(pilotAccount.id).usage_json!).checked_at, undefined, 'no usage probe ran: the pause is the only reading');
  assert.equal(sessions(bc.h)[0].status, 'queued', 'the limited turn waits, unrun');
  for (let i = 0; i < 3; i++) poll(pilot);
  await settle(pilot);
  assert.equal(calls.length, 2, 'no automatic retry after the limit');
  releasePilotSession(operatorDir, 'beautifulcode/S-1');
  writePilotEnrollment(operatorDir);
  await refused('denied', /is held until/);
  bc.h.pauseAccount(pilotAccount.id, null);
  pass('held or exhausted accounts refuse the pilot; a mid-turn limit holds the account with no probe and no retry');

  // 7. The shared cap: while the pilot turn runs, Headcount's host starts nothing at maxConcurrent.
  const hcCalls: number[] = [];
  const hcHost = new Host(hc.h, { maxConcurrent: 1, accountProbes: false, otherLoad: () => pilot.load(), log: () => {}, sharedWorkdirs: [], backends: { query: ((args: any) => { hcCalls.push(1); return query(args); }) as any } });
  let release!: () => void;
  gate = new Promise(r => { release = r; });
  const capped = writePilotRequest(operatorDir);
  poll(pilot);
  assert.equal(pilot.load(), 1, JSON.stringify(outcome(capped.request)));
  hcHost.tick();
  assert.equal(hcHost.busy, 0, 'Headcount waits while the pilot holds the only slot');
  assert.equal(sessions(hc.h)[0].status, 'queued');
  release(); gate = undefined;
  await settle(pilot);
  assert.equal(pilot.load(), 0);
  hcHost.tick();
  assert.equal(hcHost.busy, 1, 'Headcount starts once the pilot slot is free');
  assert.equal(pilot.load() + hcHost.busy, 1);
  await hcHost.stop();
  assert.equal(hcCalls.length, 1);
  assert.equal(sessions(hc.h)[0].turns, 1);
  pass('one Serve-wide cap: a running pilot turn holds the slot Headcount would use');

  // 8. A failed turn is not retried; a disable file refuses every later request.
  writePilotEnrollment(operatorDir);
  failNext = 'fixture failure';
  const failing = writePilotRequest(operatorDir);
  poll(pilot);
  await settle(pilot);
  const callsAfterFailure = calls.length;
  for (let i = 0; i < 3; i++) poll(pilot);
  await settle(pilot);
  assert.equal(calls.length, callsAfterFailure, 'no automatic retry');
  assert.equal(sessions(bc.h)[0].status, 'queued', 'the runtime error leaves a retry queued that nothing runs');
  assert.equal(outcome(failing.request).event, 'unresolved');
  assert.deepEqual(occupied(), ['beautifulcode-S-1.json']);
  releasePilotSession(operatorDir, 'beautifulcode/S-1');
  writeFileSync(join(operatorDir, 'disabled'), '');
  const afterDisable = request();
  poll(pilot);
  assert.equal(outcome(afterDisable.request).event, 'denied');
  assert.ok(lastEvents(5).includes('disabled'));
  await pilot.stop();
  pilot.close();
  rmSync(join(operatorDir, 'disabled'));
  pass('a failed pilot turn stays queued and occupied without retry; the disable file refuses later requests');

  // 9. Interrupted by shutdown: Host.stop aborts and requeues the turn, which proves nothing about the runtime: the slot stays held.
  pilot = open();
  gate = new Promise(() => {});
  const interrupted = request();
  poll(pilot);
  assert.equal(pilot.load(), 1);
  await pilot.stop();
  gate = undefined;
  assert.equal(sessions(bc.h)[0].status, 'queued', 'requeued by the host stop');
  assert.equal(outcome(interrupted.request).event, 'unresolved');
  assert.deepEqual(occupied(), ['beautifulcode-S-1.json'], 'occupancy survives the interruption');
  pilot.close();
  pass('a turn interrupted by shutdown keeps its occupancy until the operator releases it');

  // 10. A crash mid-turn leaves an occupancy record and a running session. Restart, then a restore of the company database:
  //    the slot stays held and the spent enrollment stays spent until the operator releases the session.
  const crashed = request();
  bc.h.db.run(`UPDATE sessions SET status='running', active_prompt='{"text":"interrupted work","convs":[]}', updated_at=? WHERE id=1`, new Date(Date.now() - 1000).toISOString());
  mkdirSync(join(operatorDir, 'enrollments'), { recursive: true });
  writeFileSync(join(operatorDir, 'enrollments', `${crashed.enrollment}.json`), '{}');
  writeFileSync(join(operatorDir, 'occupied', 'beautifulcode-S-1.json'), JSON.stringify({ session: 'beautifulcode/S-1' }));
  pilot = open();
  assert.equal(outcome(crashed.request).event, 'stale');
  assert.ok(log().some(e => e.event === 'unresolved' && e.occupancy === 'beautifulcode-S-1.json'));
  assert.equal(pilot.load(), 1, 'an unresolved turn holds the shared slot');
  let r = request();
  poll(pilot);
  assert.equal(outcome(r.request).event, 'occupied', 'recorded apart from an ordinary denial');
  assert.ok(!spent(r.enrollment));
  // A restore that shows the session at rest does not free the slot or rearm the spent enrollment.
  bc.h.db.run(`UPDATE sessions SET status='idle', active_prompt=NULL WHERE id=1`);
  assert.equal(pilot.load(), 1, 'the operator record holds the slot whatever the restored database says');
  writeFileSync(join(operatorDir, 'pilot.json'), JSON.stringify({ ...readPilotBinding(operatorDir), enrollment: crashed.enrollment }));
  assert.throws(() => writePilotRequest(operatorDir), /already used/);
  bc.h.db.run(`UPDATE sessions SET status='running', active_prompt='{"text":"interrupted work","convs":[]}' WHERE id=1`);
  assert.equal(sessions(bc.h)[0].status, 'running', 'no recovery requeue');
  // The supported release: the operator states the runtime is gone. The slot frees; the next explicit request resumes the session.
  releasePilotSession(operatorDir, 'beautifulcode/S-1');
  assert.deepEqual(occupied(), []);
  assert.equal(pilot.load(), 0);
  const resumed = request();
  poll(pilot);
  await settle(pilot);
  assert.equal(outcome(resumed.request).event, 'finished');
  assert.equal(sessions(bc.h)[0].status, 'idle');
  assert.ok(bc.h.db.get<{ text: string }>(`SELECT 1 FROM sessions WHERE id=1 AND active_prompt IS NULL`));
  await pilot.stop();
  pilot.close();
  assert.equal(pilot.load(), 0, 'a closed pilot holds nothing after Serve stops');
  pass('an unresolved turn holds the slot across restart and company DB restore; only the operator release frees it, and enrollments stay spent');

  // 11. A real child process on the Codex route: a stub app-server receives the company's home, workdir and sign-in.
  const evidence = join(root, 'stub-codex.jsonl');
  process.env.HARNESS_CODEX_BIN = join(import.meta.dirname, 'fixtures', 'stub-codex-app-server.mjs');
  process.env.STUB_CODEX_EVIDENCE = evidence;
  const bcCodexSignIn = work('bc-codex-signin');
  bc.h.defineAccount({ provider: 'codex', name: 'pilot-codex', kind: 'config_dir', value: bcCodexSignIn });
  bc.h.hire({ handle: 'coder2', kind: 'agent', position: 'coder' });
  bc.h.createTicket({ by: bc.by, title: 'BeautifulCode Codex ticket', project: 'same', assignee: 'coder2', workdirs: [bcWork] });
  bind({ worker: 'coder2', ticket: 2, account: 'pilot-codex', model: 'gpt-fixture' });
  pilot = open();
  const codexStart = request();
  poll(pilot);
  await settle(pilot);
  assert.equal(outcome(codexStart.request).event, 'finished', JSON.stringify(outcome(codexStart.request)));
  const codexSession = sessions(bc.h).find(x => x.staff_id === bc.h.staff('coder2').id)!;
  const seen = readFileSync(evidence, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const spawned = seen.find(e => e.event === 'spawned'), thread = seen.find(e => e.event === 'thread/start'), turn = seen.find(e => e.event === 'turn/start');
  assert.notEqual(spawned.pid, process.pid, 'a separate child process');
  assert.deepEqual([spawned.env.HARNESS_HOME, spawned.env.HARNESS_COMPANY, spawned.env.HARNESS_SESSION, spawned.env.CODEX_HOME],
    [bc.context.home, 'beautifulcode', String(codexSession.id), bcCodexSignIn]);
  assert.equal(thread.cwd, codexSession.home_dir);
  assert.ok(codexSession.home_dir!.startsWith(bc.context.homesDir), 'child home in the BeautifulCode company');
  assert.equal(thread.model, 'gpt-fixture');
  assert.ok(turn.sandboxPolicy.writableRoots.includes(bcWork) && !turn.sandboxPolicy.writableRoots.includes(hcWork), 'only the enrolled workdir');
  assert.deepEqual(occupied(), []);
  await pilot.stop();
  pilot.close();
  pass('a real Codex child gets the BeautifulCode home, company, session, sign-in, model and only the enrolled workdir');

  // 12. Ordinary Serve never constructs the pilot: neither --pilot nor config.json companyPilotPath activates it, even with a
  //     valid registry, binding and pending request. Headcount here has no agents and no enabled accounts, so nothing probes.
  const hc2 = new CompanyContext(join(root, 'headcount2'), 'headcount2'), hc2h = new Harness(new DB(hc2));
  hc2h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  hc2h.hire({ handle: 'operator', kind: 'human', position: 'manager' });
  const hc2by = hc2h.staff('operator').id;
  hc2h.setStartupGuidance(hc2by, { company: { name: 'Headcount', text: '' } });
  registerCompany(hc2h.db, { name: 'Headcount', owner: 'operator' });
  for (const a of hc2h.accounts()) hc2h.setAccountDisabled(hc2by, a.name, true, 'fixture: no probes');
  hc2h.db.raw.close();
  const registryPath = join(root, 'registry.json');
  writeFileSync(registryPath, JSON.stringify({ version: 2, revision: 'serve-fixture', companies: [
    { id: 'headcount2', home: hc2.home, operator: 'operator' }, { id: 'beautifulcode', home: bc.context.home, operator: 'operator' }] }));
  const pendingServe = request();
  const logLines = log().length, bcSessions = sessions(bc.h).length, childEvents = readFileSync(evidence, 'utf8').length;
  const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_HOME: hc2.home, HARNESS_COMPANY: 'headcount2', HARNESS_USER: 'operator', HARNESS_PR_LIFECYCLE: 'off' };
  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
  for (const activation of ['config', 'flag']) {
    writeFileSync(hc2.configPath, JSON.stringify({ me: 'operator', companyRegistryPath: registryPath,
      ...(activation === 'config' ? { companyPilotPath: operatorDir } : {}) }));
    const args = activation === 'flag' ? ['--pilot', operatorDir] : [];
    const serve = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'serve', '--port', '0', ...args],
    { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    serve.on('error', error => { output += error.message; });
    serve.stdout.on('data', d => { output += d; });
    serve.stderr.on('data', d => { output += d; });
    const exited = new Promise<void>(r => serve.on('close', () => r()));
    try {
      const deadline = Date.now() + 60_000;
      while (!/\[web\] http/.test(output)) {
        if (Date.now() > deadline || serve.exitCode !== null) throw new Error(`Serve did not start:\n${output}`);
        await new Promise(r => setTimeout(r, 100));
      }
      assert.match(output, /company registry source: config.json companyRegistryPath/, 'the registry was valid and loaded');
      await new Promise(r => setTimeout(r, 2200));   // one pilot poll, had one existed
    } finally { serve.kill(); await exited; }
    assert.doesNotMatch(output, /\[pilot\]/);
  }
  for (const command of ['pilot-enroll', 'pilot-request', 'pilot-release']) {
    const result = spawnSync(process.execPath, [cli, command, '--pilot', operatorDir, '--session', 'beautifulcode/S-1'],
      { env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 1, JSON.stringify(result.error));
    assert.match(result.stderr + result.stdout, /unknown (?:command|tool)/i);
  }
  assert.ok(existsSync(pendingServe.path), 'the pending request was never consumed');
  assert.ok(!existsSync(join(operatorDir, 'consumed', `${pendingServe.request}.json`)));
  assert.ok(!spent(pendingServe.enrollment));
  assert.equal(log().length, logLines, 'nothing wrote the operator log');
  assert.equal(sessions(bc.h).length, bcSessions, 'no BeautifulCode session was queued');
  assert.equal(readFileSync(evidence, 'utf8').length, childEvents, 'no provider child started');
  pass('ordinary Serve ignores --pilot and companyPilotPath: a valid registry, binding and request launch nothing');
} finally {
  for (const close of [() => companies.close(), () => hc.h.db.raw.close(), () => bc.h.db.raw.close(), () => rmSync(root, { recursive: true, force: true })])
    try { close(); } catch (error) { console.error(`cleanup: ${(error as Error).message}`); }
}
