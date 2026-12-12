import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { Host, afterTurn, isTransientError, outageDelay, OUTAGE_RESUME, LIMIT_RESUME, PAUSE_RESUME } from '../src/host.ts';

/** Faults are injected at the runtime boundary; all scheduling, decisions, transactions and recovery are real. */
export async function outageChecks(home: string) {
  const h = new Harness(new DB(':memory:'));
  const account = h.defineAccount({ name: 'outage-fixture', provider: 'claude', kind: 'default' });
  for (const a of h.accounts()) if (a.provider === 'claude') seedModelCatalog(h, a.name, 'claude-opus-5-5');
  h.definePosition({ slug: 'standing', title: 'Standing' });
  h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker' });
  const make = (name: string, sdk = 'same-context', standing = false) => {
    const me = h.hire({ handle: name, kind: 'agent', position: standing ? 'standing' : 'worker' });
    const id = h.queuePrompt(me.id, 'original task', { conversations: [41] });
    h.db.run("UPDATE sessions SET sdk_session_id=?, runtime='claude', account_id=?, token='fixture-token', home_dir=? WHERE id=?", sdk || null, account.id, join(home, name), id);
    return id;
  };
  const host = new Host(h, { log: () => {}, maxConcurrent: 0 });
  host['usageDue'] = Infinity;
  const error = 'HTTP 503 overloaded';
  const outage = { error, transient: true as const };
  const base = { prompt: 'pending', error: null, sdk_session_id: 'ctx', end_requested: 0 };
  for (const text of ['500 Internal Server Error', 'HTTP 502', '529 overloaded', 'overload_error', 'read ECONNRESET', 'connection reset', 'socket hang up', 'fetch failed', 'workspace routing discovery failed']) assert.ok(isTransientError(text), text);
  for (const text of ['Stream closed', '529 Stream closed', 'usage limit', '429 too many requests', '401 unauthorized', 'invalid model', 'aborted by host', 'workspace configuration invalid', 'workspace not found', 'invalid workspace routing configuration']) assert.equal(isTransientError(text), false, text);
  assert.equal(afterTurn({ error: 'workspace routing discovery failed', transient: isTransientError('workspace routing discovery failed') ? true : undefined }, base).kind, 'hold');
  assert.equal(afterTurn({ ...outage, limited: { reason: 'usage' } }, base).kind, 'limited');
  assert.equal(afterTurn({ ...outage, retryable: false }, base).kind, 'fail');
  assert.equal(afterTurn(outage, { ...base, end_requested: 1 }).kind, 'fail');
  assert.equal(afterTurn({ error: 'Stream closed' }, base).kind, 'retry');
  assert.equal(afterTurn({ error: 'Stream closed' }, { ...base, error: 'previous' }).kind, 'fail');
  assert.equal(afterTurn({ error: 'aborted by host', paused: true }, base).prompt, PAUSE_RESUME + '\n\npending');
  assert.equal(afterTurn({ ...outage, limited: { reason: 'usage' } }, base).prompt, LIMIT_RESUME + '\n\npending');
  for (const [n, delay] of [[1, 60_000], [2, 300_000], [3, 900_000]]) {
    assert.ok(outageDelay(17, n) >= delay && outageDelay(17, n) <= delay + 10_000);
  }
  const history = (id: number) => h.db.all<{ type: string }>("SELECT type FROM events WHERE entity_type='session' AND entity_id=? AND type IN ('session.held','session.recovered') ORDER BY id", id).map(e => e.type);
  const held = make('outage-held');
  let result: Parameters<typeof afterTurn>[0] = outage;
  host['runClaude'] = async () => {
    h.queuePrompt(h.session(held).staff_id, 'queued meanwhile', { conversations: [43] });
    return { ...result, unanswered: ['same steer', 'same steer'], unansweredConvs: [42] };
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    const given = h.session(held).prompt;
    await host.runTurn(held);
    const row = h.session(held);
    assert.equal(row.status, 'queued');
    assert.equal(row.sdk_session_id, 'same-context');
    assert.equal(row.error, error);
    assert.equal(row.prompt, OUTAGE_RESUME + '\n\nsame steer\n\nsame steer\n\n' + given + '\n\nqueued meanwhile');
    assert.deepEqual(JSON.parse(row.prompt_convs), [43, 42, 41]);
    assert.equal(host['outageState'](held).attempts, attempt);
  }
  // A fresh host observes the durable hold; new queued input cannot shorten or lengthen it.
  const restarted = new Host(h, { log: () => {}, maxConcurrent: 1 });
  restarted['usageDue'] = Infinity;
  const started: number[] = [];
  restarted.runTurn = async id => { started.push(id); };
  restarted.tick();
  assert.deepEqual(started, []);
  h.queuePrompt(h.session(held).staff_id, 'new input');
  h.db.run("UPDATE sessions SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=?", held);
  restarted.tick(); assert.deepEqual(started, [], 'updated_at is not the hold anchor');
  const latest = h.db.get<{ id: number }>("SELECT MAX(id) id FROM events WHERE entity_id=? AND entity_type='session' AND type='session.held'", held)!.id;
  h.db.run("UPDATE events SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?", latest);
  h.db.run("UPDATE sessions SET updated_at=? WHERE id=?", new Date().toISOString(), held);
  restarted.tick(); assert.deepEqual(started, [held], 'new input does not extend an expired hold');
  result = {};
  await host.runTurn(held);
  assert.equal(h.session(held).error, null);
  assert.equal(host['outageState'](held).attempts, 0);
  assert.deepEqual(history(held), ['session.held', 'session.held', 'session.held', 'session.recovered']);
  result = outage;
  await host.runTurn(held);
  assert.equal(host['outageState'](held).attempts, 1, 'a later outage starts a fresh budget');
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", held);

  // Both worker and standing sessions exhaust the budget; only standing carries pending work into a fresh session.
  for (const standing of [false, true]) {
    const id = make('outage-cap-' + standing, 'same-context', standing);
    host['runClaude'] = async () => ({ ...outage, unanswered: ['unanswered'], unansweredConvs: [44] });
    for (let n = 0; n < 4; n++) await host.runTurn(id);
    assert.equal(h.session(id).status, 'failed');
    assert.equal(history(id).length, 3);
    const next = h.activeSession(h.session(id).staff_id);
    if (standing) {
      assert.ok(next && next.id !== id);
      assert.match(next.prompt!, /unanswered/);
      assert.deepEqual(JSON.parse(next.prompt_convs), [44, 41]);
      h.db.run("UPDATE sessions SET status='done' WHERE id=?", next.id);
    } else assert.equal(next, undefined);
  }
  // An outage before SDK initialization must retain the full original input and its conversation attribution.
  const fresh = make('outage-startup', '');
  host['runClaude'] = async () => { throw new Error('ECONNRESET'); };
  await host.runTurn(fresh);
  assert.equal(h.session(fresh).status, 'queued');
  assert.ok(h.session(fresh).prompt!.endsWith('original task'));
  assert.deepEqual(JSON.parse(h.session(fresh).prompt_convs), [41]);

  // Legacy successful turns cleared error without a recovered marker; old retry events cannot spend a new budget.
  const legacy = make('outage-legacy');
  for (let n = 0; n < 4; n++) h.emit({ type: 'session.retried', entity: ['session', legacy], summary: 'old error followed by old success' });
  host['runClaude'] = async () => ({ error, transient: true });
  await host.runTurn(legacy);
  assert.equal(h.session(legacy).status, 'queued');
  assert.equal(host['outageState'](legacy).attempts, 1);
  assert.deepEqual(history(legacy), ['session.recovered', 'session.held']);

  // Event insertion failure rolls back the decision update, then the recovery writer reapplies both once.
  const recovery = make('outage-recovery');
  host['runClaude'] = async () => ({ ...outage, unanswered: ['late steer'], unansweredConvs: [45] });
  const emit = h.emit.bind(h); let injected = false;
  h.emit = e => { if (!injected && e.type === 'session.held') { injected = true; throw new Error('event write failed'); } return emit(e); };
  await host.runTurn(recovery); h.emit = emit;
  assert.ok(injected);
  assert.equal(h.session(recovery).status, 'queued');
  assert.match(h.session(recovery).prompt!, /late steer\n\noriginal task$/);
  assert.deepEqual(JSON.parse(h.session(recovery).prompt_convs), [45, 41]);
  assert.deepEqual(history(recovery), ['session.held']);
  assert.equal(host['outageState'](recovery).attempts, 1);
  // Recovered marker failure also rolls back: it cannot silently leave an exhausted retry budget after success.
  host['runClaude'] = async () => ({});
  injected = false;
  h.emit = e => { if (!injected && e.type === 'session.recovered') { injected = true; throw new Error('recovery marker failed'); } return emit(e); };
  await host.runTurn(recovery); h.emit = emit;
  assert.equal(h.session(recovery).status, 'idle');
  assert.equal(host['outageState'](recovery).attempts, 0);
  assert.deepEqual(history(recovery), ['session.held', 'session.recovered']);
  // Rebase integration: upstream prepared-first-prompt state remains retryable until delivery succeeds.
  for (const native of ['', 'saved-first-prompt']) {
    const first = make('outage-first-' + (native ? 'native' : 'startup'), native);
    h.db.run('UPDATE sessions SET first_prompt_state=1 WHERE id=?', first);
    host['runClaude'] = async () => ({ error, transient: true });
    await host.runTurn(first);
    assert.equal(h.session(first).status, 'queued');
    assert.equal(h.session(first).first_prompt_state, 1);
    assert.equal(h.session(first).prompt!.split('original task').length - 1, 1);
    host['runClaude'] = async () => ({});
    await host.runTurn(first);
    assert.equal(h.session(first).first_prompt_state, 2);
    assert.equal(h.session(first).status, 'idle');
  }
  // Broadcast-protected errors stay in the session record, never the public event/host log.
  const privateId = make('outage-private');
  h.protectBroadcastRecord(privateId, h.session(privateId).staff_id);
  const publicLogs: string[] = [];
  host['opts'].log = text => { publicLogs.push(text); };
  host['runClaude'] = async () => ({ error: 'HTTP 503 private-error-marker', transient: true });
  await host.runTurn(privateId);
  assert.match(h.session(privateId).error!, /private-error-marker/);
  const privateEvent = h.db.get<{ summary: string }>("SELECT summary FROM events WHERE entity_type='session' AND entity_id=? AND type='session.held'", privateId)!;
  assert.ok(privateEvent);
  assert.doesNotMatch(privateEvent.summary, /private-error-marker/);
  assert.ok(publicLogs.length);
  assert.doesNotMatch(publicLogs.join('\n'), /private-error-marker/);

  // Execute the actual Claude adapter with a scripted SDK iterator (no child process).
  // The real CLI emits an API result and then throws its generic nonzero exit exception.
  const adapterId = make('outage-claude-adapter');
  let resultMessage: Record<string, unknown> | undefined;
  let abort = false;
  let exception = 'Claude Code process exited with code 1';
  const scriptedQuery = async function* (args: any) {
    await args.prompt[Symbol.asyncIterator]().next();
    if (resultMessage) yield resultMessage;
    if (abort) args.options.abortController.abort();
    throw new Error(exception);
  };
  const actualAdapter = Host.prototype['runClaude'];
  host['claudeQuery'] = scriptedQuery as any;
  host.captureRecord = () => {};
  const adapterTurn = () => ({ s: h.session(adapterId), me: h.staff(h.session(adapterId).staff_id), prompt: 'original', home, account: null, tag: '[scripted]' });
  for (const message of [
    { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 503 temporary server-side issue' },
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['HTTP 529 overloaded'] },
  ]) {
    resultMessage = message;
    const out = await actualAdapter.call(host, adapterTurn());
    assert.match(out.error ?? '', /503|529/);
    assert.equal(out.transient, true);
    assert.equal(afterTurn(out, h.session(adapterId)).kind, 'hold');
  }
  resultMessage = { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 429 too many requests' };
  assert.ok((await actualAdapter.call(host, adapterTurn())).limited, 'exit exception must not hide usage limits either');
  resultMessage = { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 503 unavailable' };
  abort = true;
  const aborted = await actualAdapter.call(host, adapterTurn());
  assert.equal(aborted.error, 'aborted by host');
  assert.equal(aborted.transient, undefined);
  abort = false; resultMessage = undefined; exception = 'ECONNRESET';
  assert.equal((await actualAdapter.call(host, adapterTurn())).transient, true, 'exception without an earlier result still supplies the error');
  h.db.raw.close();
}
