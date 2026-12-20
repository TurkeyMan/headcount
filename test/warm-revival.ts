// A revival soon after retirement continues the worker's last session (same home and native session); later it starts fresh.
// Disposable profiles and a fixture app-server: no real runtime or profile is touched.
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { agent, methods, RequestError } from '@agentclientprotocol/sdk';
import type { CodexServer } from '../src/accounts.ts';
import type { WorkerBackends } from '../src/host.ts';
const fixture = mkdtempSync(join(import.meta.dirname, 'warm-revival-fixture-'));
process.env.HARNESS_HOME = fixture;
delete process.env.HARNESS_WORKER_WORKDIRS;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { heldForRevival, REVIVAL_HOLD_MS, HOME_GRACE_MS, sweepHomes } = await import('../src/home-cleanup.ts');
const { ARCHIVE_DELAY_MS } = await import('../src/thread-archive.ts');
const { nativeSessionProfile } = await import('../src/native-session-profile.ts');

const h = new Harness(new DB(join(fixture, 'main.db')));
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
const profile = join(fixture, 'profile'), moved = join(fixture, 'profile-moved'), other = join(fixture, 'profile-other');
for (const dir of [profile, moved, other]) mkdirSync(dir);
h.defineAccount({ name: 'codex', provider: 'codex', kind: 'config_dir', value: profile });
h.defineAccount({ name: 'codex-other', provider: 'codex', kind: 'config_dir', value: other });
seedModelCatalog(h, 'codex', 'gpt-6.1-sol', 'gpt-6.1-terra');
seedModelCatalog(h, 'codex-other', 'gpt-6.1-sol');
const claudeDir = join(fixture, 'claude-profile');
mkdirSync(claudeDir);
h.defineAccount({ name: 'claude', provider: 'claude', kind: 'config_dir', value: claudeDir });
seedModelCatalog(h, 'claude', 'claude-sonnet-5-5');
// Antigravity runs only on the machine's own sign-in; the fake agent below never touches its profile.
h.defineAccount({ name: 'gem', provider: 'gemini', kind: 'default' });
seedModelCatalog(h, 'gem', 'gemini-4-neon');
const lead = h.hire({ handle: 'lead', kind: 'human' });

let count = 0, nonce = 0;
async function test(name: string, fn: () => void | Promise<void>) { await fn(); console.log(`PASS ${++count} ${name}`); }

type Call = { method: string; params: any; home?: string };
const calls: Call[] = [];
const codex = (options: { env: Record<string, string | undefined> }) => {
  let exit!: () => void, current = '';
  const home = options.env.CODEX_HOME;
  const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
    async request(method: string, params: any) {
      calls.push({ method, params, home });
      if (method === 'thread/start') return { thread: { id: current = `thread-${++nonce}` } };
      if (method === 'thread/resume') return { thread: { id: current = params.threadId } };
      if (method === 'turn/start') { setTimeout(() => mock.onNotify('turn/completed', { threadId: current, turn: { id: 'turn', status: 'completed' } }), 0); return { turn: { id: 'turn' } }; }
      return { data: [] };
    } };
  return mock as unknown as CodexServer;
};
/** Claude: the Agent SDK's query, answering at once and reporting the session it resumed (or a new one). */
const claudeCalls: { resume?: string; cwd: string; config?: string }[] = [];
let claudeN = 0;
const query = (({ options, prompt }: any) => (async function* () {
  claudeCalls.push({ resume: options.resume, cwd: options.cwd, config: options.env?.CLAUDE_CONFIG_DIR });
  const input = (await prompt[Symbol.asyncIterator]().next()).value;
  const sid = options.resume ?? `00000000-0000-4000-8000-${String(++claudeN).padStart(12, '0')}`;
  yield { type: 'system', subtype: 'init', model: options.model, session_id: sid };
  yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', user_message_uuids: [input.uuid] };
})()) as WorkerBackends['query'];

/** Antigravity: an in-process ACP agent that knows the sessions it created. */
const acpCalls: { method: string; params: any }[] = [];
const known = new Set<string>();
let acpN = 0;
const ACP_CONFIG: any = [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }];
const gemini = () => {
  let exit!: () => void;
  const exited = new Promise<void>(r => { exit = r; });
  const target = agent({ name: 'fake-agy' })
    .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } }, authMethods: [] }))
    .onRequest(methods.agent.session.new, ({ params }) => { acpCalls.push({ method: 'session/new', params }); const id = `acp-${++acpN}`; known.add(id); return { sessionId: id, configOptions: ACP_CONFIG }; })
    .onRequest(methods.agent.session.resume, ({ params }) => {
      acpCalls.push({ method: 'session/resume', params });
      if (!known.has(params.sessionId)) throw RequestError.sessionNotFound(params.sessionId);
      return { configOptions: ACP_CONFIG };
    })
    .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: ACP_CONFIG }))
    .onNotification(methods.agent.session.cancel, () => {})
    .onRequest(methods.agent.session.prompt, async ctx => {
      await ctx.client.notify(methods.client.session.update, { sessionId: ctx.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } });
      return { stopReason: 'end_turn' };
    });
  return { target, kill: () => exit(), exited, stderr: () => '' };
};

const host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex, query, gemini, agyQuota: async () => ({ buckets: {} }) } });

/** A temporary worker that has done one turn and ended its session (which retires it). */
async function retired(account = 'codex', model = 'gpt-6.1-sol') {
  const w = h.hire({ handle: `w-${++nonce}`, kind: 'agent', position: 'coder', manager: 'lead' });
  h.setStaff(w.handle, { account, model });
  const sid = h.queuePrompt(w.id, 'Do the job', { position: 'coder' });
  await host.runTurn(sid);
  const s = h.session(sid);
  assert.equal(s.error, null);
  assert.ok(s.home_dir && existsSync(s.home_dir));
  assert.equal(s.native_profile, nativeSessionProfile(h.account(account)));
  h.closeSession(sid, 'Finished the job.');
  assert.equal(h.staff(w.id).status, 'retired');
  return { w, sid, thread: s.sdk_session_id!, home: s.home_dir! };
}
const dm = (handle: string, message = 'How did the job go?') => h.openConversation({ by: lead.id, members: [handle], message });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

await test('one hold covers both the home and the Codex archive', () => {
  assert.equal(REVIVAL_HOLD_MS, 60 * 60_000);
  assert.equal(ARCHIVE_DELAY_MS, REVIVAL_HOLD_MS);
});

await test('a revival within the hold continues the same session, home and native thread', async () => {
  const { w, sid, thread, home } = await retired();
  assert.ok(heldForRevival(h, h.session(sid)));
  // The home outlives the ordinary grace while held.
  assert.deepEqual(sweepHomes(h, Date.now() + HOME_GRACE_MS + 60_000).removed, []);
  assert.ok(existsSync(home));

  dm(w.handle);
  assert.equal(h.staff(w.id).status, 'active');
  assert.equal(h.activeSession(w.id)!.id, sid, 'no new session');
  const s = h.session(sid);
  assert.equal(s.status, 'queued');
  assert.equal(s.ended_at, null);
  assert.match(s.prompt!, new RegExp(`continues your previous session S-${sid}`));
  assert.match(h.db.get<{ summary: string }>("SELECT summary FROM events WHERE type='staff.revived' AND entity_id=? ORDER BY id DESC", w.id)!.summary,
    new RegExp(`continuing S-${sid}`));
  assert.deepEqual(h.db.all("SELECT archive FROM native_threads WHERE thread_id=?", thread).map(r => ({ ...r })), [{ archive: null }], 'its archive is cancelled');

  calls.length = 0;
  await host.runTurn(sid);
  assert.equal(h.session(sid).error, null);
  assert.deepEqual(calls.filter(c => c.method.startsWith('thread/')).map(c => [c.method, c.params.threadId, c.params.cwd]),
    [['thread/resume', thread, home]], 'resumes the same thread in the same home');
  assert.equal(h.session(sid).sdk_session_id, thread);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions WHERE staff_id=?', w.id)!.n, 1);
});

await test('Claude: a revival within the hold resumes the same native session in the same home', async () => {
  const { w, sid, thread, home } = await retired('claude', 'claude-sonnet-5-5');
  assert.equal(claudeCalls.at(-1)!.resume, undefined, 'the first turn started a new session');
  dm(w.handle);
  assert.equal(h.activeSession(w.id)!.id, sid);
  await host.runTurn(sid);
  assert.equal(h.session(sid).error, null);
  assert.deepEqual({ ...claudeCalls.at(-1)!, config: undefined }, { resume: thread, cwd: home, config: undefined });
  assert.equal(h.session(sid).sdk_session_id, thread);
});

await test('Antigravity: a revival within the hold resumes the same ACP session in the same home', async () => {
  const { w, sid, thread, home } = await retired('gem', 'gemini-4-neon');
  assert.equal(acpCalls.at(-1)!.method, 'session/new');
  dm(w.handle);
  assert.equal(h.activeSession(w.id)!.id, sid);
  acpCalls.length = 0;
  await host.runTurn(sid);
  assert.equal(h.session(sid).error, null);
  const opened = acpCalls.filter(c => c.method === 'session/new' || c.method === 'session/resume');
  assert.deepEqual(opened.map(c => [c.method, c.params.sessionId, c.params.cwd]), [['session/resume', thread, home]]);
  assert.equal(h.session(sid).sdk_session_id, thread);
});

for (const switched of [false, true]) await test(`a profile edited between the revival and its turn never receives the old thread${switched ? ', even with a model change pending on the same account' : ''}: a new one carries the history`, async () => {
  const { w, sid, thread } = await retired();
  dm(w.handle);
  assert.equal(h.activeSession(w.id)!.id, sid, 'continued while the profile still matched');
  h.db.run('UPDATE accounts SET value=? WHERE name=?', moved, 'codex');
  if (switched) h.requestSwitch(lead.id, `S-${sid}`, { model: 'gpt-6.1-terra' });
  try {
    calls.length = 0;
    await host.runTurn(sid);
    const s = h.session(sid);
    assert.equal(s.error, null);
    assert.ok(!calls.some(c => c.params?.threadId === thread), 'the old thread id is never sent');
    assert.deepEqual(calls.filter(c => c.method.startsWith('thread/') && c.method !== 'thread/inject_items').map(c => [c.method, c.home]), [['thread/start', moved]]);
    assert.notEqual(s.sdk_session_id, thread);
    assert.equal(s.native_profile, nativeSessionProfile(h.account('codex')));
    assert.match(calls.find(c => c.method === 'turn/start')!.params.input[0].text, /different profile than your session ran in/);
    if (switched) assert.equal(s.model, 'gpt-6.1-terra', 'the requested model still applies');
  } finally { h.db.run('UPDATE accounts SET value=? WHERE name=?', profile, 'codex'); }
});

await test('an assignment within the hold continues the session on the new ticket', async () => {
  const { w, sid } = await retired();
  const tid = h.createTicket({ by: lead.id, title: 'Follow-up' });
  h.updateTicket(tid, lead.id, { assignee: w.handle });
  assert.equal(h.activeSession(w.id)!.id, sid);
  assert.equal(h.session(sid).ticket_id, tid);
});

await test('after the hold the home is removed and a revival starts fresh, as before', async () => {
  const { w, sid, home } = await retired();
  h.db.run('UPDATE sessions SET ended_at=? WHERE id=?', ago(REVIVAL_HOLD_MS + 60_000), sid);
  assert.equal(heldForRevival(h, h.session(sid)), false);
  assert.deepEqual(sweepHomes(h).removed, [home]);
  dm(w.handle);
  const fresh = h.activeSession(w.id)!;
  assert.notEqual(fresh.id, sid);
  assert.equal(fresh.sdk_session_id, null);
  assert.match(fresh.prompt!, new RegExp(`Earlier session: S-${sid}.*have ended`));
  assert.equal(h.session(sid).status, 'done');
});

await test('a session is not continued when its account points elsewhere, is disabled, or its thread was archived', async () => {
  const cases: [string, (sid: number, thread: string) => void, () => void][] = [
    ['profile moved', () => h.db.run('UPDATE accounts SET value=? WHERE name=?', moved, 'codex'), () => h.db.run('UPDATE accounts SET value=? WHERE name=?', profile, 'codex')],
    // A disabled account also blocks a fresh start for a worker pinned to it, so this worker is moved to another account first.
    ['account disabled', sid => { h.db.run("UPDATE accounts SET disabled_at=? WHERE name='codex'", ago(0)); h.setStaff(h.staff(h.session(sid).staff_id).handle, { account: 'codex-other', model: 'gpt-6.1-sol' }); },
      () => h.db.run("UPDATE accounts SET disabled_at=NULL WHERE name='codex'")],
    ['thread archived', (_sid, thread) => h.db.run("UPDATE native_threads SET archive='archived' WHERE thread_id=?", thread), () => {}],
    ['home gone', sid => rmSync(h.session(sid).home_dir!, { recursive: true, force: true }), () => {}],
    ['no recorded profile', sid => h.db.run('UPDATE sessions SET native_profile=NULL WHERE id=?', sid), () => {}],
  ];
  for (const [why, change, undo] of cases) {
    const { w, sid, thread } = await retired();
    change(sid, thread);
    try {
      dm(w.handle);
      assert.notEqual(h.activeSession(w.id)!.id, sid, why);
      assert.equal(h.session(sid).status, 'done', why);
    } finally { undo(); }
  }
});

await test('the idle sweep retires an idle worker but keeps its home, and a DM then continues that session', async () => {
  const w = h.hire({ handle: `w-${++nonce}`, kind: 'agent', position: 'coder', manager: 'lead' });
  h.setStaff(w.handle, { account: 'codex', model: 'gpt-6.1-sol' });
  const sid = h.queuePrompt(w.id, 'Do the job', { position: 'coder' });
  await host.runTurn(sid);
  assert.equal(h.session(sid).status, 'idle');
  h.db.run('UPDATE sessions SET updated_at=? WHERE id=?', ago(2 * 86_400_000), sid);
  const sweeper = new Host(h, { accountProbes: false, log: () => {}, backends: { codex }, idleSweepMs: 60_000 });
  sweeper.tick();
  await sweeper.stop(5_000);
  assert.equal(h.session(sid).status, 'done');
  assert.equal(h.staff(w.id).status, 'retired');
  assert.ok(existsSync(h.session(sid).home_dir!), 'the home is held');
  dm(w.handle);
  assert.equal(h.activeSession(w.id)!.id, sid);
});

await test('only the newest session of a plainly retired worker is held', async () => {
  const { w, sid } = await retired();
  h.db.run("UPDATE staff SET admin_retired_at=? WHERE id=?", ago(0), w.id);
  assert.equal(heldForRevival(h, h.session(sid)), false, 'administrative retirement never revives');
  const b = await retired();
  h.db.insertSession(`INSERT INTO sessions (staff_id,position_id,status,created_at,updated_at,ended_at) VALUES (?,?,'done',?,?,?)`,
    b.w.id, h.position('coder').id, ago(0), ago(0), ago(0));
  assert.equal(heldForRevival(h, h.session(b.sid)), false, 'a later session supersedes it');
});

h.db.raw.close();
rmSync(fixture, { recursive: true, force: true });
console.log(`Warm revival: ${count} model-free groups PASS. Codex, Claude and Antigravity fixtures; no real runtime.`);
