// Stopping a running turn on request (session_interrupt): the host aborts the runtime and the session lands idle, keeping its
// runtime session, with no retry, failure or pause. Only the Claude SDK event source and the Codex app server are substituted;
// no billed calls. The Gemini runtime is covered in test/gemini-runtime.ts.
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexServer } from '../src/accounts.ts';

const root = mkdtempSync(join(tmpdir(), 'harness-interrupt-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, INTERRUPT_RESUME, afterTurn } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');

let checks = 0, n = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
const tick = () => new Promise<void>(r => setTimeout(r, 0));
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 500 && !cond(); i++) await tick();
  assert.ok(cond(), `timed out waiting for ${what}`);
}
const others: InstanceType<typeof Harness>[] = [];

function fixture(runtime: 'claude' | 'codex', backends: any = {}) {
  const path = join(root, `db-${++n}.db`);
  const h = new Harness(new DB(path));
  seedModelCatalog(h, runtime, runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'lead', title: 'Lead', reports_to: 'manager' });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'lead' });
  h.definePosition({ slug: 'peer', title: 'Peer', reports_to: 'manager' });
  const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' }).id;
  const lead = h.hire({ handle: 'lead', kind: 'agent', position: 'lead' }).id;
  const agent = h.hire({ handle: 'agent', kind: 'agent', position: 'worker' }).id;
  const peer = h.hire({ handle: 'peer', kind: 'agent', position: 'peer' }).id;
  const account = h.defineAccount({ name: `fixture-${runtime}`, provider: runtime, kind: 'default' });
  const sid = h.queuePrompt(agent, 'initial work');
  const home = join(root, `home-${n}`); mkdirSync(home);
  h.db.run("UPDATE sessions SET runtime=?, account_id=?, model=?, token='fixture-token', home_dir=? WHERE id=?",
    runtime, account.id, runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5', home, sid);
  const host = new Host(h, { maxConcurrent: 0, accountProbes: false, debounceMs: 0, log: () => {}, backends });
  host['usageDue'] = Infinity; host['clockDue'] = Infinity;
  // The stop comes from another process (web or MCP): a separate connection to the same database.
  const web = new Harness(new DB(path)); others.push(web);
  const stop = (by = boss) => String(callTool({ h: web, staffId: by }, 'session_interrupt', { session: `S-${sid}` }));
  rmSync(join(h.context.logsDir, `S-${sid}.log`), { force: true });   // fixtures share the logs directory and the session id
  const transcript = () => { const f = join(h.context.logsDir, `S-${sid}.log`); return existsSync(f) ? readFileSync(f, 'utf8') : ''; };
  const events = (type: string) => h.db.all<{ actor_id: number; summary: string }>('SELECT actor_id, summary FROM events WHERE type=?', type);
  return { h, web, host, sid, boss, lead, agent, peer, stop, transcript, events };
}

/** A Claude turn that runs until the host aborts it, as the SDK does (it throws once the abort controller fires). */
function claudeUntilAborted(onStarted: () => void = () => {}) {
  return ((options: any) => (async function* () {
    const input = options.prompt[Symbol.asyncIterator]();
    const original = (await input.next()).value;
    yield { type: 'system', subtype: 'init', session_id: 'fixture-native' };
    yield { ...original, isReplay: true };
    onStarted();
    const signal: AbortSignal = options.options.abortController.signal;
    await new Promise<void>(r => signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true }));
    throw new Error('Claude Code process aborted by user');
  })()) as any;
}

// ── Claude: a stop from another connection aborts the turn; the session lands idle, resumable, not failed, retried or paused ──
{
  let started = false;
  const f = fixture('claude', { query: claudeUntilAborted(() => { started = true; }) });
  const turn = f.host.runTurn(f.sid);
  await until(() => started, 'the Claude turn to start');
  assert.match(f.stop(), /Stopping S-\d+.s turn/);
  assert.equal(f.h.session(f.sid).interrupt_by, f.boss, 'recorded for the host');
  assert.match(f.stop(), /already being stopped/, 'asking twice is harmless');
  f.host.tick();
  await turn;
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'idle');
  assert.equal(s.prompt, null, 'nothing requeued: the turn is not run again');
  assert.equal(s.error, null);
  assert.equal(s.interrupt_by, null, 'the request is cleared with the outcome');
  assert.equal(s.sdk_session_id, 'fixture-native', 'the runtime session is kept to carry on from');
  assert.equal(f.h.staff(f.agent).status, 'active', 'the agent is not paused');
  assert.equal(f.events('session.failed').length, 0);
  assert.equal(f.events('session.retried').length, 0);
  assert.deepEqual(f.events('session.interrupt_requested').map(e => e.actor_id), [f.boss]);
  assert.match(f.transcript(), /Turn interrupted by @boss/);
  f.host.tick(); await tick();
  assert.equal(f.h.session(f.sid).status, 'idle', 'the host starts nothing on its own afterwards');
  // The next message carries on in the same session.
  f.h.queuePrompt(f.agent, 'next instruction');
  assert.equal(f.h.session(f.sid).status, 'queued');
  assert.equal(f.h.session(f.sid).prompt, 'next instruction');
  await f.host.stop(); f.h.db.raw.close();
  ok('Claude: stop → runtime aborted → idle, runtime session kept, no requeue, failure or pause; next message resumes it');
}

// A prepared first prompt must not be replayed if the SDK has yet to assign an id.
{
  let started = false;
  const f = fixture('claude', { query: ({ options }: any) => (async function* () {
    started = true;
    await new Promise<void>(resolve => options.abortController.signal.addEventListener('abort', () => resolve()));
    throw Error('aborted');
  })() });
  f.h.db.run('UPDATE sessions SET first_prompt_state=1 WHERE id=?', f.sid);
  const turn = f.host.runTurn(f.sid);
  await until(() => started, 'SDK startup');
  f.stop(); f.host.tick(); await turn;
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'idle');
  assert.equal(s.prompt, null);
  assert.equal(s.first_prompt_state, 2);
  await f.host.stop(); f.h.db.raw.close();
  ok('stop before SDK initialization discards the first prompt');
}

// ── Claude: what was queued for the session during the stopped turn is held, not run, until the next message ──
{
  let started = false;
  const f = fixture('claude', { query: claudeUntilAborted(() => { started = true; }) });
  const turn = f.host.runTurn(f.sid);
  await until(() => started, 'the Claude turn to start');
  f.h.queuePrompt(f.agent, 'queued meanwhile');
  f.stop();
  f.host.tick();
  await turn;
  let s = f.h.session(f.sid);
  assert.equal(s.status, 'idle', 'held: the queued input does not start a turn by itself');
  assert.equal(s.prompt, `${INTERRUPT_RESUME}\n\nqueued meanwhile`);
  f.host.tick(); await tick();
  assert.equal(f.h.session(f.sid).status, 'idle');
  f.h.queuePrompt(f.agent, 'carry on');
  s = f.h.session(f.sid);
  assert.equal(s.status, 'queued');
  assert.equal(s.prompt, `${INTERRUPT_RESUME}\n\nqueued meanwhile\n\ncarry on`, 'the held input goes with the next message');
  await f.host.stop(); f.h.db.raw.close();
  ok('Claude: input queued during the stopped turn is held and delivered with the next message');
}

// ── Codex: the stop interrupts the Codex turn and the session lands idle on its thread ──
{
  const requests: string[] = [];
  let started = false;
  const f = fixture('codex', { codex: () => {
    let exit!: () => void;
    const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
      request(method: string) {
        requests.push(method);
        if (method === 'thread/start' || method === 'thread/resume') return Promise.resolve({ thread: { id: 'fixture-thread' } });
        if (method === 'turn/start') { started = true; return Promise.resolve({ turn: { id: 'fixture-turn' } }); }
        if (method === 'turn/interrupt') {
          setTimeout(() => mock.onNotify('turn/completed', { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'interrupted' } }), 0);
          return Promise.resolve({});
        }
        return Promise.resolve({ data: [] });
      } };
    return mock as unknown as CodexServer;
  } });
  const turn = f.host.runTurn(f.sid);
  await until(() => started, 'the Codex turn to start');
  f.stop();
  f.host.tick();
  await turn;
  const s = f.h.session(f.sid);
  assert.ok(requests.includes('turn/interrupt'), 'Codex is told to interrupt the turn');
  assert.equal(s.status, 'idle');
  assert.equal(s.prompt, null);
  assert.equal(s.error, null);
  assert.equal(s.sdk_session_id, 'fixture-thread', 'the Codex thread is kept');
  assert.equal(f.events('session.failed').length, 0);
  await f.host.stop(); f.h.db.raw.close();
  ok('Codex: stop → turn/interrupt → idle on the same thread, no requeue or failure');
}

// ── Race: the turn finishes on its own after the stop was asked for but before the host acted: it ends normally ──
{
  let finish!: () => void, started = false;
  const f = fixture('claude', { query: ((options: any) => (async function* () {
    const input = options.prompt[Symbol.asyncIterator]();
    const original = (await input.next()).value;
    yield { type: 'system', subtype: 'init', session_id: 'fixture-native' };
    yield { ...original, isReplay: true };
    started = true;
    await new Promise<void>(r => { finish = r; });
    yield { type: 'result', subtype: 'success', is_error: false, result: 'done', user_message_uuids: [original.uuid] };
  })()) as any });
  const turn = f.host.runTurn(f.sid);
  await until(() => started, 'the Claude turn to start');
  f.stop();
  finish();
  await turn;
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'idle');
  assert.equal(s.error, null);
  assert.equal(s.interrupt_by, null, 'the unserved request goes with the finished turn');
  f.host.tick(); await tick();
  assert.equal(f.h.session(f.sid).status, 'idle');
  assert.doesNotMatch(f.transcript(), /Turn interrupted/, 'nothing was stopped');
  // A later turn is not stopped by the old request.
  assert.throws(() => f.stop(), /S-\d+ is idle; only a running turn can be stopped/);
  await f.host.stop(); f.h.db.raw.close();
  ok('race: a turn that finishes before the host acts ends normally; the request does not outlive it');
}

// ── A shutdown cannot undo a requested stop ──
for (const tickFirst of [true, false]) {
  let started = false;
  const f = fixture('claude', { query: claudeUntilAborted(() => { started = true; }) });
  const turn = f.host.runTurn(f.sid);
  await until(() => started, 'the Claude turn to start');
  f.stop();
  if (tickFirst) f.host.tick();
  await f.host.stop();
  await turn;
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'idle');
  assert.equal(s.prompt, null);
  assert.equal(s.interrupt_by, null);
  f.h.db.raw.close();
  ok('shutdown ' + (tickFirst ? 'after' : 'before') + ' the next tick honors the stop');
}

// A crash after the request cannot replay the active prompt on restart.
{
  let started = false;
  const f = fixture('claude', { query: claudeUntilAborted(() => { started = true; }) });
  const oldTurns = f.h.session(f.sid).turns;
  f.h.db.run("UPDATE sessions SET status='running', active_prompt=?, prompt=NULL WHERE id=?", JSON.stringify({ text: 'stop me' }), f.sid);
  f.stop();
  f.host.start();
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'idle');
  assert.equal(s.active_prompt, null);
  assert.equal(s.prompt, null);
  assert.equal(s.interrupt_by, null);
  f.h.queuePrompt(f.agent, 'new work');
  const turn = f.host.runTurn(f.sid);
  await until(() => started, 'new turn after recovery');
  assert.throws(() => callTool({ h: f.web, staffId: f.boss }, 'session_interrupt',
    { session: 'S-' + f.sid, expected_turns: oldTurns }), /already ended/);
  assert.equal(f.h.session(f.sid).interrupt_by, null);
  f.stop(); f.host.tick(); await turn;
  await f.host.stop(); f.h.db.raw.close();
  ok('restart honors a pending stop and rejects a delayed stop on the next turn');
}

// ── Who may stop a turn, and when ──
{
  const f = fixture('claude');
  const refuse = (by: number, re: RegExp) => assert.throws(() => f.stop(by), re);
  refuse(f.boss, /S-\d+ is queued; only a running turn can be stopped/);
  f.h.db.run("UPDATE sessions SET status='running' WHERE id=?", f.sid);
  assert.throws(() => f.h.interruptTurn(f.boss, f.sid, 1), /already ended/);
  refuse(f.peer, /Only a human, @agent or their manager/);
  assert.equal(f.h.session(f.sid).interrupt_by, null, 'a refusal records nothing');
  assert.match(f.stop(f.lead), /Stopping/, 'the agent\'s manager may');
  f.h.db.run('UPDATE sessions SET interrupt_by=NULL WHERE id=?', f.sid);
  assert.match(f.stop(f.agent), /Stopping/, 'the agent itself may');
  f.h.db.run('UPDATE sessions SET interrupt_by=NULL WHERE id=?', f.sid);
  assert.match(f.stop(f.boss), /Stopping/, 'a human may');
  // Not yet started by this host: the tick leaves the request for when it is.
  f.host.tick();
  assert.equal(f.h.session(f.sid).interrupt_by, f.boss);
  // Managers hear of it; the one who asked does not.
  const notified = f.h.db.all<{ staff_id: number }>(`SELECT n.staff_id FROM notices n WHERE n.event_id=(SELECT MAX(id) FROM events WHERE type='session.interrupt_requested')`).map(r => r.staff_id);
  assert.ok(notified.includes(f.lead) && !notified.includes(f.boss), 'the agent\'s manager is notified; the one who asked is not');
  f.h.db.run("UPDATE sessions SET status='done' WHERE id=?", f.sid);
  refuse(f.boss, /S-\d+ is done; only a running turn can be stopped/);
  await f.host.stop(); f.h.db.raw.close();
  ok('authorization: humans, managers and the agent itself; others, and sessions not running, are refused');
}

// ── afterTurn: the decision itself ──
{
  const base = { prompt: null, error: null, sdk_session_id: 'x', end_requested: 0 };
  assert.deepEqual(afterTurn({ error: 'aborted by host', interrupted: true }, base), { kind: 'interrupted', status: 'idle', error: null, prompt: null });
  assert.equal(afterTurn({ error: 'aborted by host', interrupted: true, restarting: true }, base).kind, 'interrupted');
  assert.equal(afterTurn({ error: 'aborted by host' }, base).kind, 'requeue', 'other host aborts still requeue');
  const held = afterTurn({ error: 'aborted by host', interrupted: true, unanswered: ['steer'] }, { ...base, prompt: 'later', error: 'earlier' });
  assert.deepEqual(held, { kind: 'interrupted', status: 'idle', error: null, prompt: `${INTERRUPT_RESUME}\n\nsteer\n\nlater` });
  ok('afterTurn: a stop asked for lands idle, holding unanswered and queued input; ordinary host aborts still requeue');
}

for (const o of others) { try { o.db.raw.close(); } catch { /* closed */ } }
rmSync(root, { recursive: true, force: true, maxRetries: 3 });
console.log(`all ${checks} session interrupt checks passed`);
