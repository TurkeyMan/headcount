// T-59 + T-7: deleting/recreating a queued target must never retarget the request.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'harness-switch-identity-'));
process.env.HARNESS_HOME = dir;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const models = { claude: 'claude-sonnet-5-5', codex: 'gpt-6-sol' };
try {
  for (const provider of ['claude', 'codex'] as const) {
    for (const operation of ['pending', 'handover'] as const) {
      const h = new Harness(new DB(':memory:'));
      try {
        const human = h.hire({ handle: 'human', kind: 'human' });
        const agent = h.hire({ handle: 'worker', kind: 'agent', manager: 'human' });
        h.setStaff('worker', { account: provider, model: models[provider] });
        const source = h.queuePrompt(agent.id, 'retained source work');
        const targetProvider = provider === 'claude' ? 'codex' : 'claude';
        const old = h.defineAccount({ name: 'target', provider: targetProvider });
        const opts = { account: old.name, model: models[targetProvider] };
        if (operation === 'pending') h.requestSwitch(human.id, source, opts);
        else h.requestHandover(human.id, source, opts);
        h.deleteAccount(old.name);
        const replacement = h.defineAccount({ name: old.name, provider: targetProvider });
        assert.ok(replacement.id > old.id);
        const state = h.switchState(h.session(source));
        assert.equal(state[operation]!.account_id, old.id, 'queued intent keeps the old identity');
        assert.throws(() => h.resolveSessionTarget(h.session(source), state[operation]!), /No such account/);
        if (operation === 'handover') {
          const before = h.db.get<any>('SELECT COUNT(*) n FROM sessions').n;
          assert.throws(() => h.handOver(source, 'A detailed handover brief with decisions, context and next steps that would be sufficient for a successor to continue this work.'), /Handover target rejected/);
          assert.equal(h.db.get<any>('SELECT COUNT(*) n FROM sessions').n, before, 'missing target creates no successor');
          assert.match(h.switchState(h.session(source)).handover!.failure!, /No such account/);
        }
        const host = new Host(h, { maxConcurrent: 0, log: () => {} });
        const calls: number[] = [];
        for (const name of ['runClaude', 'runCodex']) (host as any)[name] = async ({ account }: any) => { calls.push(account.id); return {}; };
        await host.runTurn(source);
        assert.deepEqual(calls, [h.account(provider).id], 'only the original source account executes');
        assert.ok(!calls.includes(replacement.id), 'same-name replacement is never dispatched');
        if (operation === 'pending') {
          assert.equal(h.switchState(h.session(source)).pending, undefined);
          assert.equal(h.db.get<any>("SELECT COUNT(*) n FROM events WHERE type='session.switch_failed'").n, 1);
        }
      } finally { h.db.raw.close(); }
    }
  }
  console.log('PASS 4 T-59/T-7 switch and handover deletion/recreation cases; source retained, replacement never dispatched, no provider calls.');
} finally { rmSync(dir, { recursive: true, force: true }); }
