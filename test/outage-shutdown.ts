import { seedModelCatalog } from './fixtures/model-catalog.ts';
// Retry/shutdown composition: all runtime boundaries are scripted; DB/claims/scheduling are real.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'retry-shutdown-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, RESTART_RESUME, outageDelay } = await import('../src/host.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');   // T-283: in-process ownership of this disposable home
function deferred<T = void>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
function fixture() {
  const h = new Harness(new DB(':memory:'));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  const me = h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
  const acct = h.defineAccount({ name: 'fixture', provider: 'claude', kind: 'default' });
  for (const a of h.accounts()) if (a.provider === 'claude') seedModelCatalog(h, a.name, 'claude-opus-5-5');
  const sid = h.queuePrompt(me.id, 'original task', { conversations: [12] });
  h.db.run("UPDATE sessions SET runtime='claude', account_id=?, sdk_session_id='saved-native', token='fixture-token', home_dir=? WHERE id=?", acct.id, join(home, String(sid)), sid);
  h.takeNotices(me.id);
  const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
  host['usageDue'] = Infinity;
  return { h, host, sid, me, boss, acct };
}
let count = 0;
const ok = (name: string) => console.log(`ok ${++count} - ${name}`);
// Both acknowledgement and event failures roll back the entire durable decision.
for (const point of ['event', 'ack']) {
  const { h, host, sid, me, boss } = fixture();
  let noticeId = 0, failed = false, rollbackSeen = false;
  host['opts'].log = text => {
    if (text.includes('bookkeeping after the turn failed')) {
      const n = h.db.get<any>('SELECT * FROM notices WHERE id=?', noticeId)!;
      assert.ok(h.session(sid).active_prompt);
      assert.equal(n.claimed_session, sid); assert.equal(n.delivered_at, null);
      assert.equal(h.db.get<any>("SELECT COUNT(*) n FROM events WHERE type='session.held'")!.n, 0);
      rollbackSeen = true;
    }
  };
  host['runClaude'] = async () => {
    const event = h.emit({ type: 'test.input', entity: ['conversation', 13], actor: boss.id, notify: [me.id], summary: 'accepted steer' });
    h.takeNotices(me.id, sid);
    noticeId = h.db.get<any>('SELECT id FROM notices WHERE event_id=?', event)!.id;
    h.queuePrompt(me.id, 'queued later', { conversations: [14] });
    return { error: 'HTTP 503 unavailable', transient: true, unanswered: ['accepted steer'], unansweredConvs: [13] };
  };
  const emit = h.emit.bind(h), run = h.db.run.bind(h.db);
  h.emit = e => { if (point === 'event' && e.type === 'session.held' && !failed) { failed = true; throw new Error('injected event failure'); } return emit(e); };
  h.db.run = (sql, ...p) => { if (point === 'ack' && sql.startsWith('UPDATE notices SET delivered_at=') && !failed) { failed = true; throw new Error('injected ack failure'); } return run(sql, ...p); };
  await host.runTurn(sid); h.emit = emit; h.db.run = run;
  assert.ok(failed && rollbackSeen);
  assert.equal(h.session(sid).active_prompt, null);
  const notice = h.db.get<any>('SELECT * FROM notices WHERE id=?', noticeId)!;
  assert.equal(notice.claimed_session, null); assert.ok(notice.delivered_at);
  assert.deepEqual(JSON.parse(h.session(sid).prompt_convs), [14, 13, 12]);
  assert.equal(h.session(sid).prompt!.split('accepted steer').length - 1, 1);
  assert.equal(h.session(sid).prompt!.split('original task').length - 1, 1);
  assert.equal(host['outageState'](sid).attempts, 1);
  const eventBefore = h.db.get<any>("SELECT * FROM events WHERE type='session.held'")!;
  const promptBefore = h.session(sid).prompt;
  const restarted = new Host(h, { maxConcurrent: 0, pollMs: 60_000, log: () => {} });
  restarted['usageDue'] = Infinity; restarted.start(fixtureHostOwnership(h.context));
  assert.equal(h.session(sid).prompt, promptBefore);
  const eventAfter = h.db.get<any>('SELECT * FROM events WHERE id=?', eventBefore.id)!;
  assert.equal(eventAfter.created_at, eventBefore.created_at);
  assert.equal(restarted['outageState'](sid).heldAt, eventBefore.created_at);
  assert.ok(Date.now() < Date.parse(eventBefore.created_at) + outageDelay(sid, 1));
  await restarted.stop(); h.db.raw.close();
  ok(`${point} failure: claims/active input/retry event roll back and reapply once; startup preserves queued deadline`);
}
// Shutdown requeues instead of holding, even if the runtime finishes with an outage/limit.
for (const hasSdk of [false, true]) for (const limited of [false, true]) {
  const { h, host, sid, me } = fixture();
  if (!hasSdk) h.db.run('UPDATE sessions SET sdk_session_id=NULL WHERE id=?', sid);
  const ready = deferred(), done = deferred<any>();
  let pauseReason = '';
  host['pauseFor'] = (account, limit) => { pauseReason = limit.reason; h.pauseAccount(account.id, '2099-01-01T00:00:00.000Z', limit.reason); };
  host['runClaude'] = async () => {
    host['running'].set(sid, { abort: () => done.resolve(limited
      ? { error: '429 too many requests', unanswered: ['steer'], unansweredConvs: [13] }
      : { error: '503 unavailable', transient: true, unanswered: ['steer'], unansweredConvs: [13] }) });
    ready.resolve(); return await done.promise;
  };
  const turn = host.runTurn(sid); await ready.promise;
  h.queuePrompt(me.id, 'later', { conversations: [14] });
  await host.stop(0); await turn;
  const row = h.session(sid);
  assert.equal(row.status, 'queued'); assert.equal(row.active_prompt, null);
  assert.ok(row.prompt!.startsWith(RESTART_RESUME));
  assert.equal(row.prompt!.split('original task').length - 1, 1, 'shutdown and transient branches must not both reinsert input');
  assert.deepEqual(JSON.parse(row.prompt_convs).sort(), [12, 13, 14]);
  assert.equal(host['outageState'](sid).attempts, 0);
  assert.equal(!!pauseReason, limited, 'shutdown must retain raw usage-limit evidence for pauseFor');
  h.db.raw.close(); ok(`shutdown wins ${limited ? 'raw limit (account still pauses)' : 'transient outage'} with SDK ${hasSdk ? 'present' : 'absent'} without duplicate original input`);
}
// A late refused steer must settle to the queue before a hold commits; failed handoff remains recoverable.
for (const failQueue of [false, true]) {
  const { h, host, sid, me, boss } = fixture();
  const ready = deferred(), outcome = deferred<any>(), reply = deferred<boolean>();
  host['runClaude'] = async () => {
    host['running'].set(sid, { abort() {}, steer: async () => await reply.promise });
    ready.resolve(); return await outcome.promise;
  };
  const turn = host.runTurn(sid); await ready.promise;
  const event = h.emit({ type: 'test.input', entity: ['conversation', 15], actor: boss.id, notify: [me.id], summary: 'late refused steer' });
  host.tick();
  const notice = () => h.db.get<any>('SELECT * FROM notices WHERE event_id=?', event)!;
  assert.equal(notice().claimed_session, sid); assert.equal(notice().delivered_at, null);
  const queue = h.queuePrompt.bind(h);
  if (failQueue) h.queuePrompt = () => { throw new Error('failed queue handoff'); };
  // The outcome reaches runTurn before the refused delivery settles.
  outcome.resolve({ error: '503 unavailable', transient: true });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.session(sid).status, 'running');
  reply.resolve(false);
  if (failQueue) {
    await assert.rejects(turn, /failed queue handoff/); h.queuePrompt = queue;
    assert.equal(h.session(sid).status, 'running'); assert.ok(h.session(sid).active_prompt);
    assert.equal(notice().claimed_session, sid); assert.equal(notice().delivered_at, null);
    assert.equal(host['outageState'](sid).attempts, 0);
    // Simulate the old host disappearing, then recover through the actual startup reconciliation.
    host['running'].clear();
    // T-283: the old owner died mid-turn, so its owner record carries no clean handoff (an earlier block's handoff is superseded).
    const ownerPath = join(home, 'host.owner');
    if (existsSync(ownerPath)) { const { released: _, ...record } = JSON.parse(readFileSync(ownerPath, 'utf8')); writeFileSync(ownerPath, JSON.stringify(record)); }
    const recovery = new Host(h, { maxConcurrent: 0, log: () => {} }); recovery['usageDue'] = Infinity;
    recovery.start(fixtureHostOwnership(h.context));
    // T-283: the old host left no clean handoff, so its runtime may still be alive: the row and claim are preserved and held.
    assert.equal(h.session(sid).status, 'running'); assert.ok(h.session(sid).active_prompt);
    assert.equal(notice().claimed_session, sid); assert.equal(notice().delivered_at, null);
    assert.ok(h.db.get('SELECT 1 FROM host_recovery_holds WHERE session_id=?', sid));
    await recovery.stop();
  } else {
    await turn;
    assert.equal(h.session(sid).status, 'queued'); assert.equal(h.session(sid).active_prompt, null);
    assert.equal(h.session(sid).prompt!.split('late refused steer').length - 1, 1);
    assert.ok(JSON.parse(h.session(sid).prompt_convs).includes(15));
    assert.equal(notice().claimed_session, null); assert.ok(notice().delivered_at);
    assert.equal(host['outageState'](sid).attempts, 1);
    await host.stop();
  }
  h.db.raw.close(); ok(`late refused steer ${failQueue ? 'failed handoff stays claimed and startup-recoverable' : 'queue+ack settles before outage hold'}`);
}
rmSync(home, { recursive: true, force: true });
console.log(`all ${count} retry/shutdown composition groups passed`);
