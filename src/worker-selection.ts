// Worker choices are observations, not estimates of dollars or independent credit pools.
import type { Account } from './harness.ts';
import { modelFits, noRuntimeReason } from './providers.ts';
import { agyBucket, agyModelBucket } from './agy-accounts.ts';

export const WORKER_USAGE_MAX_AGE_MS = 15 * 60_000;
export const WEEK_MS = 7 * 86400_000;
export const WEEKLY_TARGET_RAMP_HOURS = 48;
export const WEEKLY_TARGET_FINAL_HOURS = 24;
type Reading = { account: Account; model: string | null; order: number; compatibility: 'reported' | 'unknown';
  quota: 'known' | 'unknown'; note: string; used_pct: number | null; resets_at: string | null;
  checked_at: string | null; active: number; pace: number | null; score: number | null;
  weekly: { key: string; used_pct: number; resets_at: string | null; elapsed: number; pace: number; target: number; bias: number; score: number }[] };
export const SAME_RESET_MS = 60_000;
// Windows the provider reports without a duration: Claude model buckets and extra usage.
const undated = (provider: string, key: unknown) => provider === 'claude' && typeof key === 'string' && (key.startsWith('claude:model:') || key === 'claude:extra_usage');
// Claude model bucket name from a claude:model:<Name> key (lowercase), else null.
function bucketOf(provider: string, key: unknown): string | null {
  if (provider !== 'claude' || typeof key !== 'string') return null;
  if (key === 'claude:seven_day_opus') return 'opus';
  if (key === 'claude:seven_day_sonnet') return 'sonnet';
  return key.startsWith('claude:model:') ? key.slice(13).trim().toLowerCase() || null : null;
}
const inBucket = (model: string, bucket: string) => model.toLowerCase().split(/[^a-z0-9]+/).includes(bucket);
const object = (s: string | null): any => { try { const o = JSON.parse(s ?? 'null'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };

/** Score adjustment for a fresh weekly window. Usage and target are fractions. */
function weeklyBias(used: number, hoursLeft: number) {
  const clamp = (fraction: number) => Math.max(0, Math.min(1, fraction));
  const rampHours = WEEKLY_TARGET_RAMP_HOURS - WEEKLY_TARGET_FINAL_HOURS;
  const approach = clamp((WEEKLY_TARGET_RAMP_HOURS - hoursLeft) / rampHours);
  const finalDay = clamp((WEEKLY_TARGET_FINAL_HOURS - hoursLeft) / WEEKLY_TARGET_FINAL_HOURS);
  const target = 0.80 + 0.10 * approach + 0.10 * finalDay;
  const excess = Math.max(0, used - target);
  const shortfall = Math.max(0, target - used);
  return { target, bias: 2.5 * excess - 0.30 * approach * clamp(shortfall / 0.20) };
}

/**
 * Whether an Antigravity quota window covers a model: true or false only when the reading's group names the model's display
 * name (agy lists "Models within this group: …"); null when that mapping cannot be verified (no model, unknown group or name).
 * An unverified group stays visible but never excludes a candidate or counts as its quota.
 */
export function agyWindowCovers(u: any, key: unknown, model: string | null): boolean | null {
  const group = (Array.isArray(u?.quota_groups) ? u.quota_groups : []).find((g: any) => g?.key === key);
  const named = model === null ? undefined : (Array.isArray(u?.models) ? u.models : []).find((m: any) => m?.id === model)?.name;
  if (!group || !Array.isArray(group.models) || !group.models.length || typeof named !== 'string') return null;
  return group.models.includes(named.replace(/\s*\([^)]*\)\s*$/, ''));
}

/**
 * The first window at 100% that applies to this model on this account. A Claude model bucket guards only its own models; with
 * the provider default it may apply, so it still guards. An Antigravity group guards only models it is verified to cover.
 * Given `unresetAt`, only a window whose reset has not passed by then.
 */
export function exhaustedWindow(account: Account, model: string | null, unresetAt?: number): { key?: string; resets_at?: string | null } | undefined {
  const u = object(account.usage_json), windows: any[] = Array.isArray(u.windows) ? u.windows : [];
  return windows.find(w => typeof w?.used_pct === 'number' && Number.isFinite(w.used_pct) && w.used_pct >= 100
    && (account.provider !== 'gemini' || agyWindowCovers(u, w.key, model) === true)
    && (bucketOf(account.provider, w.key) === null || model === null || inBucket(model, bucketOf(account.provider, w.key)!))
    && (unresetAt === undefined || w.resets_at == null || Date.parse(w.resets_at) > unresetAt));
}

/** A successful usage reading no older than WORKER_USAGE_MAX_AGE_MS: the only kind that proves anything about an explicit pair. */
export function freshReading(account: Account, at = Date.now()): any | null {
  const u = object(account.usage_json), checked = Date.parse(u.checked_at);
  return Number.isFinite(checked) && at - checked >= 0 && at - checked <= WORKER_USAGE_MAX_AGE_MS ? u : null;
}

/**
 * Exhaustion a queued explicit pair waits on: an applicable window at 100% in a successful usage reading no older than
 * WORKER_USAGE_MAX_AGE_MS, whose reset has not passed. Missing, failed or stale readings prove nothing, so they never hold it.
 */
export function knownExhaustion(account: Account, model: string | null, at = Date.now()): { key: string; resets_at: string | null } | null {
  if (freshReading(account, at)?.ok !== true) return null;
  const w = exhaustedWindow(account, model, at);
  return w ? { key: String(w.key ?? 'unknown window'), resets_at: w.resets_at ?? null } : null;
}

export function selectWorker(models: (string | { account_id: number; model: string | null })[], accounts: Account[], active: Map<number, number>, at = Date.now(), requireAvailable = false) {
  const candidates: Reading[] = [], excluded: { account: string; model: string | null; reason: string }[] = [];
  const noRuntime = new Set<number>();
  for (const account of accounts) for (const [order, entry] of models.entries()) {
    if (typeof entry !== 'string' && entry.account_id !== account.id) continue;
    const u = object(account.usage_json), windows: any[] = Array.isArray(u.windows) ? u.windows : [];
    const agy = account.provider === 'gemini' && account.kind !== 'api_key_env';
    const model = typeof entry === 'string' ? entry : entry.model
      ?? (agy ? account.default_model ?? u.default_model ?? u.models?.find((m: any) => m.default)?.id ?? u.models?.[0]?.id ?? null : null);
    // An account no runtime can run (a Gemini API key: catalogue and usage only) is never a candidate. Said once per account.
    const why = noRuntimeReason(account);
    if (why) { if (!noRuntime.has(account.id)) excluded.push({ account: account.name, model: null, reason: why }); noRuntime.add(account.id); continue; }
    // A Gemini (agy) account is keyed on its exact catalogue, which can include other vendors' IDs.
    const catalogue = account.provider === 'gemini' && u.ok === true && Array.isArray(u.models) ? u.models.map((m: any) => m?.id) : null;
    if (model !== null && (agy ? agyModelBucket(model, u) !== agyBucket(account) || !!catalogue && !catalogue.includes(model)
      : !modelFits(account.provider, model, catalogue))) continue;
    if (model === null && account.parent_account_id) continue;
    // A model named without an account reaches agy only if it is a Gemini model: a role asking for a Claude or GPT
    // model by name means that vendor's own runtime. An explicit account+model pair uses the whole catalogue.
    if (typeof entry === 'string' && account.provider === 'gemini' && !modelFits('gemini', entry)) continue;
    const reject = (reason: string) => excluded.push({ account: account.name, model, reason });
    if (account.disabled_at) { reject('account disabled' + (account.disabled_reason ? `: ${account.disabled_reason}` : '')); continue; }
    if (Date.parse(u.paused_until) > at) { reject('account held until ' + u.paused_until); continue; }
    const exhausted = exhaustedWindow(account, model);
    if (exhausted) {
      reject('observed exhausted quota' + (bucketOf(account.provider, exhausted.key) !== null ? ` (${exhausted.key}${model === null ? ' may apply to the provider default' : ''})` : '')
        + '; refresh usage before automatic selection'); continue;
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
      || w.used_pct < 0 || w.used_pct > 100 || (w.duration_ms == null ? !undated(account.provider, w.key) : typeof w.duration_ms !== 'number' || !Number.isFinite(w.duration_ms) || w.duration_ms <= 0)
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
      // Model-scoped buckets (e.g. claude:model:Fable) report no duration. They constrain only
      // models in that bucket; one sharing the overall weekly reset is read as part of that cycle.
      for (const w of windows) {
        const bucket = bucketOf(account.provider, w?.key);
        if (!bucket || w.duration_ms === WEEK_MS) continue;
        if (model === null) { known = false; note = 'weekly model applicability is ambiguous'; continue; }
        if (!inBucket(model, bucket)) continue;
        const cycle = Date.parse(w.resets_at), overall = applicable.find(o => o.key === 'claude:seven_day');
        if (w.duration_ms == null && overall && Math.abs(Date.parse(overall.resets_at) - cycle) <= SAME_RESET_MS) {
          applicable.push({ ...w, duration_ms: WEEK_MS });
        } else { known = false; note = `model-scoped quota ${w.key} has no identifiable weekly cycle`; }
      }
    } else if (account.provider === 'gemini') {
      // Each Antigravity group has its own weekly limit; only one verified to cover this model counts.
      applicable = weekly.filter(w => agyWindowCovers(u, w.key, model) === true);
      if (weekly.some(w => agyWindowCovers(u, w.key, model) === null) && !applicable.length) { known = false; note = 'weekly model applicability is ambiguous'; }
    } else if (weekly.length === 1 && /^codex:codex:(primary|secondary):10080$/.test(weekly[0].key ?? '')) {
      applicable = weekly;
    } else if (weekly.length) { known = false; note = 'weekly model applicability is ambiguous'; }
    if (!applicable.length) { known = false; note = 'applicable weekly quota is unreported'; }
    const observations: Reading['weekly'] = [];
    for (const w of applicable) {
      // agy supplies no reset time for an untouched bucket. There is no cycle to pace or end-of-week bias to apply yet.
      if (account.provider === 'gemini' && w.used_pct === 0 && w.resets_at === null) {
        observations.push({ key: w.key, used_pct: 0, resets_at: null, elapsed: 0, pace: 0, target: 0.8, bias: 0, score: 0 });
        continue;
      }
      const reset = Date.parse(w.resets_at), start = reset - WEEK_MS;
      // A fresh pre-reset sample cannot establish usage in a newly inferred cycle.
      if (!Number.isFinite(reset) || reset <= at || reset > at + WEEK_MS || checked < start || checked >= reset) {
        known = false; note = 'weekly reset or sample cycle is invalid'; continue;
      }
      const elapsed = Math.max(0, Math.min(1, (at - start) / WEEK_MS));
      const used = w.used_pct / 100;
      const pace = used / Math.max(elapsed, 1 / 168);
      const { target, bias } = weeklyBias(used, (reset - at) / 3600_000);
      observations.push({ key: w.key, used_pct: w.used_pct, resets_at: w.resets_at, elapsed, pace, target, bias, score: pace + bias });
    }
    candidates.push({ account, model, order, compatibility: reported && model !== null ? 'reported' : 'unknown', quota: known ? 'known' : 'unknown', note,
      used_pct: known ? Math.max(...observations.map(w => w.used_pct)) : null,
      resets_at: known ? observations.flatMap(w => w.resets_at ? [w.resets_at] : []).sort()[0] ?? null : null,
      checked_at: Number.isFinite(checked) ? new Date(checked).toISOString() : null,
      active: active.get(account.id) ?? 0, pace: known ? Math.max(...observations.map(w => w.pace)) : null,
      score: known ? Math.max(...observations.map(w => w.score)) : null, weekly: known ? observations : [] });
  }
  const known = candidates.filter(c => c.quota === 'known'), pool = known.length ? known : candidates;
  pool.sort((a, b) => (known.length ? a.score! - b.score!
    || (a.resets_at ? Date.parse(a.resets_at) : Infinity) - (b.resets_at ? Date.parse(b.resets_at) : Infinity) : 0)
    || a.active - b.active || a.account.id - b.account.id || a.order - b.order);
  const choice = pool[0];
  // Unknown-quota candidates lose to any known one; say so rather than dropping them silently.
  if (known.length) for (const c of candidates) if (c.quota === 'unknown')
    excluded.push({ account: c.account.name, model: c.model, reason: `quota unknown (${c.note}); ranked behind known-quota candidates` });
  const considered = pool.map(c => ({ account: c.account.name, model: c.model, quota: c.quota, pace: c.pace, score: c.score, note: c.note }));
  const reason = !choice ? 'No eligible account/model pair' : choice.quota === 'known'
    ? `Weekly cycle pace ${choice.pace!.toFixed(4)}. Adjusted score ${choice.score!.toFixed(4)} (lower is preferred). ${choice.weekly.map(w =>
      w.resets_at === null ? `${w.key}: 0% used, reset unreported` : `${w.key}: ${w.used_pct}% used / ${(w.elapsed * 100).toFixed(2)}% cycle elapsed, target ${(w.target * 100).toFixed(1)}%, bias ${w.bias >= 0 ? '+' : ''}${w.bias.toFixed(4)}, reset ${w.resets_at}`).join('; ')}. Uses the highest adjusted window score. One-hour elapsed floor. Earlier weekly reset, live sessions and stable order break ties. Percentages are not comparable absolute credits`
    : `Usage unknown: ${choice.note}; deterministic fallback by live sessions and stable order`;
  return { choice, reason, excluded, considered };
}
