import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'harness-shutdown-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, PAUSE_RESUME, RESTART_RESUME } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { restartFile, hostState } = await import('../src/host-control.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');
// T-283: every fixture here shares this disposable home, so its owner record carries from one block to the next.
const own = (h: InstanceType<typeof Harness>) => fixtureHostOwnership(h.context);

function fixture() {
  const h = new Harness(new DB(':memory:'));
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
  h.hire({ handle: 'sleeping', kind: 'agent', position: 'worker' });
  const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
  host['usageDue'] = Infinity;
  const sid = h.queuePrompt(h.staff('agent').id, 'initial work', { conversations: [12] });
  return { h, host, sid };
}
let checks = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
function signal() {
  let ready!: () => void;
  const promise = new Promise<void>(resolve => { ready = resolve; });
  return { promise, ready };
}

// Exercise the scheduling/commit boundary for each runtime, without billed calls.
for (const runtime of ['claude', 'codex'] as const) {
  const { h, host, sid } = fixture();
  const account = h.defineAccount({ name: 'fixture-runtime', provider: runtime, kind: 'default' });
  h.db.run("UPDATE sessions SET runtime=?, account_id=?, model=?, sdk_session_id=?, token='fixture-token' WHERE id=?", runtime, account.id, runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5', `saved-${runtime}`, sid);
  host.start(own(h));   // T-283: only an owning Host writes the heartbeat and the clean handoff (maxConcurrent 0: nothing starts by itself)
  let release!: (out: any) => void;
  const steers: string[] = [];
  const started = signal();
  host[runtime === 'claude' ? 'runClaude' : 'runCodex'] = async () => {
    host['running'].set(sid, {
      abort: () => { setTimeout(() => release({ error: 'aborted by host', unanswered: steers }), 10); },
      steer: async (_text, _urgent, asPrompt) => { steers.push(asPrompt); return true; },
    });
    const outcome = new Promise<any>(r => { release = r; });
    started.ready();
    return await outcome;
  };
  const turn = host.runTurn(sid);
  await started.promise;
  assert.equal(JSON.parse(h.session(sid).active_prompt!).text, 'initial work');
  const event = h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [h.staff('agent').id], summary: 'durable steer' });
  host.tick();
  await Promise.resolve();
  const claimed = h.db.get<any>('SELECT * FROM notices WHERE event_id=?', event)!;
  assert.equal(claimed.claimed_session, sid);
  assert.equal(claimed.delivered_at, null);
  host.tick();
  assert.equal(steers.length, 1, 'claimed inputs are not steered twice');
  h.queuePrompt(h.staff('agent').id, 'queued meanwhile');
  const stop = host.stop(0);
  assert.equal(host.stop(), stop, 'shutdown is idempotent');
  assert.equal(hostState()?.clean ?? false, false);
  host.tick();
  const untouched = h.queuePrompt(h.staff('sleeping').id, 'wait for restart');
  await host.runTurn(untouched);
  assert.equal(h.session(untouched).turns, 0, 'no new turns once stopping');
  await stop;
  await turn;
  const row = h.session(sid);
  assert.equal(row.status, 'queued');
  assert.equal(row.active_prompt, null);
  assert.match(row.prompt!, /durable steer/);
  assert.match(row.prompt!, /queued meanwhile/);
  assert.equal(h.db.get<any>('SELECT * FROM notices WHERE id=?', claimed.id)!.claimed_session, null);
  assert.ok(h.db.get<any>('SELECT * FROM notices WHERE id=?', claimed.id)!.delivered_at);
  assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, true);
  assert.equal(hostState(), null, 'clean marker is offline');
  host.start(own(h));
  assert.equal(h.session(sid).sdk_session_id, `saved-${runtime}`);
  assert.equal(hostState()?.clean, false);
  assert.equal(h.session(untouched).status, 'queued');
  await host.stop(); h.db.raw.close();
  ok(`${runtime} graceful drain awaits abort + bookkeeping, preserves steers/queue/native id, blocks admission`);
}

{
  const { h, host, sid } = fixture();
  // T-283: requeue on startup needs the previous owner's clean handoff (an unproven exit holds instead: test/host-ownership.ts).
  host.start(own(h)); await host.stop();
  const idle = h.queuePrompt(h.staff('sleeping').id, 'idle work');
  h.db.run("UPDATE sessions SET status='idle',prompt=NULL WHERE id=?", idle);
  h.db.run("UPDATE staff SET status='paused' WHERE handle='agent'");
  callTool({ h, staffId: h.staff('agent').id, sessionId: sid }, 'ask_decision', {
    to: 'boss', working_on: 'Testing durable shutdown while an agent awaits a deployment choice.', why_yours: 'The deployment policy belongs to you.', context: 'The test deployment needs a choice before work can proceed.', question: 'Which deployment?', options: ['Canary first', 'Whole fleet'],
  });
  callTool({ h, staffId: h.staff('agent').id, sessionId: sid }, 'ask_assistance', {
    working_on: 'Testing durable shutdown while waiting for hardware assistance.', summary: 'Attach the test board', instructions: 'Plug the test board into the USB port and confirm the light.',
  });
  h.db.run("UPDATE sessions SET status='running',prompt='later work', active_prompt=?,pause_now=1 WHERE id=?", JSON.stringify({ text: 'before sdk init', convs: [12] }), sid);
  const ev = h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [h.staff('agent').id], summary: 'claimed before crash' });
  h.takeNotices(h.staff('agent').id, sid);
  const requests = h.db.all('SELECT * FROM requests');
  assert.equal(requests.length, 2);
  host.start(own(h));
  assert.equal(h.session(sid).status, 'queued');
  assert.ok(h.session(sid).prompt!.startsWith(PAUSE_RESUME));
  assert.match(h.session(sid).prompt!, /before sdk init\n\nlater work/);
  assert.deepEqual(JSON.parse(h.session(sid).prompt_convs), [12]);
  assert.equal(h.staff('agent').status, 'paused');
  assert.equal(h.session(idle).status, 'idle');
  assert.equal(h.db.get<any>('SELECT * FROM notices WHERE event_id=?', ev)!.claimed_session, null);
  assert.deepEqual(h.db.all('SELECT * FROM requests'), requests);
  const prompt = h.session(sid).prompt;
  await host.stop(); host.start(own(h));
  assert.equal(h.session(sid).prompt, prompt, 'recovery itself is idempotent');
  assert.equal(h.session(idle).status, 'idle');
  await host.stop(); h.db.raw.close();
  ok('startup after a clean handoff restores pre-init prompt, claims, paused state and attribution; idle stays idle');
}

{
  const { h, host, sid } = fixture();
  h.db.run("UPDATE sessions SET status='running',active_prompt=? WHERE id=?", JSON.stringify({ text: 'active before crash', convs: [] }), sid);
  host.start(own(h));
  assert.ok(h.session(sid).prompt!.startsWith(RESTART_RESUME));
  let restarted = 0;
  host['opts'].onRestart = () => { restarted++; };
  // Refresh the capability marker without running a paid session.
  host['marker'](false);
  assert.throws(() => callTool({ h, staffId: h.staff('agent').id }, 'host_restart', { dry_run: false }), /management/);
  const preview = JSON.parse(callTool({ h, staffId: h.staff('boss').id }, 'host_restart', {}));
  assert.equal(preview.dry_run, true);
  assert.equal(preview.queued[0].id, sid);
  assert.equal(existsSync(restartFile), false);
  callTool({ h, staffId: h.staff('boss').id }, 'host_restart', { dry_run: false });
  host['opts'].restartAllowed = () => false;
  host.tick();
  assert.equal(restarted, 0);
  assert.equal(existsSync(restartFile), true, 'ordinary restart waits for the landing handoff owner');
  host['opts'].restartAllowed = () => true;
  host.tick(); host.tick();
  assert.equal(restarted, 1);
  assert.equal(existsSync(restartFile), false);
  await host.stop(); h.db.raw.close();
  ok('restart tool requires management, defaults to dry-run, and host consumes its request once');
}

// The real runClaude input/result accounting, with only the SDK event source substituted.
for (const consumed of [false, true]) {
  const { h, host, sid } = fixture();
  host['claudeQuery'] = ((options: any) => (async function* () {
    const input = options.prompt[Symbol.asyncIterator]();
    const original = (await input.next()).value;
    yield { type: 'system', subtype: 'init', session_id: 'fixture-native' };
    yield { ...original, isReplay: true };
    h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [h.staff('agent').id], summary: 'result-boundary-steer' });
    host.tick();
    const steer = (await input.next()).value;
    yield { ...steer, isReplay: true };
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['fixture error'], user_message_uuids: consumed ? [original.uuid, steer.uuid] : [original.uuid] };
  })()) as any;
  await host.runTurn(sid);
  assert.equal(h.session(sid).prompt!.includes('result-boundary-steer'), !consumed);
  assert.equal(h.db.get<any>('SELECT COUNT(*) n FROM notices WHERE claimed_session IS NOT NULL').n, 0);
  const saved = h.session(sid).prompt;
  host.start(own(h));
  assert.equal(h.session(sid).prompt, saved, 'acknowledged notice is not delivered twice after startup');
  await host.stop(); h.db.raw.close();
  ok(`Claude error-result UUID ${consumed ? 'consumed → not requeued' : 'unlisted → requeued'} through actual input accounting`);
}

{
  const { h, host, sid } = fixture();
  h.db.run('UPDATE sessions SET sdk_session_id=? WHERE id=?', 'saved', sid);
  host.start(own(h));
  let finish!: () => void, finishPoll!: () => void;
  const started = signal();
  host['runClaude'] = async () => {
    const completed = new Promise<void>(r => { finish = r; });
    started.ready();
    await completed;
    // A late account-limit probe can be added as the runtime finishes.
    host['track'](new Promise<void>(r => { finishPoll = r; }));
    return {};
  };
  const turn = host.runTurn(sid);
  await started.promise;
  const stop = host.stop(1000);
  finish(); await turn;
  assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, false);
  assert.equal(h.session(sid).prompt, RESTART_RESUME, 'short completed turn only needs restart instruction');
  finishPoll(); await stop;
  assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, true);
  h.db.raw.close();
  ok('clean marker waits for background work added during the drain, including a short completed turn');
}

{
  const { h, host, sid } = fixture();
  host.start(own(h));
  let complete!: () => void;
  const started = signal();
  host['runClaude'] = async () => {
    host['running'].set(sid, { abort: () => {} });
    const completed = new Promise<void>(r => { complete = r; });
    started.ready();
    await completed;
    return { error: 'aborted by host' };
  };
  const turn = host.runTurn(sid);
  await started.promise;
  await assert.rejects(host.stop(0, 1), /timed out/);
  assert.equal(h.session(sid).status, 'running');
  assert.match(h.session(sid).active_prompt!, /initial work/);
  assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, false);
  complete(); await turn;
  h.db.raw.close();
  ok('drain timeout leaves an unclean marker and durable active prompt for recovery');
}

// T-7 adds asynchronous switch preparation before runtime entry. A stop in this gap must not launch a provider.
{
  const { h, host, sid } = fixture();
  const switching = signal(), releaseSwitch = signal(), aborted = signal();
  let providerRuns = 0;
  host['applySwitch'] = async () => { switching.ready(); await releaseSwitch.promise; return undefined; };
  host['runClaude'] = async () => { providerRuns++; return {}; };
  host['runCodex'] = async () => { providerRuns++; return {}; };
  host.start(own(h));
  const turn = host.runTurn(sid);
  await switching.promise;
  assert.deepEqual(JSON.parse(h.session(sid).active_prompt!), { text: 'initial work', convs: [12], wake: ['start'] });   // T-281: its wake causes ride along
  const live = host['running'].get(sid)!;
  host['running'].set(sid, { abort: () => { live.abort(); aborted.ready(); } });
  const event = h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [h.staff('agent').id], summary: 'notice during switch gap' });
  host.tick();
  h.queuePrompt(h.staff('agent').id, 'queued during switch', { conversations: [34] });
  const stopping = host.stop(0, 1000);
  await aborted.promise;
  releaseSwitch.ready();
  await turn;
  await stopping;
  assert.equal(providerRuns, 0, 'abort before runtime startup must not launch a provider');
  const row = h.session(sid);
  assert.equal(row.status, 'queued');
  assert.equal(row.active_prompt, null);
  assert.ok(row.prompt!.startsWith(RESTART_RESUME));
  assert.equal((row.prompt!.match(/initial work/g) ?? []).length, 1);
  assert.match(row.prompt!, /queued during switch/);
  assert.deepEqual(JSON.parse(row.prompt_convs), [34, 12]);
  const notice = h.db.get<any>('SELECT * FROM notices WHERE event_id=?', event)!;
  assert.equal(notice.claimed_session, null);
  assert.equal(notice.delivered_at, null, 'no steer was accepted before runtime startup');
  const saved = row.prompt;
  host.start(own(h));
  assert.equal(h.session(sid).prompt, saved);
  assert.equal(providerRuns, 0);
  await host.stop(); h.db.raw.close();
  ok('stop during switch/startup gap launches no provider and preserves initial/queued inputs, attribution and pending notice');
}

rmSync(home, { recursive: true, force: true });
console.log(`all ${checks} shutdown checks passed`);
