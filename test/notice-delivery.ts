// A session's notices read as waiting until the runtime itself takes their text in: at the start of the turn whose prompt carries
// them, or when a mid-turn steer is accepted. A claim, or a refused steer queued for the next turn, is still waiting. Received
// notices point at the record entry (or Codex live-tail line) that carried them. Each notice is shown only to a viewer who may
// read it. Only the SDK event source and the Codex app server are substituted; no billed calls.
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexServer } from '../src/accounts.ts';

const root = mkdtempSync(join(tmpdir(), 'harness-notice-delivery-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { recordsFor } = await import('../src/records.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

let checks = 0, n = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
const tick = () => new Promise<void>(r => setTimeout(r, 0));
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 500 && !cond(); i++) await tick();
  assert.ok(cond(), `timed out waiting for ${what}`);
}

function fixture(runtime: 'claude' | 'codex' | 'gemini', backends: any = {}) {
  const path = join(root, `db-${++n}.db`);
  const h = new Harness(new DB(path));
  const model = { claude: 'claude-opus-5-5', codex: 'gpt-6.1-sol', gemini: 'gemini-4-neon' }[runtime];
  if (runtime !== 'gemini') seedModelCatalog(h, runtime, model);
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' }).id;
  const lead = h.hire({ handle: 'lead', kind: 'agent', position: 'worker' }).id;
  const peer = h.hire({ handle: 'peer', kind: 'agent', position: 'worker' }).id;
  const agent = h.hire({ handle: 'agent', kind: 'agent', position: 'worker' }).id;
  h.db.run('UPDATE staff SET manager_id=? WHERE id=?', lead, agent);   // a manager without can_manage
  const account = h.defineAccount({ name: `fixture-${runtime}`, provider: runtime, kind: 'default' });
  if (runtime === 'gemini') h.setAccountUsage(account.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: model }] });
  const sid = h.queuePrompt(agent, 'initial work');
  const home = join(root, `home-${n}`); mkdirSync(home);
  h.db.run("UPDATE sessions SET runtime=?, account_id=?, model=?, token='fixture-token', home_dir=? WHERE id=?",
    runtime, account.id, model, home, sid);
  const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {}, backends });
  host['usageDue'] = Infinity; host['clockDue'] = Infinity;
  const message = (summary: string) => h.emit({ type: 'test.input', entity: ['ticket', 1], actor: boss, notify: [agent], urgent: true, summary });
  const list = (viewer = boss, opts = {}) => h.sessionNotices(viewer, sid, opts) as any;
  const one = (text: string, viewer = boss) => list(viewer).notices.find((x: any) => x.text.includes(text));
  return { h, host, sid, boss, lead, peer, agent, message, list, one, records: recordsFor(h.context) };
}

// ── Claude: a notice carried in a queued prompt waits until Claude Code echoes the prompt; a mid-turn steer waits through its claim
//    and its handoff, and is received when echoed. Each points at the record entry with the uuid it was given ──
{
  let f!: ReturnType<typeof fixture>;
  const seen: Record<string, any> = {};
  f = fixture('claude', { query: ((options: any) => (async function* () {
    const input = options.prompt[Symbol.asyncIterator]();
    const original = (await input.next()).value;
    seen.started = f.one('carried-in-prompt');
    yield { type: 'system', subtype: 'init', session_id: 'fixture-native' };
    yield { ...original, isReplay: true };
    seen.echoed = f.one('carried-in-prompt');
    f.records.appendClaude(f.sid, 'fixture-native', [{ type: 'user', uuid: original.uuid, message: { role: 'user', content: original.message.content } }]);
    seen.saved = f.one('carried-in-prompt');
    f.message('mid-turn-steer');
    f.host.tick();                                     // claims it and queues it on the turn's input
    seen.claimed = f.one('mid-turn-steer');
    const steered = (await input.next()).value;        // handed to Claude Code, not yet taken in
    seen.handed = f.one('mid-turn-steer');
    yield { ...steered, isReplay: true };
    seen.steered = f.one('mid-turn-steer');
    f.records.appendClaude(f.sid, 'fixture-native', [{ type: 'user', uuid: steered.uuid, message: { role: 'user', content: steered.message.content } }]);
    seen.steerSaved = f.one('mid-turn-steer');
    yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [original.uuid, steered.uuid] };
  })()) as any });
  // An idle session: the notice wakes it, and rides its queued prompt.
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", f.sid);
  f.message('carried-in-prompt');
  f.host.tick();
  assert.equal(f.h.session(f.sid).status, 'queued');
  assert.match(f.h.session(f.sid).prompt ?? '', /carried-in-prompt/);
  const queued = f.one('carried-in-prompt');
  assert.deepEqual([queued.state, queued.received_at, queued.entry, queued.live_key, queued.kind, queued.from], ['waiting', null, null, null, 'notice', '@boss']);
  await f.host.runTurn(f.sid);
  assert.equal(seen.started.state, 'waiting', 'a running turn has not delivered its prompt until the runtime takes it in');
  assert.equal(seen.echoed.state, 'received');
  assert.equal(seen.echoed.entry, null, 'not in the record yet');
  assert.equal(seen.saved.entry, 1, 'the record entry with the uuid Claude was given');
  assert.equal(seen.claimed.state, 'waiting', 'a claim is not delivery');
  assert.equal(seen.handed.state, 'waiting', 'handed to the SDK but not echoed: still waiting');
  assert.equal(seen.steered.state, 'received', 'received mid-turn once Claude Code takes it in');
  assert.equal(seen.steerSaved.entry, 2);
  const record = recordsFor(f.h.context).recordView(f.sid);
  assert.match(record[seen.steerSaved.entry - 1].kind === 'text' ? (record[seen.steerSaved.entry - 1] as any).text : '', /mid-turn-steer/, 'entry is the /record n of the steer');
  assert.equal(f.list(f.boss, { state: 'waiting' }).notices.length, 0);
  assert.equal(f.list(f.boss, { state: 'received' }).notices.length, 2);
  // Through the web read: entry is the n of the /record entry that carried each notice; since answers unchanged.
  let listening!: () => void;
  const ready = new Promise<void>(r => { listening = r; });
  const web = startWeb(f.h, { me: 'boss', port: 0, onListening: () => listening() });
  await ready;
  const get = async (path: string) => { const r = await fetch(`${web.url}/api/session/S-${f.sid}/${path}`); return { status: r.status, body: await r.json() as any }; };
  const { body: page } = await get('notices');
  const { body: rec } = await get('record');
  for (const x of page.notices) assert.match(rec.entries.find((e: any) => e.n === x.entry).text, new RegExp(x.text), `notice ${x.text} at /record n=${x.entry}`);
  assert.equal((await get(`notices?since=${page.version}`)).body.unchanged, true);
  assert.equal((await get('notices?state=sideways')).status, 400);
  web.close();
  await f.host.stop(); f.h.db.raw.close();
  ok('Claude: queued and claimed notices wait; the prompt and a mid-turn steer are received when echoed, at their record entries');
}

// ── Codex: a refused steer falls back to the next turn's prompt and stays waiting until that turn starts. Accepted, it is in the
//    running turn's live tail first, then at its record entry once the turn is saved ──
{
  const rollout = join(root, 'rollout.jsonl');
  writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: 'fixture-thread' } }) + '\n');
  let complete!: (status: string) => void, starts = 0;
  const f = fixture('codex', { codex: () => {
    let exit!: () => void;
    const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
      request(method: string, params: any) {
        if (method === 'turn/steer') return Promise.reject(new Error('no active turn to steer'));
        if (method === 'thread/start' || method === 'thread/resume') return Promise.resolve({ thread: { id: 'fixture-thread', path: rollout } });
        if (method === 'turn/start') {
          starts++;
          appendFileSync(rollout, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: params.input[0].text }] } }) + '\n');
          complete = status => mock.onNotify('turn/completed', { threadId: 'fixture-thread', turn: { id: `fixture-turn-${starts}`, status } });
          return Promise.resolve({ turn: { id: `fixture-turn-${starts}` } });
        }
        return Promise.resolve({ data: [] });
      } };
    return mock as unknown as CodexServer;
  } });
  let turn = f.host.runTurn(f.sid);
  await until(() => starts === 1, 'the first Codex turn to start');
  f.message('refused-steer');
  f.host.tick();
  await until(() => !!f.h.session(f.sid).prompt?.includes('refused-steer'), 'the refused steer to fall back to the next turn');
  assert.equal(f.one('refused-steer').state, 'waiting', 'a refused steer queued for another turn is still waiting');
  complete('completed');
  await turn;
  assert.equal(f.h.session(f.sid).status, 'queued');
  assert.equal(f.one('refused-steer').state, 'waiting', 'still waiting between turns');
  turn = f.host.runTurn(f.sid);
  await until(() => starts === 2, 'the next turn to start');
  await until(() => f.one('refused-steer').state === 'received', 'the next turn to take it in');
  const live = f.one('refused-steer');
  assert.equal(live.entry, null);
  assert.equal(live.live_key, 'fixture-thread:2', 'the running turn\'s live tail line that carried it');
  complete('completed');
  await turn;
  const saved = f.one('refused-steer');
  assert.equal(saved.live_key, null);
  const record = recordsFor(f.h.context).recordView(f.sid);
  assert.ok(saved.entry && (record[saved.entry - 1] as any).text.includes('refused-steer'), 'the /record entry of the turn that carried it');
  assert.ok(!(record[saved.entry - 1] as any).text.includes('initial work'), 'not the first turn\'s prompt');
  // A compaction that copies the message keeps the notice at its original entry, shown once.
  const kept = (record[saved.entry - 1] as any).text;
  appendFileSync(rollout, JSON.stringify({ type: 'compacted', payload: { message: '', replacement_history: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: kept }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'summary' }] }] } }) + '\n');
  f.records.captureCodex(f.sid, 'fixture-thread', rollout);
  const compacted = f.one('refused-steer');
  assert.deepEqual([compacted.entry, compacted.live_key, compacted.compacted], [saved.entry, null, undefined], 'still placed at its entry after a compaction');
  assert.equal(f.records.recordView(f.sid).filter((t: any) => t.text === kept).length, 1, 'the replacement copy is not shown again');
  await f.host.stop(); f.h.db.raw.close();
  ok('Codex: a refused steer waits for the next turn; received at its start, in the live tail and then the saved record, also after a compaction');
}

// ── Visibility, session targeting, ended sessions and the change token ──
{
  const f = fixture('claude');
  const { h, sid, boss, lead, peer, agent } = f;
  f.message('ticket-notice');
  const rid = h.db.insert(`INSERT INTO requests (asker_id,to_id,situation,question,created_at) VALUES (?,?,?,?,?)`, boss, agent, 's', 'q', new Date().toISOString());
  h.emit({ type: 'decision.requested', entity: ['request', rid], actor: boss, notify: [agent], summary: 'decision-notice' });
  h.emit({ type: 'session.input', entity: ['session', sid], actor: boss, notify: [agent], summary: 'typed-here' });
  h.emit({ type: 'session.input', entity: ['session', sid + 1000], actor: boss, notify: [agent], summary: 'typed-elsewhere' });
  const texts = (viewer: number) => f.list(viewer).notices.map((x: any) => x.text);
  assert.deepEqual(texts(boss), ['ticket-notice', 'decision-notice', 'typed-here'], 'a human sees them all, typed input only on its own session');
  assert.deepEqual(texts(agent), ['ticket-notice', 'decision-notice', 'typed-here'], 'the agent sees its own');
  assert.deepEqual(texts(lead), ['ticket-notice', 'typed-here'], 'a manager who may not read the request does not see its notice');
  assert.deepEqual(texts(peer), [], 'another agent sees none, and nothing is redacted in their place');
  assert.equal(f.one('typed-here').kind, 'typed');
  // limit and more count only what the viewer may see
  const page = f.list(lead, { limit: 1 });
  assert.deepEqual([page.more, page.notices.map((x: any) => x.text)], [true, ['typed-here']]);
  // the change token follows what this viewer is shown, so it moves when visibility changes
  const before = f.list(lead);
  assert.equal(f.list(lead, { since: before.version }).unchanged, true);
  h.db.run('UPDATE staff SET manager_id=NULL WHERE id=?', agent);
  const after = f.list(lead, { since: before.version });
  assert.equal(after.unchanged, undefined, 'losing access changes the version');
  assert.deepEqual(after.notices, []);
  // an ended session lists only what its runtime received; what still waits belongs to the agent's current session
  const ticketNotice = f.one('ticket-notice').id;
  h.receiveNotices([ticketNotice], sid, null);
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", sid);
  assert.deepEqual(texts(boss), ['ticket-notice']);
  assert.deepEqual([f.one('ticket-notice').state, f.one('ticket-notice').entry], ['received', null]);
  const waitingOnEnded = f.list(boss, { state: 'waiting' });
  assert.deepEqual([waitingOnEnded.notices, waitingOnEnded.more], [[], false], 'nothing waits on an ended session');
  assert.deepEqual(f.list(boss, { state: 'received' }).notices.map((x: any) => x.text), ['ticket-notice']);
  assert.throws(() => f.list(boss, { state: 'all' }), /state must be/);
  assert.throws(() => f.list(boss, { limit: 201 }), /limit must be/);
  await f.host.stop(); h.db.raw.close();
  ok('each notice is shown only to a viewer who may read it; typed input stays on its session; ended sessions list received ones');
}

// ── Placement reads the saved record once: an entry saved after that read is not yet placed, never taken for compacted ──
{
  const f = fixture('claude');
  f.message('saved-during-read');
  const id = f.one('saved-during-read').id;
  f.h.receiveNotices([id], f.sid, { runtime: 'claude', uuid: 'late-uuid' });
  const save = () => f.records.appendClaude(f.sid, 'fixture-native', [{ type: 'user', uuid: 'late-uuid', message: { role: 'user', content: 'saved-during-read' } }]);
  const during = f.records.noticeLandings(f.sid, false, [{ id, ref: { runtime: 'claude', uuid: 'late-uuid' } }], save).get(id);
  assert.deepEqual(during, { entry: null, live_key: null }, 'saved after the read: not in the record yet, not compacted');
  const placed = f.one('saved-during-read').entry;
  assert.equal((f.records.recordView(f.sid)[placed - 1] as any).text, 'saved-during-read', 'the next read places it');
  await f.host.stop(); f.h.db.raw.close();
  ok('a capture landing during placement is read as not yet saved, never as compacted');
}

// ── Gemini: no acceptance signal, so the prompt's notices are received when the turn ends without handing it back, each at the
//    user entry its own turn wrote ──
{
  const { agent: acpAgent, methods } = await import('@agentclientprotocol/sdk');
  const CONFIG: any = [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }];
  let during: any, f!: ReturnType<typeof fixture>, label = '';
  const fake = () => acpAgent({ name: 'fake-agy' })
    .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } }, authMethods: [] }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: 'acp-1', configOptions: CONFIG }))
    .onRequest(methods.agent.session.resume, () => ({ configOptions: CONFIG }))
    .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: CONFIG }))
    .onNotification(methods.agent.session.cancel, () => {})
    .onRequest(methods.agent.session.prompt, async ctx => {
      during = f.one(label);
      await ctx.client.notify(methods.client.session.update, { sessionId: ctx.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `answered ${label}` } } });
      return { stopReason: 'end_turn' };
    });
  f = fixture('gemini', { gemini: () => { let exit!: () => void; const exited = new Promise<void>(r => { exit = r; }); return { target: fake(), kill: () => exit(), exited, stderr: () => '' }; },
    agyQuota: async () => ({ buckets: {} }) });
  const view = () => recordsFor(f.h.context).recordView(f.sid) as any[];
  for (const text of ['gemini-first', 'gemini-second']) {
    label = text;
    f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", f.sid);
    f.message(text);
    f.host.tick();
    assert.equal(f.one(text).state, 'waiting');
    await f.host.runTurn(f.sid);
    assert.equal(f.h.session(f.sid).error, null, String(f.h.session(f.sid).error));
    assert.equal(during.state, 'waiting', 'Gemini reports no acceptance while the turn runs');
    const got = f.one(text);
    assert.equal(got.state, 'received');
    assert.equal(view()[got.entry - 1].role, 'user');
    assert.match(view()[got.entry - 1].text, new RegExp(text), 'the user entry of the turn that carried it');
  }
  await f.host.stop(); f.h.db.raw.close();
  ok('Gemini: received when the turn ends, placed at the user entry its own turn wrote');
}

// ── Coordinated provider: a steer it accepts is received without a placement; one it refuses waits for the next turn ──
{
  const { realpathSync } = await import('node:fs');
  const { createFreshProviderHarness } = await import('../src/provider-entry.ts');
  const h = createFreshProviderHarness(realpathSync.native(mkdtempSync(join(tmpdir(), 'notice-coordinated-'))), 'alpha', 'alpha');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' }).id;
  const acct = h.defineAccount({ name: 'fixture', provider: 'claude', kind: 'default' });
  h.setAccountUsage(acct.id, { ok: true, checked_at: new Date().toISOString(), models: [{ id: 'claude-sonnet-5-5' }],
    windows: [{ key: 'test', label: 'Test', used_pct: 20, resets_at: new Date(Date.now() + 3600000).toISOString() }] });
  const agent = h.hire({ handle: 'agent', kind: 'agent', position: 'worker' }).id; h.setStaff('agent', { account: 'fixture', model: 'claude-sonnet-5-5' });
  const sid = h.queuePrompt(agent, 'original');
  const message = (summary: string) => h.emit({ type: 'test.input', entity: ['ticket', 1], actor: boss, notify: [agent], urgent: true, summary });
  const one = (text: string) => (h.sessionNotices(boss, sid) as any).notices.find((x: any) => x.text === text);
  let accept = true, host!: InstanceType<typeof Host>;
  const seen: Record<string, any> = {};
  const entry = { mode: 'disposable-in-process' as const,
    turn: async (_pin: unknown, controls: any) => {
      controls.onLive({ abort() {}, steer: async () => accept });
      message('coordinated-accepted');
      host.tick();
      await until(() => one('coordinated-accepted').state === 'received', 'the accepted steer');
      seen.accepted = one('coordinated-accepted');
      accept = false;
      message('coordinated-refused');
      host.tick();
      await until(() => !!h.session(sid).prompt?.includes('coordinated-refused'), 'the refused steer to fall back');
      seen.refused = one('coordinated-refused');
      return { kind: 'completed' as const, value: {} };
    },
    probe: async () => ({ kind: 'denied' as const, reason: 'fixture' }) };
  host = new Host(h, { coordinated: entry as never, maxConcurrent: 0, debounceMs: 0, log: () => {} });
  host['usageDue'] = Infinity; host['clockDue'] = Infinity;
  await host.runTurn(sid);
  assert.deepEqual([seen.accepted.state, seen.accepted.entry, seen.accepted.live_key, seen.accepted.compacted], ['received', null, null, undefined],
    'accepted with no placement: the client shows it at the tail');
  assert.equal(seen.refused.state, 'waiting');
  assert.equal(one('coordinated-refused').state, 'waiting', 'still waiting after the turn, in the next turn\'s prompt');
  h.db.raw.close();   // a coordinated host refuses a clean stop once a provider turn completed
  ok('coordinated provider: accepted steer received without placement; refused steer waits for the next turn');
}

rmSync(root, { recursive: true, force: true, maxRetries: 3 });
console.log(`all ${checks} notice delivery checks passed`);
