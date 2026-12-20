import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import type { WorkerBackends } from '../src/host.ts';

const home = mkdtempSync(join(tmpdir(), 'harness-session-end-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');

const h = new Harness();
try {
  h.definePosition({ slug: 'lead', title: 'Lead' });
  h.definePosition({ slug: 'vacant', title: 'Vacant', reports_to: 'lead' });
  h.definePosition({ slug: 'managed-pool', title: 'Managed pool', kind: 'worker', reports_to: 'vacant' });
  h.definePosition({ slug: 'unoccupied', title: 'Unoccupied' });
  h.definePosition({ slug: 'other-pool', title: 'Other pool', kind: 'worker', reports_to: 'unoccupied' });
  h.definePosition({ slug: 'standing', title: 'Standing' });
  const lead = h.hire({ handle: 'lead', kind: 'human', position: 'lead' });
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');

  const query = (({ prompt }: any) => (async function* () {
    const input = (await prompt[Symbol.asyncIterator]().next()).value;
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', user_message_uuids: [input.uuid] };
  })()) as WorkerBackends['query'];
  const host = new Host(h, { accountProbes: false, log: () => {}, backends: { query } });

  async function end(staffId: number, sessionId: number) {
    callTool({ h, staffId, sessionId }, 'session_end', { summary: 'Finished.' });
    assert.equal(h.session(sessionId).end_requested, 1);
    await host.runTurn(sessionId);
    assert.equal(h.session(sessionId).status, 'done');
    assert.equal(h.session(sessionId).error, null);
  }

  const inherited = h.hire({ handle: 'inherited', kind: 'agent', position: 'managed-pool' });
  assert.equal(inherited.manager_id, null);
  assert.deepEqual(h.managersOf(inherited).map(m => m.id), [lead.id]);
  const first = h.queuePrompt(inherited.id, 'Finish first session');
  // A handover can leave a successor live while the previous session closes.
  const second = h.db.insertSession(`INSERT INTO sessions (staff_id, status, prompt, account_id, model, created_at, updated_at)
    SELECT staff_id, 'queued', 'Finish second session', account_id, model, created_at, updated_at FROM sessions WHERE id=?`, first);
  await end(inherited.id, first);
  assert.equal(h.activeSession(inherited.id)?.id, second);
  assert.equal(h.staff(inherited.id).status, 'active', 'keep the worker while its successor is live');
  assert.deepEqual(h.seatsOf(inherited.id).map(p => p.slug), ['managed-pool']);
  await end(inherited.id, second);
  assert.equal(h.activeSession(inherited.id), undefined);
  assert.equal(h.staff(inherited.id).status, 'retired', 'retire the pool-managed worker after its last session');
  assert.deepEqual(h.seatsOf(inherited.id), []);

  const direct = h.hire({ handle: 'direct', kind: 'agent', position: 'other-pool', manager: 'lead' });
  await end(direct.id, h.queuePrompt(direct.id, 'Finish work'));
  assert.equal(h.staff(direct.id).status, 'retired');

  const unmanaged = h.hire({ handle: 'unmanaged', kind: 'agent', position: 'other-pool' });
  assert.deepEqual(h.managersOf(unmanaged), []);
  await end(unmanaged.id, h.queuePrompt(unmanaged.id, 'Finish work'));
  assert.equal(h.staff(unmanaged.id).status, 'active');
  assert.deepEqual(h.seatsOf(unmanaged.id).map(p => p.slug), ['other-pool']);

  const standing = h.hire({ handle: 'mixed-seats', kind: 'agent', position: 'managed-pool' });
  h.seat(standing.id, 'standing');
  assert.deepEqual(h.managersOf(standing).map(m => m.id), [lead.id]);
  await end(standing.id, h.queuePrompt(standing.id, 'Finish work'));
  assert.equal(h.staff(standing.id).status, 'active');
  assert.deepEqual(h.seatsOf(standing.id).map(p => p.slug), ['managed-pool', 'standing']);
  console.log('PASS session_end retires managed pool workers only after their last live session');
} finally {
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true });
}
