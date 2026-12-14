// T-266 review r2: a global pause that commits after a notice was claimed for a running turn, but before the runtime took it,
// must not reach the agent: the real runClaude/runCodex handoffs re-check the hold, and what they refuse is requeued as the next
// turn, which waits for the resume. Only the SDK event source and the Codex app server are substituted; no billed calls.
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexServer } from '../src/accounts.ts';

const root = mkdtempSync(join(tmpdir(), 'harness-pause-steer-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');

let checks = 0, n = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
const tick = () => new Promise<void>(r => setTimeout(r, 0));
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 500 && !cond(); i++) await tick();
  assert.ok(cond(), `timed out waiting for ${what}`);
}

function fixture(runtime: 'claude' | 'codex', backends: any = {}) {
  const path = join(root, `db-${++n}.db`);
  const h = new Harness(new DB(path));
  seedModelCatalog(h, runtime, runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' }).id;
  const agent = h.hire({ handle: 'agent', kind: 'agent', position: 'worker' }).id;
  const account = h.defineAccount({ name: `fixture-${runtime}`, provider: runtime, kind: 'default' });
  const sid = h.queuePrompt(agent, 'initial work');
  const home = join(root, `home-${n}`); mkdirSync(home);
  h.db.run("UPDATE sessions SET runtime=?, account_id=?, model=?, token='fixture-token', home_dir=? WHERE id=?",
    runtime, account.id, runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5', home, sid);
  const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {}, backends });
  host['usageDue'] = Infinity; host['clockDue'] = Infinity;
  const message = (summary: string) => h.emit({ type: 'test.input', entity: ['session', sid], actor: boss, notify: [agent], urgent: true, summary });
  // The pause comes from another process (web or MCP): a separate connection to the same database, with a live host.
  const web = new Harness(new DB(path)); others.push(web);
  // Through the real tool, which never confirms: only the host does (review r4).
  const pause = () => String(callTool({ h: web, staffId: boss }, 'host_pause', { paused: true }));
  return { h, web, host, sid, boss, agent, path, message, pause };
}
const others: InstanceType<typeof Harness>[] = [];
/** The pause commits right after the tick's notice claim commits: the claim saw no hold, the handoff must. */
function pauseAfterClaim(h: InstanceType<typeof Harness>, boss: number) {
  const take = h.takeNotices.bind(h);
  h.takeNotices = ((staffId: number, claim?: number) => {
    const taken = take(staffId, claim);
    h.takeNotices = take;
    h.db.run('INSERT INTO host_hold (singleton, paused_at, paused_by) VALUES (1, ?, ?)', new Date().toISOString(), boss);
    return taken;
  }) as typeof h.takeNotices;
}

// ── Claude: queued input is withheld at the generator's yield (both orders of the turn's result and the SDK's next read) ──
for (const order of ['read before result', 'result before read'] as const) {
  let fixtureRef!: ReturnType<typeof fixture>, got: IteratorResult<any> | undefined, calls = 0;
  fixtureRef = fixture('claude', { query: ((options: any) => (async function* () {
    calls++;
    const { h, host, message, pause } = fixtureRef;
    const input = options.prompt[Symbol.asyncIterator]();
    const original = (await input.next()).value;
    yield { type: 'system', subtype: 'init', session_id: 'fixture-native' };
    yield { ...original, isReplay: true };
    message('steered-after-claim');
    host.tick();                                     // claims the notice and pushes it onto the turn's input queue
    assert.equal(h.db.get<any>("SELECT COUNT(*) n FROM notices WHERE claimed_session IS NOT NULL").n, 1, 'claimed before the pause');
    pause();                                         // commits after the claim, before Claude Code reads the input
    if (order === 'read before result') {
      const next = input.next();                     // the SDK asks for its next input
      yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [original.uuid] };
      got = await next;
    } else {
      yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [original.uuid] };
      got = await input.next();
    }
  })()) as any });
  const { h, host, sid } = fixtureRef;
  await host.runTurn(sid);
  assert.equal(got?.done, true, 'Claude Code never receives the steered message');
  const s = h.session(sid);
  assert.equal(s.status, 'queued');
  assert.ok(s.prompt?.includes('steered-after-claim'), 'it is requeued as the next turn');
  assert.equal(h.db.get<any>('SELECT COUNT(*) n FROM notices WHERE claimed_session IS NOT NULL').n, 0, 'no claim is left dangling');
  host.tick(); await tick();
  assert.equal(calls, 1, 'the requeued turn waits while paused');
  assert.equal(h.session(sid).status, 'queued');
  await host.stop(); h.db.raw.close();
  ok(`Claude: pause after the claim, before the runtime reads it (${order}): withheld, requeued, waits`);
}

// ── Claude: pause committed inside the claiming tick, before steer() queues it: withheld at the yield and requeued ──
{
  let f!: ReturnType<typeof fixture>, got: IteratorResult<any> | undefined;
  f = fixture('claude', { query: ((options: any) => (async function* () {
    const input = options.prompt[Symbol.asyncIterator]();
    const original = (await input.next()).value;
    yield { type: 'system', subtype: 'init', session_id: 'fixture-native' };
    yield { ...original, isReplay: true };
    pauseAfterClaim(f.h, f.boss);
    f.message('refused-at-steer');
    f.host.tick();
    const next = input.next();
    yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [original.uuid] };
    got = await next;
  })()) as any });
  await f.host.runTurn(f.sid);
  assert.equal(got?.done, true, 'nothing reached Claude Code');
  assert.ok(f.h.session(f.sid).prompt?.includes('refused-at-steer'), 'requeued as the next turn');
  assert.equal(f.h.db.get<any>('SELECT COUNT(*) n FROM notices WHERE delivered_at IS NULL AND claimed_session IS NOT NULL').n, 0);
  await f.host.stop(); f.h.db.raw.close();
  ok('Claude: pause between claim and steer(): withheld, requeued');
}

// ── Claude, review r3: the generator saw no hold and yielded the message, then another connection commits the pause before the SDK
//    has taken it. The pause stays "pausing" (not reported in effect) until the SDK takes the message, then the host confirms it ──
{
  let f!: ReturnType<typeof fixture>, steered: any, after: Promise<IteratorResult<any>> | undefined;
  const states: (string | null | undefined)[] = [];
  f = fixture('claude', { query: ((options: any) => (async function* () {
    const input = options.prompt[Symbol.asyncIterator]();
    const original = (await input.next()).value;
    yield { type: 'system', subtype: 'init', session_id: 'fixture-native' };
    yield { ...original, isReplay: true };
    f.message('in-flight');
    f.host.tick();                                   // claims and queues it
    steered = (await input.next()).value;            // the generator checks (no hold) and yields: the handoff is in flight
    assert.match(String(steered?.message?.content), /in-flight/);
    // the heartbeat is unreadable (as when stale or mid-write): the pause must still wait for the host, not be inferred from it
    writeFileSync(f.h.context.hostAlivePath, 'not json');
    assert.match(f.pause(), /Pausing all agents/, 'the pause commits from the other connection mid-handoff');
    states.push(f.web.hostHold()?.confirmed_at);
    f.host.tick(); f.host.tick();
    states.push(f.web.hostHold()?.confirmed_at);     // as the web process sees it
    after = input.next();                            // the SDK has written it and asks for more: taken
    await tick();
    f.host.tick();
    states.push(f.web.hostHold()?.confirmed_at);
    yield { ...steered, isReplay: true };
    yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [original.uuid, steered.uuid] };
  })()) as any });
  await f.host.runTurn(f.sid);
  assert.equal(states[0], null, 'the tool never confirms, whatever the heartbeat says');
  assert.equal(states[1], null, 'not reported in effect while the message could still reach the agent');
  assert.ok(states[2], 'confirmed by the host once the runtime took it');
  assert.equal((await after!).done, true);
  assert.ok(!f.h.session(f.sid).prompt?.includes('in-flight'), 'the delivered message was answered, not requeued');
  assert.equal(f.host['handoffs'].size, 0);
  await f.host.stop(); f.h.db.raw.close();
  ok('Claude: pause committed mid-handoff from another connection stays "pausing" until the runtime takes the message');
}

// ── Codex: the hold check and the turn/steer write share one BEGIN IMMEDIATE transaction; an in-flight steer written before the
//    pause may finish; after the pause nothing is written, and a claim the handoff refuses is requeued ──
{
  const writes: string[] = [];
  let lockedDuringWrite: boolean | undefined, inflight!: () => void, complete!: (status: string) => void;
  let f!: ReturnType<typeof fixture>, other!: InstanceType<typeof DB>;
  f = fixture('codex', { codex: () => {
    let exit!: () => void;
    const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
      request(method: string, params: any) {
        if (method === 'turn/steer') {
          writes.push(/before-pause|while-paused|claimed-then-paused|direct/.exec(params.input[0].text)?.[0] ?? params.input[0].text);
          // the write happens with the host's write lock held: a pause from another connection cannot commit now
          try { other.raw.exec('BEGIN IMMEDIATE'); other.raw.exec('ROLLBACK'); lockedDuringWrite = false; } catch { lockedDuringWrite = true; }
          return new Promise(r => { inflight = () => r({}); });   // accepted later: in flight across the pause
        }
        if (method === 'thread/start' || method === 'thread/resume') return Promise.resolve({ thread: { id: 'fixture-thread' } });
        if (method === 'turn/start') {
          complete = status => mock.onNotify('turn/completed', { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status } });
          return Promise.resolve({ turn: { id: 'fixture-turn' } });
        }
        return Promise.resolve({ data: [] });
      } };
    return mock as unknown as CodexServer;
  } });
  other = new DB(f.path); other.raw.exec('PRAGMA busy_timeout=0');
  const turn = f.host.runTurn(f.sid);
  await until(() => !!complete, 'the Codex turn to start');
  f.message('before-pause');
  f.host.tick();
  await until(() => writes.length === 1, 'the steer write');
  assert.equal(lockedDuringWrite, true, 'the pause is locked out while the steer is written');
  assert.match(String(f.pause()), /Pausing all agents/, 'the pause commits once the write is done, with the steer still in flight');
  f.host.tick();
  assert.ok(f.h.hostHold()?.confirmed_at, 'a Codex steer written before the pause committed does not hold up confirmation');
  inflight();
  const steer = f.host['running'].get(f.sid)!.steer!;
  assert.equal(await steer('direct', false, 'direct', []), false, 'a steer handed over while paused is refused');
  f.message('while-paused'); f.host.tick(); await tick();
  assert.deepEqual(writes, ['before-pause'], 'nothing is written to Codex after the pause');
  // resume, then a pause that commits right after the next claim: the handoff refuses it and the delivery fallback requeues it
  f.h.setHostPaused(f.boss, false);
  f.h.db.run("UPDATE notices SET delivered_at=?, read_at=? WHERE delivered_at IS NULL", new Date().toISOString(), new Date().toISOString());
  pauseAfterClaim(f.h, f.boss);
  f.message('claimed-then-paused');
  f.host.tick();
  await until(() => !!f.h.session(f.sid).prompt?.includes('claimed-then-paused'), 'the refused steer to be requeued');
  assert.deepEqual(writes, ['before-pause'], 'the refused steer was never written');
  complete('completed');
  await turn;
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'queued');
  assert.ok(s.prompt?.includes('claimed-then-paused') && !s.prompt.includes('before-pause'), 'the refused steer is the next turn; the accepted one is answered');
  assert.equal(f.h.db.get<any>('SELECT COUNT(*) n FROM notices WHERE delivered_at IS NULL AND claimed_session IS NOT NULL').n, 0);
  other.raw.close();
  await f.host.stop(); f.h.db.raw.close();
  ok('Codex: hold check and write are atomic against the pause; in-flight steer finishes; nothing written after; refused claim requeued');
}

for (const o of others) { try { o.db.raw.close(); } catch { /* closed */ } }
rmSync(root, { recursive: true, force: true, maxRetries: 3 });
console.log(`all ${checks} pause/steer handoff checks passed`);
