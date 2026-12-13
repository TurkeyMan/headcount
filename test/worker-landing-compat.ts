import { seedModelCatalog } from './fixtures/model-catalog.ts';
// T-1/T-125 compatibility: disposable queue records and approval only, never a runner/publication/restart.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 't1-landing-compat-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { approveLanding, requestLanding, landingStatus, verifyLanding } = await import('../src/landing-queue.ts');
const dbPath = join(home, 'fixture.db');
let h = new Harness(new DB(dbPath));
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
try {
  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  const manager = h.hire({ handle: 'manager', kind: 'human' }).id;
  const worker = h.hire({ handle: 'worker', kind: 'agent' }).id;
  const reviewer = h.hire({ handle: 'reviewer', kind: 'agent', position: 'reviewer' }).id;
  const ticket = h.createTicket({ by: manager, title: 'Disposable approval fixture' });
  h.updateTicket(ticket, manager, { status: 'review' });
  const item = h.addItem({ on: `T-${ticket}`, by: manager, kind: 'check', text: 'Independent review' });
  h.db.run('UPDATE items SET reviewer_id=? WHERE id=?', reviewer, item);
  h.reviewRequest(ticket, manager);
  // Shape-valid fixture IDs only: this test does not fetch or inspect any Git repository.
  const args = { review_item: item, commit: 'a'.repeat(40), base: 'b'.repeat(40), tree: 'c'.repeat(40) };
  assert.throws(() => approveLanding(h, manager, { ...args, round: 1 }), /assigned reviewer/);
  assert.throws(() => requestLanding(h, worker, args), /manager/);
  approveLanding(h, reviewer, { ...args, round: 1 });
  const landing = requestLanding(h, manager, args);
  verifyLanding(h, landing);
  h.db.run('UPDATE landings SET review_base_id=NULL WHERE id=?', landing.id); // A request written before merge support.
  assert.equal(landing.state, 'queued');
  assert.throws(() => landingStatus(h, worker, landing.id), /accessible/);
  const approval = landing.approval_event_id;

  const account = h.account('codex');
  h.setAccountUsage(account.id, { ok: true, checked_at: new Date().toISOString(), models: [{ id: 'gpt-6.1-sol' }],
    windows: [{ key: 'primary', label: '5-hour', duration_ms: 18_000_000, used_pct: 25, resets_at: new Date(Date.now() + 3600_000).toISOString() }] });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', worker_models: ['gpt-6.1-sol'] });
  const spawned = h.spawnWorker({ by: manager, position: 'coder', brief: 'Record-only fixture' });
  assert.equal(spawned.selection.account_id, account.id);
  assert.equal(h.session(Number(spawned.session.slice(2))).status, 'queued');
  assert.equal(landingStatus(h, manager, landing.id).approval_event_id, approval);
  verifyLanding(h, landing);
  h.db.raw.close();
  h = new Harness(new DB(dbPath));
  assert.equal(landingStatus(h, manager, landing.id).state, 'queued');
  verifyLanding(h, landingStatus(h, manager, landing.id));
  for (const [table, column] of [['positions', 'worker_models'], ['sessions', 'active_prompt'], ['notices', 'claimed_session'],
    ['sessions', 'switch_json'], ['items', 'landing_approval_id'], ['landings', 'approval_event_id'], ['landings', 'rebase_assertion_id'],
    ['landings', 'review_base_id']])
    assert.ok(h.db.all<any>(`PRAGMA table_info(${table})`).some(c => c.name === column), `${table}.${column} retained`);
  assert.ok(h.db.get<any>('SELECT last_id FROM account_id_sequence WHERE singleton=1').last_id >= account.id);
  assert.equal(h.db.get<any>('PRAGMA integrity_check').integrity_check, 'ok');
  assert.deepEqual(h.db.all('PRAGMA foreign_key_check'), []);
  h.reviewRequest(ticket, manager);
  assert.throws(() => verifyLanding(h, landingStatus(h, manager, landing.id)), /review|approved|verdict|assigned/i);
  assert.equal(landingStatus(h, manager, landing.id).state, 'queued', 'validation never publishes a request');
  console.log('PASS T1 selection preserves T125 approval/queue authorization, persistence, round invalidation and all lifecycle migrations; no runner or restart');
} finally { h.db.raw.close(); rmSync(home, { recursive: true, force: true }); }
