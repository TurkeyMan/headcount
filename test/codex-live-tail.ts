// The live tail of a running Codex turn, read through the session record API. A fixture app-server writes a disposable rollout
// as the turn runs; no real Codex profile is touched.
import { disposableHome } from './fixtures/disposable-home.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodexServer } from '../src/accounts.ts';
const home = disposableHome('codex-live-tail-');
process.env.HARNESS_HOME = home;
delete process.env.HARNESS_WORKER_WORKDIRS;
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { recordsFor } = await import('../src/records.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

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
    t.end();
    await done;
    const saved = (await record(sid)).entries.filter(e => e.kind === 'result' && e.name === 'shell');
    assert.equal(saved.at(-1)!.text.length, 5 << 20, 'the saved record keeps the whole output');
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
