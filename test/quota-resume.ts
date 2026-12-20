import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import type { AccountUsage } from '../src/accounts.ts';
import { reconcileQuotaHold } from '../src/quota-hold.ts';
import { selectWorker } from '../src/worker-selection.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const home = mkdtempSync(join(tmpdir(), 'harness-quota-resume-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, LIMIT_RESUME } = await import('../src/host.ts');
const model = 'claude-opus-5-5';
const fiveHour = 'claude:five_hour', weekly = 'claude:seven_day';
const fable = 'claude-fable-5-2', fableKey = 'claude:model:Fable';
const start = Date.now();
const iso = (at: number) => new Date(at).toISOString();
const reset = start + 3_600_000;
const reading = (checked: number, quotas: Record<string, number>, resetsAt = reset): AccountUsage => ({
  ok: true, checked_at: iso(checked), models: [{ id: model }],
  windows: Object.entries(quotas).map(([key, used_pct]) => ({ key, used_pct, label: key, resets_at: iso(resetsAt) })),
});

const hold = { until: iso(reset), reason: 'limit', quota: { since: start, keys: [fiveHour, weekly] } };
const previous = reading(start - 5, { [fiveHour]: 100, [weekly]: 100 });
const at = start + 10;
for (const sample of [
  reading(start - 1, { [fiveHour]: 0, [weekly]: 0 }),
  { ...reading(at, { [fiveHour]: 0, [weekly]: 0 }), ok: false },
  reading(at, { [fiveHour]: 0 }),
  reading(at, { [fiveHour]: 0, [weekly]: 100 }, reset + 3_600_000),
  reading(at, { [fiveHour]: 0, [weekly]: -1 }),
]) assert.deepEqual(reconcileQuotaHold(hold, previous, sample, at), hold);
assert.equal(reconcileQuotaHold(hold, previous, reading(at, { [fiveHour]: 4, [weekly]: 20 }), at), null);
assert.equal(reconcileQuotaHold(hold, previous, { ok: false }, reset), null);
assert.equal(reconcileQuotaHold({ until: hold.until, reason: 'legacy' }, previous,
  reading(at, { [fiveHour]: 4, [weekly]: 20 }), at), null);

const unknown = { ...hold, until: iso(start + 900_000), quota: { since: start, keys: [], provisional: true } };
assert.deepEqual(reconcileQuotaHold(unknown, undefined, reading(at, {}), at), unknown);
assert.deepEqual(reconcileQuotaHold(unknown, undefined, reading(at, { [weekly]: 100 }), at),
  { ...unknown, until: iso(reset), quota: { ...unknown.quota, keys: [weekly] } });
assert.deepEqual(reconcileQuotaHold(unknown, undefined, reading(at, { [fableKey]: 100 }), at), unknown,
  'an unclassified hold cannot acquire a model scope from an unrelated poll');

mock.timers.enable({ apis: ['Date'], now: start });
try {
  const scope = new Harness(new DB(':memory:'));
  try {
    const account = scope.defineAccount({ name: 'scope', provider: 'claude', kind: 'default' });
    scope.setAccountUsage(account.id, { ...reading(start, { [fableKey]: 80, [weekly]: 77 }), models: [{ id: fable }, { id: model }] });
    const latest = () => scope.account(account.id);
    const picked = (candidate: string | null) => selectWorker([{ account_id: account.id, model: candidate }], [latest()], new Map(), start).choice;
    scope.pauseAccount(account.id, iso(reset), 'weekly limit', { since: start, keys: [fableKey] });
    assert.ok(picked(model));
    assert.equal(picked(fable), undefined);
    assert.equal(picked(null), undefined, 'an unresolved default may be in the held bucket');

    const short = { ...hold, until: iso(reset - 1000) };
    scope.setAccountHolds(account.id, [short, { ...hold, quota: { since: start, keys: [fableKey] } }]);
    assert.equal(scope.accountPause(latest(), model)?.until, short.until, 'use the latest applicable deadline');
    assert.equal(scope.accountPause(latest(), fable)?.until, hold.until);
    for (const keys of [[fableKey, weekly], ['future:quota'], ['claude:model:'], []]) {
      scope.pauseAccount(account.id, iso(reset), 'limit', { since: start, keys });
      assert.equal(picked(model), undefined, `account-wide guard for ${JSON.stringify(keys)}`);
    }
    scope.db.run('UPDATE accounts SET usage_json=? WHERE id=?', JSON.stringify({ paused_until: iso(reset), paused_reason: 'legacy' }), account.id);
    assert.equal(picked(model), undefined, 'legacy pause without keys still holds the account');
  } finally { scope.db.raw.close(); }

  for (const { type, rejectedModel, otherModel, key, scoped } of [
    { type: 'seven_day_overage_included', rejectedModel: fable, otherModel: model, key: fableKey, scoped: false },
    { type: 'seven_day_opus', rejectedModel: model, otherModel: fable, key: 'claude:seven_day_opus', scoped: true },
  ]) {
    const h = new Harness(new DB(':memory:'));
    try {
      h.definePosition({ slug: 'worker', title: 'Worker' });
      const account = h.defineAccount({ name: 'fixture', provider: 'claude', kind: 'default' });
      seedModelCatalog(h, account.name, rejectedModel, otherModel);
      const me = h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
      const other = h.hire({ handle: 'other', kind: 'agent', position: 'worker', account: account.name, model: otherModel });
      const sid = h.queuePrompt(me.id, 'work through the provider adapter');
      const snapshot = (used: number) => ({ ...reading(Date.now(), { [key]: used, [weekly]: 77, [fiveHour]: 32 }),
        models: [{ id: rejectedModel }, { id: otherModel }] });
      h.setAccountUsage(account.id, snapshot(100));
      const host = new Host(h, { debounceMs: 0, log: () => {}, accountProbes: false });
      host['claudeQuery'] = (() => (async function* () {
        yield { type: 'system', subtype: 'init', model: rejectedModel, session_id: `native-${type}` };
        yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: type, resetsAt: reset } };
      })()) as unknown as typeof host['claudeQuery'];
      await host.runTurn(sid);
      assert.equal(h.session(sid).status, 'queued');
      assert.match(h.session(sid).prompt!, /work through the provider adapter/);
      const paused = () => h.accountPause(h.account(account.id), otherModel);
      assert.equal(paused()?.until ?? null, scoped ? null : iso(reset), `${type}: hold scope follows rejection evidence`);
      const otherId = h.queuePrompt(other.id, 'work in a different Claude bucket');
      host['runClaude'] = async () => ({ completedNormally: true });
      host.tick();
      await Promise.all(host['tasks']);
      assert.equal(h.session(sid).status, 'queued', `${type}: the rejected model is held`);
      assert.equal(h.session(otherId).status, scoped ? 'idle' : 'queued', `${type}: dispatch respects hold scope`);
      mock.timers.tick(1);
      h.setAccountUsage(account.id, snapshot(10));
      assert.equal(paused()?.until ?? null, scoped ? null : iso(reset), `${type}: refresh preserves unclassified scope`);
      assert.equal(h.accountPause(h.account(account.id), rejectedModel)?.until ?? null, scoped ? null : iso(reset));
      await host.stop();
      console.log(`PASS Claude ${type} hold scope follows the provider rejection and survives reconciliation`);
    } finally { h.db.raw.close(); }
  }

  for (const path of ['known 5-hour', 'Claude weekly rejection', 'raw rate-limit error'] as const) {
    const h = new Harness(new DB(':memory:'));
    try {
      h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
      h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
      const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
      const account = h.defineAccount({ name: 'fixture', provider: 'claude', kind: 'default' });
      seedModelCatalog(h, account.name, model);
      const known = path === 'known 5-hour';
      const me = h.hire({ handle: 'agent', kind: 'agent', position: 'worker',
        ...(known ? { account: account.name, model } : {}) });
      const sid = h.queuePrompt(me.id, 'resume my work');
      const key = known ? fiveHour : weekly;
      let percent = 100, attempts = 0;
      h.setAccountUsage(account.id, reading(Date.now(), { [key]: 100 }));
      const host = new Host(h, { debounceMs: 0, log: () => {}, refreshUsage: async a => {
        h.setAccountUsage(a.id, reading(Date.now(), { [key]: percent }));
      } });
      host['clockDue'] = Infinity;
      host['usageDue'] = Infinity;
      if (path === 'Claude weekly rejection') {
        host['claudeQuery'] = (() => (async function* () {
          attempts++;
          yield { type: 'system', subtype: 'init', model, session_id: 'native-before-rejection' };
          yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: reset } };
        })()) as unknown as typeof host['claudeQuery'];
      } else {
        host['runClaude'] = async () => {
          attempts++;
          return path === 'raw rate-limit error' ? { error: '429 too many requests' } : {};
        };
      }
      const tick = async () => { host.tick(); await Promise.all([...host['tasks'], ...host['background']]); };
      await tick();
      assert.equal(h.session(sid).status, 'queued', path);
      assert.equal(attempts, known ? 0 : 1, path);
      if (!known) {
        assert.ok(h.accountPause(h.account(account.id)), path);
        assert.match(h.session(sid).prompt!, new RegExp(LIMIT_RESUME.slice(0, 30)));
        assert.match(h.session(sid).prompt!, /resume my work/);
      }
      mock.timers.tick(60_001);
      host['usageDue'] = 0;
      await tick();
      assert.equal(attempts, known ? 0 : 1, 'a still-exhausted poll does not dispatch');

      h.setPaused(boss.id, me.handle, true);
      mock.timers.tick(60_001);
      percent = 10;
      host['usageDue'] = 0;
      await tick();
      assert.equal(h.accountPause(h.account(account.id)), null, path);
      assert.equal(h.session(sid).status, 'queued', 'staff pause still prevents dispatch');
      h.setPaused(boss.id, me.handle, false);
      host['runClaude'] = async () => { attempts++; return { completedNormally: true }; };
      await tick();
      assert.equal(h.session(sid).status, 'idle', path);
      assert.equal(attempts, known ? 1 : 2, path);
      await tick();
      assert.equal(attempts, known ? 1 : 2, 'an idle session is not woken again by recovery');
      await host.stop();
      console.log(`PASS ${path} resumes after the normal usage poll`);
    } finally { h.db.raw.close(); }
  }
} finally {
  mock.timers.reset();
  rmSync(home, { recursive: true, force: true });
}
