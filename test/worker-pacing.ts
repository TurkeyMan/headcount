import assert from 'node:assert/strict';
import { selectWorker, WEEK_MS, WEEKLY_RESERVE_RELAX_MS } from '../src/worker-selection.ts';
import type { Account } from '../src/harness.ts';

const at = Date.parse('2026-12-12T12:00:00Z'), hour = 3600_000, model = 'gpt-6.1-sol', opus = 'claude-opus-5-5';
const iso = (t: number) => new Date(t).toISOString();
const weekly = (used: number, elapsed: number, key = 'codex:codex:secondary:10080') => ({
  key, label: 'Weekly', duration_ms: WEEK_MS, used_pct: used, resets_at: iso(at + WEEK_MS * (1 - elapsed)) });
function account(id: number, windows: object[], extra: object = {}, provider: 'codex' | 'claude' = 'codex') {
  return { id, name: `account-${id}`, provider, usage_json: JSON.stringify({ ok: true, checked_at: iso(at),
    models: [{ id: provider === 'claude' ? opus : model }], windows, ...extra }) } as Account;
}
const pick = (...accounts: Account[]) => selectWorker([model, opus], accounts, new Map(), at);
const a = account(1, [weekly(40, .8)]), b = account(2, [weekly(20, .2)]);
assert.equal(pick(a, b).choice?.account.id, 1, 'relative cycle pace reverses raw utilization ranking');
assert.ok(Math.abs(pick(a).choice!.pace! - .5) < 1e-8);
assert.equal(pick(account(1, [weekly(40, .5)]), account(2, [weekly(20, .5)])).choice?.account.id, 2);

// Reserve is a soft tier. Exactly six hours relaxes it; exactly90% enables it before that.
const reserved = account(1, [weekly(90, .95)]), unreserved = account(2, [weekly(89.99, .1)]);
assert.equal(pick(reserved, unreserved).choice?.account.id, 2);
assert.equal(pick(reserved).choice?.reserve, true);
assert.match(pick(reserved).reason, /no unreserved known-quota candidate/);
const boundary = (remaining: number) => account(1, [{ ...weekly(90, .5), resets_at: iso(at + remaining) }]);
assert.equal(pick(boundary(WEEKLY_RESERVE_RELAX_MS)).choice?.reserve, false);
assert.equal(pick(boundary(WEEKLY_RESERVE_RELAX_MS + 1)).choice?.reserve, true);
assert.equal(pick(boundary(WEEKLY_RESERVE_RELAX_MS - 1)).choice?.reserve, false);
assert.equal(pick(boundary(WEEKLY_RESERVE_RELAX_MS), unreserved).choice?.account.id, 1);
assert.equal(pick(reserved, account(3, [], {})).choice?.account.id, 1, 'unknown is not an unreserved known alternative');

// Exact cycle start and hour-floor boundaries are finite; sample must belong to this cycle.
for (const elapsedMs of [0, hour - 1, hour, hour + 1]) {
  const choice = pick(account(1, [{ ...weekly(1, 0), resets_at: iso(at + WEEK_MS - elapsedMs) }])).choice!;
  assert.equal(choice.quota, 'known'); assert.ok(Number.isFinite(choice.pace));
  assert.ok(Math.abs(choice.pace! - .01 / Math.max(elapsedMs / WEEK_MS, 1 / 168)) < 1e-8);
}
for (const reset of [at, at - 1, at + WEEK_MS + 1, NaN]) {
  const w = { ...weekly(10, .5), resets_at: Number.isFinite(reset) ? iso(reset) : 'bad' };
  assert.equal(pick(account(1, [w])).choice?.quota, 'unknown');
}
for (const checked_at of [iso(at + 1), iso(at - 16 * 60_000), 'bad'])
  assert.equal(pick(account(1, [weekly(10, .5)], { checked_at })).choice?.quota, 'unknown');
assert.equal(pick(account(1, [weekly(10, 0)], { checked_at: iso(at - 1) })).choice?.quota, 'unknown', 'fresh pre-cycle sample cannot establish a reset');
for (const used of [-1, 101, null, '10']) {
  const result = pick(account(1, [{ ...weekly(10, .5), used_pct: used }]));
  if (used === 101) assert.equal(result.choice, undefined); else assert.equal(result.choice?.quota, 'unknown');
}
assert.equal(pick(account(1, [weekly(100, .99)])).choice, undefined);
assert.equal(pick(account(1, [weekly(10, .5)], { paused_until: iso(at + hour) })).choice, undefined);
assert.equal(pick(account(1, [weekly(10, .5), { duration_ms: 5 * hour, used_pct: 100 }])).choice, undefined);
assert.equal(pick(account(1, [{ duration_ms: 5 * hour, used_pct: 1 }])).choice?.quota, 'unknown');
assert.equal(pick(account(1, [weekly(10, .5), weekly(20, .5, 'codex:other:secondary:10080')])).choice?.quota, 'unknown');
assert.equal(pick(account(1, [weekly(10, .5, 'codex:unmapped-model:secondary:10080')])).choice?.quota, 'unknown');

// Known model-specific pressure participates; another model's non-exhausted allowance does not.
const claude = (windows: object[]) => account(3, windows, {}, 'claude');
const overall = weekly(20, .5, 'claude:seven_day'), scoped = weekly(90, .5, 'claude:seven_day_opus');
assert.equal(pick(claude([overall, scoped])).choice?.reserve, true);
assert.equal(pick(claude([overall, scoped])).choice?.pace, 1.8);
assert.equal(pick(claude([overall])).choice?.weekly.length, 1, 'absent scope is not synthesized as zero');
assert.equal(pick(claude([overall, weekly(99, .5, 'claude:seven_day_sonnet')])).choice?.pace, .4);
assert.equal(pick(claude([overall, weekly(10, .5, 'claude:unidentified')])).choice?.quota, 'unknown');
const unresolved = { account_id: 3, model: null };
const uncertain = claude([weekly(5, .5, 'claude:seven_day'), weekly(95, .5, 'claude:seven_day_opus')]);
assert.equal(selectWorker([unresolved], [uncertain], new Map(), at, true).choice?.quota, 'unknown');
assert.equal(selectWorker([unresolved, model], [uncertain, account(1, [weekly(20, .5)])], new Map(), at, true).choice?.account.id, 1,
  'an unresolved Claude default with model-specific windows cannot outrank known unreserved quota');
assert.equal(selectWorker([unresolved], [claude([overall])], new Map(), at, true).choice?.quota, 'known');
const aliases = [account(1, [weekly(40, .8)], { identity: 'same-sign-in' }), account(2, [weekly(40, .8)], { identity: 'same-sign-in' })];
assert.equal(pick(...aliases).choice?.account.id, 1);
assert.equal(pick(...aliases).choice?.pace, .5, 'sign-in aliases never create summed quota or a credit multiplier');
assert.equal(selectWorker([model], [a, { ...a, id: 2 }], new Map([[1, 1]]), at).choice?.account.id, 2);
assert.match(pick(a).reason, /40% used \/ 80.00% cycle elapsed/);
assert.match(pick(a).reason, /not comparable absolute credits/);
assert.equal(pick(account(1, [])).choice?.pace, null);
console.log('PASS weekly relative pace, soft reserve, six-hour boundary, cycle/sample validity, model applicability, holds, unknown fallback and stable alias ties');
