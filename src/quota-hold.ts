import type { AccountUsage, UsageWindow } from './accounts.ts';

export const WORKER_USAGE_MAX_AGE_MS = 15 * 60_000;

export type QuotaHold = {
  until: string;
  reason: string;
  quota?: { since: number; keys: string[]; provisional?: boolean; unclassified?: boolean };
};

export type StoredQuotaHolds = {
  paused_until?: string;
  paused_reason?: string;
  quota_holds?: QuotaHold[];
};

export function claudeQuotaBucket(provider: string, key: unknown): string | null {
  if (provider !== 'claude' || typeof key !== 'string') return null;
  if (key === 'claude:seven_day_opus') return 'opus';
  if (key === 'claude:seven_day_sonnet') return 'sonnet';
  const bucket = key.startsWith('claude:model:') ? key.slice(13).trim().toLowerCase() : '';
  return /^[a-z0-9]+$/.test(bucket) ? bucket : null;
}

export const modelInQuotaBucket = (model: string, bucket: string) => model.toLowerCase().split(/[^a-z0-9]+/).includes(bucket);

export function activeQuotaHolds(usage: StoredQuotaHolds, at = Date.now()): QuotaHold[] {
  const holds = usage.quota_holds?.length ? usage.quota_holds
    : usage.paused_until ? [{ until: usage.paused_until, reason: usage.paused_reason ?? 'usage limit reached' }] : [];
  return holds.filter(hold => Date.parse(hold.until) > at);
}

/** One applicable or unclassified key is enough to keep a runtime hold in force. */
export function applicableQuotaHold(provider: string, holds: QuotaHold[], model: string | null): QuotaHold | null {
  return longestQuotaHold(holds.filter(hold => {
    const keys = hold.quota?.keys;
    if (hold.quota?.unclassified || !model || !Array.isArray(keys) || !keys.length) return true;
    return keys.some(key => {
      const bucket = claudeQuotaBucket(provider, key);
      return bucket === null || modelInQuotaBucket(model, bucket);
    });
  }));
}

/** Use the latest deadline among the holds supplied by the caller. */
export function longestQuotaHold(holds: QuotaHold[]): QuotaHold | null {
  return holds.reduce<QuotaHold | null>((latest, hold) =>
    !latest || Date.parse(hold.until) > Date.parse(latest.until) ? hold : latest, null);
}

export function quotaHoldFields(holds: QuotaHold[]): StoredQuotaHolds {
  const latest = longestQuotaHold(holds);
  return latest ? { paused_until: latest.until, paused_reason: latest.reason, quota_holds: holds } : {};
}

type MeasuredWindow = UsageWindow & { key: string; used_pct: number };

function windows(reading: Partial<AccountUsage> | undefined): MeasuredWindow[] {
  return reading?.ok === true && Array.isArray(reading.windows)
    ? reading.windows.filter((w): w is MeasuredWindow =>
      typeof w?.key === 'string' && !!w.key && typeof w.used_pct === 'number' && w.used_pct >= 0 && w.used_pct <= 100)
    : [];
}

// A usage snapshot alone cannot link a specific Claude model bucket to a refusal.
const canInferWindow = (key: string) => !key.startsWith('claude:model:') && claudeQuotaBucket('claude', key) === null;

export function exhaustedQuotaKeys(reading: Partial<AccountUsage> | undefined, at: number): string[] {
  return windows(reading).filter(w => w.used_pct === 100 && (w.resets_at == null || Date.parse(w.resets_at) > at)
    && canInferWindow(w.key))
    .map(w => w.key);
}

/** Reconcile a runtime hold only with a newer observation of the quota that blocked it. */
export function reconcileQuotaHold(hold: QuotaHold, previous: Partial<AccountUsage> | undefined,
  reading: Partial<AccountUsage>, at = Date.now()): QuotaHold | null {
  const until = Date.parse(hold.until);
  if (until <= at) return null;
  if (hold.quota?.unclassified) return hold;
  const checked = Date.parse(reading.checked_at ?? '');
  const prior = Date.parse(previous?.checked_at ?? '');
  if (reading.ok !== true || !Number.isFinite(checked) || checked > at || at - checked > WORKER_USAGE_MAX_AGE_MS
    || checked <= prior || checked <= (hold.quota?.since ?? 0)) return hold;

  const priorKeys = hold.quota?.keys;
  const known = Array.isArray(priorKeys) && priorKeys.length ? priorKeys : exhaustedQuotaKeys(previous, at);
  const observed = windows(reading);
  if (known.length && known.every(key => observed.some(w => w.key === key && w.used_pct < 100
    && (w.resets_at == null || Date.parse(w.resets_at) > checked)))) return null;

  const exhausted = observed.filter(w => w.used_pct === 100 && (w.resets_at == null || Date.parse(w.resets_at) > at));
  const keys = known.length ? known : exhausted.filter(w => canInferWindow(w.key)).map(w => w.key);
  if (!keys.length) return hold;
  // A runtime without a reset time gets a short initial hold, extended if the probe identifies a later reset.
  const reset = hold.quota?.provisional ? Math.max(until, ...exhausted.filter(w => keys.includes(w.key) && w.resets_at)
    .map(w => Date.parse(w.resets_at!))) : until;
  return { ...hold, until: new Date(reset).toISOString(), quota: { ...hold.quota, since: hold.quota?.since ?? 0, keys } };
}

/**
 * Antigravity reports a used-up quota as the agent's reply to a turn that otherwise ended normally:
 * "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 68h17m26s."
 * Only that line at the very end of the reply counts, so an agent may still talk about it.
 */
export function quotaReply(reply: string, at = Date.now()): { reason: string; until?: string } | null {
  const line = /(?:^|\n)\s*⚠\uFE0F?\s*(Individual quota reached\b[^\n]*)$/.exec(reply.trim())?.[1];
  if (!line) return null;
  const [, d, h, m, s] = /Resets in (?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/.exec(line) ?? [];
  const ms = (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(m ?? 0)) * 60 + Number(s ?? 0)) * 1000;
  return { reason: 'Individual quota reached', ...(ms > 0 ? { until: new Date(at + ms).toISOString() } : {}) };
}
