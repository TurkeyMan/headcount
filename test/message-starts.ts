// T-221: a direct message or @mention starts an agent with no live session, whatever its seat kind.
// T-222: an agent's own model setting is honoured even outside its role list, and a start failure is logged.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-message-starts-'));
process.env.HARNESS_HOME = dir;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');

const h = new Harness(new DB(join(dir, 'harness.db')));
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
const logs: string[] = [];
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: line => { logs.push(line); } });
host['usageDue'] = Infinity;
host['clockDue'] = Infinity;
try {
  h.definePosition({ slug: 'lead', title: 'Lead' });
  h.definePosition({ slug: 'pool', title: 'Pool', kind: 'worker' });
  const human = h.hire({ handle: 'human', kind: 'human', position: 'lead' });
  const ada = h.hire({ handle: 'ada', kind: 'agent', position: 'pool' });
  const bee = h.hire({ handle: 'bee', kind: 'agent', position: 'pool' });
  const cid = h.hire({ handle: 'cid', kind: 'agent', position: 'pool' });

  // A direct (two-person) chat to a fresh worker-pool agent with no ticket starts it with the message.
  h.openConversation({ by: human.id, members: ['ada'], message: 'Please look into the failed sessions' });
  host.tick();
  const adaSession = h.activeSession(ada.id);
  assert.ok(adaSession, 'a direct message starts a worker-pool agent with no session');
  assert.equal(adaSession.status, 'queued');
  assert.match(adaSession.prompt!, /Please look into the failed sessions/);

  // An @mention in a group chat starts one too.
  h.openConversation({ by: human.id, members: ['bee', 'cid'], message: 'Group hello' });
  host.tick();
  assert.equal(h.activeSession(bee.id), undefined, 'plain group traffic does not revive a worker with no session');
  const group = h.openConversation({ by: human.id, members: ['bee', 'cid'], message: 'Another group thread' });
  host.tick();
  h.post(group, human.id, '@bee can you take this?');
  host.tick();
  assert.ok(h.activeSession(bee.id), 'an @mention starts a worker-pool agent');

  // An agent whose last session failed is revived by a direct message.
  h.db.run("UPDATE sessions SET status='failed', ended_at=? WHERE id=?", new Date().toISOString(), adaSession.id);
  h.openConversation({ by: human.id, members: ['ada'], message: 'Try again now there is disk space' });
  host.tick();
  const revived = h.activeSession(ada.id);
  assert.ok(revived && revived.id !== adaSession.id, 'a failed agent is revived by a new direct message');
  assert.match(revived.prompt!, /Try again now there is disk space/);

  // A start that cannot be satisfied is logged, and the notice stays pending rather than being dropped.
  h.setStaff('cid', { model: 'model-nobody-serves' });
  h.openConversation({ by: human.id, members: ['cid'], message: 'Are you there?' });
  host.tick();
  assert.equal(h.activeSession(cid.id), undefined);
  assert.ok(logs.some(line => /cannot start @cid/.test(line)), 'an unstartable agent is reported in the host log');
  const pending = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', cid.id)!.n;
  assert.ok(pending > 0, 'the message is kept for a later start, not dropped');
  console.log('PASS direct messages and mentions start any agent; failed agents revive; start failures are logged and keep the message');
} finally {
  h.db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}
