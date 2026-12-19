// T-57: deterministic observations; no model sessions or provider quota consumed.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script, runInNewContext } from 'node:vm';
const dir = mkdtempSync(join(tmpdir(), 'harness-usage-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const h = new Harness();
h.hire({ handle: 'manu', kind: 'human' });
const a = h.defineAccount({ name: 'history', provider: 'codex' });
const weekly = 7 * 86400_000;
const iso = (day: number, min = 0) => new Date(Date.UTC(2026, 0, day, 0, min)).toISOString();
const poll = (day: number, pct: number | null, reset: string | null, min = 0, key = 'weekly', extra = {}) => h.setAccountUsage(a.id, {
  ok: true, checked_at: iso(day, min), windows: [{ key, label: key, duration_ms: weekly, used_pct: pct, resets_at: reset }], models: [], ...extra,
});
const count = () => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM usage_resets WHERE account_id=?', a.id)!.n;
try {
  poll(1, 50, iso(8));
  poll(1, 49.6, iso(8, 1), 10); // jitter
  assert.equal(count(), 0);
  poll(2, null, iso(8));
  poll(2, Number.NaN, iso(8), 1);
  poll(2, 101, iso(8), 2);
  poll(2, 1, iso(8), 10, 'weekly', { ok: false });
  assert.equal(count(), 0, 'nulls and failed polls are no evidence');
  poll(3, 5, iso(10));
  assert.equal(count(), 1);
  const r = h.usageHistory(a.id).windows[0].resets[0];
  assert.equal(r.timing, 'early');
  assert.equal(r.unused_pct, 50.4);
  assert.equal(r.previous_sampled_at, iso(1, 10));
  assert.equal(h.takeNotices(h.staff('manu').id).filter(n => /quota reset early/.test(n.body)).length, 1);
  poll(3, 5, iso(10));
  poll(2, 99, iso(8));
  assert.equal(count(), 1, 'duplicate and stale observations do not reset twice');
  poll(9, 80, iso(10));
  poll(10, 1, iso(17));
  assert.equal(count(), 2);
  assert.equal(h.usageHistory(a.id).windows[0].resets[0].timing, 'expected');
  poll(17, 1, iso(24)); // schedule moves before used percentage catches up
  poll(17, 0, iso(24), 10);
  assert.equal(count(), 3, 'schedule and delayed percentage drop count once');
  poll(18, 90, null, 0, 'model');
  poll(19, 10, null, 0, 'model');
  assert.equal(h.usageHistory(a.id).windows.find(w => w.key === 'model')!.resets[0].timing, 'unknown');
  const before = count();
  poll(20, 0, iso(24), 0, 'weekly', { identity: 'different-signin' });
  assert.equal(count(), before, 'sign-in change establishes a baseline');
  poll(55, 5, iso(24), 0, 'weekly', { identity: 'different-signin' });
  assert.ok(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM usage_samples WHERE account_id=?', a.id)!.n <= 3);
  assert.equal(count(), before, 'pruning preserves reset records and latest inactive model baseline');
  assert.ok(h.db.get('SELECT * FROM usage_samples WHERE window_key=?', 'model'));
  assert.equal(h.db.get<{ period_started_at: string }>("SELECT * FROM usage_samples WHERE account_id=? AND window_key='weekly' ORDER BY id DESC", a.id)!.period_started_at, iso(20), 'period anchor survives pruning');
  // A second account's history and overlapping windows stay separate.
  const b = h.defineAccount({ name: 'other', provider: 'codex' });
  h.setAccountUsage(b.id, { ok: true, checked_at: iso(55), windows: [{ key: 'weekly', label: 'weekly', used_pct: 99, resets_at: iso(60) }] });
  assert.equal(h.usageHistory(b.id).windows[0].periods, 0);
  // Ledger costs: known subtotal + unknown count, half-open period boundaries.
  const sid = h.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'done',?,?)", h.staff('manu').id, iso(1), iso(1));
  for (const [day, cost] of [[4, 2], [5, null], [10, 7]] as const) h.db.run('INSERT INTO ledger (session_id,staff_id,account_id,cost_usd,tokens_in,at) VALUES (?,?,?,?,?,?)', sid, h.staff('manu').id, a.id, cost, 100, iso(day));
  const stats = h.usageHistory(a.id).windows.find(w => w.key === 'weekly')!;
  const expectedPeriod = stats.resets.find(r => r.detected_at === iso(10))!;
  assert.equal(expectedPeriod.spend.cost_usd, 2);
  assert.equal(expectedPeriod.spend.unknown_cost_turns, 1);
  assert.equal(expectedPeriod.spend.turns, 2);
  assert.equal(stats.periods, 3);
  assert.ok(Math.abs(stats.waste_pct! - (50.4 + 20 + 99) / 3) < 0.0001);
  assert.equal(stats.months[0].periods, 3);
  poll(55, 90, iso(60), 0, 'split');
  poll(56, 0, iso(60), 0, 'split');
  const afterDrop = count();
  poll(56, 0, iso(67), 10, 'split');
  assert.equal(count(), afterDrop, 'delayed schedule joins a percentage reset instead of counting twice');
  assert.equal(h.usageHistory(a.id).windows.find(w => w.key === 'split')!.resets[0].reason, 'drop+schedule');
  // Schedule-first reset halves must tolerate reset-time jitter at both inclusive boundaries.
  for (const jitterSeconds of [-60, 30, 60]) {
    const key = `schedule-jitter-${jitterSeconds}`;
    poll(7, 90, iso(8), 0, key);
    poll(8, 90, iso(15), 0, key);
    poll(8, 0, new Date(Date.parse(iso(15)) + jitterSeconds * 1000).toISOString(), 10, key);
    const history = h.usageHistory(a.id).windows.find(w => w.key === key)!;
    assert.equal(history.periods, 1, 'jitter cannot split one reset into two waste periods');
    assert.equal(history.resets[0].timing, 'expected');
    assert.equal(history.resets[0].unused_pct, 10);
    assert.equal(h.db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE type='account.usage_reset' AND json_extract(payload,'$.window_key')=?", key)!.n, 0, 'jitter cannot create an early-reset notice');
  }
  // Reopen: no process-local reset baseline required.
  h.db.raw.close();
  const reopened = new Harness();
  assert.equal(reopened.usageHistory(a.id).windows.find(w => w.key === 'weekly')!.periods, 3);
  reopened.db.raw.close();
  const html = readFileSync(process.argv.find(arg => arg.startsWith('--html='))?.slice(7) || new URL('../src/web/index.html', import.meta.url), 'utf8');
  const inline = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/);
  assert.ok(inline, 'Expected inline classic or module application script');
  new Script(inline[1].replace(/^import .*;\r?$/gm, '')); // Full module syntax checked separately.
  const live = new Harness();
  const web = await new Promise<ReturnType<typeof startWeb>>(ready => {
    const app = startWeb(live, { me: 'manu', port: 0, onListening: () => ready(app) });
  });
  try {
    const res = await fetch(`${web.url}/api/accounts/history/history`);
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.account, 'history');
    assert.equal(body.windows.find((w: any) => w.key === 'weekly').periods, 3);
    const panelCode = html.slice(html.indexOf('async function usagePanel('), html.indexOf('async function viewAccounts('));
    const draw = (data: unknown, archived = false) => runInNewContext(panelCode + '\nusagePanel("history", archived ? data : undefined)', {
      data, archived, api: async () => data, el: (tag: string, attrs: unknown, ...children: unknown[]) => ({ tag, attrs, children }),
    });
    const panel = JSON.stringify(await draw(body));
    assert.match(panel, /Waste over 3 observed periods/);
    assert.match(panel, /with unknown cost/);
    assert.match(panel, /reported tokens/);
    assert.match(panel, /early/);
    assert.match(panel, /overflow-x:auto/);
    assert.match(panel, /chip err/);
    assert.equal((await fetch(`${web.url}/api/accounts/missing/history`)).status, 400);
    live.setAccountUsage(b.id, { ok: true, checked_at: iso(56), windows: [{ key: 'weekly', label: 'weekly', used_pct: 1, resets_at: iso(60) }] });
    live.deleteAccount('other');
    const replacement = live.defineAccount({ name: 'replacement', provider: 'codex' });
    assert.ok(replacement.id > b.id, 'deleted account ids are never reused (T-59)');
    assert.equal(live.usageHistory(replacement.id).windows.length, 0, 'new account cannot inherit history');
    const originalGet = live.db.get.bind(live.db);
    let archiveLedgerQueries = 0;
    live.db.get = ((sql: string, ...params: (string | number | null)[]) => {
      if (/FROM ledger/.test(sql)) archiveLedgerQueries++;
      return originalGet(sql, ...params);
    }) as typeof live.db.get;
    const archived = live.archivedUsage().find(a => a.account === 'other')!;
    live.db.get = originalGet;
    assert.equal(archiveLedgerQueries, 0, 'unavailable archive spend must not query the ledger');
    for (const table of ['usage_samples', 'usage_resets']) {
      const plan = live.db.all(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE account_id IS NULL AND account_name=? AND provider=? AND window_key=? ORDER BY id DESC LIMIT 100`, 'other', 'codex', 'weekly');
      assert.match(JSON.stringify(plan), new RegExp(`${table}_archive`), 'archive lookup must use snapshot index');
    }
    assert.equal(archived.provider, 'codex');
    assert.equal(archived.windows[0].periods, 1, 'deleted account retains snapshot history');
    assert.equal(archived.windows[0].resets[0].unused_pct, 1);
    const archives = await (await fetch(`${web.url}/api/usage-history`)).json() as any[];
    assert.equal(archives[0].account, 'other');
    const archivedPanel = JSON.stringify(await draw(archives[0], true));
    assert.match(archivedPanel, /other \(codex, deleted\)/);
    assert.match(archivedPanel, /Unavailable/);
  } finally { web.close(); live.db.raw.close(); }
  console.log('usage history checks passed: jitter, reset timing, dedupe, gaps, identity, pruning, restart, waste, ledger, HTTP and UI syntax');
} finally {
  try { h.db.raw.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
}
