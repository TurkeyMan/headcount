// A queued session with a pending switch waits on the account it is switching to, not on the one it leaves.
// Disposable in-memory fixture; the host's dispatch loop runs for real with the provider turn replaced by a recorder.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
const home = mkdtempSync(join(tmpdir(), 'harness-switch-dispatch-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');

const HELD = '2099-01-01T00:00:00.000Z';
const h = new Harness(new DB(':memory:'));
const a = h.defineAccount({ name: 'alpha', provider: 'claude', kind: 'config_dir', value: join(home, 'alpha') });
const b = h.defineAccount({ name: 'beta', provider: 'claude', kind: 'config_dir', value: join(home, 'beta') });
seedModelCatalog(h, 'alpha', 'claude-opus-5-5');
seedModelCatalog(h, 'beta', 'claude-opus-5-5');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
const me = h.hire({ handle: 'agent', kind: 'agent', position: 'worker', manager: 'boss' });
const sid = h.queuePrompt(me.id, 'task');
h.db.run("UPDATE sessions SET account_id=?, model='claude-opus-5-5', runtime='claude', sdk_session_id='native-1' WHERE id=?", a.id, sid);
const host = new Host(h, { maxConcurrent: 5, debounceMs: 0, log: () => {} });
host['usageDue'] = Infinity; host['clockDue'] = Infinity;
const dispatched: number[] = [];
host['runTurn'] = async (id: number) => { dispatched.push(id); };
try {
  h.pauseAccount(a.id, HELD, 'limit');
  h.pauseAccount(b.id, HELD, 'limit');
  h.requestSwitch(boss.id, sid, { account: 'beta', model: 'claude-opus-5-5' });
  host.tick();
  assert.deepEqual(dispatched, [], 'a held target holds the switch');
  h.pauseAccount(b.id, null);
  host.tick();
  assert.deepEqual(dispatched, [sid], 'the switch leaves its held account once the target is free');
  console.log('ok 1 - a pending switch waits on its target account and leaves a held source');
} finally {
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true });
}
