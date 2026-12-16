import assert from 'node:assert/strict';
import { selectWorker, WEEK_MS } from '../src/worker-selection.ts';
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

const near = (used: number, hoursLeft: number, key?: string) =>
  ({ ...weekly(used, .5, key), resets_at: iso(at + hoursLeft * hour) });
const windowAt = (used: number, hoursLeft: number) => pick(account(1, [near(used, hoursLeft)])).choice!.weekly[0];
const approx = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
for (const [hoursLeft, target] of [[72, .8], [48, .8], [36, .85], [24, .9], [12, .95]]) {
  const window = windowAt(target * 100, hoursLeft);
  approx(window.target, target);
  approx(window.bias, 0);
}
approx(windowAt(80, 36).bias, -.0375);
approx(windowAt(89, 36).bias, .10);
approx(windowAt(85, 24).bias, -.075);
assert.ok(windowAt(99, 12).bias > 0, 'near-exhausted accounts still have a penalty in the final day');
assert.ok(windowAt(95, 6).bias < 0, 'late headroom gets a boost');
for (const boundary of [48, 24]) {
  const delta = 1 / hour;
  assert.ok(Math.abs(windowAt(89, boundary + delta).bias - windowAt(89, boundary - delta).bias) < 1e-6);
}
const chatClaude = account(1, [near(89.2, 44, 'claude:seven_day')], {}, 'claude');
const chatCodex = account(2, [weekly(26, .26 / 1.3565)]);
const chat = pick(chatClaude, chatCodex);
assert.equal(chat.choice?.account.id, 2, 'the curve preserves Claude headroom in the Chat Markdown spawn');
assert.ok(chat.considered[1].pace! < chat.considered[0].pace!, 'unadjusted pace would have preferred Claude');
assert.equal(pick(chatClaude, account(3, [])).choice?.account.id, 1, 'a known pressured account still outranks unknown quota');
assert.equal(pick(chatClaude).choice?.account.id, 1, 'the bias never excludes the only eligible account');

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
approx(pick(claude([overall, scoped])).choice!.score!, 2.05);
assert.equal(pick(claude([overall, scoped])).choice?.pace, 1.8);
const mixedWindows = pick(claude([weekly(70, .5, 'claude:seven_day'), near(95, 36, 'claude:seven_day_opus')])).choice!;
const [overallWindow, scopedWindow] = mixedWindows.weekly;
assert.ok(overallWindow.pace > scopedWindow.pace);
assert.ok(overallWindow.score < scopedWindow.score);
assert.equal(mixedWindows.score, scopedWindow.score, 'the worst adjusted window determines the score');
assert.equal(pick(claude([overall])).choice?.weekly.length, 1, 'absent scope is not synthesized as zero');
assert.equal(pick(claude([overall, weekly(99, .5, 'claude:seven_day_sonnet')])).choice?.pace, .4);
assert.equal(pick(claude([overall, weekly(10, .5, 'claude:unidentified')])).choice?.quota, 'unknown');
const unresolved = { account_id: 3, model: null };
const uncertain = claude([weekly(5, .5, 'claude:seven_day'), weekly(95, .5, 'claude:seven_day_opus')]);
assert.equal(selectWorker([unresolved], [uncertain], new Map(), at, true).choice?.quota, 'unknown');
assert.equal(selectWorker([unresolved, model], [uncertain, account(1, [weekly(20, .5)])], new Map(), at, true).choice?.account.id, 1,
  'an unresolved Claude default with model-specific windows cannot outrank known quota');
assert.equal(selectWorker([unresolved], [claude([overall])], new Map(), at, true).choice?.quota, 'known');
const aliases = [account(1, [weekly(40, .8)], { identity: 'same-sign-in' }), account(2, [weekly(40, .8)], { identity: 'same-sign-in' })];
assert.equal(pick(...aliases).choice?.account.id, 1);
assert.equal(pick(...aliases).choice?.pace, .5, 'sign-in aliases never create summed quota or a credit multiplier');
assert.equal(selectWorker([model], [a, { ...a, id: 2 }], new Map([[1, 1]]), at).choice?.account.id, 2);
assert.match(pick(a).reason, /40% used \/ 80.00% cycle elapsed/);
assert.match(pick(a).reason, /not comparable absolute credits/);
assert.equal(pick(account(1, [])).choice?.pace, null);

// T-184: live shape where Claude reports an undated model bucket (claude:model:Fable) beside its
// weekly window. Claude 29.4% at ~30% elapsed must beat Codex 32% at ~11% elapsed.
{
  const now = Date.parse('2026-12-13T11:31:00Z'), checked_at = iso(now - 60_000);
  const fableReset = '2026-12-18T06:00:00.031056+00:00';
  const live = account(1, [
    { key: 'claude:five_hour', duration_ms: 5 * hour, label: '5-hour', used_pct: 24, resets_at: '2026-12-13T11:40:00.030860+00:00' },
    { key: 'claude:seven_day', duration_ms: WEEK_MS, label: 'Weekly', used_pct: 29.4, resets_at: '2026-12-18T06:00:00.030886+00:00' },
    { key: 'claude:model:Fable', label: 'Fable', used_pct: 12.6, resets_at: fableReset }],
  { checked_at, models: [{ id: opus }, { id: 'claude-fable-5-2' }] }, 'claude');
  const codex = account(2, [{ key: 'codex:codex:primary:10080', duration_ms: WEEK_MS, label: 'Weekly', used_pct: 32, resets_at: '2026-12-19T16:33:09.000Z' }],
    { checked_at, models: [{ id: 'gpt-6.2-sol' }] });
  const spawn = selectWorker([opus, 'gpt-6.2-sol'], [live, codex], new Map(), now, true);
  assert.equal(spawn.choice?.account.id, 1, 'Claude with lower weekly pace is selected');
  assert.equal(spawn.choice?.quota, 'known');
  assert.deepEqual(spawn.choice?.weekly.map(w => w.key), ['claude:seven_day'], 'Fable bucket does not apply to Opus');
  assert.deepEqual(spawn.considered.map(c => [c.account, c.quota]), [['account-1', 'known'], ['account-2', 'known']]);
  const fable = selectWorker(['claude-fable-5-2'], [live], new Map(), now, true).choice!;
  assert.equal(fable.quota, 'known');
  assert.deepEqual(fable.weekly.map(w => w.key), ['claude:seven_day', 'claude:model:Fable'], 'bucket sharing the weekly reset joins that cycle');
  const heavyFable = account(1, [JSON.parse(live.usage_json!).windows[1], { key: 'claude:model:Fable', label: 'Fable', used_pct: 95, resets_at: fableReset }],
    { checked_at, models: [{ id: 'claude-fable-5-2' }] }, 'claude');
  const heavyChoice = selectWorker(['claude-fable-5-2'], [heavyFable], new Map(), now).choice!;
  const heavyBucket = heavyChoice.weekly.find(w => w.key === 'claude:model:Fable')!;
  assert.ok(heavyBucket.bias > 0, 'bucket pressure counts for its own models');
  assert.equal(heavyChoice.score, heavyBucket.score);
  const offCycle = account(1, [JSON.parse(live.usage_json!).windows[1], { key: 'claude:model:Fable', label: 'Fable', used_pct: 5, resets_at: iso(now + 3600_000) }],
    { checked_at, models: [{ id: opus }, { id: 'claude-fable-5-2' }] }, 'claude');
  assert.equal(selectWorker(['claude-fable-5-2'], [offCycle], new Map(), now).choice?.quota, 'unknown', 'bucket with its own reset has no known cycle');
  assert.equal(selectWorker([opus], [offCycle], new Map(), now).choice?.quota, 'known', 'other buckets never block unrelated models');
  // An exhausted bucket blocks its own models and the provider default (which may use it), never unrelated models.
  const spentFable = account(1, [JSON.parse(live.usage_json!).windows[1], { key: 'claude:model:Fable', label: 'Fable', used_pct: 100, resets_at: fableReset }],
    { checked_at, models: [{ id: opus }, { id: 'claude-fable-5-2' }] }, 'claude');
  const spentOpus = selectWorker([opus, 'gpt-6.2-sol'], [spentFable, codex], new Map(), now, true);
  assert.equal(spentOpus.choice?.account.id, 1, 'exhausted Fable bucket does not exclude Opus');
  assert.equal(spentOpus.choice?.quota, 'known');
  assert.deepEqual(spentOpus.excluded, []);
  const spentFableOnly = selectWorker(['claude-fable-5-2'], [spentFable], new Map(), now, true);
  assert.equal(spentFableOnly.choice, undefined, 'exhausted Fable bucket excludes Fable');
  assert.match(spentFableOnly.excluded[0].reason, /exhausted quota \(claude:model:Fable\)/);
  const spentDefault = selectWorker([{ account_id: 1, model: null }], [spentFable], new Map(), now, true);
  assert.equal(spentDefault.choice, undefined, 'provider default may resolve into the exhausted bucket');
  assert.match(spentDefault.excluded[0].reason, /claude:model:Fable may apply to the provider default/);
  // Undated windows remain invalid outside the recognised Claude buckets.
  const undatedCodex = account(2, [JSON.parse(codex.usage_json!).windows[0], { key: 'codex:codex:secondary:unknown', label: 'x', used_pct: 1, resets_at: null }],
    { checked_at, models: [{ id: 'gpt-6.2-sol' }] });
  assert.equal(selectWorker(['gpt-6.2-sol'], [undatedCodex], new Map(), now).choice?.quota, 'unknown');
  // An unknown candidate outranked by known quota is reported, not dropped silently.
  const mixed = selectWorker(['gpt-6.2-sol', opus], [undatedCodex, live], new Map(), now, true);
  assert.equal(mixed.choice?.account.id, 1);
  assert.ok(mixed.excluded.some(x => x.account === 'account-2' && /quota unknown \(quota windows missing, invalid or expired\); ranked behind known-quota candidates/.test(x.reason)));
}
console.log('PASS weekly targets, adjusted ranking, cycle/sample validity, model applicability, holds, unknown fallback and stable alias ties');
