// T-7: execute successor initialization with model-free provider boundaries and disposable state.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'harness-handover-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
let cases = 0, rejections = 0;
try {
  for (const runtime of ['claude', 'codex'] as const) {
    const other = runtime === 'claude' ? 'codex' : 'claude';
    const model = runtime === 'claude' ? 'claude-opus-5-5' : 'gpt-6-sol';
    const changed = runtime === 'claude' ? 'claude-sonnet-5-5' : 'gpt-6.1-sol';
    const otherModel = other === 'claude' ? 'claude-sonnet-5-5' : 'gpt-6-sol';
    const scenarios: { name: string; opts?: { model?: string; account?: string }; provider: string; model: string | null; account: string; sourceModel?: null; uninitialized?: boolean }[] = [
      { name: 'unrequested handover', provider: runtime, model, account: runtime },
      { name: 'omitted target', opts: {}, provider: runtime, model, account: runtime },
      { name: 'model only', opts: { model: changed }, provider: runtime, model: changed, account: runtime },
      { name: 'default model', opts: { model: 'default' }, provider: runtime, model: null, account: runtime },
      { name: 'empty default', opts: { model: '' }, provider: runtime, model: null, account: runtime },
      { name: 'same provider account only', opts: { account: `${runtime}-other` }, provider: runtime, model, account: `${runtime}-other` },
      { name: 'other provider account only', opts: { account: other }, provider: other, model: null, account: other },
      { name: 'explicit other provider target', opts: { account: other, model: otherModel }, provider: other, model: otherModel, account: other },
      { name: 'explicit other provider default', opts: { account: other, model: 'default' }, provider: other, model: null, account: other },
      { name: 'source default remains default', opts: {}, provider: runtime, model: null, account: runtime, sourceModel: null },
      { name: 'queued source inherits its effective defaults', opts: {}, provider: other, model: otherModel, account: other, uninitialized: true },
      { name: 'queued source model-only target', opts: { model: otherModel }, provider: other, model: otherModel, account: other, uninitialized: true },
    ];
    for (const scenario of scenarios) {
      const db = new DB(':memory:'), h = new Harness(db);
      try {
        const human = h.hire({ handle: 'human', kind: 'human' });
        const worker = h.hire({ handle: 'worker', kind: 'agent' });
        for (const provider of ['claude', 'codex'] as const) {
          h.defineAccount({ name: provider, provider });
          h.defineAccount({ name: `${provider}-other`, provider });
        }
        // The staff's configured default deliberately disagrees with the actual source session.
        h.setStaff('worker', { account: other, model: otherModel });
        const at = new Date().toISOString(), sourceHome = join(home, `${runtime}-${cases}`);
        const id = db.insert(`INSERT INTO sessions(staff_id,status,runtime,model,account_id,sdk_session_id,token,home_dir,prompt,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          worker.id, scenario.uninitialized ? 'queued' : 'idle', scenario.uninitialized ? null : runtime, scenario.uninitialized || scenario.sourceModel === null ? null : model,
          scenario.uninitialized ? null : h.account(runtime).id, scenario.uninitialized ? null : 'old-native-id', scenario.uninitialized ? null : 'old-token', sourceHome, 'waiting work', at, at);
        const state = () => ['sessions', 'events', 'notices'].map(table => db.all(`SELECT * FROM ${table} ORDER BY id`));
        const invalidModel = scenario.uninitialized ? model : otherModel;
        for (const method of ['requestSwitch', 'requestHandover'] as const)
          for (const opts of [{ account: scenario.uninitialized ? other : runtime, model: invalidModel }, { model: invalidModel }]) {
            const before = state();
            assert.throws(() => h[method](human.id, id, opts), /not a .* model/);
            assert.deepEqual(state(), before, 'invalid target must not create/queue a successor or change the source');
            rejections++;
          }
        if (scenario.opts) h.requestHandover(human.id, id, scenario.opts);
        const brief = 'The uploader retry is complete and the tests pass. Next answer the independent review, retain the logs, and finish the ticket.';
        const successor = h.handOver(id, brief).to;
        // Freeze the inherited source settings even if staff defaults change again before the successor runs.
        h.setStaff('worker', { account: runtime, model });
        assert.equal(h.session(successor).staff_id, worker.id);
        assert.equal(h.session(successor).home_dir, sourceHome);
        assert.equal(h.session(successor).sdk_session_id, null);
        assert.equal(h.session(id).status, 'done');
        const host = new Host(h, { log: () => {}, maxConcurrent: 0 });
        const calls: { provider: string; model: string | null; account: string | null; native: string | null; token: string | null; prompt: string }[] = [];
        for (const provider of ['claude', 'codex']) (host as any)[provider === 'claude' ? 'runClaude' : 'runCodex'] = async ({ s, account, prompt }: any) => {
          calls.push({ provider, model: s.model, account: account?.name ?? null, native: s.sdk_session_id, token: s.token, prompt });
          return {}; // Stop at the execution boundary: never start an SDK/model.
        };
        await host.runTurn(successor);
        assert.equal(calls.length, 1, scenario.name);
        const call = calls[0]!;
        assert.deepEqual({ provider: call.provider, model: call.model, account: call.account },
          { provider: scenario.provider, model: scenario.model, account: scenario.account }, `${runtime}: ${scenario.name}`);
        assert.equal(call.native, null, 'fresh successor must not resume the predecessor native ID');
        assert.ok(call.token && call.token !== 'old-token');
        assert.ok(call.prompt.includes(brief) && call.prompt.includes('waiting work'));
        assert.equal(h.switchState(h.session(successor)).pending, undefined);
        cases++;
      } finally { db.raw.close(); }
    }
  }
  console.log(`PASS ${cases} handover successor runTurn cases and ${rejections} unchanged rejections; source settings/defaults preserved, provider boundaries stubbed.`);
} finally { rmSync(home, { recursive: true, force: true }); }
