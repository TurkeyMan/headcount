import { seedModelCatalog } from './fixtures/model-catalog.ts';
// Lifecycle integration checks: real runTurn/DB bookkeeping, scripted provider boundaries.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const home = mkdtempSync(join(tmpdir(), 't125-shutdown-limits-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, RESTART_RESUME, LIMIT_RESUME } = await import('../src/host.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');   // T-283: in-process ownership of this disposable home
function signal() { let ready!: () => void; const promise = new Promise<void>(r => { ready = r; }); return { ready, promise }; }
function fixture(hasSdk: boolean) {
  const h = new Harness(new DB(':memory:'));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  const me = h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
  const account = h.defineAccount({ name: 'fixture', provider: 'claude', kind: 'default' });
  seedModelCatalog(h, account.name, 'claude-opus-5-5');
  const sid = h.queuePrompt(me.id, 'initial task', { conversations: [12] });
  h.db.run("UPDATE sessions SET runtime='claude',account_id=?,token='fixture-token',sdk_session_id=? WHERE id=?", account.id, hasSdk ? 'saved-native' : null, sid);
  const host = new Host(h, { maxConcurrent: 0, log: () => {} });
  host['usageDue'] = Infinity;
  let paused = false;
  host['pauseFor'] = (a, limit) => { paused = true; h.pauseAccount(a.id, '2099-01-01T00:00:00.000Z', limit.reason); };
  return { h, host, sid, me, paused: () => paused };
}
let checks = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
for (const hasSdk of [false, true]) for (const explicit of [false, true]) {
  const { h, host, sid, me, paused } = fixture(hasSdk);
  const started = signal();
  host['runClaude'] = async () => await new Promise<any>(resolve => {
    host['running'].set(sid, { abort: () => resolve(explicit
      ? { error: 'fixture refusal', limited: { reason: 'fixture limit' }, unanswered: ['steer'], unansweredConvs: [13] }
      : { error: '429 too many requests', unanswered: ['steer'], unansweredConvs: [13] }) });
    started.ready();
  });
  const turn = host.runTurn(sid); await started.promise;
  h.queuePrompt(me.id, 'queued task', { conversations: [14] });
  await host.stop(0); await turn;
  const row = h.session(sid);
  assert.equal(row.status, 'queued'); assert.equal(row.active_prompt, null);
  assert.ok(row.prompt!.startsWith(RESTART_RESUME));
  assert.equal(row.prompt!.split('initial task').length - 1, 1);
  assert.match(row.prompt!, /steer/); assert.match(row.prompt!, /queued task/);
  assert.deepEqual(JSON.parse(row.prompt_convs).sort(), [12, 13, 14]);
  assert.equal(paused(), true);
  h.db.raw.close();
  ok(`${explicit ? 'explicit' : 'raw'} limit during shutdown, native ID ${hasSdk ? 'present' : 'absent'}: pause retained and initial input carried once`);
}
{
  const { h, host, sid, paused } = fixture(false);
  host['runClaude'] = async () => ({ error: '429 too many requests' });
  await host.runTurn(sid);
  assert.ok(h.session(sid).prompt!.startsWith(LIMIT_RESUME));
  assert.equal(h.session(sid).prompt!.split('initial task').length - 1, 1);
  assert.equal(paused(), true);
  await host.stop(); h.db.raw.close();
  ok('ordinary pre-native limit still carries the initial input');
}
{
  const { h, host, sid } = fixture(false);
  const started = signal();
  host['runClaude'] = async () => await new Promise<any>(resolve => {
    host['running'].set(sid, { abort: () => resolve({ error: '429 too many requests', unanswered: ['initial task'], unansweredConvs: [13] }) });
    started.ready();
  });
  const turn = host.runTurn(sid); await started.promise;
  await host.stop(0); await turn;
  assert.equal(h.session(sid).prompt!.split('initial task').length - 1, 2, 'an identical distinct steer must be preserved; no string dedup');
  h.db.raw.close();
  ok('initial-input provenance guard preserves an identical distinct steer');
}
{
  const { h, host, sid, me } = fixture(false);
  const switching = signal(), release = signal(), aborted = signal();
  let providers = 0;
  host['applySwitch'] = async () => { switching.ready(); await release.promise; return undefined; };
  host['runClaude'] = async () => { providers++; return {}; };
  h.validateSessionExecution = () => { throw new Error('fixture invalid tuple'); };
  const turn = host.runTurn(sid); await switching.promise;
  const live = host['running'].get(sid)!;
  host['running'].set(sid, { abort: () => { live.abort(); aborted.ready(); } });
  h.queuePrompt(me.id, 'queued task', { conversations: [14] });
  const stopping = host.stop(0); await aborted.promise; release.ready();
  await turn; await stopping;
  const row = h.session(sid);
  assert.equal(providers, 0); assert.equal(row.status, 'queued');
  assert.equal(row.prompt!.split('initial task').length - 1, 1);
  assert.match(row.prompt!, /queued task/);
  assert.deepEqual(JSON.parse(row.prompt_convs).sort(), [12, 14]);
  h.db.raw.close();
  ok('validation failure during startup-gap shutdown carries unsubmitted input once');
}
{
  const { h, host } = fixture(false);
  host.start(fixtureHostOwnership(h.context));
  const closed = signal();
  const stopping = host.stop(0, 1000, [closed.promise]);
  let finished = false;
  void stopping.then(() => { finished = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(finished, false, 'a pending web close must hold the drain open');
  assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, false);
  closed.ready(); await stopping;
  assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, true);
  h.db.raw.close();
  ok('coordinated web completion gates the clean shutdown marker');
}
rmSync(home, { recursive: true, force: true });
console.log(`all ${checks} shutdown/limit integration groups passed`);
