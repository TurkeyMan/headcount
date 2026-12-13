// Worker choices are observations, not estimates of dollars or independent credit pools.
import type { Account } from './harness.ts';

export const WORKER_USAGE_MAX_AGE_MS = 15 * 60_000;
export const WEEK_MS = 7 * 86400_000;
export const WEEKLY_RESERVE_RELAX_MS = 6 * 3600_000;
type Reading = { account: Account; model: string | null; order: number; compatibility: 'reported' | 'unknown';
  quota: 'known' | 'unknown'; note: string; used_pct: number | null; resets_at: string | null;
  checked_at: string | null; active: number; pace: number | null; reserve: boolean;
  weekly: { key: string; used_pct: number; resets_at: string; elapsed: number; pace: number; reserve: boolean }[] };
const fits = (provider: string, model: string) => (provider === 'claude') === /^(claude|opus|sonnet|haiku|fable)/i.test(model);
const object = (s: string | null): any => { try { const o = JSON.parse(s ?? 'null'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };

export function selectWorker(models: (string | { account_id: number; model: string | null })[], accounts: Account[], active: Map<number, number>, at = Date.now(), requireAvailable = false) {
  const candidates: Reading[] = [], excluded: { account: string; model: string | null; reason: string }[] = [];
  for (const account of accounts) for (const [order, entry] of models.entries()) {
    if (typeof entry !== 'string' && entry.account_id !== account.id) continue;
    const model = typeof entry === 'string' ? entry : entry.model;
    if (model !== null && !fits(account.provider, model)) continue;
    const u = object(account.usage_json), windows: any[] = Array.isArray(u.windows) ? u.windows : [];
    const reject = (reason: string) => excluded.push({ account: account.name, model, reason });
    if (Date.parse(u.paused_until) > at) { reject('account held until ' + u.paused_until); continue; }
    if (windows.some(w => typeof w?.used_pct === 'number' && Number.isFinite(w.used_pct) && w.used_pct >= 100)) {
      reject('observed exhausted quota; refresh usage before automatic selection'); continue;
    }
    const reported = Array.isArray(u.models) && u.models.length > 0;

    const checked = Date.parse(u.checked_at), age = at - checked;
    const fresh = u.ok === true && Number.isFinite(checked) && age >= 0 && age <= WORKER_USAGE_MAX_AGE_MS;
    if (requireAvailable && (u.ok !== true || !reported)) {
      reject(u.ok === false ? 'account unavailable: ' + (u.error || 'last refresh failed')
        : u.ok !== true ? 'account availability has not been confirmed'
          : 'model availability unreported');
      continue;
    }
    if (model !== null && reported && !u.models.some((m: any) => m?.id === model)) { reject('reported model list excludes this model'); continue; }
    let note = 'fresh observed quota', known = true;
    if (!fresh) {
      known = false; note = 'usage missing, failed or stale';
    } else if (!windows.length || windows.some(w => !w || typeof w.used_pct !== 'number' || !Number.isFinite(w.used_pct)
      || w.used_pct < 0 || w.used_pct > 100 || typeof w.duration_ms !== 'number' || !Number.isFinite(w.duration_ms) || w.duration_ms <= 0
      || (w.resets_at != null && (!Number.isFinite(Date.parse(w.resets_at)) || Date.parse(w.resets_at) <= at)))) {
      known = false; note = 'quota windows missing, invalid or expired';
    }
    // Without a reported model list, neither compatibility nor model quota is proven.
    if (!reported) { known = false; note += '; model availability unreported'; }
    // Identify weekly limits, rather than comparing arbitrary short/long window sets.
    const weekly = windows.filter(w => w?.duration_ms === WEEK_MS);
    let applicable: any[] = [];
    if (account.provider === 'claude') {
      for (const w of weekly) {
        if (w.key === 'claude:seven_day') applicable.push(w);
        else if (w.key === 'claude:seven_day_opus' && /opus/i.test(model ?? '')) applicable.push(w);
        else if (w.key === 'claude:seven_day_sonnet' && /sonnet/i.test(model ?? '')) applicable.push(w);
        else if (model === null || !['claude:seven_day_opus', 'claude:seven_day_sonnet'].includes(w.key)) {
          known = false; note = 'weekly model applicability is ambiguous';
        }
      }
    } else if (weekly.length === 1 && /^codex:codex:(primary|secondary):10080$/.test(weekly[0].key ?? '')) {
      applicable = weekly;
    } else if (weekly.length) { known = false; note = 'weekly model applicability is ambiguous'; }
    if (!applicable.length) { known = false; note = 'applicable weekly quota is unreported'; }
    const observations: Reading['weekly'] = [];
    for (const w of applicable) {
      const reset = Date.parse(w.resets_at), start = reset - WEEK_MS;
      // A fresh pre-reset sample cannot establish usage in a newly inferred cycle.
      if (!Number.isFinite(reset) || reset <= at || reset > at + WEEK_MS || checked < start || checked >= reset) {
        known = false; note = 'weekly reset or sample cycle is invalid'; continue;
      }
      const elapsed = Math.max(0, Math.min(1, (at - start) / WEEK_MS));
      observations.push({ key: w.key, used_pct: w.used_pct, resets_at: w.resets_at, elapsed,
        pace: (w.used_pct / 100) / Math.max(elapsed, 1 / 168),
        reserve: w.used_pct >= 90 && reset - at > WEEKLY_RESERVE_RELAX_MS });
    }
    candidates.push({ account, model, order, compatibility: reported && model !== null ? 'reported' : 'unknown', quota: known ? 'known' : 'unknown', note,
      used_pct: known ? Math.max(...observations.map(w => w.used_pct)) : null,
      resets_at: known ? observations.map(w => w.resets_at).sort()[0] : null,
      checked_at: Number.isFinite(checked) ? new Date(checked).toISOString() : null,
      active: active.get(account.id) ?? 0, pace: known ? Math.max(...observations.map(w => w.pace)) : null,
      reserve: known && observations.some(w => w.reserve), weekly: known ? observations : [] });
  }
  const known = candidates.filter(c => c.quota === 'known'), pool = known.length ? known : candidates;
  pool.sort((a, b) => (known.length ? Number(a.reserve) - Number(b.reserve) || a.pace! - b.pace!
    || (a.resets_at ? Date.parse(a.resets_at) : Infinity) - (b.resets_at ? Date.parse(b.resets_at) : Infinity) : 0)
    || a.active - b.active || a.account.id - b.account.id || a.order - b.order);
  const choice = pool[0];
  const reason = !choice ? 'No eligible account/model pair' : choice.quota === 'known'
    ? `Weekly cycle pace ${choice.pace!.toFixed(4)} (lower is preferred); ${choice.weekly.map(w => `${w.key}: ${w.used_pct}% used / ${(w.elapsed * 100).toFixed(2)}% cycle elapsed, reset ${w.resets_at}`).join('; ')}. ${choice.reserve ? '90% soft reserve used because no unreserved known-quota candidate remains' : 'No reserve penalty (below 90% or within final 6 hours)'}. One-hour elapsed floor; earlier weekly reset, live sessions and stable order break ties. Percentages are not comparable absolute credits`
    : `Usage unknown: ${choice.note}; deterministic fallback by live sessions and stable order`;
  return { choice, reason, excluded };
}
