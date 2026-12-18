// Gemini (agy) sessions in the session record: live ACP turns, history replayed into a fork, record_read, and a lost agy
// session restored from the record. Disposable fixtures only: the agent is an in-process fake built with the ACP library.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent, methods, RequestError } from '@agentclientprotocol/sdk';

const dir = mkdtempSync(join(tmpdir(), 'harness-gemini-records-'));
process.env.HARNESS_HOME = dir;
delete process.env.HARNESS_COMPANY; delete process.env.HARNESS_SESSION; delete process.env.HARNESS_TOKEN; delete process.env.HARNESS_ACCOUNT;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { Host } = await import('../src/host.ts');
const { acpRecorder } = await import('../src/gemini-runtime.ts');
const { recordsFor } = await import('../src/records.ts');
const { callTool } = await import('../src/tools.ts');
const { nativeSessionProfile } = await import('../src/native-session-profile.ts');
import type { WorkerBackends } from '../src/host.ts';
import type { CodexServer } from '../src/accounts.ts';

// ── the recorder: ACP updates become visible entries ──
{
  const r = acpRecorder('harness_bridge');
  r.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Look at ' } });
  r.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'T-1' } });
  r.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private reasoning' } });
  r.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking' } });
  r.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' now.' } });
  r.update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'MCP Tool ticket_get', name: 'call_mcp_tool', status: 'pending',
    rawInput: { ServerName: 'harness_bridge', ToolName: 'ticket_get', Arguments: { ticket: 'T-1' } } });
  r.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress' });
  assert.equal(r.take().length, 2, 'the texts are complete once a call starts; the call waits for its result');
  r.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'T-1 open' } }] });
  r.update({ sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'Run ls', name: 'run_command', status: 'pending', rawInput: { CommandLine: 'ls' } });
  r.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'failed', rawOutput: { error: 'denied' } });
  r.update({ sessionUpdate: 'tool_call', toolCallId: 'c3', title: 'Other', name: 'call_mcp_tool', rawInput: { ServerName: 'other', ToolName: 'x', Arguments: {} } });
  r.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
  assert.deepEqual(r.drain(), [
    { role: 'assistant', kind: 'call', id: 'c1', name: 'harness.ticket_get', input: '{"ticket":"T-1"}' },
    { role: 'tool', kind: 'result', id: 'c1', name: 'harness.ticket_get', output: 'T-1 open' },
    { role: 'assistant', kind: 'call', id: 'c2', name: 'run_command', input: '{"CommandLine":"ls"}' },
    { role: 'tool', kind: 'result', id: 'c2', name: 'run_command', output: '{"error":"denied"}\n[error]' },
    { role: 'assistant', kind: 'text', text: 'Done.' },
    { role: 'assistant', kind: 'call', id: 'c3', name: 'other.x', input: '{}' },
  ], 'calls carry their merged input; failures are marked; an unfinished call is kept without a result; reasoning is left out');
  console.log('PASS recorder: chunks joined per side, MCP calls named server.tool, results on completion, reasoning not recorded');
}

const h = new Harness(new DB(join(dir, 'harness.db')));
const records = recordsFor(h.context);
try {
  h.ensureDefaultAccounts();
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker' });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  const boss = h.staff('boss').id;
  const gem = h.defineAccount({ name: 'gem-b', provider: 'gemini', kind: 'default' });
  h.setAccountUsage(gem.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: 'gemini-4-neon' }] });
  h.hire({ handle: 'gw', kind: 'agent', position: 'worker' });
  h.setStaff('gw', { account: gem.name, model: 'gemini-4-neon' });

  const CONFIG: any = [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }];
  type Seen = { method: string; params: any };
  const seen: Seen[] = [];
  const known = new Set<string>();
  let script: (client: any, sessionId: string) => Promise<any> = async () => ({ stopReason: 'end_turn' });
  let forkReplay: (client: any, source: string, fork: string) => Promise<void> = async () => {};
  let n = 0;
  let newConfig = CONFIG;
  const fakeAgent = () => agent({ name: 'fake-agy' })
    .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } }, authMethods: [] }))
    .onRequest(methods.agent.session.new, ({ params }) => { seen.push({ method: 'session/new', params }); const id = `acp-${++n}`; known.add(id); return { sessionId: id, configOptions: newConfig }; })
    .onRequest(methods.agent.session.resume, ({ params }) => {
      seen.push({ method: 'session/resume', params });
      if (!known.has(params.sessionId)) throw RequestError.sessionNotFound(params.sessionId);
      return { configOptions: CONFIG };
    })
    .onRequest('session/fork' as any, (p: any) => p, async (ctx: any) => {
      seen.push({ method: 'session/fork', params: ctx.params });
      if (ctx.params.sessionId === 'missing-source') throw RequestError.sessionNotFound(ctx.params.sessionId);
      const id = `fork-${++n}`; known.add(id);
      await forkReplay(ctx.client, ctx.params.sessionId, id);
      return { sessionId: id, configOptions: CONFIG };
    })
    .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: CONFIG }))
    .onNotification(methods.agent.session.cancel, () => {})
    .onRequest(methods.agent.session.prompt, async ctx => { seen.push({ method: 'session/prompt', params: ctx.params }); return script(ctx.client, ctx.params.sessionId); });
  let claudeHistory: unknown;
  let targetPrompt: unknown;
  let injected: unknown[] = [];
  let refuseInjection = false, threadCount = 0;
  const backends: WorkerBackends = {
    query: (({ options, prompt }: any) => (async function* () {
      claudeHistory = await options.sessionStore.load({ sessionId: options.resume });
      const input = (await prompt[Symbol.asyncIterator]().next()).value;
      targetPrompt = input.message.content;
      yield { type: 'system', subtype: 'init', model: options.model, session_id: options.resume };
      yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [input.uuid] };
    })()) as WorkerBackends['query'],
    codex: () => {
      let exit!: () => void;
      const app = {
        onNotify: (_method: string, _params: object) => {},
        async init() {},
        exited: new Promise<void>(resolve => { exit = resolve; }),
        kill: () => exit(),
        async request(method: string, params: { threadId?: string; items?: unknown[]; input?: unknown }) {
          if (method === 'thread/start') return { thread: { id: `codex-${++threadCount}` } };
          if (method === 'thread/inject_items') {
            if (refuseInjection) throw new Error('fixture refused injection');
            injected = params.items!;
          }
          if (method === 'turn/start') {
            targetPrompt = params.input;
            setTimeout(() => app.onNotify('turn/completed', { threadId: params.threadId, turn: { id: 'turn', status: 'completed' } }), 0);
            return { turn: { id: 'turn' } };
          }
          return {};
        },
      };
      return app as unknown as CodexServer;
    },
    gemini: () => {
      let exit!: () => void;
      const exited = new Promise<void>(r => { exit = r; });
      return { target: fakeAgent(), kill: () => exit(), exited, stderr: () => '' };
    },
    agyQuota: async () => ({ buckets: {} }),
  };
  const host = new Host(h, { backends, log: () => {} });
  const prepare = (id: number) => {
    const s = h.session(id);
    if (!s.home_dir) { const home = join(dir, `home-${id}`); mkdirSync(home, { recursive: true }); h.db.run('UPDATE sessions SET home_dir=? WHERE id=?', home, id); }
    h.db.run(`UPDATE sessions SET runtime='gemini', account_id=?, model=?, token=COALESCE(token,'fixture-token') WHERE id=?`, gem.id, 'gemini-4-neon', id);
  };
  const turn = async (prompt: string) => {
    const id = h.queuePrompt(h.staff('gw').id, prompt, { position: 'worker' });
    prepare(id);
    await host.runTurn(id);
    return h.session(id);
  };
  const send = (client: any, sessionId: string, update: object) => client.notify(methods.client.session.update, { sessionId, update });
  const bridgeOf = () => seen.filter(x => x.method === 'session/new' || x.method === 'session/resume' || x.method === 'session/fork').at(-1)!.params.mcpServers[0].name;
  const reply = (answer: string) => async (client: any, sid: string) => {
    await send(client, sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking privately' } });
    await send(client, sid, { sessionUpdate: 'tool_call', toolCallId: `call-${answer}`, title: 'MCP Tool inbox', name: 'call_mcp_tool', status: 'pending',
      rawInput: { ServerName: bridgeOf(), ToolName: 'inbox', Arguments: { limit: 5 } } });
    await send(client, sid, { sessionUpdate: 'tool_call_update', toolCallId: `call-${answer}`, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'no new notices' } }] });
    await send(client, sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } });
    await send(client, sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' (done)' } });
    await send(client, 'acp-elsewhere', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'another session' } });
    return { stopReason: 'end_turn' };
  };
  const read = (session: number, args: object = {}) => callTool({ h, staffId: boss }, 'record_read', { session: `S-${session}`, ...args });

  // ── live turns are recorded as they run, and resume continues the same segment ──
  script = reply('First answer');
  const first = await turn('First task');
  assert.equal(first.error, null, String(first.error));
  assert.equal(first.sdk_session_id, 'acp-1');
  const lines = records.readRecord(first.id).filter(l => l.src === 'gemini');
  assert.ok(lines.every(l => l.nid === 'acp-1'));
  const firstPrompt = seen.find(x => x.method === 'session/prompt')!.params.prompt[0].text;
  assert.deepEqual(records.history(first.id, 'acp-1'), [
    { role: 'user', kind: 'text', text: firstPrompt },
    { role: 'assistant', kind: 'call', id: 'call-First answer', name: 'harness.inbox', input: '{"limit":5}' },
    { role: 'tool', kind: 'result', id: 'call-First answer', name: 'harness.inbox', output: 'no new notices' },
    { role: 'assistant', kind: 'text', text: 'First answer (done)' },
  ], 'the prompt sent, the call, its result and the answer; no reasoning and nothing from another session');
  assert.deepEqual(records.segments(first.id), [{ src: 'gemini', nid: 'acp-1', lines: 4 }]);
  assert.equal(records.hasSegment(first.id, 'acp-1'), true);
  script = reply('Second answer');
  h.queuePrompt(h.staff('gw').id, 'Second task', { position: 'worker' });
  await host.runTurn(first.id);
  assert.ok(seen.some(x => x.method === 'session/resume' && x.params.sessionId === 'acp-1'));
  assert.equal(records.history(first.id, 'acp-1').length, 8, 'the resumed turn adds to the same segment');
  console.log('PASS live capture: each ACP turn recorded into the session record; resume continues the segment');

  // ── record_read and the Full Record view show Gemini sessions ──
  const page = read(first.id);
  assert.match(page, new RegExp(`S-${first.id}: 8 entries`));
  assert.match(page, /#2 call harness\.inbox \{"limit":5\}/);
  assert.match(page, /#3 result harness\.inbox: no new notices/);
  assert.match(page, /#8 assistant: Second answer \(done\)/);
  assert.match(read(first.id, { find: 'Second answer (done)' }), /1 entries matching "Second answer \(done\)"[\s\S]*#8 assistant/);
  assert.equal(records.recordView(first.id).length, 8);
  console.log('PASS record_read: Gemini entries paged, numbered and searchable like other runtimes');

  // ── agy has lost the session: a new one starts from the record, its first prompt carrying the history ──
  known.delete('acp-1');
  seen.length = 0;
  script = reply('Restored answer');
  h.queuePrompt(h.staff('gw').id, 'Third task', { position: 'worker' });
  await host.runTurn(first.id);
  const restored = h.session(first.id);
  assert.equal(restored.error, null, String(restored.error));
  assert.equal(restored.sdk_session_id, 'acp-2', 'a new ACP session replaced the lost one');
  assert.equal(seen.filter(x => x.method === 'session/new').length, 1);
  const sentPrompt: string = seen.find(x => x.method === 'session/prompt')!.params.prompt[0].text;
  assert.match(sentPrompt, /^\[Earlier conversation history, restored from this session's record/);
  assert.ok(sentPrompt.includes('First answer (done)') && sentPrompt.includes('Second answer (done)'), 'the earlier answers are carried');
  assert.ok(sentPrompt.includes('[called harness.inbox {"limit":5}]'), 'tool calls are written out');
  assert.match(sentPrompt, /\[End of earlier history\. The current message follows\.\]\n\n[\s\S]*Third task/, 'the new prompt follows the history');
  assert.equal(sentPrompt.includes('record_read'), false, 'nothing was left out, so no pointer');
  assert.equal(seen.find(x => x.method === 'session/new')!.params._meta.antigravity.systemPrompt.append.includes('Earlier conversation history'), false,
    'the history goes in the prompt, not the system prompt');
  const seg2 = records.history(first.id, 'acp-2');
  assert.equal(seg2.length, 8 + 4, 'the new segment holds the restored history and its own turn');
  assert.deepEqual(seg2.slice(0, 8), records.history(first.id, 'acp-1'));
  assert.equal(seg2[8].kind === 'text' && seg2[8].role === 'user' && !seg2[8].text.includes('Earlier conversation history') && seg2[8].text.includes('Third task'), true,
    'the turn is recorded as sent by the host, without the history block');
  assert.ok(records.readRecord(first.id).some(l => l.src === 'harness' && l.e.type === 'restore' && l.e.from_nid === 'acp-1' && l.e.items === 8));
  assert.equal(records.recordView(first.id).length, 12, 'the record view shows restored history once');
  assert.match(read(first.id), new RegExp(`S-${first.id}: 12 entries`));
  // The next turn resumes the new session natively, with no history repeated.
  seen.length = 0;
  script = reply('Fourth answer');
  h.queuePrompt(h.staff('gw').id, 'Fourth task', { position: 'worker' });
  await host.runTurn(first.id);
  assert.ok(seen.some(x => x.method === 'session/resume' && x.params.sessionId === 'acp-2'));
  assert.equal(seen.find(x => x.method === 'session/prompt')!.params.prompt[0].text.includes('Earlier conversation history'), false);
  console.log('PASS restore: a lost agy session continues in a new one seeded through its first prompt; later turns resume natively');

  // ── a lost session with nothing recorded starts blank, as before ──
  h.db.run('UPDATE sessions SET sdk_session_id=? WHERE id=?', 'acp-unrecorded', first.id);
  seen.length = 0;
  script = reply('Blank answer');
  h.queuePrompt(h.staff('gw').id, 'Fifth task', { position: 'worker' });
  await host.runTurn(first.id);
  assert.equal(seen.find(x => x.method === 'session/prompt')!.params.prompt[0].text.includes('Earlier conversation history'), false);
  assert.equal(h.session(first.id).sdk_session_id, 'acp-3');
  console.log('PASS restore: with no recorded history the new session starts without a history block');

  // ── seeded text keeps the latest exchanges within its cap and points at the record for the rest ──
  const long = Array.from({ length: 30 }, (_, i) => [{ role: 'user' as const, kind: 'text' as const, text: `question ${i} ${'x'.repeat(200)}` },
    { role: 'assistant' as const, kind: 'text' as const, text: `answer ${i}` }]).flat();
  const seedText = records.seedText(long, { sessionId: 42, why: 'carried over for a test', maxChars: 2000 });
  assert.match(seedText, /The \d+ oldest exchanges were left out for length; read them with record_read \(session S-42\)/);
  assert.ok(seedText.includes('answer 29') && !seedText.includes('question 0 '), 'the most recent exchanges are kept');
  assert.ok(seedText.length < 2600);
  const huge = records.seedText([{ role: 'user', kind: 'text', text: 'y'.repeat(5000) }], { sessionId: 42, why: 'test', maxChars: 1000 });
  assert.match(huge, /more characters not carried over/, 'one exchange longer than the cap is cut rather than dropped');
  console.log('PASS seed text: capped to the latest exchanges with a record_read pointer');

  // ── importing an external agy session: the history agy replays into the fork is recorded ──
  h.hire({ handle: 'imp', kind: 'agent', position: 'worker' });
  h.setStaff('imp', { account: gem.name, model: 'gemini-4-neon' });
  const sid = h.queuePrompt(h.staff('imp').id, 'Write a readiness note', { position: 'worker' });
  prepare(sid);
  h.db.run('UPDATE sessions SET import_source=?, import_provider=?, import_profile=?, import_pending=1 WHERE id=?', 'external-1', 'gemini', nativeSessionProfile(h.account(gem.id)), sid);
  forkReplay = async (client, source, fork) => {
    assert.equal(source, 'external-1');
    await send(client, fork, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Refactor the parser' } });
    await send(client, fork, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'old reasoning' } });
    await send(client, fork, { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read parser.ts', name: 'read_file', status: 'completed', rawInput: { path: 'parser.ts' },
      content: [{ type: 'content', content: { type: 'text', text: 'export function parse() {}' } }] });
    await send(client, fork, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The parser is refactored.' } });
  };
  seen.length = 0;
  script = reply('Ready');
  await host.runTurn(sid);
  const imported = h.session(sid);
  assert.equal(imported.error, null, String(imported.error));
  assert.match(imported.sdk_session_id ?? '', /^fork-/);
  const forked = records.history(sid, imported.sdk_session_id!);
  assert.deepEqual(forked.slice(0, 4), [
    { role: 'user', kind: 'text', text: 'Refactor the parser' },
    { role: 'assistant', kind: 'call', id: 'r1', name: 'read_file', input: '{"path":"parser.ts"}' },
    { role: 'tool', kind: 'result', id: 'r1', name: 'read_file', output: 'export function parse() {}' },
    { role: 'assistant', kind: 'text', text: 'The parser is refactored.' },
  ], 'the replayed external history comes first');
  assert.ok(forked[4].kind === 'text' && forked[4].role === 'user', 'then the import turn');
  assert.deepEqual(forked.at(-1), { role: 'assistant', kind: 'text', text: 'Ready (done)' });
  const segmentMark = records.readRecord(sid).findIndex(l => l.src === 'harness' && l.e.type === 'segment');
  assert.ok(segmentMark >= 0 && segmentMark < records.readRecord(sid).findIndex(l => l.src === 'gemini'), 'the segment marker precedes its entries');
  assert.match(read(sid), /#1 user: Refactor the parser/);
  console.log('PASS fork import: history replayed by session/fork is recorded before the first turn and shown by record_read');

  // Losing a materialized fork can use both its captured replay and its own turns. If the replacement
  // cannot configure its model, the next attempt must still seed the original fork's history.
  assert.equal(imported.import_pending, 0);
  known.delete(imported.sdk_session_id!);
  seen.length = 0;
  newConfig = [];
  h.queuePrompt(h.staff('imp').id, 'Continue after losing the fork', { position: 'worker' });
  await host.runTurn(sid);
  assert.deepEqual(seen.map(x => x.method), ['session/resume', 'session/new']);
  assert.match(h.session(sid).error ?? '', /model .* is not offered/);
  assert.equal(h.session(sid).sdk_session_id, imported.sdk_session_id, 'the old fork stays bound until the seed is accepted');
  assert.equal(records.segments(sid).length, 1, 'the unused replacement gets no history');

  seen.length = 0;
  newConfig = CONFIG;
  script = reply('Continued import');
  await host.runTurn(sid);
  const recovered = h.session(sid);
  assert.equal(recovered.error, null);
  assert.match(recovered.sdk_session_id ?? '', /^acp-/);
  assert.equal(recovered.import_source, 'external-1');
  assert.deepEqual(seen.map(x => x.method), ['session/resume', 'session/new', 'session/prompt']);
  const seeded = seen.at(-1)!.params.prompt[0].text;
  assert.match(seeded, /^\[Earlier conversation history,/);
  assert.match(seeded, /Refactor the parser[\s\S]*Ready \(done\)[\s\S]*End of earlier history[\s\S]*Your last turn ended with an error/);
  assert.deepEqual(records.history(sid, recovered.sdk_session_id!).slice(0, forked.length), forked);
  console.log('PASS lost imported fork: configuration failure preserves the seed, then recovery carries the replay and import turn');


  h.hire({ handle: 'missing-import', kind: 'agent', position: 'worker' });
  h.setStaff('missing-import', { account: gem.name, model: 'gemini-4-neon' });
  const missing = h.queuePrompt(h.staff('missing-import').id, 'Import missing source', { position: 'worker' });
  prepare(missing);
  h.db.run('UPDATE sessions SET import_source=?, import_provider=?, import_profile=?, import_pending=1 WHERE id=?',
    'missing-source', 'gemini', nativeSessionProfile(h.account(gem.id)), missing);
  seen.length = 0;
  await host.runTurn(missing);
  assert.deepEqual(seen.map(x => x.method), ['session/fork']);
  assert.equal(h.session(missing).sdk_session_id, null);
  assert.equal(h.session(missing).import_pending, 1);
  assert.deepEqual(records.segments(missing), []);
  console.log('PASS pending import: a failed fork leaves the import pending and opens no blank session');

  // Exercise the actual switch tool and Host.runTurn with ACP, Claude and Codex fixtures.
  const claudeModel = 'claude-opus-5-5', codexModel = 'gpt-6-sol', geminiModel = 'gemini-4-neon';
  const switchTo = (id: number, account: string, model: string) =>
    callTool({ h, staffId: boss }, 'session_switch', { session: `S-${id}`, account, model });
  const nextTurn = async (id: number, prompt?: string) => {
    if (prompt) assert.equal(h.queuePrompt(h.session(id).staff_id, prompt, { position: 'worker' }), id);
    seen.length = 0;
    await host.runTurn(id);
    return h.session(id);
  };
  const seededPrompt = () => seen.find(x => x.method === 'session/prompt')!.params.prompt[0].text as string;
  const recordedSource = (handle: string, runtime: 'claude' | 'codex' | 'gemini', account: number, model: string) => {
    const who = h.hire({ handle, kind: 'agent', position: 'worker' });
    const id = h.queuePrompt(who.id, 'Continue the work', { position: 'worker' });
    const nid = `source-${handle}`;
    h.db.run('UPDATE sessions SET runtime=?,account_id=?,model=?,sdk_session_id=? WHERE id=?', runtime, account, model, nid, id);
    return { id, nid };
  };

  const legacy = recordedSource('legacy-agy', 'gemini', gem.id, geminiModel);
  assert.throws(() => switchTo(legacy.id, 'claude', claudeModel), /no recorded history.*session_handover/);
  assert.equal(h.switchState(h.session(legacy.id)).pending, undefined);
  assert.equal(h.session(legacy.id).sdk_session_id, legacy.nid);

  switchTo(first.id, 'claude', claudeModel);
  const onClaude = await nextTurn(first.id, 'Read what Gemini said');
  assert.equal(onClaude.error, null);
  assert.equal(onClaude.runtime, 'claude');
  assert.match(JSON.stringify(claudeHistory), /Blank answer/);
  assert.equal(seen.length, 0, 'the target never resumes the source ACP session');

  const original = recordedSource('claude-to-agy', 'claude', h.account('claude').id, claudeModel);
  const history = [
    { role: 'user' as const, kind: 'text' as const, text: 'Original Claude question' },
    { role: 'assistant' as const, kind: 'text' as const, text: 'Original Claude answer' },
  ];
  const { entries } = records.toClaudeEntries(history, { cwd: dir, nid: original.nid });
  records.appendClaude(original.id, original.nid, entries);
  switchTo(original.id, gem.name, geminiModel);
  script = async () => { throw RequestError.internalError(); };
  const rejected = await nextTurn(original.id);
  assert.match(rejected.error ?? '', /Internal error/);
  assert.equal(rejected.runtime, 'gemini');
  assert.equal(rejected.sdk_session_id, null, 'a rejected prompt cannot publish an empty ACP session');
  assert.deepEqual(h.switchState(rejected).seed, { from_nid: original.nid, mode: 'translated' });
  assert.deepEqual(records.segments(original.id).map(s => s.src), ['claude']);

  // A pending seed survives another model-setting request before the first successful turn.
  switchTo(original.id, gem.name, geminiModel);
  script = reply('Gemini continued the work');
  const onGemini = await nextTurn(original.id);
  assert.equal(onGemini.error, null);
  assert.ok(onGemini.sdk_session_id);
  assert.deepEqual(seen.map(x => x.method), ['session/new', 'session/prompt']);
  assert.match(seededPrompt(), /^\[Earlier conversation history[\s\S]*Original Claude answer[\s\S]*End of earlier history/);
  assert.ok(!seen[0].params._meta.antigravity.systemPrompt.append.includes('Earlier conversation history'));
  assert.equal(h.switchState(onGemini).seed, undefined);
  assert.deepEqual(records.history(original.id, onGemini.sdk_session_id).slice(0, history.length), history);
  assert.equal(records.recordView(original.id).filter(t => t.kind === 'text' && t.text.includes('Original Claude answer')).length, 1);

  script = reply('Gemini resumed the work');
  const resumed = await nextTurn(original.id, 'Continue natively');
  assert.equal(resumed.sdk_session_id, onGemini.sdk_session_id);
  assert.deepEqual(seen.map(x => x.method), ['session/resume', 'session/prompt']);
  assert.ok(!seededPrompt().includes('Earlier conversation history'));

  switchTo(original.id, 'codex', codexModel);
  refuseInjection = true;
  const rejectCodex = await nextTurn(original.id, 'Finish in Codex');
  assert.match(rejectCodex.error ?? '', /fixture refused injection/);
  assert.equal(rejectCodex.sdk_session_id, null);
  assert.deepEqual(h.switchState(rejectCodex).seed, { from_nid: onGemini.sdk_session_id, mode: 'translated' });
  refuseInjection = false;
  const onCodex = await nextTurn(original.id);
  assert.equal(onCodex.error, null);
  assert.equal(onCodex.runtime, 'codex');
  assert.equal(h.switchState(onCodex).seed, undefined);
  assert.match(JSON.stringify(injected), /Original Claude answer[\s\S]*Gemini continued the work[\s\S]*Gemini resumed the work/);

  // A caller can move the pending history to a different runtime after the first seed was rejected.
  for (const [runtime, model] of [['claude', claudeModel], ['codex', codexModel]] as const) {
    const source = recordedSource(`retarget-to-${runtime}`, 'claude', h.account('claude').id, claudeModel);
    const { entries } = records.toClaudeEntries(history, { cwd: dir, nid: source.nid });
    records.appendClaude(source.id, source.nid, entries);
    switchTo(source.id, gem.name, geminiModel);
    script = async () => { throw RequestError.internalError(); };
    const failed = await nextTurn(source.id);
    assert.equal(failed.error, 'Internal error');
    assert.equal(failed.sdk_session_id, null);
    assert.deepEqual(h.switchState(failed).seed, { from_nid: source.nid, mode: 'translated' });

    targetPrompt = undefined;
    if (runtime === 'claude') claudeHistory = undefined;
    else injected = [];
    assert.match(switchTo(source.id, runtime, model), /switches to/);
    const retargeted = await nextTurn(source.id);
    assert.equal(retargeted.error, null);
    assert.equal(retargeted.runtime, runtime);
    assert.ok(retargeted.sdk_session_id && retargeted.sdk_session_id !== source.nid);
    assert.equal(h.switchState(retargeted).seed, undefined);
    assert.equal(seen.length, 0, 'the rejected Gemini target was never retried');
    assert.match(JSON.stringify(runtime === 'claude' ? claudeHistory : injected), /Original Claude answer/);
    assert.match(JSON.stringify(targetPrompt), /Continue the work/, 'the unanswered input followed the seed');
  }

  const codexSource = recordedSource('codex-to-agy', 'codex', h.account('codex').id, codexModel);
  const rollout = join(dir, 'fixture-codex.jsonl');
  writeFileSync(rollout, JSON.stringify({ type: 'response_item', payload: {
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Original Codex answer' }],
  } }) + '\n');
  records.captureCodex(codexSource.id, codexSource.nid, rollout);
  switchTo(codexSource.id, gem.name, geminiModel);
  script = reply('Gemini picked up the Codex history');
  assert.equal((await nextTurn(codexSource.id)).error, null);
  assert.match(seededPrompt(), /Earlier conversation history[\s\S]*Original Codex answer/);

  // Model the recorded side of an older profile session. The machine sign-in is the runnable target.
  const profile = h.defineAccount({ name: 'fixture-profile', provider: 'gemini', kind: 'config_dir', value: join(dir, 'profile') });
  const crossSignIn = recordedSource('agy-to-agy', 'gemini', profile.id, geminiModel);
  records.appendGemini(crossSignIn.id, crossSignIn.nid, [{ role: 'assistant', kind: 'text', text: 'Previous profile answer' }]);
  h.definePosition({ slug: 'worker', title: 'Worker', exhaustion_migration: 'swap',
    worker_model_pairs: [{ account_id: gem.id, model: geminiModel }] });
  assert.equal(h.migrateExhausted(crossSignIn.id, { account_id: profile.id, reason: 'fixture quota' }).outcome, 'swap');
  const onMachine = await nextTurn(crossSignIn.id);
  assert.equal(onMachine.error, null);
  assert.equal(onMachine.account_id, gem.id);
  assert.notEqual(onMachine.sdk_session_id, crossSignIn.nid);
  assert.deepEqual(seen.map(x => x.method), ['session/new', 'session/prompt']);
  assert.match(seededPrompt(), /Earlier conversation history[\s\S]*Previous profile answer/);
  console.log('PASS switches: Gemini ↔ Claude/Codex, cross-sign-in history, retry, native resume, and round-trip retention');
} finally {
  try { (h.db as any).raw?.close?.(); } catch { /* closing */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold files briefly */ }
}
