import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexServer } from '../src/accounts.ts';

const home = mkdtempSync(join(tmpdir(), 'harness-effort-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { CompanyContext } = await import('../src/company.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');

try {
  for (const provider of ['claude', 'codex'] as const) {
    const h = new Harness(new DB(join(home, provider + '.db')));
    const observed: (string | null | undefined)[] = [];
    const logs: string[] = [];
    const model = provider === 'claude' ? 'claude-opus-fixture' : 'gpt-fixture';
    const model2 = provider === 'claude' ? 'claude-sonnet-fixture' : 'gpt-second-fixture';
    const native = provider + '-thread';
    let expectedModel = model;
    const host = new Host(h, { log: line => logs.push(line), backends: {
      query: (({ options, prompt }: any) => (async function* () {
        observed.push(options.effort);
        const input = (await prompt[Symbol.asyncIterator]().next()).value;
        yield { type: 'system', subtype: 'init', model: options.model, session_id: native };
        yield { ...input, isReplay: true };
        yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [input.uuid] };
      })()) as any,
      codex: () => {
        let exit!: () => void;
        const app = {
          onNotify: (_event: string, _params: object) => {},
          stderr: '', async init() {}, exited: new Promise<void>(resolve => { exit = resolve; }), kill() { exit(); },
          async request(method: string, params: { model?: string; threadId?: string; effort?: string | null }) {
            if (method === 'thread/start' || method === 'thread/resume') {
              assert.equal(params.model, expectedModel);
              return { model: params.model, thread: { id: native } };
            }
            if (method === 'turn/start') {
              observed.push(params.effort);
              setTimeout(() => app.onNotify('turn/completed', { threadId: params.threadId, turn: { id: 'turn', status: 'completed' } }), 0);
              return { turn: { id: 'turn' } };
            }
            return {};
          },
        };
        return app as unknown as CodexServer;
      },
    } });
    try {
      const account = h.defineAccount({ provider, name: provider });
      const catalogue = (levels: string[]) => h.setAccountUsage(account.id, {
        ok: true, checked_at: new Date().toISOString(), windows: [], default_model: model,
        models: [{ id: model, effort_levels: levels }, { id: model2, effort_levels: ['low'] }],
      });
      catalogue(['low', 'medium', 'high']);
      h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
      const boss = h.hire({ handle: 'operator', kind: 'human', position: 'operator' });
      const pair = { account_id: account.id, model, effort: 'low' };
      h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', worker_model_pairs: [pair] });
      const worker = h.spawnWorker({ by: boss.id, position: 'worker', brief: 'Start with the explicit spawn effort.', effort: 'high' });
      const person = h.staff(worker.worker.slice(1));
      const sid = Number(worker.session.slice(2));
      const effort = (value: string | null) => JSON.parse(callTool({ h, staffId: boss.id }, 'session_effort', { session: sid, effort: value }));
      const checkTurn = async (expected: string | null, prompt?: string) => {
        if (prompt) assert.equal(h.queuePrompt(person.id, prompt), sid);
        await host.runTurn(sid);
        assert.equal(h.session(sid).error, null);
        assert.equal(h.session(sid).sdk_session_id, native);
        assert.equal(observed.at(-1), expected ?? (provider === 'codex' ? null : undefined));
      };

      assert.equal(h.sessionEffort(h.session(sid)).source, 'session');
      await checkTurn('high');
      assert.throws(() => effort('max'), /not reported/);
      assert.throws(() => h.setSessionEffort(boss.id, sid, 'high', { model: model2, account: account.name }), /changed model/);
      const stranger = h.hire({ handle: 'stranger', kind: 'agent', position: 'worker' });
      assert.throws(() => h.setSessionEffort(stranger.id, sid, 'high'), /only a human/i);
      assert.equal(effort(null).source, 'role');
      await checkTurn('low', 'Use the role setting.');
      h.definePosition({ slug: 'worker', worker_model_pairs: [{ ...pair, effort: 'medium' }] });
      await checkTurn('medium', 'The saved role edit reaches this session.');
      h.setStaff(person.handle, { model, account: account.name, effort: 'high' });
      await checkTurn('high', 'The inherited person effort wins over the role.');
      effort('low');
      await checkTurn('low', 'The session override wins over the person.');
      catalogue(['medium']);
      await checkTurn(null, 'A stale session effort falls back to the runtime.');
      await checkTurn(null, 'The fallback is logged once.');
      assert.equal(logs.filter(line => line.includes('using runtime default')).length, 1);
      assert.equal(h.session(sid).effort, 'low', 'A catalogue refresh does not erase the choice.');
      catalogue(['low', 'medium', 'high']);
      h.setStaff(person.handle, { effort: null });
      effort(null);
      await checkTurn('medium', 'Resetting the override restores inheritance.');
      assert.equal(observed.length, 8);

      assert.throws(() => h.requestSwitch(boss.id, sid, { model: model2, effort: 'high' }), /not reported/);
      h.requestSwitch(boss.id, sid, { model: model2, effort: 'low' });
      assert.equal(h.switchState(h.session(sid)).pending?.effort, 'low');
      expectedModel = model2;
      await checkTurn('low', 'The swap applies the target settings at turn start.');
      assert.equal(h.session(sid).model, model2);
      h.requestHandover(boss.id, sid, { model: model2, effort: 'low' });
      const next = h.handOver(sid, 'Continue the effort fixture with the second model on the same account. The next check will confirm that its requested effort carries over.').to;
      assert.equal(h.switchState(h.session(next)).pending?.effort, 'low');
      console.log('PASS', provider, 'per-turn effort, precedence, live edits, reset, validation and stale catalogue fallback');
    } finally {
      await host.stop();
      h.db.raw.close();
    }
  }

  const secondary = new CompanyContext(join(home, 'secondary'), 'secondary');
  const old = new Harness(new DB(secondary));
  old.hire({ handle: 'existing', kind: 'agent' });
  const existing = old.staff('existing');
  const sid = old.queuePrompt(existing.id, 'A queued turn from before the migration.');
  old.db.raw.exec('ALTER TABLE staff DROP COLUMN effort; ALTER TABLE sessions DROP COLUMN effort;');
  old.db.raw.close();
  for (let reopen = 0; reopen < 2; reopen++) {
    const migrated = new Harness(new DB(secondary));
    try {
      assert.equal(migrated.staff(existing.id).effort, null);
      assert.equal(migrated.session(sid).effort, null);
      assert.equal(migrated.session(sid).prompt, 'A queued turn from before the migration.');
    } finally { migrated.db.raw.close(); }
  }
  console.log('PASS nullable, idempotent effort migration in a secondary company database');
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
