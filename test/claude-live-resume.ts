import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { query, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { disposableHome } from './fixtures/disposable-home.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const home = disposableHome('claude-live-resume-');
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { recordsFor } = await import('../src/records.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const h = new Harness();
const records = recordsFor(h.context);
const profile = join(home, 'profile');
mkdirSync(profile);
const account = h.defineAccount({ name: 'fixture', provider: 'claude', kind: 'config_dir', value: profile });
const originalModel = 'claude-opus-5-5', nextModel = 'claude-sonnet-5';
seedModelCatalog(h, account.name, originalModel, nextModel);
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
const lead = h.hire({ handle: 'lead', kind: 'human', position: 'manager' });
const worker = h.hire({ handle: 'agent', kind: 'agent', position: 'worker', account: account.name, model: originalModel });
const sid = h.queuePrompt(worker.id, 'Retry this request');
const nid = randomUUID();
const cwd = join(home, 'worker');
mkdirSync(cwd);
h.db.run('UPDATE sessions SET sdk_session_id=?, home_dir=? WHERE id=?', nid, cwd, sid);
const originalFile = join(profile, 'projects', records.claudeProjectDir(cwd), `${nid}.jsonl`);
const entry = (type: 'user' | 'assistant', text: string, uuid = randomUUID()) => ({
  type, sessionId: nid, uuid, message: { role: type, content: [{ type: 'text', text }] },
});
const earlier = entry('assistant', 'Prior answer');
mkdirSync(dirname(originalFile), { recursive: true });
writeFileSync(originalFile, JSON.stringify(earlier) + '\n');
const start = Date.now();
const reset = start + 60_000;

type Turn = { nativeFile: string; history: string; model?: string; finish?: () => void; stop: () => void };
const turns: Turn[] = [];
const assistant = entry('assistant', 'Answer while the resumed turn is running');

// Substitute the subprocess only. The real SDK loads the SessionStore into a temporary profile,
// parses the mirror frames, and decides when to call SessionStore.append.
function spawnClaude({ env }: SpawnOptions, model?: string) {
  const nativeFile = records.claudeNativeFile(env.CLAUDE_CONFIG_DIR, nid, cwd)!;
  const stdin = new PassThrough(), stdout = new PassThrough();
  const process = Object.assign(new EventEmitter(), {
    stdin, stdout, killed: false, exitCode: null as number | null,
    kill() { stop(); return true; },
  });
  function stop() {
    if (process.exitCode !== null) return;
    process.exitCode = 0;
    stdout.end();
    process.emit('exit', 0, null);
  }
  const turn: Turn = { nativeFile, history: readFileSync(nativeFile, 'utf8'), model, stop };
  const attempt = turns.push(turn);
  const send = (frame: object) => stdout.write(JSON.stringify(frame) + '\n');
  createInterface({ input: stdin }).on('line', line => {
    const frame = JSON.parse(line);
    if (frame.type === 'control_request') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
    } else if (frame.type === 'user') {
      send({ type: 'system', subtype: 'init', session_id: nid, model });
      if (attempt === 1) {
        send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset } });
        send({ type: 'result', subtype: 'success', is_error: true, result: 'Usage limit reached', user_message_uuids: [] });
        return;
      }
      send({ ...frame, isReplay: true, session_id: nid });
      turn.finish = () => send({ type: 'result', subtype: 'success', is_error: false, result: 'Done', user_message_uuids: [frame.uuid] });
      if (attempt === 2) {
        const entries = [entry('user', frame.message.content, frame.uuid), assistant];
        appendFileSync(nativeFile, entries.map(e => JSON.stringify(e) + '\n').join(''));
        send({ type: 'transcript_mirror', filePath: nativeFile, entries });
        send({ type: 'transcript_mirror', filePath: nativeFile, entries: [assistant] });
        send({ ...assistant, session_id: nid, parent_tool_use_id: null });
      } else turn.finish();
    }
  });
  stdin.on('end', stop);
  return process;
}

const host = new Host(h, { debounceMs: 0, accountProbes: false, log: () => {} });
host['clockDue'] = Infinity;
host['claudeQuery'] = ({ prompt, options }) => query({
  prompt, options: { ...options, spawnClaudeCodeProcess: spawn => spawnClaude(spawn, options?.model) },
});
const web = startWeb(h, { me: lead.handle, port: 0 });
async function visible() {
  const res = await fetch(`${web.url}/api/session/S-${sid}/record`);
  assert.equal(res.status, 200);
  return (await res.json() as { entries: { text: string }[] }).entries.map(e => e.text);
}

mock.timers.enable({ apis: ['Date'], now: start });
try {
  await host.runTurn(sid);
  assert.equal(h.session(sid).status, 'queued');
  assert.equal(h.accountPause(h.account(account.id), originalModel)?.until, new Date(reset).toISOString());
  host.tick();
  assert.equal(turns.length, 1, 'the quota hold prevents another dispatch');

  mock.timers.tick(61_000);
  host.tick();
  for (let tries = 0; !turns[1]?.finish && tries < 200; tries++) await delay(10);
  assert.ok(turns[1]?.finish, 'the resumed turn reached the scripted result gate');
  assert.equal(h.session(sid).status, 'running');
  assert.equal(turns[1].model, originalModel);
  assert.notEqual(turns[1].nativeFile, originalFile);
  assert.match(turns[1].history, /Prior answer/);
  assert.equal(readFileSync(originalFile, 'utf8'), JSON.stringify(earlier) + '\n');

  h.requestSwitch(lead.id, sid, { model: nextModel });
  assert.equal(h.session(sid).model, originalModel);
  assert.equal(h.switchState(h.session(sid)).pending?.model, nextModel);

  const answer = 'Answer while the resumed turn is running';
  let shown = await visible();
  for (let tries = 0; !shown.includes(answer) && tries < 50; tries++) {
    await delay(10);
    shown = await visible();
  }
  assert.ok(shown.includes('Prior answer'));
  assert.equal(shown.filter(text => text === answer).length, 1, 'the Session API shows the answer once before any result');
  assert.ok(shown.some(text => text.includes('Retry this request')));
  const saved = () => records.readRecord(sid).filter(line => line.e.uuid === assistant.uuid);
  assert.equal(saved().length, 1, 'the answer is already durable');

  turns[1].finish();
  await Promise.all(host['tasks']);
  assert.equal(h.session(sid).status, 'idle');
  assert.equal(h.session(sid).model, originalModel, 'settlement leaves the switch queued for the next turn');
  assert.equal(h.switchState(h.session(sid)).pending?.model, nextModel);
  assert.equal(saved().length, 1);

  assert.equal(h.queuePrompt(worker.id, 'Continue on the new model'), sid);
  await host.runTurn(sid);
  assert.equal(h.session(sid).model, nextModel);
  assert.equal(h.session(sid).sdk_session_id, nid);
  assert.equal(h.switchState(h.session(sid)).pending, undefined);
  assert.equal(turns[2].model, nextModel);
  assert.match(turns[2].history, /Prior answer/);
  assert.match(turns[2].history, /Answer while the resumed turn is running/);
  assert.equal((await visible()).filter(text => text === answer).length, 1);
  console.log('PASS Claude quota retry records its transcript live and keeps it on the next model');
} finally {
  for (const turn of turns) turn.stop();
  await host.stop();
  await web.close();
  mock.timers.reset();
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
