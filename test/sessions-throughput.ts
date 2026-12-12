// Disposable, model-free regression for T-110. Never opens the live database.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const dir = mkdtempSync(join(process.cwd(), '.throughput-test-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { callTool, toolsFor } = await import('../src/tools.ts');
const { identify } = await import('../src/mcp.ts');
const h = new Harness();
try {
  h.definePosition({ slug: 'human', title: 'Human', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker' });
  h.hire({ handle: 'human', kind: 'human', position: 'human' });
  h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
  const contexts = ['human', 'worker'].map(handle => ({ h, staffId: h.staff(handle).id }));
  const call = (name: string, args = {}, ctx = contexts[1]) => JSON.parse(callTool(ctx, name, args));
  assert.deepEqual(call('sessions_summary').counts, { queued: 0, running: 0, idle: 0, done: 0, failed: 0 });
  const stamp = new Date().toISOString();
  const insert = (id: number, status: string) => h.db.run(`INSERT INTO sessions(id,staff_id,status,prompt,created_at,updated_at) VALUES(?,?,?,?,?,?)`, id, contexts[1].staffId, status, 'PRIVATE PROMPT', stamp, stamp);
  // The newest 30 all idle; older running and queued records must remain visible in summary.
  for (let id = 1; id <= 80; id++) insert(id, id > 50 ? 'idle' : ['queued', 'running', 'idle', 'done', 'failed'][(id - 1) % 5]);
  const changes = () => h.db.get<{ n: number }>('SELECT total_changes() n')!.n;
  const beforeChanges = changes();
  const beforeEvents = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM events')!.n;
  for (const ctx of contexts) {
    // Existing read visibility is unchanged for humans and non-manager workers.
    for (const name of ['sessions_list', 'sessions_summary']) assert.ok(toolsFor(h, ctx.staffId).some(t => t.name === name));
    const first = call('sessions_list', {}, ctx);
    assert.equal(first.length, 30);
    assert.deepEqual(Object.keys(first[0]), ['id', 'staff', 'status', 'ticket_id', 'turns', 'cost_usd', 'updated_at', 'summary', 'error']);
    assert.ok(first.every((x: any) => x.status === 'idle'));
    const summary = call('sessions_summary', {}, ctx);
    assert.equal(summary.source, 'durable_database');
    assert.equal(summary.total, 80);
    assert.equal(summary.active, 60);
    assert.deepEqual(summary.counts, { queued: 10, running: 10, idle: 40, done: 10, failed: 10 });
    assert.match(summary.limits, /not observed host capacity/);
    assert.ok(!JSON.stringify(summary).includes('PRIVATE PROMPT'));
  }
  assert.equal(changes(), beforeChanges);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM events')!.n, beforeEvents);
  const first = call('sessions_list');
  insert(81, 'queued'); // New insertion must not shift or duplicate subsequent pages.
  h.db.run('UPDATE sessions SET token=? WHERE id=81', 'fixture-token');
  assert.throws(() => identify(h, { HARNESS_SESSION: '81', HARNESS_TOKEN: 'wrong' }), /token rejected/);
  const authenticated = identify(h, { HARNESS_SESSION: '81', HARNESS_TOKEN: 'fixture-token' });
  assert.equal(call('sessions_summary', {}, authenticated).total, 81);
  assert.ok(!JSON.stringify(call('sessions_summary', {}, authenticated)).includes('fixture-token'));
  const seen = first.map((x: any) => x.id);
  let page = first;
  do {
    page = call('sessions_list', { before_id: page.at(-1).id });
    seen.push(...page.map((x: any) => x.id));
  } while (page.length);
  assert.deepEqual(seen, Array.from({ length: 80 }, (_, i) => `S-${80 - i}`));
  assert.equal(new Set(seen).size, 80);
  assert.equal(call('sessions_list', { before_id: 51, limit: 200 }).length, 50);
  assert.equal(call('sessions_list', { before_id: 'S-1' }).length, 0);
  const active: any[] = [];
  let cursor: string | undefined;
  do {
    page = call('sessions_list', { active_only: true, limit: 7, ...(cursor ? { before_id: cursor } : {}) });
    active.push(...page);
    cursor = page.at(-1)?.id;
  } while (page.length);
  assert.equal(active.length, 61);
  assert.ok(active.every(x => ['queued', 'running', 'idle'].includes(x.status)));
  for (const limit of [0, -1, 201, 1.5, '30']) assert.throws(() => call('sessions_list', { limit }), /Bad arguments/);
  for (const before_id of [0, -1, 1.5, 'T-12', 'S-0', 'S-1 OR 1=1', 'S-9007199254740993']) assert.throws(() => call('sessions_list', { before_id }));
  assert.throws(() => h.listSessions({ limit: -1 }));
  assert.throws(() => h.listSessions({ before_id: Infinity }));
  // Summary includes staff holds/status, rather than silently claiming these records are runnable.
  h.db.run(`UPDATE staff SET status='paused' WHERE id=?`, contexts[1].staffId);
  assert.equal(call('sessions_summary').active, 61);
  h.db.run(`UPDATE staff SET status='retired' WHERE id=?`, contexts[1].staffId);
  assert.equal(call('sessions_summary').active, 61);
  console.log('PASS: >30 mixed states, all-population counts, stable cursor under insertion, filters, boundary validation, unchanged read visibility and no read-side writes.');
} finally {
  h.db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}
