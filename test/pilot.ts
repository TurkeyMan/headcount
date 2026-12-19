// The dormant secondary-company pilot runtime beside a Serve company: disposable homes, a model-free Claude backend and a
// stub Codex app-server child only. Both companies have colliding local IDs (@worker, T-1, S-1, project "same").
// The same fixture exercises the default-off and explicitly enabled Serve entry points.
import { FIXTURE_MARKER } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
let servePrimary: Harness | undefined;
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
  const afterDisable = request();
  writeFileSync(join(operatorDir, 'disabled'), '');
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

  // Real Serve processes use the same registered BeautifulCode fixture, with a fresh worker and external custody.
  const hc2 = new CompanyContext(join(root, 'headcount2'), 'headcount2'), hc2h = new Harness(new DB(hc2));
  servePrimary = hc2h;
  hc2h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  hc2h.hire({ handle: 'operator', kind: 'human', position: 'manager' });
  const hc2by = hc2h.staff('operator').id;
  const { fixtureSession, seedFixtureLogin } = await import('./fixtures/auth-client.ts');
  const authDb = join(hc2.home, 'auth.db');
  const credentials = await seedFixtureLogin(authDb, [{ company_id: hc2.id, staff_id: hc2by },
    { company_id: bc.context.id, staff_id: bc.h.staff('operator').id }]);
  hc2h.setStartupGuidance(hc2by, { company: { name: 'Headcount', text: '' } });
  registerCompany(hc2h.db, { name: 'Headcount', owner: 'operator' });
  for (const a of hc2h.accounts()) hc2h.setAccountDisabled(hc2by, a.name, true, 'fixture: no probes');
  const registryPath = join(root, 'registry.json');
  writeFileSync(registryPath, JSON.stringify({ version: 2, revision: 'serve-fixture', companies: [
    { id: 'headcount2', home: hc2.home, operator: 'operator' }, { id: 'beautifulcode', home: bc.context.home, operator: 'operator' }] }));
  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
  const bcCli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--as', 'operator'], {
      env: { ...process.env, HARNESS_HOME: bc.context.home, HARNESS_COMPANY: 'beautifulcode' },
      encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  bcCli('staff_hire', 'handle=smoke', 'kind=agent', 'position=coder');
  const ticketText = bcCli('ticket_create', 'title=BeautifulCode worker smoke', 'label=Worker smoke',
    'brief=Reply with the smoke marker from your prompt. Leave repository files untouched.',
    'assignee=smoke', 'project=same', `workdirs=${JSON.stringify([bcWork])}`);
  const ticket = Number(/^T-(\d+) /m.exec(ticketText)?.[1]);
  assert.equal(ticket, 3);
  assert.equal(bc.h.activeSession(bc.h.staff('smoke').id), undefined);
  const runtimeDir = work('serve-operator');
  mkdirSync(join(runtimeDir, 'occupied'));
  mkdirSync(join(runtimeDir, 'enrollments'));
  const runtimeBinding = { ...pinned, home: bc.context.home, worker: 'smoke', ticket, account: 'codex', provider: 'codex', model: 'gpt-fixture' };
  const bindingFile = join(runtimeDir, 'pilot.json');
  const runtimeLog = join(runtimeDir, 'pilot-log.jsonl');
  const runtimeEvents = () => existsSync(runtimeLog) ? readFileSync(runtimeLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  const children = () => readFileSync(evidence, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const childStarts = (company: string) => children().filter(e => e.event === 'spawned' && e.env.HARNESS_COMPANY === company && e.env.HARNESS_SESSION);
  writeFileSync(bindingFile, JSON.stringify(runtimeBinding));
  const stale = writePilotRequest(runtimeDir);
  const snapshot = join(root, 'before-serve.db');
  bc.h.db.run('VACUUM INTO ?', snapshot);
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: work('default-codex-profile'), HARNESS_HOME: hc2.home,
    HARNESS_COMPANY: 'headcount2', HARNESS_USER: 'operator', HARNESS_PR_LIFECYCLE: 'off', HARNESS_AUTH_DB: authDb };
  const startup = (enabled: boolean, registry = registryPath) => writeFileSync(hc2.configPath, JSON.stringify({
    me: 'operator', companyRegistryPath: registry, ...(enabled ? { companyPilotPath: runtimeDir } : {}),
  }));
  const until = async <T>(read: () => T, failure: () => string): Promise<NonNullable<T>> => {
    const deadline = Date.now() + 25_000;
    for (;;) {
      const value = read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(failure());
      await new Promise(r => setTimeout(r, 100));
    }
  };
  const serveOnce = async (max: number,
    exercise: (output: () => string, url: string, stop: () => Promise<void>, read: (path: string, body?: object) => Promise<Response>) => Promise<void>, serveEnv = env) => {
    const reserve = createServer();
    await new Promise<void>((ready, fail) => reserve.once('error', fail).listen(0, '127.0.0.1', ready));
    const { port } = reserve.address() as AddressInfo;
    await new Promise<void>((done, fail) => reserve.close(error => error ? fail(error) : done()));
    const url = `http://127.0.0.1:${port}`;
    const control = join(import.meta.dirname, 'fixtures', 'pilot-serve-stop.mjs');
    const serve = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(control).href, cli,
      'serve', '--port', String(port), '--max', String(max)], { env: serveEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    serve.stdin.on('error', error => { output += error.message; });
    serve.on('error', error => { output += error.message; });
    serve.stdout.on('data', d => { output += d; });
    serve.stderr.on('data', d => { output += d; });
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const exited = new Promise<void>(r => serve.on('close', (code, signal) => { exit = { code, signal }; r(); }));
    const stop = async () => {
      serve.stdin.end('stop\n');
      assert.deepEqual(await until(() => exit, () => output), { code: 0, signal: null }, output);
    };
    try {
      await until(() => {
        if (serve.exitCode !== null) throw new Error(output);
        return output.includes(`[web] ${url}`);
      }, () => output);
      // The existing CLI banner can precede the listener. Wait for the owned loopback endpoint.
      const deadline = Date.now() + 5_000;
      for (;;) {
        const response = await fetch(url + '/api/state', { signal: AbortSignal.timeout(1_000) }).catch(() => undefined);
        if (response?.status === 401) { await response.body?.cancel(); break; }
        if (serve.exitCode !== null || Date.now() > deadline) throw new Error(output);
        await new Promise(r => setTimeout(r, 50));
      }
      // The shutdown fixture only uses the process controls and has its own unbootstrapped store.
      let cookie: string | undefined;
      await exercise(() => output, url, stop, async (path, body) => {
        cookie ??= await fixtureSession(url, credentials);
        return fetch(url + path, body === undefined ? { headers: { cookie } } : {
          method: 'POST', headers: { cookie, origin: url, 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
      });
    } finally { if (!exit) serve.kill(); await exited; }
  };
  const requestCli = () => spawnSync(process.execPath, [cli, 'pilot-request', runtimeDir],
      { env, encoding: 'utf8', timeout: 10_000 });
  const canonicalConfig = () => startup(true);
  const turnEvents = (request: string, event: string) => runtimeEvents().find(e => e.request === request && e.event === event);
  const awaitEvent = (request: string, event: string) => until(() => turnEvents(request, event), () => JSON.stringify(runtimeEvents()));
  let before = children().length;
  startup(false);
  // With the pilot off, Serve schedules BeautifulCode normally; its own pause keeps its fixture work from starting here.
  bc.h.setHostPaused(bc.by, true);
  await serveOnce(1, async (output, _url, _stop, read) => {
    assert.equal((await read('/api/company/beautifulcode/state')).status, 200);
    assert.match(output(), /company registry source: config.json companyRegistryPath/);
    assert.match(output(), /\[pilot\] beautifulcode is scheduled normally/);
    assert.ok(existsSync(stale.path));
  });
  bc.h.setHostPaused(bc.by, false);
  // Its Host may probe usage, as any scheduled company does; no turn starts and no pilot event is written.
  assert.deepEqual(children().slice(before).filter(e => e.env?.HARNESS_SESSION), [], 'default off starts no turn');
  before = children().length;
  assert.deepEqual(runtimeEvents(), []);
  pass('ordinary Serve schedules BeautifulCode with the pilot default off and leaves its pilot request untouched');

  canonicalConfig();
  await serveOnce(1, async (_output, _url, _stop, read) => {
    assert.equal(turnEvents(stale.request, 'stale').company, 'beautifulcode');
    assert.equal(children().length, before, 'enable and stale consumption do not start a turn or probe');
    assert.equal((await read('/api/serve/pause', { paused: true })).status, 200);
    await awaitEvent(writePilotRequest(runtimeDir).request, 'held');
    assert.equal((await read('/api/serve/pause', { paused: false })).status, 200);
    const primaryCodex = hc2h.accounts().find(a => a.name === 'codex')!;
    hc2h.pauseAccount(primaryCodex.id, resets, 'shared fixture limit');
    assert.match((await awaitEvent(writePilotRequest(runtimeDir).request, 'denied')).reason, /headcount2\/codex is held/);
    hc2h.pauseAccount(primaryCodex.id, null);
    hc2h.db.run('UPDATE accounts SET usage_json=? WHERE id=?', JSON.stringify({ ok: true, checked_at: new Date().toISOString(),
      windows: [{ key: 'codex:primary', used_pct: 100, resets_at: resets }] }), primaryCodex.id);
    assert.match((await awaitEvent(writePilotRequest(runtimeDir).request, 'denied')).reason, /headcount2\/codex has used all/);
    hc2h.db.run('UPDATE accounts SET usage_json=NULL WHERE id=?', primaryCodex.id);
    assert.equal(children().length, before, 'refusals do not start or probe a provider');

    const result = requestCli();
    assert.equal(result.status, 0, result.stderr);
    const start = JSON.parse(result.stdout);
    const done = await awaitEvent(start.request, 'finished');
    assert.equal(done.company, 'beautifulcode');
    assert.equal(done.turns, 1);
    assert.equal(done.error, null);
    const session = bc.h.session(Number(done.session.split('-').pop()));
    assert.deepEqual([session.account_id, session.runtime, session.model],
      [bc.h.accounts().find(a => a.name === 'codex')!.id, 'codex', 'gpt-fixture']);
    const launch = children().slice(before);
    assert.equal(launch.length, 3, 'one child, one thread, one turn, no probes');
    assert.deepEqual(launch[0].env, { HARNESS_HOME: bc.context.home, HARNESS_COMPANY: 'beautifulcode',
      HARNESS_SESSION: String(session.id), CODEX_HOME: env.CODEX_HOME, CLAUDE_CONFIG_DIR: null });
    assert.equal(launch[1].cwd, session.home_dir);
    assert.equal(launch[1].model, 'gpt-fixture');
    assert.deepEqual(launch[2].sandboxPolicy.writableRoots, [bcWork]);
    assert.equal(launch[2].pilotMarker, start.request);
    assert.equal((await read('/api/state')).status, 200);
    const custody = JSON.parse(readFileSync(join(runtimeDir, 'enrollments', `${start.enrollment}.json`), 'utf8'));
    assert.equal(custody.session, done.session);
    console.log(JSON.stringify({ serve: runtimeBinding, start: custody, result: done, child: launch }));

    writeFileSync(join(runtimeDir, 'disabled'), '');
    await until(() => runtimeEvents().find(e => e.event === 'disabled'), () => JSON.stringify(runtimeEvents()));
    assert.match(requestCli().stderr, /Pilot is disabled/);
  });
  pass('enabled Serve uses one existing default account with no pilot probes and records one scoped child and disable');

  // Restore the actual pre-attempt database. Custody is external, so a fresh request cannot replay.
  companies.close();
  bc.h.db.get('PRAGMA wal_checkpoint(TRUNCATE)');
  bc.h.db.raw.close();
  copyFileSync(snapshot, bc.context.dbPath);
  rmSync(join(runtimeDir, 'disabled'));
  const launched = childStarts('beautifulcode').length;
  const afterRestore = 'f'.repeat(32);
  await serveOnce(1, async output => {
    assert.match(output(), /"event":"enabled"/);
    assert.match(requestCli().stderr, /enrollment is already used/);
    writeFileSync(join(runtimeDir, 'requests', `${afterRestore}.json`), JSON.stringify({
      ...runtimeBinding, request: afterRestore, requested_at: new Date().toISOString(),
    }));
    assert.match((await awaitEvent(afterRestore, 'denied')).reason, /already spent its one enrollment/);
  });
  assert.equal(childStarts('beautifulcode').length, launched);
  pass('a new Serve process rejects a new request after actual pre-attempt database restore');

  // Inject unresolved custody, then exercise a malformed binding, missing registry and unreadable occupancy.
  const occupiedDir = join(runtimeDir, 'occupied'), occupiedPath = join(occupiedDir, 'beautifulcode-S-3.json');
  writeFileSync(occupiedPath, '{}');
  writeFileSync(bindingFile, '{');
  hc2h.setAccountDisabled(hc2by, 'codex', false);
  hc2h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
  hc2h.hire({ handle: 'primary', kind: 'agent', position: 'coder' });
  const primary = hc2h.db.insert(`INSERT INTO sessions (staff_id,status,prompt,prompt_convs,account_id,runtime,model,created_at,updated_at)
    VALUES (?,'queued','Primary continuity','[]',?,'codex','gpt-fixture',datetime(),datetime())`,
    hc2h.staff('primary').id, hc2h.accounts().find(a => a.name === 'codex')!.id);
  const heldOnStartup = async (output: () => string, _url: string, _stop: () => Promise<void>, read: (path: string, body?: object) => Promise<Response>) => {
    assert.match(output(), /\[pilot\].*reserved slots: 1/);
    assert.equal((await read('/api/state')).status, 200);
    assert.equal(hc2h.session(primary).status, 'queued', 'the first primary tick honored the retained slot');
    assert.equal(childStarts('headcount2').length, 0);
    console.log(output().split(/\r?\n/).find(line => line.includes('[pilot]')));
  };
  await serveOnce(1, heldOnStartup);
  startup(true, join(root, 'missing-registry.json'));
  await serveOnce(1, heldOnStartup);
  startup(false);
  await serveOnce(1, heldOnStartup);
  rmSync(occupiedPath);
  rmdirSync(occupiedDir);
  writeFileSync(occupiedDir, 'not a directory');
  canonicalConfig();
  await serveOnce(1, heldOnStartup);
  await serveOnce(2, async (output, _url, _stop, read) => {
    assert.match(output(), /\[pilot\].*reserved slots: 1/);
    await until(() => hc2h.session(primary).turns === 1, output);
    assert.equal(childStarts('headcount2').length, 1, 'Headcount can still use the remaining slot');
    assert.equal((await read('/api/company/beautifulcode/state')).status, 200);
  });
  assert.equal(childStarts('beautifulcode').length, launched);
  pass('failed binding, missing registry, disabled config and unreadable state reserve one slot before the first tick');

  // A separate Serve and custody directory exercise shutdown during an actual in-flight child.
  const shutdownPrimary = company('shutdown-primary', 'Headcount shutdown fixture');
  try {
    const { h: primaryHarness, context, by } = shutdownPrimary;
    for (const a of primaryHarness.accounts()) primaryHarness.setAccountDisabled(by, a.name, true, 'fixture: no probes');
    const controlDir = work('shutdown-operator');
    mkdirSync(join(controlDir, 'occupied'));
    mkdirSync(join(controlDir, 'enrollments'));
    writeFileSync(join(controlDir, 'pilot.json'), JSON.stringify({ ...runtimeBinding, enrollment: '2'.repeat(32) }));
    const shutdownLog = join(controlDir, 'pilot-log.jsonl');
    const shutdownRegistry = join(root, 'shutdown-registry.json');
    writeFileSync(shutdownRegistry, JSON.stringify({ version: 2, revision: 'shutdown-fixture', companies: [
      { id: context.id, home: context.home, operator: 'operator' }, { id: 'beautifulcode', home: bc.context.home, operator: 'operator' }] }));
    writeFileSync(context.configPath, JSON.stringify({ me: 'operator', companyRegistryPath: shutdownRegistry, companyPilotPath: controlDir }));
    const shutdownEnv = { ...env, HARNESS_HOME: context.home, HARNESS_COMPANY: context.id, STUB_CODEX_HOLD_PILOT: '1' };
    const previousChildren = childStarts('beautifulcode').length;
    let occupancyFile = '', retained = '';
    await serveOnce(1, async (output, _url, stop) => {
      const request = writePilotRequest(controlDir);
      const held = await until(() => children().find(e => e.event === 'turn/held' && e.pilotMarker === request.request), output);
      assert.equal(childStarts('beautifulcode').length, previousChildren + 1);
      assert.doesNotThrow(() => process.kill(held.pid, 0), 'the stub child is still alive before shutdown');
      const [name] = readdirSync(join(controlDir, 'occupied'));
      occupancyFile = join(controlDir, 'occupied', name);
      retained = readFileSync(occupancyFile, 'utf8');
      const occupancy = JSON.parse(retained);
      assert.equal(occupancy.request, request.request);
      assert.equal(occupancy.enrollment, request.enrollment);

      await stop();
      const interrupt = children().find(e => e.event === 'turn/interrupt' && e.pid === held.pid);
      assert.deepEqual(interrupt, { pid: held.pid, event: 'turn/interrupt', threadId: held.threadId, turnId: held.turnId });
      assert.throws(() => process.kill(held.pid, 0), { code: 'ESRCH' });
      const records = readFileSync(shutdownLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const unresolved = records.find(e => e.request === request.request && e.event === 'unresolved');
      assert.equal(unresolved?.session, occupancy.session, output());
      assert.equal(records.some(e => e.request === request.request && e.event === 'finished'), false);
      assert.equal(readFileSync(occupancyFile, 'utf8'), retained);
      assert.equal(JSON.parse(readFileSync(context.hostAlivePath, 'utf8')).clean, true);
      console.log(JSON.stringify({ held, interrupt, unresolved, occupancy, serveExit: 0, stubExited: true }));
    }, shutdownEnv);

    primaryHarness.setAccountDisabled(by, 'codex', false);
    const queued = primaryHarness.db.insert(`INSERT INTO sessions (staff_id,status,prompt,prompt_convs,account_id,runtime,model,created_at,updated_at)
      VALUES (?,'queued','Check replacement capacity','[]',?,'codex','gpt-fixture',datetime(),datetime())`,
      primaryHarness.staff('worker').id, primaryHarness.accounts().find(a => a.name === 'codex')!.id);
    await serveOnce(1, async (output, _url, stop) => {
      assert.match(output(), /"event":"unresolved".*"occupancy":"beautifulcode-S-\d+\.json"/);
      assert.equal(primaryHarness.session(queued).status, 'queued', 'the replacement first tick honored the unresolved slot');
      assert.equal(primaryHarness.session(queued).turns, 0);
      assert.equal(childStarts(context.id).length, 0, 'the queued primary worker never started');
      assert.equal(childStarts('beautifulcode').length, previousChildren + 1, 'the pilot never replayed');
      assert.equal(readFileSync(occupancyFile, 'utf8'), retained, 'the replacement still owns the exact unresolved record');
      console.log(JSON.stringify({ replacement: context.id, maxConcurrent: 1, primarySession: queued,
        primaryStatus: primaryHarness.session(queued).status, primaryStarts: 0, pilotStarts: 1, occupancy: JSON.parse(retained) }));
      await stop();
    }, shutdownEnv);
    await serveOnce(2, async (output, _url, stop) => {
      await until(() => primaryHarness.session(queued).turns === 1, output);
      assert.equal(childStarts(context.id).length, 1, 'the same queued primary work runs with a spare slot');
      assert.equal(childStarts('beautifulcode').length, previousChildren + 1);
      assert.equal(readFileSync(occupancyFile, 'utf8'), retained);
      console.log(JSON.stringify({ replacement: context.id, maxConcurrent: 2, primarySession: queued,
        primaryTurns: 1, primaryStarts: 1, pilotStarts: 1, occupancy: JSON.parse(retained) }));
      await stop();
    }, shutdownEnv);
    pass('real Serve interrupts and drains its active pilot on shutdown, and the replacement reserves the unresolved slot before its first primary tick');

    // Handing BeautifulCode to ordinary scheduling. The pilot is disabled and its occupancy file released, but the session it
    // claimed is still claimed in BeautifulCode's database: the Serve keeps the pilot in charge. After a verified release the
    // next Serve schedules BeautifulCode normally and retires the custody locator. BeautifulCode's own pause keeps its fixture
    // work from starting.
    const bcAgain = new Harness(new DB(bc.context));
    try {
      const claimed = Number(JSON.parse(retained).session.split('-').pop());
      writeFileSync(join(controlDir, 'disabled'), '');
      rmSync(occupancyFile);
      bcAgain.setHostPaused(bc.by, true);
      bcAgain.db.run(`UPDATE sessions SET active_prompt='{"text":"retained pilot claim","convs":[]}' WHERE id=?`, claimed);
      const locator = join(context.home, 'company-pilot-state');
      const bcTurns = () => childStarts('beautifulcode').length;
      const turnsBefore = bcTurns();
      await serveOnce(2, async output => {
        assert.match(output(), /beautifulcode stays on its pilot: beautifulcode has a running or claimed session/);
        assert.doesNotMatch(output(), /scheduled normally/);
      }, shutdownEnv);
      assert.ok(existsSync(locator), 'custody stays with the pilot');
      bcAgain.db.run(`UPDATE sessions SET active_prompt=NULL WHERE id=?`, claimed);
      await serveOnce(2, async output => {
        assert.match(output(), /\[pilot\] beautifulcode is scheduled normally/);
        await until(() => JSON.parse(readFileSync(bc.context.hostAlivePath, 'utf8')).serveCompany === context.id, output);
      }, shutdownEnv);
      assert.ok(!existsSync(locator) && existsSync(`${locator}.released`), 'the custody locator is retired after the handoff');
      assert.equal(bcTurns(), turnsBefore, 'no BeautifulCode turn started while it is paused');
      bcAgain.setHostPaused(bc.by, false);
    } finally { bcAgain.db.raw.close(); }
    pass('a disabled pilot with a retained database claim keeps BeautifulCode; after release the Serve schedules it and retires custody');
  } finally { shutdownPrimary.h.db.raw.close(); }
} finally {
  for (const close of [() => companies.close(), () => hc.h.db.raw.close(), () => { if (bc.h.db.raw.isOpen) bc.h.db.raw.close(); },
    () => servePrimary?.db.raw.close(), () => rmSync(root, { recursive: true, force: true, maxRetries: 3 })])
    try { close(); } catch (error) { console.error(`cleanup: ${(error as Error).message}`); }
}
