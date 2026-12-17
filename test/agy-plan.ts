// Antigravity plan setting and the estimated subscription allocation of agy turns. Disposable data; no agy process runs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-agy-plan-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { burnOf } = await import('../src/burn.ts');
const q = await import('../src/agy-quota.ts');
const { QuotaClusters } = await import('../src/agy-clusters.ts');
const h = new Harness();
const close = (a: number | null | undefined, b: number, msg = '') => assert.ok(a != null && Math.abs(a - b) < 1e-9, `${msg}: ${a} ≠ ${b}`);
const usage = (weekly: Record<string, [number, string | null]>) => JSON.stringify({ command: { data: { groups: Object.entries(weekly).map(([id, [f, reset]]) => ({
  name: id, buckets: [{ id, window: 'weekly', remaining_fraction: f, ...(reset ? { reset_time: reset } : {}) }, { id: id.replace('weekly', '5h'), window: '5h', remaining_fraction: 0.1, reset_time: '2026-12-16T16:44:21Z' }] })) } } });
const RESET = '2026-12-22T05:32:52Z';
const read = (g: number, p = 1, reset: string | null = RESET) => q.parseWeekly(usage({ 'gemini-weekly': [g, reset], '3p-weekly': [p, null] }));
try {
  h.definePosition({ slug: 'coder', title: 'Coder' });
  h.hire({ handle: 'manu', kind: 'human', position: 'coder' });
  h.hire({ handle: 'ada', kind: 'agent', position: 'coder' });
  const ada = h.staff('ada').id;

  // ── plan setting ──
  const agy = h.defineAccount({ name: 'gemini', provider: 'gemini', kind: 'default' });
  assert.equal(h.accountView(agy).plan, null, 'no plan until one is chosen');
  h.defineAccount({ name: 'gemini', plan: 'ai-pro' });
  assert.deepEqual(h.accountView(h.account('gemini')).plan, { id: 'ai-pro', label: 'Google AI Pro', usd_month: 19.99, custom: false });
  h.db.run('UPDATE accounts SET usage_json=? WHERE name=?', JSON.stringify({ ok: true, windows: [], models: [], not_applicable: [{ field: 'credits', reason: 'subscription quota' }] }), 'gemini');
  assert.equal(h.accountView(h.account('gemini')).usage!.plan, 'Google AI Pro', 'the plan names the account as Claude plans do');
  h.defineAccount({ name: 'gemini', plan: 'custom', plan_usd_month: 42.5 });
  assert.equal(h.accountView(h.account('gemini')).usage!.plan, 'Custom plan ($42.50/month)');
  assert.throws(() => h.defineAccount({ name: 'gemini', plan: 'custom', plan_usd_month: null }), /monthly price/);
  assert.throws(() => h.defineAccount({ name: 'gemini', plan: 'custom', plan_usd_month: -1 }), /monthly price/);
  assert.throws(() => h.defineAccount({ name: 'gemini', plan: 'enterprise' }), /Unknown plan/);
  h.defineAccount({ name: 'gemini', note: 'unrelated edit' });
  assert.equal(h.account('gemini').plan, 'custom', 'other edits keep the plan');
  h.defineAccount({ name: 'gemini', plan: 'free' });
  assert.equal(h.accountView(h.account('gemini')).plan!.usd_month, 0, 'Free is a known $0');
  h.defineAccount({ name: 'gemini', plan: '' });
  assert.equal(h.account('gemini').plan, null, 'cleared');
  h.defineAccount({ name: 'key', provider: 'gemini', kind: 'api_key_env', value: 'GEMINI_TEST_KEY' });
  assert.throws(() => h.defineAccount({ name: 'key', plan: 'ai-pro' }), /Only Antigravity sign-ins/);
  assert.throws(() => h.defineAccount({ name: 'claude', provider: 'claude', plan: 'ai-pro' }), /Only Antigravity sign-ins/);
  assert.equal('plan' in h.accountView(h.account('key')), false, 'API keys have no plan field');
  for (const p of q.AGY_PLANS) assert.ok(p.usd_month >= 0 && p.label);

  // ── probe evidence: the observed A/B trace never yields a figure ──
  const A1 = 0.996479868888855, B = 0.9867628216743469, A2 = 0.9963213205337524;
  const seq = (values: number[]) => { let i = 0; return async () => read(values[i++ % values.length]); };
  let ev = await q.probe(seq([B, A1, B, B]), { concurrency: 1 });
  assert.equal(ev.stopped, 'conflict', 'stops at the first conflict');
  assert.equal(ev.reads, 2);
  assert.deepEqual((ev.buckets['gemini-weekly'] as any).values.map((v: any) => v.remaining), [B, A1], 'distinct sampled values kept');
  const before = ev;
  const after = await q.probe(seq([A2, B]), { concurrency: 1 });
  let deltas = q.clusterDeltas(before, after);
  assert.equal(deltas.find(d => d.bucket === 'gemini-weekly')!.state, 'conflict', 'disagreement withholds attribution: no min, max, vote or "the one that moved"');
  const turn = (tin: number | null, tout: number | null, read_: number | null, id = 1) => ({ ledger_id: id, tokens_in: tin, tokens_out: tout, cache_read: read_ });
  let est = q.allocate([turn(100, 10, 900)], deltas, q.weeklyUsd(19.99));
  // The unused 3p group measured 0 used while Gemini conflicted: partial, with the Gemini half withheld (never shifted).
  assert.equal(est[0].status, 'partial');
  assert.equal(est[0].usd, 0);
  assert.equal(est[0].reason, 'measured Claude/GPT; withheld Gemini (conflict)');

  // A probe with every read agreeing, six at most, three at a time.
  let calls = 0;
  ev = await q.probe(async () => { calls++; return read(0.5); });
  assert.equal(calls, 6); assert.equal(ev.buckets['gemini-weekly'].state, 'agreed');
  // Bounded in time: a hung read is recorded as failed, never waited on past the budget.
  ev = await q.probe(() => new Promise(() => {}), { budgetMs: 50 });
  assert.ok(ev.failed >= 1); assert.equal(ev.buckets['gemini-weekly'].state, 'missing');
  // Mixed evidence: agreeing reads beside a failed or timed-out read never agree, so neither boundary can price a turn.
  const okThen = (fail: () => Promise<any>) => { let i = 0; return () => i++ % 2 ? fail() : Promise.resolve(read(0.9)); };
  const failing = okThen(async () => ({ error: 'agy usage exited with 1' }));
  const hanging = okThen(() => new Promise(() => {}));
  for (const [label, r] of [['error', failing], ['timeout', hanging]] as const) {
    const bound = await q.probe(r, { concurrency: 1, budgetMs: 80 });
    assert.ok(bound.failed >= 1, label);
    assert.ok(bound.errors!.length, label + ': distinct failures kept for audit');
    for (const g of ['gemini-weekly', '3p-weekly']) assert.equal(bound.buckets[g].state, 'missing', `${label}: ${g}`);
    const agreed = q.qualify([read(0.8), read(0.8)], 'now');
    for (const [b, a] of [[bound, agreed], [q.qualify([read(0.9), read(0.9)], 'now'), bound]]) {
      const e = q.allocate([turn(100, 0, 0)], q.clusterDeltas(b, a), q.weeklyUsd(19.99));
      assert.equal(e[0].status, 'unestimated', `${label}: no full or $0 estimate`); assert.equal(e[0].usd, null);
    }
  }
  // A conflict beside a failure stays a conflict and is still counted as one.
  const both = q.qualify([read(0.9), read(0.8), { error: 'timed out' }], 'now');
  assert.equal(both.buckets['gemini-weekly'].state, 'conflict'); assert.equal(both.stopped, 'conflict');
  assert.equal(both.buckets['3p-weekly'].state, 'missing');
  // Reads that outlive a probe's budget keep their slots: the next probe of the sign-in never exceeds the cap.
  {
    const slots = new q.ReadSlots(3);
    let running = 0, peak = 0;
    const releases: (() => void)[] = [];
    const slow = () => new Promise<any>(res => { running++; peak = Math.max(peak, running); releases.push(() => { running--; res(read(0.9)); }); });
    const first = await q.probe(slow, { slots, budgetMs: 40 });
    assert.equal(first.buckets['gemini-weekly'].state, 'missing', 'timed-out boundary has no agreement');
    assert.equal(slots.inUse, 3, 'timed-out reads still hold their slots');
    const second = q.probe(slow, { slots, budgetMs: 200 });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(running, 3, 'no new read while the old ones run');
    releases.splice(0).forEach(f => f());
    await new Promise(r => setTimeout(r, 20));
    assert.ok(running <= 3);
    releases.splice(0).forEach(f => f());
    for (let i = 0; i < 5 && running; i++) { await new Promise(r => setTimeout(r, 10)); releases.splice(0).forEach(f => f()); }
    await second;
    assert.equal(peak, 3, 'at most three agy reads at once across both probes');
    // Waiting past the budget for a slot is a timed-out read, not an agreeing probe.
    const held = new q.ReadSlots(1); await held.acquire(Date.now());
    const starved = await q.probe(async () => read(0.9), { slots: held, budgetMs: 30 });
    assert.equal(starved.buckets['gemini-weekly'].state, 'missing'); assert.deepEqual(starved.errors, ['timed out']);
  }

  // ── allocation ──
  const ok = (g: number, p = 1, reset: string | null = RESET) => q.qualify([read(g, p, reset), read(g, p, reset)], 'now');
  const week = q.weeklyUsd(52);  // $12/week
  // Mixed groups: both measured; each priced at its fixed half of the weekly amount.
  deltas = q.clusterDeltas(ok(0.9, 1), ok(0.8, 0.95));
  est = q.allocate([turn(100, 0, 0, 1), turn(300, 0, 0, 2)], deltas, week);
  close(est[0].usd! + est[1].usd!, 12 * 0.5 * 0.1 + 12 * 0.5 * 0.05, 'cluster total');
  close(est[1].usd!, 3 * est[0].usd!, 'shared by tokens');
  assert.deepEqual(est.map(e => e.status), ['estimated', 'estimated']);
  // Overlapping turns, one without usable token counts: the cluster stays unallocated.
  est = q.allocate([turn(100, 0, 0, 1), turn(null, null, null, 2)], deltas, week);
  assert.deepEqual(est.map(e => [e.status, e.reason]), [['unestimated', 'missing token counts'], ['unestimated', 'missing token counts']]);
  // Reset during the cluster.
  deltas = q.clusterDeltas(ok(0.1, 1), ok(1, 1, '2026-12-29T05:32:52Z'));
  assert.equal(deltas[0].state, 'reset');
  // A rising fraction without a reset is not trusted.
  assert.equal(q.clusterDeltas(ok(0.5), ok(0.6))[0].state, 'rising');
  // An unused group that gains a reset time is still one interval.
  assert.equal(q.clusterDeltas(ok(0.9, 1, null), ok(0.8, 1, RESET))[0].state, 'measured');
  // Use since the sign-in's previous cluster that Headcount did not run.
  assert.equal(q.clusterDeltas(ok(0.7), ok(0.6), ok(0.8))[0].state, 'outside use');
  assert.equal(q.clusterDeltas(ok(0.8), ok(0.6), ok(0.8))[0].state, 'measured');
  // No plan: unknown, never $0.
  assert.equal(q.allocate([turn(1, 1, 1)], q.clusterDeltas(ok(0.9), ok(0.8)), null)[0].reason, 'no plan');

  // ── host clusters: overlap, delayed settlement, plan change, abandonment ──
  h.defineAccount({ name: 'gemini', plan: 'ai-pro' });
  let fraction = 0.9;
  const probes: string[] = [];
  const clusters = new QuotaClusters(h, async () => { probes.push(String(fraction)); return ok(fraction); }, { settleMs: 30 });
  const sid = h.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'done',?,?)", ada, new Date().toISOString(), new Date().toISOString());
  const ledger = (tokens: number) => h.db.insert(`INSERT INTO ledger (session_id,staff_id,runtime,model,account_id,cost_usd,tokens_in,tokens_out,cache_read,cache_write,at)
    VALUES (?,?,'gemini','gemini-4-neon',?,NULL,?,0,0,0,?)`, sid, ada, h.account('gemini').id, tokens, new Date().toISOString());
  const account = () => h.account('gemini');
  const c1 = (await clusters.begin(account()))!;
  const c1b = await clusters.begin(account());
  assert.equal(c1b, c1, 'an overlapping turn joins the cluster');
  h.defineAccount({ name: 'gemini', plan: 'ai-ultra-20x' });   // applies from the next cluster
  fraction = 0.85;
  const l1 = ledger(100);
  clusters.end(c1, l1);
  const l2 = ledger(300);
  clusters.end(c1, l2);
  // A turn starting during the settle delay extends the cluster: no window reuses a delta.
  await new Promise(r => setTimeout(r, 5));
  const c1c = await clusters.begin(account());
  assert.equal(c1c, c1, 'joins within the settle delay');
  fraction = 0.8;
  const l3 = ledger(0);
  clusters.end(c1, l3);
  assert.equal(h.db.get<{ status: string }>('SELECT status FROM quota_estimates WHERE ledger_id=?', l1)!.status, 'pending');
  await clusters.drain();
  assert.deepEqual(probes, ['0.9', '0.8'], 'one before-probe and one after-probe for the whole cluster');
  const rows = h.db.all<{ ledger_id: number; usd: number | null; status: string; reason: string | null }>('SELECT * FROM quota_estimates ORDER BY ledger_id');
  // A zero-token turn has no usable weight: the cluster is withheld rather than guessed.
  assert.deepEqual(rows.map(r => r.reason), ['missing token counts', 'missing token counts', 'missing token counts']);
  const snap = h.db.get<{ usd_week: number; plan: string; status: string }>('SELECT usd_week, plan, status FROM quota_clusters WHERE id=?', c1)!;
  close(snap.usd_week, q.weeklyUsd(19.99), 'price snapshotted when the cluster started');
  assert.equal(snap.status, 'closed');

  // The next cluster uses the new plan; the previous after-probe matches, so no outside use.
  const c2 = (await clusters.begin(account()))!;
  fraction = 0.7;
  const l4 = ledger(100), l5 = ledger(300);
  clusters.end(c2, l4);
  await clusters.drain();
  assert.equal(h.db.get<{ status: string }>('SELECT status FROM quota_estimates WHERE ledger_id=?', l4)!.status, 'estimated');
  const usd4 = h.db.get<{ usd: number }>('SELECT usd FROM quota_estimates WHERE ledger_id=?', l4)!.usd;
  close(usd4, q.weeklyUsd(199.99) * 0.5 * (0.8 - 0.7), 'new plan from the next cluster');
  void l5;

  // Outside use between clusters withholds the next cluster's Gemini share.
  fraction = 0.6;
  const c3 = (await clusters.begin(account()))!;
  fraction = 0.55;
  const l6 = ledger(10);
  clusters.end(c3, l6);
  await clusters.drain();
  const e6 = h.db.get<{ status: string; reason: string }>('SELECT status, reason FROM quota_estimates WHERE ledger_id=?', l6)!;
  assert.equal(e6.status, 'partial'); assert.equal(e6.reason, 'measured Claude/GPT; withheld Gemini (outside use)');

  // A cluster left open by a host that stopped is abandoned at the next start.
  const c4 = (await clusters.begin(account()))!;
  const l7 = ledger(10);
  h.db.run(`INSERT INTO quota_estimates (ledger_id, cluster_id, usd, status) VALUES (?,?,NULL,'pending')`, l7, c4);
  new QuotaClusters(h, async () => ok(0.5)).recover();
  assert.deepEqual({ ...h.db.get<{ status: string; reason: string }>('SELECT status, reason FROM quota_estimates WHERE ledger_id=?', l7) }, { status: 'unestimated', reason: 'abandoned' });

  // ── views ──
  const b = burnOf(h, 'company', undefined, '24h');
  const a = b.totals.agy_estimate;
  assert.equal(a.turns, 7);
  assert.equal(a.estimated_turns, 1); assert.equal(a.partial_turns, 1);
  assert.equal(a.reasons['missing token counts'], 3);
  assert.equal(a.reasons['not measured'], 1, 'a turn without an estimate row was never measured');
  assert.equal(a.reasons.abandoned, 1);
  close(a.usd, usd4, 'the headline counts fully estimated turns only');
  assert.equal(b.totals.unpriced_turns, 6, 'only fully estimated turns are no longer unpriced');
  assert.equal(a.partial_usd, 0, 'the measured part of a partial turn is kept apart');
  assert.deepEqual(a.partials, { 'measured Claude/GPT; withheld Gemini (outside use)': { turns: 1, usd: 0 } });
  assert.match(b.notes.gemini, /estimated subscription allocation/);
  close(b.series.reduce((n, p) => n + (p.agy_estimate_usd ?? 0), 0), a.usd!, 'series');
  const hist = h.usageHistory(account().id) as any;
  assert.equal(hist.plan_estimate['24h'].turns, 7);
  close(hist.plan_estimate['24h'].usd, a.usd!, 'account history');
  // Display cases. The real-turn qualification: four turns, Gemini conflicted at every boundary, Claude/GPT measured 0.
  const v962 = q.summarize([{ turns: 4, usd: 0, status: 'partial', reason: 'measured Claude/GPT; withheld Gemini (conflict)' }]);
  assert.equal(v962.usd, null, 'no fully estimated turn: the estimate is unavailable, not $0');
  assert.equal(v962.partial_usd, 0); assert.equal(v962.conflict_turns, 4);
  // A fully covered turn that used nothing measurable is a real $0.
  const zero = q.summarize([{ turns: 1, usd: 0, status: 'estimated', reason: null }]);
  assert.equal(zero.usd, 0); assert.equal(zero.estimated_turns, 1);

  // Overlapping turns where one leaves no record: the other never receives the whole shared delta.
  for (const lost of ['no ledger row', 'estimate write fails']) {
    fraction = 0.5;
    const cl = new QuotaClusters(h, async () => ok(fraction));
    const c = (await cl.begin(account()))!;
    await cl.begin(account());
    fraction = 0.4;
    const kept = ledger(100), other = ledger(100);
    cl.end(c, kept);
    if (lost === 'no ledger row') cl.end(c, null);
    else {
      h.db.run(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON quota_estimates WHEN NEW.ledger_id=${other} BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      assert.throws(() => cl.end(c, other), /refused/);
      h.db.run('DROP TRIGGER refuse');
    }
    await cl.drain();
    assert.deepEqual({ ...h.db.get<object>('SELECT usd, status, reason FROM quota_estimates WHERE ledger_id=?', kept) },
      { usd: null, status: 'unestimated', reason: 'unrecorded turn' }, lost);
    assert.equal(h.db.get<{ n: number }>('SELECT unrecorded_turns n FROM quota_clusters WHERE id=?', c)!.n, 1, lost + ': persisted for audit');
  }
  assert.equal(q.allocate([turn(100, 0, 0)], q.clusterDeltas(ok(0.9), ok(0.8)), week, 1)[0].reason, 'unrecorded turn');

  // ── two account records of the machine's one sign-in share its clusters and read slots ──
  {
    const { Host } = await import('../src/host.ts');
    const { signInKey } = await import('../src/agy-clusters.ts');
    h.defineAccount({ name: 'gemini', plan: 'ai-pro' });
    const alt = h.defineAccount({ name: 'gemini-alt', provider: 'gemini', kind: 'default', plan: 'ai-pro' });
    const companion = h.account('gemini-3p');
    assert.equal(signInKey(companion), signInKey(account()));
    assert.deepEqual(h.accountView(companion).plan, h.accountView(account()).plan);
    assert.equal(signInKey(alt), signInKey(account()), 'default records name the same sign-in');
    assert.notEqual(signInKey({ kind: 'config_dir', value: join(dir, 'p1') }), signInKey({ kind: 'config_dir', value: join(dir, 'p2') }));
    fraction = 0.4;
    const host = new Host(h, { backends: { agyQuota: async () => read(fraction) }, log: () => {} });
    const c = (await host.quota.begin(account()))!;
    h.defineAccount({ name: 'gemini', plan: 'ai-ultra-5x' });
    assert.equal(await host.quota.begin(h.account(companion.id)), c, 'the companion joins the same cluster and keeps its snapshot price');
    fraction = 0.3;
    const x = ledger(100), y = ledger(300);
    host.quota.end(c, x); host.quota.end(c, y);
    await host.quota.drain();
    const est = h.db.all<{ usd: number; status: string }>('SELECT usd, status FROM quota_estimates WHERE ledger_id IN (?,?) ORDER BY ledger_id', x, y);
    assert.deepEqual(est.map(e => e.status), ['estimated', 'estimated']);
    close(est[0].usd + est[1].usd, q.weeklyUsd(19.99) * 0.5 * (0.4 - 0.3), 'the shared change is allocated once');
    assert.equal(h.db.all(`SELECT 1 FROM quota_clusters WHERE id>=?`, c).length, 1, 'one cluster, not one per record');
    // Records of one sign-in that name different plans leave the price unknown.
    h.defineAccount({ name: 'gemini', plan: 'ai-pro' });
    h.defineAccount({ name: 'gemini-alt', plan: 'ai-ultra-5x' });
    const d = (await host.quota.begin(account()))!; await host.quota.begin(h.account('gemini-alt'));
    fraction = 0.25;
    const z1 = ledger(100), z2 = ledger(100);
    host.quota.end(d, z1); host.quota.end(d, z2);
    await host.quota.drain();
    assert.deepEqual(h.db.all<{ reason: string }>('SELECT reason FROM quota_estimates WHERE ledger_id IN (?,?)', z1, z2).map(r => r.reason),
      ['plans differ for one sign-in', 'plans differ for one sign-in']);

    // Slow reads through one record still hold the sign-in's slots when a probe runs through the other.
    let running = 0, peak = 0;
    const hung: (() => void)[] = [];
    const slow = new Host(h, { agyProbeBudgetMs: 40, log: () => {}, backends: { agyQuota: () => new Promise<any>(res => {
      running++; peak = Math.max(peak, running); hung.push(() => { running--; res(read(0.2)); });
    }) } });
    const s1 = (await slow.quota.begin(account()))!;
    slow.quota.end(s1, ledger(10));
    await slow.quota.drain();
    const s2 = (await slow.quota.begin(h.account('gemini-alt')))!;
    assert.notEqual(s2, s1);
    assert.equal(running, 3); assert.equal(peak, 3, 'at most three agy reads for the sign-in across both records');
    hung.splice(0).forEach(f => f());
    slow.quota.end(s2, ledger(10));
    await slow.quota.drain();
    hung.splice(0).forEach(f => f());
    assert.equal(peak, 3);
    h.defineAccount({ name: 'gemini-alt', plan: 'ai-pro' });
  }
  console.log('agy plan: ok');
} finally {
  h.db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}
