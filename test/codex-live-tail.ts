// The live tail of a running Codex turn, read through the session record API. A fixture app-server writes a disposable rollout
// as the turn runs; no real Codex profile is touched.
import { disposableHome } from './fixtures/disposable-home.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CodexServer } from '../src/accounts.ts';
const home = disposableHome('codex-live-tail-');
process.env.HARNESS_HOME = home;
delete process.env.HARNESS_WORKER_WORKDIRS;
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { recordsFor } = await import('../src/records.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const { callTool } = await import('../src/tools.ts');

const h = new Harness();
const records = recordsFor(h.context);
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
const profile = join(home, 'profile'); mkdirSync(profile);
h.defineAccount({ name: 'codex-a', provider: 'codex', kind: 'config_dir', value: profile });
seedModelCatalog(h, 'codex-a', 'gpt-6.1-sol');
h.hire({ handle: 'lead', kind: 'human' });

let count = 0, nonce = 0;
async function test(name: string, fn: () => void | Promise<void>) { await fn(); console.log(`PASS ${++count} ${name}`); }

const item = (payload: object) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload }) + '\n';
const event = (type: string) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type } }) + '\n';
const say = (text: string) => item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (id: string, command: string) => item({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command }), call_id: id });
const result = (id: string, output: string) => item({ type: 'function_call_output', call_id: id, output });
const finished = (it: object) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: it } }) + '\n';
const exec = (id: string, code: string) => item({ type: 'custom_tool_call', name: 'exec', call_id: id, input: code });
const execDone = (id: string, text: string) => item({ type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text }] });
const mcp = (id: string, tool: string, args: object, text: string, ok = true) => finished({ type: 'McpToolCall', id, server: 'harness', tool, arguments: args,
  status: ok ? 'completed' : 'failed', result: { content: [{ type: 'text', text }], ...(ok ? {} : { isError: true }) } });

/** A fixture app-server whose turn runs until the test ends it. Its rollout is a file the test appends to. */
type Turn = { rollout: string; thread: string; started: Promise<void>; end: (status?: 'completed' | 'failed') => void };
function fakeCodex(turns: Turn[]) {
  return (_options: unknown) => {
    let exit!: () => void, current = '';
    const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
      async request(method: string, params: any) {
        if (method === 'thread/start') {
          current = `thread-${++nonce}`;
          const rollout = join(profile, `rollout-${current}.jsonl`);
          writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: current } }) + '\n');
          return { thread: { id: current, path: rollout } };
        }
        if (method === 'thread/resume') return { thread: { id: current = params.threadId, path: join(profile, `rollout-${current}.jsonl`) } };
        if (method === 'turn/start') {
          let started!: () => void;
          const turn: Turn = { rollout: join(profile, `rollout-${current}.jsonl`), thread: current, started: new Promise(r => { started = r; }),
            end: (status = 'completed') => mock.onNotify('turn/completed', { threadId: current, turn: { id: 'turn', status, ...(status === 'failed' ? { error: { message: 'fixture failure' } } : {}) } }) };
          turns.push(turn);
          setTimeout(started, 0);
          return { turn: { id: 'turn' } };
        }
        return { data: [] };
      } };
    return mock as unknown as CodexServer;
  };
}

function worker() {
  const staff = h.hire({ handle: `w-${++nonce}`, kind: 'agent', position: 'coder', manager: 'lead' });
  h.setStaff(staff.handle, { account: 'codex-a', model: 'gpt-6.1-sol' });
  return staff;
}
function queueTurn(staffId: number) {
  const id = h.queuePrompt(staffId, 'Live tail fixture', { position: 'coder' });
  const dir = join(home, `session-${id}`); mkdirSync(dir, { recursive: true });
  h.db.run('UPDATE sessions SET home_dir=?,runtime=?,account_id=?,model=?,token=? WHERE id=?', dir, 'codex', h.account('codex-a').id, 'gpt-6.1-sol', `t-${id}`, id);
  return id;
}
const waitFor = async (turns: Turn[], n: number) => { while (turns.length < n) await new Promise(r => setTimeout(r, 5)); await turns[n - 1].started; };

const web = startWeb(h, { me: 'lead', port: 0 });
type Entry = { n: number; kind: string; role: string; name: string | null; text: string };
type Live = { session: string; turn: number; thread: string; omitted: number; entries: (Omit<Entry, 'n'> & { key: string; truncated?: true })[] };
type Record = { total: number; version: string; entries: Entry[]; live: Live | null; unchanged?: true };
const record = async (sid: number, query = ''): Promise<Record> => {
  const r = await fetch(`${web.url}/api/session/S-${sid}/record${query}`);
  assert.equal(r.status, 200);
  return r.json();
};
/** Every visible text, saved then live: what a reader is shown, in order. */
const shown = (r: Record) => [...r.entries.map(e => e.text), ...(r.live?.entries ?? []).map(e => e.text)];

try {
  await test('a running turn shows its rollout before capture, in order, with stable keys across reloads; capture replaces the tail exactly once', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const sid = queueTurn(worker().id);
    const done = host.runTurn(sid);
    await waitFor(turns, 1);
    const t = turns[0];
    assert.equal(h.session(sid).status, 'running');

    appendFileSync(t.rollout, event('task_started') + say('Looking at the failing check') + call('c1', 'npm test') + event('exec_command_end'));
    const first = await record(sid);
    assert.equal(first.entries.some(e => e.text.includes('failing check')), false, 'the saved record does not hold the turn yet');
    assert.ok(first.live);
    assert.equal(first.live.session, `S-${sid}`);
    assert.equal(first.live.turn, 1);
    assert.equal(first.live.thread, t.thread);
    assert.equal(first.live.omitted, 0);
    assert.deepEqual(first.live.entries.map(e => [e.kind, e.role, e.name, e.text]),
      [['text', 'assistant', null, 'Looking at the failing check'], ['call', 'assistant', 'shell', '{"command":"npm test"}']]);

    // A reload during the turn: the same snapshot, and an unchanged version answers without a body.
    const reload = await record(sid);
    assert.deepEqual(reload.live, first.live);
    assert.deepEqual(await record(sid, `?since=${encodeURIComponent(first.version)}`), { unchanged: true, version: first.version });

    // A line still being written is not shown; earlier keys stay as they were and new ones follow in order.
    appendFileSync(t.rollout, result('c1', '3 passing') + say('All three pass') + '{"type":"response_item","payload":{"type":"mess');
    const second = await record(sid);
    assert.notEqual(second.version, first.version);
    assert.deepEqual(second.live!.entries.slice(0, 2), first.live.entries);
    assert.deepEqual(second.live!.entries.slice(2).map(e => [e.kind, e.name, e.text]), [['result', 'shell', '3 passing'], ['text', null, 'All three pass']]);
    const keys = second.live!.entries.map(e => Number(e.key.split(':').pop()));
    assert.deepEqual(keys, [...keys].sort((a, b) => a - b));
    assert.equal(new Set(keys).size, keys.length);
    appendFileSync(t.rollout, 'age","role":"assistant","content":[{"type":"output_text","text":"Pushing the fix"}]}}\n');
    assert.equal((await record(sid)).live!.entries.at(-1)!.text, 'Pushing the fix');

    t.end();
    await done;
    const after = await record(sid);
    assert.equal(after.live, null);
    const texts = ['Looking at the failing check', '{"command":"npm test"}', '3 passing', 'All three pass', 'Pushing the fix'];
    assert.deepEqual(shown(after).filter(x => texts.includes(x)), texts, 'each entry appears once, saved, in the order it was live');
    assert.equal(existsSync(records.livePath(sid)), false);
  });

  await test('a capture landing during the turn moves those lines from the tail to the record without a duplicate or a gap', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const sid = queueTurn(worker().id);
    const done = host.runTurn(sid);
    await waitFor(turns, 1);
    const t = turns[0];
    appendFileSync(t.rollout, say('step one') + say('step two'));
    assert.deepEqual(shown(await record(sid)).filter(x => x.startsWith('step')), ['step one', 'step two']);
    records.captureCodex(sid, t.thread, t.rollout);
    appendFileSync(t.rollout, say('step three'));
    const r = await record(sid);
    assert.deepEqual(r.entries.filter(e => e.text.startsWith('step')).map(e => e.text), ['step one', 'step two']);
    assert.deepEqual(r.live!.entries.map(e => e.text), ['step three']);
    t.end();
    await done;
    assert.deepEqual(shown(await record(sid)).filter(x => x.startsWith('step')), ['step one', 'step two', 'step three']);
  });

  await test('a capture and marker removal landing between the tail read and the record read leave each line shown once', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const sid = queueTurn(worker().id);
    const done = host.runTurn(sid);
    await waitFor(turns, 1);
    const t = turns[0];
    appendFileSync(t.rollout, say('race one') + say('race two'));
    // What the host does at the end of a turn, at the worst moment for one read.
    const r = records.recordWithLive(sid, true, () => { records.captureCodex(sid, t.thread, t.rollout); records.endLive(sid); });
    const texts = [...r.entries.flatMap(e => e.kind === 'text' ? [e.text] : []), ...(r.live?.entries ?? []).map(e => e.text)];
    assert.deepEqual(texts.filter(x => x.startsWith('race')), ['race one', 'race two']);
    t.end();
    await done;
  });

  await test('the entry bound applies to visible entries the record lacks, however many invisible items or saved lines precede them', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const sid = queueTurn(worker().id);
    const done = host.runTurn(sid);
    await waitFor(turns, 1);
    const t = turns[0];
    const reasoning = (n: number) => Array.from({ length: n }, () => item({ type: 'reasoning', summary: [], encrypted_content: 'x' })).join('');
    appendFileSync(t.rollout, say('before the reasoning') + reasoning(450));
    let live = (await record(sid)).live!;
    assert.deepEqual(live.entries.map(e => e.text), ['before the reasoning']);
    assert.equal(live.omitted, 0);
    let lines = '';
    for (let i = 0; i < 120; i++) lines += say(`saved ${i}`);
    appendFileSync(t.rollout, lines);
    live = (await record(sid)).live!;
    assert.equal(live.entries.length, 100);
    assert.equal(live.omitted, 21);
    records.captureCodex(sid, t.thread, t.rollout);
    appendFileSync(t.rollout, say('after the capture') + reasoning(450));
    live = (await record(sid)).live!;
    assert.deepEqual(live.entries.map(e => e.text), ['after the capture']);
    assert.equal(live.omitted, 0, 'saved lines are not counted as omitted');
    t.end();
    await done;
  });

  await test('a line too long to hold stands as a placeholder, and the lines after it keep their place', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const sid = queueTurn(worker().id);
    const done = host.runTurn(sid);
    await waitFor(turns, 1);
    const t = turns[0];
    const huge = result('c9', 'y'.repeat(5 << 20));
    appendFileSync(t.rollout, call('c9', 'cat big.log') + huge.slice(0, 3 << 20));
    assert.deepEqual((await record(sid)).live!.entries.map(e => e.text), ['{"command":"cat big.log"}'], 'an incomplete line waits');
    appendFileSync(t.rollout, huge.slice(3 << 20) + say('after the big output'));
    const live = (await record(sid)).live!;
    assert.deepEqual(live.entries.map(e => [e.kind, e.truncated ?? false]), [['call', false], ['result', true], ['text', false]]);
    assert.equal(live.entries[2].text, 'after the big output');
    const keys = live.entries.map(e => Number(e.key.split(':').pop()));
    assert.deepEqual(keys, [keys[0], keys[0] + 1, keys[0] + 2]);
    // A nested action's event too long to hold also stands as a placeholder; a long mirrored event does not.
    appendFileSync(t.rollout, mcp('exec-big', 'kb_read', { slug: 'kb:big' }, 'z'.repeat(5 << 20))
      + finished({ type: 'AgentMessage', id: 'msg-big', content: [{ type: 'Text', text: 'z'.repeat(5 << 20) }] }) + say('after the big event'));
    assert.deepEqual((await record(sid)).live!.entries.slice(3).map(e => [e.kind, e.truncated ?? false, e.text.slice(0, 19)]),
      [['result', true, '[Too large to show '], ['text', false, 'after the big event']]);
    t.end();
    await done;
    const saved = (await record(sid)).entries.filter(e => e.kind === 'result' && e.name === 'shell');
    assert.equal(saved.at(-1)!.text.length, 5 << 20, 'the saved record keeps the whole output');
  });

  await test('actions nested in an exec stand as matched calls and results, live and saved alike, once each and in order', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const w = worker(), sid = queueTurn(w.id);
    const done = host.runTurn(sid);
    await waitFor(turns, 1);
    const t = turns[0];
    const cwd = pathToFileURL(join(home, 'work')).href;
    appendFileSync(t.rollout, exec('x1', 'await tools.conv_post(...)')
      + mcp('exec-m1', 'conv_post', { conversation: 'C-1', message: 'hi' }, 'Posted')
      + mcp('exec-m2', 'ticket_update', { ticket: 'T-1', status: 'done' }, 'open items', false)
      + finished({ type: 'CommandExecution', id: 'exec-c1', command: ['pwsh.exe', '-Command', 'npm test'], cwd, status: 'failed', aggregated_output: '1 failing', exit_code: 1 })
      + finished({ type: 'FileChange', id: 'exec-f1', changes: { 'notes.md': { type: 'add', content: 'hello\n' } }, status: 'completed' })
      + finished({ type: 'WebSearch', id: 'exec-w1', query: 'codex', action: { type: 'search', query: 'codex' }, results: [{ title: 'Codex', url: 'https://example.com', snippet: 'about' }] })
      + finished({ type: 'AgentMessage', id: 'msg-1', content: [{ type: 'Text', text: 'mirrored' }] })
      + mcp('exec-m1', 'conv_post', { conversation: 'C-1', message: 'hi' }, 'Posted')
      + execDone('x1', 'Script completed')
      + item({ type: 'function_call', namespace: 'clock', name: 'sleep', arguments: '{"duration_ms":10}', call_id: 'c-sleep' })
      + finished({ type: 'Extension', kind: 'clock.sleep', id: 'c-sleep', durationMs: 10 })
      + result('c-sleep', 'slept'));
    const first = [
      ['call', 'exec', 'await tools.conv_post(...)'],
      ['call', 'harness.conv_post', '{"conversation":"C-1","message":"hi"}'], ['result', 'harness.conv_post', 'Posted'],
      ['call', 'harness.ticket_update', '{"ticket":"T-1","status":"done"}'], ['result', 'harness.ticket_update', 'open items\n[error]'],
      ['call', 'exec_command', JSON.stringify({ cmd: 'npm test', workdir: join(home, 'work') })], ['result', 'exec_command', 'Process exited with code 1\nOutput:\n1 failing\n[error]'],
      ['call', 'apply_patch', '*** Begin Patch\n*** Add File: notes.md\n+hello\n*** End Patch'], ['result', 'apply_patch', 'Done.'],
      ['call', 'web_search', '{"type":"search","query":"codex"}'], ['result', 'web_search', 'Codex\nhttps://example.com\nabout'],
      ['result', 'exec', 'Script completed'],
      ['call', 'clock.sleep', '{"duration_ms":10}'], ['result', 'clock.sleep', 'slept'],
    ];
    const live = (await record(sid)).live!;
    assert.deepEqual(live.entries.map(e => [e.kind, e.name, e.text]), first);
    assert.equal(live.omitted, 0);
    const keys = live.entries.map(e => Number(e.key.split(':').pop()));
    assert.deepEqual(keys, [...keys].sort((a, b) => a - b));
    assert.equal(new Set(live.entries.map(e => e.key)).size, keys.length);
    assert.equal(live.entries[2].key, `${live.entries[1].key}.1`, 'a nested result is keyed beside its call');

    // A capture mid-turn, then the runtime repeats a finished event and runs a second script.
    records.captureCodex(sid, t.thread, t.rollout);
    appendFileSync(t.rollout, mcp('exec-m1', 'conv_post', { conversation: 'C-1', message: 'hi' }, 'Posted')
      + exec('x2', 'await tools.rest_note(...)') + mcp('exec-m3', 'rest_note', { category: 'done' }, 'Noted') + execDone('x2', 'Script completed'));
    const second = [['call', 'exec', 'await tools.rest_note(...)'], ['call', 'harness.rest_note', '{"category":"done"}'], ['result', 'harness.rest_note', 'Noted'], ['result', 'exec', 'Script completed']];
    const after = await record(sid);
    assert.deepEqual(after.live!.entries.map(e => [e.kind, e.name, e.text]), second);
    assert.equal(after.live!.omitted, 0, 'a repeated event is neither shown nor counted as omitted');
    const savedNow = after.entries.map(e => [e.kind, e.name, e.text]);
    assert.deepEqual(savedNow.slice(savedNow.findIndex(e => e[1] === 'exec')), first, 'the saved projection matches what was live');

    t.end();
    await done;
    const saved = (await record(sid)).entries.map(e => [e.kind, e.name, e.text]);
    assert.deepEqual(saved.slice(saved.findIndex(e => e[1] === 'exec')), [...first, ...second], 'each action once, saved as it was live');

    // record_read shows the nested calls through its existing access check.
    assert.match(callTool({ h, staffId: h.staff('lead').id }, 'record_read', { session: `S-${sid}`, find: 'conv_post' }), /call harness\.conv_post \{"conversation":"C-1","message":"hi"\}/);
    assert.throws(() => callTool({ h, staffId: worker().id }, 'record_read', { session: `S-${sid}` }), /can read/);
  });

  await test('the entry bound drops a nested call and its result together, and repeats of saved actions never take its room', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const w = worker(), sid = queueTurn(w.id);
    let done = host.runTurn(sid);
    await waitFor(turns, 1);
    let lines = mcp('exec-edge', 'status_update', { text: 'edge' }, 'Recorded');
    for (let i = 0; i < 99; i++) lines += say(`after ${i}`);
    appendFileSync(turns[0].rollout, lines);
    let live = (await record(sid)).live!;
    assert.equal(live.entries.length, 99);
    assert.equal(live.omitted, 2, 'the pair is omitted whole');
    assert.equal(live.entries[0].text, 'after 0', 'no result is left without its call');

    // Many distinct actions saved in this turn; the next turn on the resumed thread repeats them all, then runs one new action.
    let saved = '';
    for (let i = 0; i < 120; i++) saved += mcp(`exec-saved-${i}`, 'ticket_get', { ticket: `T-${i}` }, `ticket ${i}`);
    appendFileSync(turns[0].rollout, saved);
    turns[0].end(); await done;
    h.queuePrompt(w.id, 'Next turn', { position: 'coder' });
    done = host.runTurn(sid);
    await waitFor(turns, 2);
    appendFileSync(turns[1].rollout, saved + mcp('exec-new', 'conv_post', { conversation: 'C-2', message: 'new' }, 'Posted'));
    live = (await record(sid)).live!;
    assert.deepEqual(live.entries.map(e => [e.kind, e.name, e.text]),
      [['call', 'harness.conv_post', '{"conversation":"C-2","message":"new"}'], ['result', 'harness.conv_post', 'Posted']]);
    assert.equal(live.omitted, 0);
    turns[1].end(); await done;
    const all = (await record(sid)).entries.filter(e => e.kind === 'call' && e.name === 'harness.ticket_get');
    assert.equal(all.length, 120, 'each saved action stays shown once');
  });

  await test('the saved record keeps what came before each compaction, once each, while the model resumes from the replacement', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const sid = queueTurn(worker().id);
    const done = host.runTurn(sid);
    await waitFor(turns, 1);
    const t = turns[0];
    const msg = (role: string, text: string) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });
    const compacted = (replacement_history: object[]) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'compacted', payload: { message: '', replacement_history } }) + '\n';
    const rules = msg('developer', 'rules'), ask = msg('user', 'first ask'), again = msg('user', 'go on'), next = msg('user', 'second ask');
    const summary1 = msg('user', 'summary one'), summary2 = msg('user', 'summary two');
    appendFileSync(t.rollout, item(rules) + item(ask) + item(again) + item(again)
      + exec('x1', 'await tools.conv_post(...)') + mcp('pre-m1', 'conv_post', { conversation: 'C-1', message: 'early' }, 'Posted') + execDone('x1', 'Script completed')
      + say('answer one')
      + compacted([rules, ask, again, summary1])
      + item(next) + exec('x2', 'await tools.rest_note(...)') + mcp('pre-m2', 'rest_note', { category: 'done' }, 'Noted') + execDone('x2', 'Script completed')
      + mcp('pre-m1', 'conv_post', { conversation: 'C-1', message: 'early' }, 'Posted')
      + say('answer two')
      + compacted([rules, ask, again, summary1, next, summary2])
      + say('answer three'));
    t.end();
    await done;
    const saved = (await record(sid)).entries.map(e => [e.kind, e.name, e.text]);
    assert.deepEqual(saved.slice(saved.findIndex(e => e[2] === 'first ask')), [
      ['text', null, 'first ask'], ['text', null, 'go on'], ['text', null, 'go on'],
      ['call', 'exec', 'await tools.conv_post(...)'],
      ['call', 'harness.conv_post', '{"conversation":"C-1","message":"early"}'], ['result', 'harness.conv_post', 'Posted'],
      ['result', 'exec', 'Script completed'],
      ['text', null, 'answer one'], ['text', null, 'summary one'],
      ['text', null, 'second ask'],
      ['call', 'exec', 'await tools.rest_note(...)'], ['call', 'harness.rest_note', '{"category":"done"}'], ['result', 'harness.rest_note', 'Noted'],
      ['result', 'exec', 'Script completed'],
      ['text', null, 'answer two'], ['text', null, 'summary two'], ['text', null, 'answer three'],
    ], 'earlier turns and their nested actions stay; replacement copies are not shown again');
    assert.match(callTool({ h, staffId: h.staff('lead').id }, 'record_read', { session: `S-${sid}`, find: 'early' }), /call harness\.conv_post \{"conversation":"C-1","message":"early"\}/);

    // The model's history is still the last replacement and what followed it, with no nested actions.
    const model = records.codexItems(sid, t.thread) as any[];
    assert.deepEqual(model.map(i => i.type === 'message' ? `${i.role}:${i.content[0].text}` : i.type),
      ['developer:rules', 'user:first ask', 'user:go on', 'user:summary one', 'user:second ask', 'user:summary two', 'assistant:answer three']);
    assert.deepEqual(records.history(sid, t.thread, { ancestors: true }).map(e => e.kind === 'text' ? e.text : e.kind),
      ['first ask', 'go on', 'summary one', 'second ask', 'summary two', 'answer three'], 'a switch or restore translates the same history');
  });

  await test('a second turn on a resumed thread shows only its own lines', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const w = worker(), sid = queueTurn(w.id);
    let done = host.runTurn(sid);
    await waitFor(turns, 1);
    appendFileSync(turns[0].rollout, say('earlier turn'));
    turns[0].end(); await done;
    h.queuePrompt(w.id, 'Next turn', { position: 'coder' });
    done = host.runTurn(sid);
    await waitFor(turns, 2);
    appendFileSync(turns[1].rollout, say('this turn'));
    const r = await record(sid);
    assert.equal(r.live!.turn, 2);
    assert.deepEqual(r.live!.entries.map(e => e.text), ['this turn']);
    assert.deepEqual(shown(r).filter(x => x.endsWith(' turn')), ['earlier turn', 'this turn']);
    turns[1].end(); await done;
  });

  await test('the tail is bounded in entries and in characters per entry', async () => {
    const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
    const sid = queueTurn(worker().id);
    const done = host.runTurn(sid);
    await waitFor(turns, 1);
    const t = turns[0];
    let lines = '';
    for (let i = 0; i < 150; i++) lines += event('token_count') + say(`entry ${i} `.padEnd(i === 149 ? 20_000 : 10, 'x'));
    appendFileSync(t.rollout, lines);
    const live = (await record(sid)).live!;
    assert.equal(live.entries.length, 100);
    assert.equal(live.omitted, 50);
    assert.ok(live.entries[0].text.startsWith('entry 50 '));
    const last = live.entries.at(-1)!;
    assert.equal(last.text.length, 8_000);
    assert.equal(last.truncated, true);
    assert.equal(live.entries[0].truncated, undefined);
    t.end();
    await done;
    const saved = (await record(sid)).entries.at(-1)!;
    assert.equal(saved.text.length, 20_000, 'the saved record keeps the whole entry');
  });

  await test('a failed or stopped turn leaves no live state; a marker without a running session is ignored', async () => {
    for (const how of ['failed', 'aborted'] as const) {
      const turns: Turn[] = [], host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex(turns) } });
      const sid = queueTurn(worker().id);
      const done = host.runTurn(sid);
      await waitFor(turns, 1);
      appendFileSync(turns[0].rollout, say(`before ${how}`));
      assert.ok((await record(sid)).live);
      if (how === 'failed') turns[0].end('failed'); else (host as unknown as { running: Map<number, { abort(): void }> }).running.get(sid)!.abort();
      await done;
      assert.equal(existsSync(records.livePath(sid)), false, how);
      const r = await record(sid);
      assert.equal(r.live, null, how);
      assert.deepEqual(shown(r).filter(x => x === `before ${how}`), [`before ${how}`], `${how}: the captured line is shown once`);
    }
    const sid = queueTurn(worker().id);
    h.db.run("UPDATE sessions SET status='idle' WHERE id=?", sid);
    const rollout = join(profile, 'rollout-stale.jsonl');
    writeFileSync(rollout, say('left over'));
    writeFileSync(records.livePath(sid), JSON.stringify({ nid: 'stale', path: rollout, line: 0, offset: 0, turn: 1, started_at: new Date().toISOString() }));
    assert.equal((await record(sid)).live, null);
  });

  await test('a host start clears markers left by a previous run', async () => {
    const sid = queueTurn(worker().id);
    const rollout = join(profile, 'rollout-restart.jsonl');
    writeFileSync(rollout, say('from before the restart'));
    writeFileSync(records.livePath(sid), JSON.stringify({ nid: 'restart', path: rollout, line: 0, offset: 0, turn: 1, started_at: new Date().toISOString() }));
    h.db.run("UPDATE sessions SET status='running' WHERE id=?", sid);
    assert.equal((await record(sid)).live!.entries[0].text, 'from before the restart');
    const host = new Host(h, { accountProbes: false, log: () => {}, pollMs: 60_000, backends: { codex: fakeCodex([]) } });
    h.db.run("UPDATE sessions SET status='idle' WHERE id=?", sid);   // start() requeues running sessions; this one is not the host's to run
    host.start();
    await host.stop();
    assert.equal(existsSync(records.livePath(sid)), false);
  });
} finally {
  web.close();
  await new Promise(r => setTimeout(r, 100));
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
