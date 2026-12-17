// T-304: burn query over a disposable ledger. No model sessions, no live data.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-burn-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { burnOf, MAX_BUCKETS } = await import('../src/burn.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const h = new Harness();
const NOW = new Date(Date.UTC(2026, 11, 15, 12, 0, 0));
const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();
const close = (a: number | null, b: number, msg?: string) => assert.ok(a != null && Math.abs(a - b) < 1e-9, `${msg ?? ''} ${a} ≠ ${b}`);
let web: { close(): Promise<void> } | undefined;
try {
  h.definePosition({ slug: 'coder', title: 'Coder' });
  h.hire({ handle: 'manu', kind: 'human', position: 'coder' });
  h.hire({ handle: 'ada', kind: 'agent', position: 'coder' });
  h.hire({ handle: 'bob', kind: 'agent', position: 'coder' });
  const manu = h.staff('manu').id, ada = h.staff('ada').id, bob = h.staff('bob').id;
  h.defineProject({ by: manu, slug: 'alpha', name: 'Alpha' });
  const t1 = h.createTicket({ by: manu, title: 'In alpha', project: 'alpha' } as any);
  const t2 = h.createTicket({ by: manu, title: 'No project' });
  h.db.run('UPDATE tickets SET project_id=(SELECT id FROM projects WHERE slug=?) WHERE id=?', 'alpha', t1);
  const key = h.defineAccount({ name: 'paid', provider: 'claude', kind: 'api_key_env', value: 'ANTHROPIC_TEST_KEY' });
  const plan = h.defineAccount({ name: 'plan', provider: 'claude', kind: 'config_dir', value: dir });
  const cx = h.defineAccount({ name: 'cx', provider: 'codex' });
  const session = (staff: number, ticket: number | null) => h.db.insert("INSERT INTO sessions (staff_id,status,ticket_id,created_at,updated_at) VALUES (?,'done',?,?,?)", staff, ticket, ago(0), ago(0));
  const s1 = session(ada, t1), s2 = session(bob, t2), s3 = session(ada, null);
  const turn = (sid: number, staff: number, ticket: number | null, runtime: string, model: string, account: number | null, at: string,
    v: { cost?: number | null; tin?: number | null; tout?: number | null; read?: number | null; write?: number | null }) =>
    h.db.insert(`INSERT INTO ledger (session_id,staff_id,ticket_id,runtime,model,account_id,cost_usd,tokens_in,tokens_out,cache_read,cache_write,at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, sid, staff, ticket, runtime, model, account, v.cost ?? null, v.tin ?? null, v.tout ?? null, v.read ?? null, v.write ?? null, at);
  // 30 minutes ago: Claude on an API key and on a sign-in; Codex priced by estimate.
  turn(s1, ada, t1, 'claude', 'claude-opus-5-5', key.id, ago(1800), { cost: 1.5, tin: 100, tout: 50, read: 1000, write: 200 });
  turn(s1, ada, t1, 'claude', 'claude-opus-5-5', plan.id, ago(1700), { cost: 0.5, tin: 10, tout: 5, read: 100, write: 20 });
  turn(s2, bob, t2, 'codex', 'gpt-6.1-sol', cx.id, ago(1600), { tin: 1_000_000, read: 2_000_000, tout: 100_000, write: 0 }); // 3.2
  // 3 hours ago: no ticket; account later deleted (dangling id) → basis unknown, neither API key nor sign-in.
  turn(s3, ada, null, 'claude', 'claude-opus-5-5', 999, ago(3 * 3600), { cost: 0.25, tin: 1, tout: 1, read: 1, write: 1 });
  // 3 days ago: Codex unknown model (uncovered), and a Claude turn with no cost or tokens.
  turn(s2, bob, t2, 'codex', 'mystery', cx.id, ago(3 * 86400), { tin: 5, tout: 5, read: 5 });
  turn(s1, ada, t1, 'claude', 'claude-opus-5-5', plan.id, ago(3 * 86400), {});
  // 60 days ago: old history, outside 30d.
  turn(s1, ada, t1, 'claude', 'claude-opus-5-5', key.id, ago(60 * 86400), { cost: 10, tin: 1, tout: 1, read: 0, write: 0 });

  // T-281's migration adds cache_write_5m/1h; drop them here to check a pre-T-281 schema first, then add them back below.
  const cols = () => new Set(h.db.all<{ name: string }>('PRAGMA table_info(ledger)').map(c => c.name));
  for (const c of ['cache_write_5m', 'cache_write_1h']) if (cols().has(c)) h.db.run(`ALTER TABLE ledger DROP COLUMN ${c}`);
  // ── company, 1h: three turns; costs stay in their classes ──
  let b = burnOf(h, 'company', undefined, '1h', NOW);
  assert.equal(b.totals.turns, 3);
  close(b.totals.claude.api_key.usd, 1.5, 'api key');
  close(b.totals.claude.signin.usd, 0.5, 'sign-in');
  close(b.totals.codex_estimate.usd, 3.2, 'codex estimate');
  assert.equal(b.totals.codex_estimate.covered_turns, 1);
  assert.equal(b.totals.unpriced_turns, 0);
  assert.equal(b.totals.tokens.input, 1_000_110);
  assert.equal(b.series.length, 13, '5-minute buckets over one hour (aligned, inclusive)');
  assert.equal(b.bucket_s, 300);
  assert.equal(b.series.reduce((n, p) => n + p.turns, 0), 3, 'series adds up to the totals');
  close(b.series.reduce((n, p) => n + (p.codex_estimate_usd ?? 0), 0), 3.2);
  assert.ok(b.series.every(p => p.turns || p.claude_api_key_usd === null), 'empty buckets report null cost, not 0');
  assert.equal(b.totals.cache_write_split, null, 'no T-281 columns on this schema → split unavailable');
  assert.equal(b.split_available, false);
  assert.deepEqual(b.unavailable, []);

  // ── quick windows and 24h/7d/30d/all ──
  assert.equal(b.quick['24h'].turns, 4);
  assert.equal(b.quick['7d'].turns, 6);
  assert.equal(b.quick.all.turns, 7);
  close(b.quick['24h'].claude.signin.usd, 0.5, 'only the known sign-in account counts as sign-in');
  close(b.quick['24h'].claude.unknown.usd, 0.25, 'a deleted account has an unknown basis');
  assert.equal(b.quick['1h'].claude.unknown.usd, null, 'no unknown-basis turns in the last hour → null');
  b = burnOf(h, 'company', undefined, '7d', NOW);
  assert.equal(b.totals.turns, 6);
  assert.equal(b.totals.unpriced_turns, 2, 'unknown Codex model and the Claude turn without cost');
  assert.equal(b.totals.codex_estimate.unsupported_turns, 1);
  assert.equal(b.totals.tokens.counted_turns, 5);
  assert.equal(b.series.length, 29);
  b = burnOf(h, 'company', undefined, 'all', NOW);
  assert.equal(b.totals.turns, 7);
  close(b.totals.claude.api_key.usd, 11.5);
  assert.ok(b.series.length <= MAX_BUCKETS + 1 && b.bucket_s === 86400);
  assert.equal(b.first_turn_at, ago(60 * 86400));

  // ── company breakdown: no ticket kept apart from ticket-without-project (C-875) ──
  const projects = b.breakdowns.find(x => x.by === 'project')!.rows;
  assert.deepEqual(projects.map(r => [r.label, r.turns]).sort(), [['Alpha', 4], ['No ticket', 1], ['Ticket without a project', 2]]);
  assert.equal(projects.find(r => r.label === 'Alpha')!.ref, 'P:alpha');
  const staff = b.breakdowns.find(x => x.by === 'staff')!.rows;
  assert.deepEqual(staff.map(r => r.ref).sort(), ['@ada', '@bob']);
  close(staff.find(r => r.ref === '@bob')!.codex_estimate_usd, 3.2);
  assert.equal(staff.find(r => r.ref === '@bob')!.claude_sdk_usd, null, 'no Claude turns → null, not 0');

  // A worker whose turns reported no tokens at all, one with no account (host default): unknown, never 0.
  h.hire({ handle: 'cy', kind: 'agent', position: 'coder' });
  const cy = h.staff('cy').id, s4 = session(cy, null);
  turn(s4, cy, null, 'claude', 'claude-opus-5-5', null, ago(600), { cost: 0.4 });
  turn(s4, cy, null, 'claude', 'claude-opus-5-5', null, ago(500), {});
  const cyRow = burnOf(h, 'company', undefined, '24h', NOW).breakdowns.find(x => x.by === 'staff')!.rows.find(r => r.ref === '@cy')!;
  assert.equal(cyRow.tokens, null, 'all token fields null → unknown, not 0');
  close(cyRow.claude_sdk_usd, 0.4);
  const cyTotals = burnOf(h, 'staff', 'cy', '24h', NOW).totals;
  close(cyTotals.claude.unknown.usd, 0.4, 'no account → unknown basis');
  assert.equal(cyTotals.claude.signin.turns, 0);
  assert.equal(cyTotals.tokens.input, null);
  h.db.run('DELETE FROM ledger WHERE staff_id=?', cy);

  // ── other scopes ──
  b = burnOf(h, 'project', 'alpha', 'all', NOW);
  assert.equal(b.totals.turns, 4);
  assert.match(b.notes.attribution!, /current project/);
  assert.equal(burnOf(h, 'staff', 'bob', 'all', NOW).totals.turns, 2);
  assert.equal(burnOf(h, 'session', `S-${s3}`, 'all', NOW).totals.turns, 1);
  b = burnOf(h, 'ticket', `T-${t2}`, '24h', NOW);
  assert.equal(b.totals.turns, 1);
  assert.equal(b.totals.runtimes[0].runtime, 'codex');
  // Moving a ticket moves its history (attribution by current project).
  h.db.run('UPDATE tickets SET project_id=NULL WHERE id=?', t1);
  assert.equal(burnOf(h, 'project', 'alpha', 'all', NOW).totals.turns, 0);
  h.db.run('UPDATE tickets SET project_id=(SELECT id FROM projects WHERE slug=?) WHERE id=?', 'alpha', t1);

  assert.throws(() => burnOf(h, 'company', undefined, '2y' as any, NOW), /Unknown burn window/);
  assert.throws(() => burnOf(h, 'staff', undefined, '1h', NOW), /needs an id/);
  assert.throws(() => burnOf(h, 'project', 'nope', '1h', NOW), /No such project/);

  // ── indexes: windowed company and worker queries range-scan (C-875) ──
  const plan1 = h.db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM ledger l WHERE 1 AND l.at>=?", ago(3600)).map(r => r.detail).join(' ');
  assert.match(plan1, /ledger_at/);
  const plan2 = h.db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM ledger l LEFT JOIN accounts a ON a.id=l.account_id WHERE l.staff_id=? AND l.at>=? GROUP BY l.runtime", ada, ago(3600)).map(r => r.detail).join(' ');
  assert.match(plan2, /ledger_staff_time/);

  // ── T-281 columns present: reported split with coverage; NULL never summed as 0 (C-874) ──
  for (const c of ['cache_write_5m', 'cache_write_1h']) if (!cols().has(c)) h.db.run(`ALTER TABLE ledger ADD COLUMN ${c} INTEGER`);
  h.db.run('UPDATE ledger SET cache_write_5m=50, cache_write_1h=100 WHERE cache_write=200');
  b = burnOf(h, 'company', undefined, '1h', NOW);
  assert.equal(b.split_available, true);
  assert.deepEqual(b.totals.cache_write_split, { turns: 1, of_turns: 3, w5m: 50, w1h: 100, unsplit: 50 });
  assert.deepEqual(burnOf(h, 'staff', 'bob', '1h', NOW).totals.cache_write_split, { turns: 0, of_turns: 1, w5m: null, w1h: null, unsplit: null });

  // ── HTTP route, and the company route table knows it ──
  const port = 19000 + Math.floor(Math.random() * 10000);
  web = startWeb(h, { me: 'manu', port });
  await new Promise(ok => setTimeout(ok, 200));
  const res = await fetch(`http://127.0.0.1:${port}/api/burn?scope=staff&id=ada&window=all`);
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.equal(body.scope.ref, '@ada');
  assert.equal(body.totals.turns, 5);
  const bad = await fetch(`http://127.0.0.1:${port}/api/burn?scope=company&window=forever`);
  assert.ok(bad.status >= 400);
  console.log('burn: ok');
} finally {
  await web?.close();
  h.db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}
