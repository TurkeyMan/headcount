// T-7: accepted requests must remain compatible after defaults drift, through actual runTurn boundaries.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'harness-target-drift-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const brief = 'The source was queued when this target was requested. Preserve the waiting work and compatible source settings, then continue the pending review with a fresh session.';
const models = { claude: 'claude-sonnet-5-5', codex: 'gpt-6-sol' };
type Provider = keyof typeof models;
function fixture(original: Provider) {
  const h = new Harness(new DB(':memory:'));
  const human = h.hire({ handle: 'human', kind: 'human' });
  const worker = h.hire({ handle: 'worker', kind: 'agent', manager: 'human' });
  for (const provider of ['claude', 'codex'] as const) h.defineAccount({ name: `fixture-${provider}`, provider });
  const set = (provider: Provider) => h.setStaff('worker', { account: `fixture-${provider}`, model: models[provider] });
  set(original);
  const source = h.queuePrompt(worker.id, 'initial pending work');
  const host = new Host(h, { maxConcurrent: 0, log: () => {} });
  const calls: { id: number; provider: string; model: string | null; account: string | null; prompt: string }[] = [];
  let during: ((id: number) => void) | undefined, probeError: unknown;
  for (const provider of ['claude', 'codex']) (host as any)[provider === 'claude' ? 'runClaude' : 'runCodex'] = async ({ s, account, prompt }: any) => {
    calls.push({ id: s.id, provider, model: s.model, account: account?.name ?? null, prompt });
    try { during?.(s.id); } catch (e) { probeError = e; }
    return {};
  };
  return { h, human, worker, source, host, calls, set,
    during: (fn?: (id: number) => void) => { during = fn; },
    checkedRun: async (id: number) => { await host.runTurn(id); if (probeError) throw probeError; },
    state: () => ['sessions', 'events', 'notices'].map(table => h.db.all(`SELECT * FROM ${table} ORDER BY id`)),
    failures: (type: string) => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM events WHERE type=?', type)!.n,
  };
}
let cases = 0;
try {
  for (const original of ['claude', 'codex'] as const) {
    const other = original === 'claude' ? 'codex' : 'claude';
    // The reviewed two-runTurn failure, including atomic failure recording, repeated rejection and explicit recovery.
    for (const requester of ['human', 'self']) {
    const f = fixture(original), { h, source } = f, by = requester === 'self' ? f.worker.id : f.human.id;
    try {
      h.requestHandover(by, source, { model: models[original] });
      f.set(other);
      f.during(id => {
        assert.equal(id, source);
        h.db.run('UPDATE sessions SET prompt=? WHERE id=?', 'work arriving during the active turn', source);
        const before = f.state(), emit = h.emit.bind(h);
        (h as any).emit = (event: any) => { const value = emit(event); if (event.type === 'session.handover_failed') throw new Error('notification fault'); return value; };
        try { assert.throws(() => h.handOver(source, brief), /notification fault/); } finally { h.emit = emit; }
        assert.deepEqual(f.state(), before, 'failure marker and notification must roll back together');
        const row = h.session(source);
        assert.throws(() => h.handOver(source, brief), /Handover target rejected.*fresh compatible target/);
        const after = h.session(source);
        assert.deepEqual({ ...after, switch_json: row.switch_json }, { ...row }, 'source lifecycle and waiting work unchanged');
        assert.equal(h.switchState(after).handover?.model, models[original]);
        assert.ok(h.switchState(after).handover?.failure);
        assert.equal(h.switchState(after).to_session, undefined);
        assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions')!.n, 1);
        assert.equal(f.failures('session.handover_failed'), 1);
        assert.equal(h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND e.type='session.handover_failed'`, by)!.n, 1);
        const rejected = f.state();
        assert.throws(() => h.handOver(source, brief), /Handover target rejected/);
        assert.deepEqual(f.state(), rejected, 'repeated give must not duplicate failure or fall back');
      });
      await f.checkedRun(source);
      assert.deepEqual(f.calls.map(c => [c.provider, c.account, c.model]), [[other, `fixture-${other}`, models[other]]]);
      assert.equal(h.session(source).end_requested, 0);
      assert.equal(h.session(source).prompt, 'work arriving during the active turn');
      f.during();
      await f.checkedRun(source);
      assert.ok(f.calls[1]!.prompt.includes('work arriving during the active turn'));
      assert.equal(f.failures('session.handover_failed'), 1, 'continued source work does not retry the failed handover');
      h.requestHandover(by, source, { model: models[original], account: `fixture-${original}` });
      assert.equal(h.switchState(h.session(source)).handover?.failure, undefined);
      const successor = h.handOver(source, brief).to;
      await f.checkedRun(successor);
      assert.deepEqual([f.calls[2]!.provider, f.calls[2]!.account, f.calls[2]!.model], [original, `fixture-${original}`, models[original]]);
      cases++;
    } finally { h.db.raw.close(); }
    }

    for (const scenario of [
      { opts: {}, provider: other, model: models[other] },
      { opts: { model: 'default' }, provider: other, model: null },
      { opts: { model: '' }, provider: other, model: null },
      { opts: { account: `fixture-${original}` }, provider: original, model: null },
      { opts: { account: `fixture-${original}`, model: models[original] }, provider: original, model: models[original] },
      { opts: { account: `fixture-${original}`, model: 'unreported-model' }, provider: original, model: 'unreported-model' },
    ]) {
      const f = fixture(original);
      try {
        f.h.requestHandover(f.human.id, f.source, scenario.opts);
        f.set(other);
        let successor = 0;
        f.during(id => { if (id === f.source) successor = f.h.handOver(id, brief).to; });
        await f.checkedRun(f.source);
        assert.ok(successor);
        f.during();
        await f.checkedRun(successor);
        assert.deepEqual(f.calls.map(c => [c.provider, c.account, c.model]), [
          [other, `fixture-${other}`, models[other]], [scenario.provider, `fixture-${scenario.provider}`, scenario.model],
        ]);
        cases++;
      } finally { f.h.db.raw.close(); }
    }

    // A direct queued switch must revalidate at application, clear its stale pending request once, and run only valid source work.
    for (const requester of ['human', 'self']) {
    const direct = fixture(original), by = requester === 'self' ? direct.worker.id : direct.human.id;
    try {
      direct.h.requestSwitch(by, direct.source, { model: models[original] });
      direct.set(other);
      await direct.checkedRun(direct.source);
      assert.equal(direct.h.switchState(direct.h.session(direct.source)).pending, undefined);
      assert.equal(direct.failures('session.switch_failed'), 1);
      assert.equal(direct.h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND e.type='session.switch_failed'`, by)!.n, 1);
      assert.ok(direct.calls[0]!.prompt.includes('initial pending work'));
      assert.deepEqual(direct.calls.map(c => [c.provider, c.account, c.model]), [[other, `fixture-${other}`, models[other]]]);
      await direct.checkedRun(direct.source);
      assert.equal(direct.failures('session.switch_failed'), 1);
      cases++;
    } finally { direct.h.db.raw.close(); }
    }

    // Even a legacy/inconsistent fixed tuple must not pass the final provider boundary, and its undelivered work must survive.
    const invalid = fixture(original);
    try {
      invalid.h.db.run('UPDATE sessions SET runtime=?,model=?,account_id=?,token=? WHERE id=?', other, models[original], invalid.h.account(`fixture-${other}`).id, 'fixed-token', invalid.source);
      await invalid.checkedRun(invalid.source);
      assert.equal(invalid.calls.length, 0);
      assert.equal(invalid.h.session(invalid.source).status, 'failed');
      assert.ok(invalid.h.session(invalid.source).prompt!.includes('initial pending work'));
      cases++;
    } finally { invalid.h.db.raw.close(); }
  }
  console.log(`PASS ${cases} actual runTurn drift/recovery/boundary cases; atomic one-time failure, preserved source work, explicit recovery, no SDK calls.`);
} finally { rmSync(home, { recursive: true, force: true }); }
