import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const dir = mkdtempSync(join(tmpdir(), 'harness-selection-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { Host } = await import('../src/host.ts');
const { selectWorker } = await import('../src/worker-selection.ts');
const { startWeb } = await import('../src/web.ts');
if (process.argv[2] === '--spawn') {
  const h = new Harness(new DB(process.argv[3]));
  h.spawnWorker({ by: h.staff('boss').id, position: 'worker', brief: 'Concurrent allocation' });
  h.db.raw.close(); rmSync(dir, { recursive: true, force: true }); process.exit(0);
}
const path = join(dir, 'test.db'), h = new Harness(new DB(path));
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
const boss = h.staff('boss').id;
const model = 'gpt-6.1-sol', opus = 'claude-opus-5-5';
const reset = new Date(Date.now() + 3600_000).toISOString();
function usage(pct: number, id = model, extra: object = {}) {
  return { ok: true, checked_at: new Date().toISOString(), models: [{ id }],
    windows: [{ label: '5-hour', key: 'five-hour', used_pct: pct, duration_ms: 300 * 60_000, resets_at: reset }], ...extra };
}
function reading(name: string, pct: number, provider: 'codex' | 'claude' = 'codex') {
  const a = h.defineAccount({ name, provider }); h.setAccountUsage(a.id, usage(pct, provider === 'codex' ? model : opus)); return h.account(a.id);
}
const a = reading('a', 20), b = reading('b', 60), c = reading('c', 40, 'claude');
const select = (accounts = [h.account(a.id), h.account(b.id)], models = [model]) => selectWorker(models, accounts, new Map());
assert.equal(select().choice?.account.id, a.id);
assert.equal(select([b, c], [model, opus]).choice?.account.id, c.id);
assert.equal(select([a], [opus]).choice, undefined);
assert.equal(select([a], ['gpt-does-not-exist']).choice, undefined);
const withUsage = (json: any) => ({ ...a, usage_json: JSON.stringify(json) });
assert.equal(select([withUsage(usage(100))]).choice, undefined);
assert.equal(select([withUsage(usage(20, model, { paused_until: reset }))]).choice, undefined);
for (const raw of [null, '{invalid', JSON.stringify(usage(20, model, { checked_at: '2001-01-01' })),
  JSON.stringify(usage(20, model, { ok: false })), JSON.stringify(usage(20, model, { windows: [] })),
  JSON.stringify(usage(20, model, { windows: [{ used_pct: null }] })),
  JSON.stringify(usage(20, model, { windows: [{ used_pct: -1, duration_ms: 300 }] }))]) {
  const choice = select([{ ...a, usage_json: raw }]);
  assert.equal(choice.choice?.quota, 'unknown'); assert.match(choice.reason, /Usage unknown/);
  assert.equal(choice.choice?.used_pct, null);
}
assert.equal(select([withUsage(usage(100, model, { checked_at: '2001-01-01' }))]).choice, undefined, 'stale exhaustion is not treated as free quota');
assert.equal(select([withUsage(usage(20, model, { models: [] }))]).choice?.compatibility, 'unknown');
const otherWindow = withUsage(usage(1, model, { windows: [{ used_pct: 1, duration_ms: 10080 * 60_000, resets_at: reset }] }));
assert.equal(select([otherWindow, b]).choice?.quota, 'unknown', 'incomparable windows do not become precise credit');
assert.match(select([otherWindow, b]).reason, /incomparable/);
const early = withUsage(usage(60, model, { windows: [{ used_pct: 60, duration_ms: 300 * 60_000, resets_at: new Date(Date.now() + 60_000).toISOString() }] }));
assert.equal(select([early, b]).choice?.account.id, a.id, 'reset breaks equal utilization ties');
assert.equal(selectWorker([model], [a, { ...b, usage_json: a.usage_json }], new Map([[a.id, 2]])).choice?.account.id, b.id);
console.log('PASS quota eligibility, compatibility, freshness, exhaustion, comparison and deterministic ties');

h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', worker_models: [model, opus] });
assert.throws(() => h.definePosition({ slug: 'manager', worker_models: [model] }), /only for worker/);
assert.throws(() => h.definePosition({ slug: 'worker', account: 'a' }), /Clear the fixed/);
assert.throws(() => h.definePosition({ slug: 'worker', worker_models: ['  '] }), /nonempty/);
assert.equal(h.position('worker').worker_models, JSON.stringify([model, opus]));
h.definePosition({ slug: 'worker', title: 'Updated' });
assert.equal(h.position('worker').worker_models, JSON.stringify([model, opus]), 'unrelated edit preserves list');
const first = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work' });
const worker = h.staff(first.worker.slice(1)), sid = Number(first.session.slice(2));
assert.equal(worker.account_id, null); assert.equal(worker.model, null);
assert.equal(h.session(sid).account_id, a.id); assert.equal(h.session(sid).runtime, 'codex');
assert.equal(first.selection.model, model); assert.match(first.selection.reason, /bottleneck/);
assert.equal(h.db.get<any>(`SELECT COUNT(*) n FROM events WHERE type='session.selected' AND entity_id=?`, sid).n, 1);
h.definePosition({ slug: 'worker', worker_models: [opus] });
assert.equal(h.queuePrompt(worker.id, 'More work'), sid); assert.equal(h.session(sid).model, model, 'existing session stays pinned');
assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model }), /Explicit model/);
const explicit = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model, account: 'b' });
assert.equal(h.staff(explicit.worker.slice(1)).account_id, b.id); assert.equal(explicit.selection, undefined);
const constrained = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model: opus });
assert.equal(constrained.selection.model, opus); assert.equal(constrained.selection.runtime, 'claude');
// New-session selection is shared by independently hired/revived reviewers as well as worker_spawn.
h.hire({ handle: 'reviewer', kind: 'agent', position: 'worker' });
const reviewSession = h.queuePrompt(h.staff('reviewer').id, 'Review');
assert.equal(h.session(reviewSession).model, opus);
// Host initialization must preserve an allocated pair even when staff/role defaults change.
const host = new Host(h, { log: () => {} });
h.definePosition({ slug: 'worker', worker_models: [] }); h.definePosition({ slug: 'worker', account: 'c', model: opus });
let ran: any;
host['runCodex'] = async (turn: any) => { ran = turn; return {}; };
await host.runTurn(sid);
assert.equal(ran.account.id, a.id); assert.equal(ran.s.model, model); assert.equal(ran.s.runtime, 'codex');
h.definePosition({ slug: 'worker', account: '', model: '', worker_models: [model] });
h.setAccountUsage(a.id, usage(100)); h.setAccountUsage(b.id, usage(100));
// Default Codex profile reports a known incompatibility, rather than an unknown eligible fallback.
h.setAccountUsage(h.account('codex').id, usage(20, 'gpt-other'));
const before = h.db.get<any>('SELECT COUNT(*) n FROM staff').n;
assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'No quota' }), /No eligible/);
assert.equal(h.db.get<any>('SELECT COUNT(*) n FROM staff').n, before, 'allocation failure rolls back worker creation');
console.log('PASS role config, explicit overrides, session pinning, reviewer boundary, exhaustion rollback and actual host initialization');

// Disposable old-schema copy, reopened twice: nullable migration preserves data and is idempotent.
h.db.raw.close(); cpSync(path, join(dir, 'legacy.db'));
const legacy = new DB(join(dir, 'legacy.db'));
legacy.raw.exec('ALTER TABLE positions DROP COLUMN worker_models'); legacy.raw.close();
for (let i = 0; i < 2; i++) {
  const migrated = new DB(join(dir, 'legacy.db'));
  assert.equal(migrated.get<any>(`SELECT worker_models FROM positions WHERE slug='worker'`).worker_models, null);
  assert.equal(migrated.all<any>('PRAGMA table_info(positions)').filter(c => c.name === 'worker_models').length, 1);
  migrated.raw.close();
}
const concurrent = new Harness(new DB(path));
// Equal observations make reservations visible in the live-session tie-break across processes.
concurrent.db.run(`UPDATE sessions SET status='done'`);
concurrent.setAccountUsage(a.id, usage(20)); concurrent.setAccountUsage(b.id, usage(20));
concurrent.db.raw.close();
await Promise.all(Array.from({ length: 4 }, () => new Promise<void>((resolve, reject) => {
  const worker = new Worker(import.meta.filename, { argv: ['--spawn', path] });
  worker.on('error', reject); worker.on('exit', code => code === 0 ? resolve() : reject(new Error(`worker exit ${code}`)));
})));
const verify = new Harness(new DB(path));
const counts = verify.db.all<any>(`SELECT account_id, COUNT(*) n FROM sessions WHERE status='queued' GROUP BY account_id ORDER BY account_id`);
assert.deepEqual(counts.map(x => [x.account_id, x.n]), [[a.id, 2], [b.id, 2]]);
assert.throws(() => verify.deleteAccount('b'), /FOREIGN KEY/, 'allocated session keeps the existing account deletion constraint');
const disposable = verify.defineAccount({ name: 'disposable', provider: 'codex' });
verify.setAccountUsage(disposable.id, usage(1)); verify.deleteAccount('disposable');
assert.equal(selectWorker([model], verify.accounts(), new Map()).choice?.account.id, a.id, 'deleted profiles are not candidates');
assert.equal(verify.session(sid).account_id, a.id);
// T-59 owns historical ID non-reuse; this ticket never stores account IDs in the role list.
assert.deepEqual(JSON.parse(verify.position('worker').worker_models!), [model]);
verify.defineAccount({ name: 'disposable', provider: 'claude' });
assert.equal(selectWorker([model], [verify.account('disposable')], new Map()).choice, undefined, 'replacement provider is evaluated afresh');
console.log('PASS idempotent copied-schema migration, four concurrent allocations and account deletion/recreation');

const port = 20000 + Math.floor(Math.random() * 20000);
const server = startWeb(verify, { me: 'boss', port });
const base = `http://localhost:${port}/api`;
const positions: any[] = await (await fetch(base + '/positions')).json();
assert.deepEqual(positions.find(p => p.slug === 'worker').worker_models, [model]);
const detail: any = await (await fetch(base + '/staff/' + worker.handle)).json();
assert.equal(detail.sessions.find((s: any) => s.id === first.session).selection.model, model);
assert.equal(detail.sessions.find((s: any) => s.id === first.session).account, 'a');
server.close();
// Compile the actual browser module to catch syntax errors in the edited form/session rendering.
const html = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
const js = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)![1];
new Function(js.replace(/^import .*$/gm, ''));
console.log('PASS role API, selected-pair/reason API and browser module syntax');
verify.db.raw.close(); rmSync(dir, { recursive: true, force: true });
