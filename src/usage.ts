// T-57: quota observations and inferred resets. No provider calls; safe to test without spending quota.
import type { Harness, Account } from './harness.ts';
import type { AccountUsage } from './accounts.ts';
import { codexCostEstimate } from './codex-cost.ts';
import type { CostGroup } from './codex-cost.ts';
import { planEstimate } from './agy-clusters.ts';

type Sample = { id: number; window_key: string; label: string; used_pct: number; resets_at: string | null; sampled_at: string; source: string; period_started_at: string };
type Reset = { id: number; window_key: string; label: string; previous_used_pct: number; unused_pct: number; previous_resets_at: string | null; resets_at: string | null; previous_sampled_at: string; detected_at: string; period_started_at: string; timing: string; reason: string; awaiting_drop: number; awaiting_schedule: number };
type Spend = { turns: number; cost_usd: number | null; unknown_cost_turns: number | null; tokens_in: number | null; tokens_out: number | null; cache_read: number | null; cache_write: number | null;
  api_estimate?: ReturnType<typeof codexCostEstimate>; plan_estimate?: ReturnType<typeof planEstimate> };
const DAY = 86400_000;
const timestamp = (s: unknown) => typeof s === 'string' && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;

export function recordUsage(h: Harness, a: Account, u: Partial<AccountUsage>) {
  if (!u.ok || !Array.isArray(u.windows)) return;
  const at = timestamp(u.checked_at) ?? new Date().toISOString();
  // Repointing a registered account or changing its sign-in starts a new baseline.
  const source = JSON.stringify([a.provider, a.kind, a.value, u.identity ?? null]);
  const seen = new Set<string>();
  for (const w of u.windows) {
    if (typeof w.used_pct !== 'number' || !Number.isFinite(w.used_pct) || w.used_pct < 0 || w.used_pct > 100) continue;
    const key = w.key ?? `${a.provider}:${w.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const reset = timestamp(w.resets_at), duration = w.duration_ms && w.duration_ms > 0 ? w.duration_ms : null;
    const prev = h.db.get<Sample>('SELECT * FROM usage_samples WHERE account_id=? AND window_key=? ORDER BY id DESC LIMIT 1', a.id, key);
    // Ignore late/replayed observations, including across daemon restarts.
    if (prev && at <= prev.sampled_at) continue;
    let periodStart = prev?.source === source ? prev.period_started_at : at;
    if (prev && prev.source === source) {
      const drop = prev.used_pct - w.used_pct >= 1;
      const moved = !!(prev.resets_at && reset && Date.parse(reset) - Date.parse(prev.resets_at) > Math.max(60_000, (duration ?? 0) / 2));
      const pending = h.db.get<Reset>('SELECT * FROM usage_resets WHERE account_id=? AND window_key=? ORDER BY id DESC LIMIT 1', a.id, key);
      // Providers can publish the percentage and reset schedule in separate polls. Coalesce nearby halves in either order.
      const nearby = pending && pending.detected_at >= periodStart && Date.parse(at) - Date.parse(pending.detected_at) <= 30 * 60_000;
      const sameSchedule = pending?.resets_at && reset && Math.abs(Date.parse(pending.resets_at) - Date.parse(reset)) <= 60_000;
      const followsSchedule = drop && !moved && nearby && pending.awaiting_drop && sameSchedule;
      const followsDrop = moved && !drop && nearby && pending.awaiting_schedule;
      if (followsSchedule) h.db.run('UPDATE usage_resets SET awaiting_drop=0 WHERE id=?', pending.id);
      if (followsDrop) h.db.run("UPDATE usage_resets SET awaiting_schedule=0, resets_at=?, reason='drop+schedule' WHERE id=?", reset, pending.id);
      if ((drop || moved) && !followsSchedule && !followsDrop) {
        const timing = !prev.resets_at ? 'unknown' : Date.parse(at) < Date.parse(prev.resets_at) - 60_000 ? 'early' : Date.parse(prev.sampled_at) <= Date.parse(prev.resets_at) + 60_000 ? 'expected' : 'unknown';
        const id = h.db.insert(`INSERT INTO usage_resets (account_id,account_name,provider,window_key,label,previous_used_pct,unused_pct,previous_resets_at,resets_at,previous_sampled_at,detected_at,period_started_at,timing,reason,awaiting_drop,awaiting_schedule)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, a.id, a.name, a.provider, key, w.label, prev.used_pct, 100 - prev.used_pct, prev.resets_at, reset, prev.sampled_at, at,
          periodStart, timing, drop && moved ? 'drop+schedule' : drop ? 'drop' : 'schedule', moved && !drop ? 1 : 0, drop && !moved ? 1 : 0);
        periodStart = at;
        if (timing === 'early') {
          const manu = h.db.get<{ id: number }>("SELECT id FROM staff WHERE handle='manu' AND kind='human' AND status='active'");
          h.emit({ type: 'account.usage_reset', entity: ['account', a.id], urgent: true, notify: manu ? [manu.id] : [],
            payload: { reset_id: id, window_key: key, unused_pct: 100 - prev.used_pct, detected_at: at },
            summary: `${a.name}: ${w.label} quota reset early, observed between ${prev.sampled_at} and ${at}. Previously ${prev.used_pct}% used (${100 - prev.used_pct}% unused). Current usage ${w.used_pct}%; next reset ${reset ?? 'unknown'}. Spare quota may be available.` });
        }
      }
    }
    h.db.run('INSERT INTO usage_samples (account_id,account_name,provider,window_key,label,used_pct,resets_at,sampled_at,duration_ms,source,period_started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', a.id, a.name, a.provider, key, w.label, w.used_pct, reset, at, duration, source, periodStart);
  }
  // Keep the latest baseline even for a window absent for >30 days. Reset rows are never pruned.
  h.db.run(`DELETE FROM usage_samples WHERE sampled_at<? AND id NOT IN
    (SELECT MAX(id) FROM usage_samples GROUP BY account_id,account_name,provider,window_key)`, new Date(Date.parse(at) - 30 * DAY).toISOString());
}

/** Windows overlap; ledger spend is account-wide over the observation interval, never apportioned to a model quota. */
export function usageHistory(h: Harness, accountId: number | null, archive?: { name: string; provider: string }) {
  const filter = archive ? 'account_id IS NULL AND account_name=? AND provider=?' : 'account_id=?';
  const params = archive ? [archive.name, archive.provider] : [accountId];
  const account = archive ? null : h.account(accountId!);
  // An Antigravity sign-in: its turns carry an estimated subscription allocation of its plan (agy-quota.ts).
  const agy = account?.provider === 'gemini' && account.kind !== 'api_key_env';
  // Deleted-account ledger attribution is unavailable; do not run aggregates that cannot match NULL account ids.
  const spend = (start: string, end: string): Spend => archive
    ? { turns: 0, cost_usd: null, unknown_cost_turns: null, tokens_in: null, tokens_out: null, cache_read: null, cache_write: null }
    : { ...h.db.get<Spend>(`SELECT COUNT(*) turns, SUM(cost_usd) cost_usd,
    SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) unknown_cost_turns,
    SUM(tokens_in) tokens_in, SUM(tokens_out) tokens_out, SUM(cache_read) cache_read, SUM(cache_write) cache_write
    FROM ledger WHERE account_id=? AND at>=? AND at<?`, accountId, start, end)!,
      // T-8: Codex reports tokens, not dollars; the same partial T-90 API-equivalent estimate the spend chips show, never a bill
      api_estimate: codexCostEstimate(h.db.all<CostGroup>(`SELECT model, COUNT(*) turns, 1.0 weight,
        SUM(tokens_in) tokens_in, SUM(tokens_out) tokens_out, SUM(cache_read) cache_read, SUM(cache_write) cache_write
        FROM ledger WHERE account_id=? AND at>=? AND at<? AND runtime='codex' AND cost_usd IS NULL
        GROUP BY model, tokens_in IS NULL, tokens_out IS NULL, cache_read IS NULL`, accountId, start, end)),
      ...(agy ? { plan_estimate: planEstimate(h, 'l.account_id=? AND l.at>=? AND l.at<?', [accountId!, start, end]) } : {}) };
  const windows = h.db.all<Sample>(`SELECT * FROM usage_samples WHERE ${filter} AND id IN
    (SELECT MAX(id) FROM usage_samples WHERE ${filter} GROUP BY window_key)`, ...params, ...params);
  const at = new Date();
  const since = (ms: number) => new Date(at.getTime() - ms).toISOString();
  return { account: archive?.name ?? account!.name, archived: !!archive, retention_days: 30,
    ...(agy ? { plan_estimate: Object.fromEntries(([['24h', DAY], ['7d', 7 * DAY], ['30d', 30 * DAY]] as const).map(([k, ms]) =>
      [k, planEstimate(h, 'l.account_id=? AND l.at>=?', [accountId!, since(ms)])])) } : {}),
    windows: windows.map(w => {
    const resets = h.db.all<Reset>(`SELECT * FROM usage_resets WHERE ${filter} AND window_key=? ORDER BY id DESC LIMIT 100`, ...params, w.window_key);
    const totals = h.db.get<{ periods: number; waste_pct: number | null }>(`SELECT COUNT(*) periods, AVG(unused_pct) waste_pct FROM usage_resets WHERE ${filter} AND window_key=?`, ...params, w.window_key)!;
    const months = h.db.all<{ month: string; periods: number; waste_pct: number }>(`SELECT substr(detected_at,1,7) month, COUNT(*) periods, AVG(unused_pct) waste_pct FROM usage_resets
      WHERE ${filter} AND window_key=? GROUP BY month ORDER BY month`, ...params, w.window_key);
    const start = w.period_started_at;
    return { key: w.window_key, label: w.label, used_pct: w.used_pct, resets_at: w.resets_at, sampled_at: w.sampled_at,
      ...totals, months, current_spend: spend(start, w.sampled_at), resets: resets.map(r => ({ ...r, spend: spend(r.period_started_at, r.detected_at) })) };
  }) };
}

export function archivedUsage(h: Harness) {
  return h.db.all<{ name: string; provider: string }>('SELECT DISTINCT account_name name, provider FROM usage_samples WHERE account_id IS NULL')
    .map(a => ({ provider: a.provider, ...usageHistory(h, null, a) }));
}
