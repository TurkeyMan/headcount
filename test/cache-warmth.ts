// T-281: per-turn cache telemetry (wake causes, idle gap, 5m/1h split, first-call probe) and the warmth estimate.
// Temp home only; scripted runtimes, no provider is called.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-t281-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { Host, noticeWake } = await import('../src/host.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');
/** Host ownership: a restart requeues interrupted turns only after the previous owner's clean handoff, so record one first. */
const cleanHandoff = async () => { const x = new Host(h, { log: () => {}, maxConcurrent: 0 }); x['usageDue'] = Infinity; x.start(fixtureHostOwnership(h.context)); await x.stop(); };
const { mergeWake, parseWake, ClaudeCacheTap, codexTurnCache, estimateWarmth, idleGapSeconds, warmthLabel, WAKE_CAUSES } = await import('../src/cache-warmth.ts');

let step = 0;
const ok = (what: string) => console.log(`ok ${++step} - ${what}`);

// ── pure helpers ──
assert.equal(mergeWake(['notice'], ['start'], '["typed","bogus"]'), '["start","notice","typed","other"]', 'union in canonical order; unknown tags become other');
assert.deepEqual(parseWake(null), []);
assert.deepEqual(parseWake('not json'), []);
assert.deepEqual(parseWake('["revival","made-up"]'), ['revival', 'other']);
assert.ok(WAKE_CAUSES.includes('post_task_query'), 'T-282 tag reserved');
assert.equal(idleGapSeconds(null, '2026-12-15T00:00:00Z'), null);
assert.equal(idleGapSeconds('2026-12-15T00:00:00Z', '2026-12-15T00:10:00.400Z'), 600);
ok('wake tags: closed list, merged in order, junk mapped to other; idle gap in seconds');

{
  const tap = new ClaudeCacheTap();
  tap.assistant({ parent_tool_use_id: 'sub', message: { usage: { input_tokens: 9, cache_read_input_tokens: 9, cache_creation_input_tokens: 9 } } });   // subagent: ignored
  tap.assistant({ parent_tool_use_id: null, message: { usage: { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 40_000, output_tokens: 5 } } }, '2026-12-15T01:00:00Z');
  tap.assistant({ parent_tool_use_id: null, message: { usage: { input_tokens: 2, cache_read_input_tokens: 40_100, cache_creation_input_tokens: 300, output_tokens: 50 } } }, '2026-12-15T01:02:00Z');
  tap.result({ usage: { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 40_000 } } });
  tap.result({ usage: { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 300 } } });   // a steered second result in the same turn
  assert.deepEqual(tap.done(), { cache_write_5m: 0, cache_write_1h: 40_300, first_cache_read: 100, first_cache_write: 40_000,
    context_tokens: 2 + 40_100 + 300 + 50, last_call_at: '2026-12-15T01:02:00Z' });
  assert.deepEqual(new ClaudeCacheTap().done(), { cache_write_5m: null, cache_write_1h: null, first_cache_read: null, first_cache_write: null, context_tokens: null, last_call_at: null },
    'nothing reported: nulls, not zeros');
  const tok = (i: number, c: number, o: number, w?: number) => ({ inputTokens: i, cachedInputTokens: c, outputTokens: o, ...(w != null ? { cacheWriteInputTokens: w } : {}) });
  assert.deepEqual(codexTurnCache({ last: tok(5000, 4000, 10) }, { last: tok(6000, 5900, 80) }, '2026-12-15T02:00:00Z'),
    { cache_write_5m: null, cache_write_1h: null, first_cache_read: 4000, first_cache_write: null, context_tokens: 6080, last_call_at: '2026-12-15T02:00:00Z' },
    'Codex: first call read, write unknown when not reported');
  assert.equal(codexTurnCache({ last: tok(5000, 0, 10, 4800) }, undefined, null).first_cache_write, 4800);
}
ok('Claude tap: main thread only, first/last call, 5m/1h summed over results; Codex first call');

{
  const T = Date.parse('2026-12-15T12:00:00Z');
  const row = (o: Partial<Parameters<typeof estimateWarmth>[0][number]>) => ({ runtime: 'claude', at: '2026-12-15T11:40:00Z', started_at: null, last_call_at: null, tokens_in: 10,
    tokens_out: 5, cache_read: 900, cache_write: 90, cache_write_5m: null, cache_write_1h: null, context_tokens: 50_000, ...o });
  // review r1: a failed turn that never reached the model must not refresh the estimate
  const failed = row({ at: '2026-12-15T11:59:00Z', started_at: '2026-12-15T11:58:59Z', tokens_in: null, tokens_out: null, cache_read: null, cache_write: null, context_tokens: null });
  const behind = estimateWarmth([failed, row({ at: '2026-12-15T10:30:00Z', last_call_at: '2026-12-15T10:29:00Z', started_at: '2026-12-15T10:28:00Z', cache_write_1h: 90, cache_write_5m: 0 })], 'default', T)!;
  assert.equal(behind.state, 'cold', 'anchored on the last proven call, not the failed turn');
  assert.equal(behind.last_call_at, '2026-12-15T10:29:00Z');
  const neverCalled = estimateWarmth([failed], 'default', T)!;
  assert.equal(neverCalled.state, 'unknown', 'only failed no-call turns: unknown, never warm');
  assert.equal(warmthLabel(neverCalled), '');
  const zeroLegacy = estimateWarmth([row({ tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, at: '2026-12-15T11:59:00Z' })], 'default', T)!;
  assert.equal(zeroLegacy.state, 'unknown', 'a pre-T-281 row with no tokens proves no call either');
  const observed = estimateWarmth([row({ last_call_at: '2026-12-15T11:30:00Z', cache_write_1h: 90, cache_write_5m: 0 })], 'default', T)!;
  assert.equal(observed.state, 'warm'); assert.equal(observed.ttl, '1h'); assert.equal(observed.ttl_basis, 'observed');
  assert.equal(observed.remaining_s, 30 * 60, 'anchored on the last call, not the turn end');
  assert.equal(warmthLabel(observed), 'warm 30m');
  assert.ok(Math.abs(observed.last_hit_ratio! - 0.9) < 1e-9);
  const overage = estimateWarmth([row({ cache_write_5m: 90, cache_write_1h: 0 })], 'default', T)!;
  assert.equal(overage.state, 'cold', '5m writes observed (overage): cold after 5 minutes whatever the account');
  assert.equal(warmthLabel(overage), 'cold');
  // a turn that wrote nothing does not hide the TTL a recent write showed
  const quiet = estimateWarmth([row({ at: '2026-12-15T11:58:00Z', cache_write: 0, cache_write_5m: 0, cache_write_1h: 0 }), row({ cache_write_1h: 500, cache_write_5m: 0 })], 'default', T)!;
  assert.equal(quiet.ttl_basis, 'observed'); assert.equal(quiet.ttl, '1h'); assert.equal(quiet.remaining_s, 58 * 60);
  const assumed = estimateWarmth([row({})], 'api_key_env', T)!;
  assert.equal(assumed.ttl, '5m'); assert.equal(assumed.ttl_basis, 'assumed'); assert.equal(assumed.state, 'cold');
  assert.equal(estimateWarmth([row({})], 'default', T)!.ttl, '1h', 'subscription default when nothing observed');
  const codex = (at: string, cache_read: number) => estimateWarmth([row({ runtime: 'codex', at, cache_read })], null, T)!;
  assert.equal(codex('2026-12-15T11:55:00Z', 100).state, 'likely_warm');
  assert.equal(codex('2026-12-15T11:45:00Z', 100).state, 'unknown', 'Codex: only a short guess window (C-840: 10m)');
  assert.equal(codex('2026-12-15T11:59:00Z', 0).state, 'unknown', 'Codex: no cache read, no claim');
  assert.equal(codex('2026-12-15T11:55:00Z', 100).warm_until, null, 'Codex: never a countdown');
  assert.equal(estimateWarmth([], 'default', T), null);
}
ok('warmth estimate: observed TTL first (catches 5m overage), assumed by account kind otherwise; Codex likely-warm only');

// ── through the harness and host ──
const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
h.definePosition({ slug: 'boss', title: 'Boss', can_manage: true });
h.definePosition({ slug: 'eng', title: 'Engineer', reports_to: 'boss' });
h.hire({ handle: 'manu', kind: 'human', position: 'boss' });
h.hire({ handle: 'kit', kind: 'agent', position: 'eng' });
const kit = h.staff('kit').id;

assert.deepEqual(noticeWake([{ urgent: 0, body: '', type: 'session.input', entity_id: 7 }, { urgent: 0, body: '', type: 'staff.nudged', entity_id: 7 },
  { urgent: 0, body: '', type: 'message.posted', entity_id: 3 }], 7, n => n.entity_id === 3), ['typed', 'nudge', 'addressed']);
assert.deepEqual(noticeWake([{ urgent: 0, body: '', type: 'ticket.updated', entity_id: 1 }, { urgent: 0, body: '', type: 'session.input', entity_id: 9 }], 7, () => false), ['notice'],
  'typed text for another session is not this turn\'s cause');

const sid = h.queuePrompt(kit, 'begin', { wake: ['review'] });
assert.equal(h.session(sid).prompt_wake, '["start","review"]', 'a new session starts with start plus the given causes');
h.db.run(`UPDATE sessions SET status='running', prompt=NULL, prompt_wake='[]' WHERE id=?`, sid);
h.queuePrompt(kit, 'while busy', { wake: ['announcement'] });
h.queuePrompt(kit, 'and another');
assert.equal(h.session(sid).prompt_wake, '["announcement","other"]', 'prompts queued meanwhile merge their causes; untagged is other');
h.db.run(`UPDATE sessions SET status='queued', sdk_session_id='scripted', token='has-run', runtime='claude', model='claude-opus-5-5' WHERE id=?`, sid);   // has run before: no start

const host = new Host(h, { log: () => {}, maxConcurrent: 0 });
host['usageDue'] = Infinity;
let calls = 0;
host['runClaude'] = async () => {
  calls++;
  const tap = new ClaudeCacheTap();
  tap.assistant({ parent_tool_use_id: null, message: { usage: { input_tokens: 1, cache_read_input_tokens: calls === 1 ? 0 : 30_000, cache_creation_input_tokens: calls === 1 ? 30_000 : 200, output_tokens: 10 } } });
  tap.result({ usage: { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: calls === 1 ? 30_000 : 200 } } });
  return { totals: { cost: 0.1 * calls, in: calls, out: 10 * calls, cache_read: calls === 1 ? 0 : 30_000, cache_write: calls === 1 ? 30_000 : 30_200 }, cache: tap.done() };
};
await host.runTurn(sid);
const first = h.db.get<any>('SELECT * FROM ledger WHERE session_id=? ORDER BY id DESC', sid);
assert.deepEqual(JSON.parse(first.wake), ['announcement', 'other'], 'the ledger row carries the causes of the prompt the turn answered');
assert.equal(first.idle_gap_s, null, 'first row of a session: no gap');
assert.ok(first.started_at && first.started_at <= first.at);
assert.equal(first.cache_write_1h, 30_000); assert.equal(first.cache_write_5m, 0);
assert.equal(first.first_cache_read, 0); assert.equal(first.first_cache_write, 30_000);
assert.equal(h.session(sid).prompt_wake, '[]', 'causes are consumed with the prompt');

// second turn after a gap: idle gap measured from the previous row's end
h.db.run(`UPDATE ledger SET at=? WHERE id=?`, new Date(Date.now() - 20 * 60_000).toISOString(), first.id);
h.queuePrompt(kit, 'ping', { wake: ['revival'] });
await host.runTurn(sid);
const second = h.db.get<any>('SELECT * FROM ledger WHERE session_id=? ORDER BY id DESC', sid);
assert.ok(second.idle_gap_s >= 20 * 60 - 2 && second.idle_gap_s <= 20 * 60 + 5, `gap ~20m, got ${second.idle_gap_s}`);
assert.deepEqual(JSON.parse(second.wake), ['revival']);
assert.equal(second.first_cache_read, 30_000, 'a warm wake reads the prefix on its first call');
const w = h.cacheWarmth(sid)!;
assert.equal(w.state, 'warm'); assert.equal(w.ttl_basis, 'observed'); assert.equal(w.ttl, '1h');
ok('host turns: wake causes travel queue → claim → ledger; idle gap, 5m/1h split and first-call probe recorded; cacheWarmth reads them');

// a restart mid-turn keeps the interrupted turn's causes and adds restart_resume
await host.stop();
// as a clean handoff leaves an interrupted turn: claimed (causes in active_prompt) when the previous owner stopped
await cleanHandoff();
h.db.run(`UPDATE sessions SET status='running', active_prompt=?, prompt=NULL, prompt_wake='[]' WHERE id=?`, JSON.stringify({ text: 'mid', convs: [], wake: ['addressed'] }), sid);
const host2 = new Host(h, { log: () => {}, maxConcurrent: 0 });
host2['usageDue'] = Infinity;
host2.start(fixtureHostOwnership(h.context));
assert.equal(h.session(sid).prompt_wake, '["addressed","restart_resume"]', 'restart requeue keeps the causes and says why it runs again');
await host2.stop();
ok('restart requeue: original causes kept plus restart_resume (pause_resume for Pause now)');

// a session from before T-281 (no causes) is recorded as other, never left blank
h.db.run(`UPDATE sessions SET status='queued', prompt='old', prompt_wake='[]' WHERE id=?`, sid);
const host3 = new Host(h, { log: () => {}, maxConcurrent: 0 });
host3['usageDue'] = Infinity;
host3['runClaude'] = async () => ({ totals: { cost: 1, in: 9, out: 99, cache_read: 30_000, cache_write: 30_400 } });
await host3.runTurn(sid);
const legacy = h.db.get<any>('SELECT * FROM ledger WHERE session_id=? ORDER BY id DESC', sid);
assert.deepEqual(JSON.parse(legacy.wake), ['other']);
assert.equal(legacy.cache_write_1h, null, 'a runtime that reported no split leaves nulls');
await host3.stop();
ok('untagged queued prompt → other; unreported split stays null');

// review r1: a failed turn with no model call gets a ledger row but leaves the estimate on the last proven call
{
  const proven = h.cacheWarmth(sid)!;
  const host4 = new Host(h, { log: () => {}, maxConcurrent: 0 });
  host4['usageDue'] = Infinity;
  h.db.run(`UPDATE sessions SET status='queued', prompt='try', prompt_wake='["addressed"]', error=NULL WHERE id=?`, sid);
  host4['runClaude'] = async () => ({ error: 'spawn failed before any request', cache: new ClaudeCacheTap().done() });
  await host4.runTurn(sid);
  const row = h.db.get<any>('SELECT * FROM ledger WHERE session_id=? ORDER BY id DESC', sid);
  assert.equal(row.last_call_at, null); assert.equal(row.cache_read, null);
  assert.equal(h.cacheWarmth(sid)!.last_call_at, proven.last_call_at, 'the failed turn does not move the anchor');
  await host4.stop();
  // a session whose only turn failed before reaching the model is unknown, not warm
  const kit2 = h.hire({ handle: 'kit2', kind: 'agent', position: 'eng' }).id;
  const lone = h.queuePrompt(kit2, 'first');
  h.db.run(`UPDATE sessions SET runtime='claude', model='claude-opus-5-5' WHERE id=?`, lone);
  const host5 = new Host(h, { log: () => {}, maxConcurrent: 0 });
  host5['usageDue'] = Infinity;
  host5['runClaude'] = async () => ({ error: 'spawn failed before any request', retryable: false, cache: new ClaudeCacheTap().done() });
  await host5.runTurn(lone);
  assert.equal(h.cacheWarmth(lone)!.state, 'unknown');
  await host5.stop();
}
ok('failed no-call turns: recorded, but never refresh or create warmth');

// review r1: an applied switch is durable in active_prompt before the provider is called, so a restart keeps it
{
  h.db.run(`UPDATE sessions SET status='queued', prompt='after switch', prompt_wake='["addressed"]', error=NULL WHERE id=?`, sid);
  const host6 = new Host(h, { log: () => {}, maxConcurrent: 0 });
  host6['usageDue'] = Infinity;
  host6['applySwitch'] = async () => '[Your session was moved to another model.]';
  let seen: string | null = null;
  host6['runClaude'] = async () => { seen = h.session(sid).active_prompt; return { error: 'aborted by host' }; };
  await host6.runTurn(sid);
  assert.deepEqual(JSON.parse(seen!).wake, ['addressed', 'switch'], 'switch is in active_prompt when the provider starts (direct path)');
  await host6.stop();
  // the host stops at that point: after its clean handoff, startup recovery requeues with the switch cause intact
  await cleanHandoff();
  h.db.run(`UPDATE sessions SET status='running', active_prompt=?, prompt=NULL, prompt_wake='[]' WHERE id=?`, seen, sid);
  const host7 = new Host(h, { log: () => {}, maxConcurrent: 0 });
  host7['usageDue'] = Infinity;
  host7.start(fixtureHostOwnership(h.context));
  assert.equal(h.session(sid).prompt_wake, '["addressed","restart_resume","switch"]');
  await host7.stop();
}
ok('switch cause persisted before the provider call and kept by a restart requeue');

// review r1: a real "Pause now" (pause_now → tick → abort) requeues with pause_resume plus causes queued meanwhile
{
  h.db.run(`UPDATE sessions SET status='queued', prompt='long job', prompt_wake='["review"]', active_prompt=NULL, error=NULL WHERE id=?`, sid);
  const host8 = new Host(h, { log: () => {}, maxConcurrent: 0 });
  host8['usageDue'] = Infinity;
  host8['runClaude'] = async () => {
    const stopped = new Promise<void>(r => host8['running'].set(sid, { abort: () => r() }));
    h.queuePrompt(kit, 'announcement while paused', { wake: ['announcement'] });   // queued during the turn
    h.db.run('UPDATE sessions SET pause_now=1 WHERE id=?', sid);
    host8.tick();                                                                 // the host carries out "Pause now"
    await stopped;
    return { error: 'aborted by host' };
  };
  await host8.runTurn(sid);
  const paused = h.session(sid);
  assert.equal(paused.status, 'queued');
  assert.match(paused.prompt ?? '', /announcement while paused/);
  assert.equal(paused.prompt_wake, '["announcement","pause_resume"]', 'pause requeue: queued causes kept, plus pause_resume');
  await host8.stop();
}
ok('pause requeue through tick(): concurrently queued causes kept, pause_resume added');

// review r1: coordinated admission denial returns the claimed causes to the queue, merged with those queued meanwhile
{
  const { realpathSync } = await import('node:fs');
  const { createFreshProviderHarness } = await import('../src/provider-entry.ts');
  const ch = createFreshProviderHarness(realpathSync.native(mkdtempSync(join(tmpdir(), 'harness-t281-coord-'))), 'alpha', 'alpha');
  ch.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  ch.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  ch.hire({ handle: 'operator', kind: 'human', position: 'manager' });
  const acct = ch.defineAccount({ name: 'fixture', provider: 'claude', kind: 'default' });
  ch.setAccountUsage(acct.id, { ok: true, checked_at: new Date().toISOString(), models: [{ id: 'claude-sonnet-5-5' }],
    windows: [{ key: 'test', label: 'Test', used_pct: 20, resets_at: new Date(Date.now() + 3600000).toISOString() }] });
  ch.hire({ handle: 'agent', kind: 'agent', position: 'worker' }); ch.setStaff('agent', { account: 'fixture', model: 'claude-sonnet-5-5' });
  const agent = ch.staff('agent').id, csid = ch.queuePrompt(agent, 'original', { wake: ['review'], conversations: [7] });
  let during: string | null = null;
  const entry = { mode: 'disposable-in-process' as const,
    turn: async () => { during = ch.session(csid).active_prompt; ch.queuePrompt(agent, 'meanwhile', { wake: ['announcement'] }); return { kind: 'denied' as const, reason: 'No eligible shared capacity' }; },
    probe: async () => ({ kind: 'denied' as const, reason: 'fixture' }) };
  const chost = new Host(ch, { coordinated: entry as never, maxConcurrent: 0, debounceMs: 0, log: () => {} });
  chost['usageDue'] = Infinity; chost['clockDue'] = Infinity;
  await chost.runTurn(csid);
  assert.deepEqual(JSON.parse(during!).wake, ['start', 'review'], 'coordinated dispatch carries the causes in active_prompt');
  const denied = ch.session(csid);
  assert.equal(denied.status, 'queued'); assert.equal(denied.turns, 0); assert.equal(denied.active_prompt, null);
  assert.equal(denied.prompt_wake, '["start","announcement","review"]','denial: claimed causes back with the prompt, merged with the concurrent one');
  assert.equal(ch.db.get<{ n: number }>('SELECT COUNT(*) n FROM ledger WHERE session_id=?', csid)!.n, 0, 'no ledger row for a turn that never ran');
  ch.db.raw.close();
}
ok('coordinated admission denial: causes return with the prompt, merged with those queued meanwhile; no ledger row');

console.log('cache-warmth: all passed');
