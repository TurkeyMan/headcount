// Worker choices are observations, not estimates of dollars or independent credit pools.
import type { Account } from './harness.ts';

export const WORKER_USAGE_MAX_AGE_MS = 15 * 60_000;
type Reading = { account: Account; model: string; compatibility: 'reported' | 'unknown';
  quota: 'known' | 'unknown'; note: string; used_pct: number | null; resets_at: string | null;
  checked_at: string | null; signature: string; active: number };
const fits = (provider: string, model: string) => (provider === 'claude') === /^(claude|opus|sonnet|haiku|fable)/i.test(model);
const object = (s: string | null): any => { try { const o = JSON.parse(s ?? 'null'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };

export function selectWorker(models: string[], accounts: Account[], active: Map<number, number>, at = Date.now()) {
  const candidates: Reading[] = [], excluded: { account: string; model: string; reason: string }[] = [];
  for (const account of accounts) for (const model of models) {
    if (!fits(account.provider, model)) continue;
    const u = object(account.usage_json), windows: any[] = Array.isArray(u.windows) ? u.windows : [];
    const reject = (reason: string) => excluded.push({ account: account.name, model, reason });
    if (Date.parse(u.paused_until) > at) { reject('account held until ' + u.paused_until); continue; }
    if (windows.some(w => typeof w?.used_pct === 'number' && Number.isFinite(w.used_pct) && w.used_pct >= 100)) {
      reject('observed exhausted quota; refresh usage before automatic selection'); continue;
    }
    const reported = Array.isArray(u.models) && u.models.length > 0;
    if (reported && !u.models.some((m: any) => m?.id === model)) { reject('reported model list excludes this model'); continue; }
    const checked = Date.parse(u.checked_at), age = at - checked;
    let note = 'fresh observed quota', known = true;
    if (u.ok !== true || !Number.isFinite(checked) || age < 0 || age > WORKER_USAGE_MAX_AGE_MS) {
      known = false; note = 'usage missing, failed or stale';
    } else if (!windows.length || windows.some(w => !w || typeof w.used_pct !== 'number' || !Number.isFinite(w.used_pct)
      || w.used_pct < 0 || w.used_pct > 100 || typeof w.duration_ms !== 'number' || !Number.isFinite(w.duration_ms) || w.duration_ms <= 0
      || (w.resets_at != null && (!Number.isFinite(Date.parse(w.resets_at)) || Date.parse(w.resets_at) <= at)))) {
      known = false; note = 'quota windows missing, invalid or expired';
    }
    // Without a reported model list, neither compatibility nor model quota is proven.
    if (!reported) { known = false; note += '; model availability unreported'; }
    const resets = windows.map(w => Date.parse(w?.resets_at)).filter(n => Number.isFinite(n) && n > at);
    candidates.push({ account, model, compatibility: reported ? 'reported' : 'unknown', quota: known ? 'known' : 'unknown', note,
      used_pct: known ? Math.max(...windows.map(w => w.used_pct)) : null,
      resets_at: resets.length ? new Date(Math.min(...resets)).toISOString() : null,
      checked_at: Number.isFinite(checked) ? new Date(checked).toISOString() : null,
      signature: known ? windows.map(w => w.duration_ms).sort((a, b) => a - b).join(',') : '', active: active.get(account.id) ?? 0 });
  }
  // Different window sets cannot be ranked as equal allowance. Preserve them as unknown.
  if (new Set(candidates.filter(c => c.quota === 'known').map(c => c.signature)).size > 1)
    for (const c of candidates) if (c.quota === 'known') { c.quota = 'unknown'; c.used_pct = null; c.note = 'incomparable quota window sets'; }
  const known = candidates.filter(c => c.quota === 'known'), pool = known.length ? known : candidates;
  pool.sort((a, b) => (known.length ? a.used_pct! - b.used_pct!
    || (a.resets_at ? Date.parse(a.resets_at) : Infinity) - (b.resets_at ? Date.parse(b.resets_at) : Infinity) : 0)
    || a.active - b.active || a.account.id - b.account.id || models.indexOf(a.model) - models.indexOf(b.model));
  const choice = pool[0];
  const reason = !choice ? 'No eligible account/model pair' : choice.quota === 'known'
    ? `Lowest observed bottleneck utilization (${choice.used_pct}%); earlier reset, live sessions and stable order break ties`
    : `Usage unknown: ${choice.note}; deterministic fallback by live sessions and stable order`;
  return { choice, reason, excluded };
}
