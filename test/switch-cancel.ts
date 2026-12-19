// A queued model swap can be withdrawn before it applies, directly or by asking for what the session already runs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
const home = mkdtempSync(join(tmpdir(), 'harness-switch-cancel-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');

const h = new Harness(new DB(':memory:'));
try {
  const alpha = h.defineAccount({ name: 'alpha', provider: 'claude', kind: 'config_dir', value: join(home, 'alpha') });
  h.defineAccount({ name: 'beta', provider: 'claude', kind: 'config_dir', value: join(home, 'beta') });
  seedModelCatalog(h, 'alpha', 'claude-opus-5-5', 'claude-sonnet-5-5');
  seedModelCatalog(h, 'beta', 'claude-opus-5-5');
  h.setAccountUsage(alpha.id, { ok: true, checked_at: new Date().toISOString(), windows: [], default_model: 'claude-opus-5-5',
    models: [{ id: 'claude-opus-5-5', effort_levels: ['low', 'high'] }, { id: 'claude-sonnet-5-5' }] });
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  const boss = h.hire({ handle: 'boss', kind: 'agent', position: 'manager' });
  const human = h.hire({ handle: 'person', kind: 'human', position: 'manager' });
  const me = h.hire({ handle: 'agent', kind: 'agent', position: 'worker', manager: 'boss' });
  const peer = h.hire({ handle: 'peer', kind: 'agent', position: 'worker', manager: 'boss' });
  const sid = h.queuePrompt(me.id, 'task');
  h.db.run("UPDATE sessions SET account_id=?, model='claude-opus-5-5', runtime='claude', sdk_session_id='native-1', status='idle' WHERE id=?", alpha.id, sid);
  const pending = () => h.switchState(h.session(sid)).pending;
  const events = (type: string) => h.db.all<{ actor_id: number; summary: string }>('SELECT actor_id, summary FROM events WHERE type=? AND entity_id=? ORDER BY id', type, sid);
  const tool = (by: number, args: object) => callTool({ h, staffId: by }, 'session_switch', { session: `S-${sid}`, ...args });

  // Cancel through the tool: the swap goes, other switch state stays, and managers hear about it.
  h.setSwitchState(sid, { explicit: true });
  tool(me.id, { account: 'beta', model: 'claude-opus-5-5' });
  assert.equal(pending()?.account_id, h.account('beta').id);
  const said = tool(boss.id, { cancel: true });
  assert.match(said, /Cancelled S-\d+'s pending swap to claude-opus-5-5 on beta/);
  assert.equal(pending(), undefined);
  assert.equal(h.switchState(h.session(sid)).explicit, true, 'only the queued swap is withdrawn');
  assert.deepEqual(events('session.switch_cancelled').map(e => e.actor_id), [boss.id]);
  assert.equal(h.session(sid).account_id, alpha.id);
  assert.throws(() => tool(boss.id, { cancel: true }), /no pending model swap or handover/);
  console.log('ok 1 - session_switch cancel: true withdraws the queued swap and records who did');

  // Same authority as asking for a swap: the agent itself, its manager and any human; a peer is refused.
  h.requestSwitch(boss.id, sid, { model: 'claude-sonnet-5-5' });
  assert.throws(() => tool(peer.id, { cancel: true }), /Only a human, @agent or their manager/);
  assert.equal(pending()?.model, 'claude-sonnet-5-5', 'a refused cancel leaves the swap queued');
  for (const by of [me.id, human.id]) {
    h.requestSwitch(boss.id, sid, { model: 'claude-sonnet-5-5' });
    h.cancelSwitch(by, sid);
    assert.equal(pending(), undefined);
  }
  assert.throws(() => tool(boss.id, { cancel: true, model: 'claude-opus-5-5' }), /Pass cancel alone/);
  h.requestSwitch(boss.id, sid, { model: 'claude-sonnet-5-5' });
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", sid);
  assert.throws(() => h.cancelSwitch(boss.id, sid), /only a live session/);
  h.db.run("UPDATE sessions SET status='idle' WHERE id=?", sid);
  h.cancelSwitch(boss.id, sid);
  console.log('ok 2 - cancelling is authorized like requesting, needs a live session and a pending swap, and takes no target');

  // Asking for exactly what the session runs now withdraws a pending swap instead of queuing a no-op.
  h.requestSwitch(boss.id, sid, { account: 'beta', model: 'claude-opus-5-5' });
  const back = tool(boss.id, { account: 'alpha', model: 'claude-opus-5-5' });
  assert.match(back, /already runs on claude-opus-5-5 on alpha\. Cancelled/);
  assert.equal(pending(), undefined);
  assert.equal(events('session.switch_cancelled').length, 5);
  // A different effort is a real change: it replaces the pending swap.
  h.requestSwitch(boss.id, sid, { account: 'beta', model: 'claude-opus-5-5' });
  tool(boss.id, { account: 'alpha', model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual([pending()?.account_id, pending()?.effort], [alpha.id, 'high']);
  // ...and the matching effort, once the session carries it, withdraws it again.
  h.cancelSwitch(boss.id, sid);
  h.db.run("UPDATE sessions SET effort='high' WHERE id=?", sid);
  h.requestSwitch(boss.id, sid, { model: 'claude-sonnet-5-5' });
  assert.match(tool(boss.id, { model: 'claude-opus-5-5', effort: 'high' }), /Cancelled/);
  assert.equal(pending(), undefined);
  // With nothing pending, the same request still queues as before.
  tool(boss.id, { account: 'alpha', model: 'claude-opus-5-5', effort: 'high' });
  assert.equal(pending()?.account_id, alpha.id);
  console.log('ok 3 - switching back to the current account, model and effort cancels a pending swap; anything else still queues');
} finally {
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true });
}
