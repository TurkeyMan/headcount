import type { AccountUsage, UsageWindow } from './accounts.ts';
import { WORKER_USAGE_MAX_AGE_MS } from './worker-selection.ts';

export type QuotaHold = {
  until: string;
  reason: string;
  quota?: { since: number; keys: string[]; provisional?: boolean };
};

export type StoredQuotaHolds = {
  paused_until?: string;
  paused_reason?: string;
  quota_holds?: QuotaHold[];
};

/** The deadline exposed to dispatch and the UI is the latest surviving hold. */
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

export function exhaustedQuotaKeys(reading: Partial<AccountUsage> | undefined, at: number): string[] {
  return windows(reading).filter(w => w.used_pct === 100 && (w.resets_at == null || Date.parse(w.resets_at) > at))
    .map(w => w.key);
}

/** Reconcile a runtime hold only with a newer observation of the quota that blocked it. */
export function reconcileQuotaHold(hold: QuotaHold, previous: Partial<AccountUsage> | undefined,
  reading: Partial<AccountUsage>, at = Date.now()): QuotaHold | null {
  const until = Date.parse(hold.until);
  if (until <= at) return null;
  const checked = Date.parse(reading.checked_at ?? '');
  const prior = Date.parse(previous?.checked_at ?? '');
  if (reading.ok !== true || !Number.isFinite(checked) || checked > at || at - checked > WORKER_USAGE_MAX_AGE_MS
    || checked <= prior || checked <= (hold.quota?.since ?? 0)) return hold;

  const known = hold.quota?.keys.length ? hold.quota.keys : exhaustedQuotaKeys(previous, at);
  const observed = windows(reading);
  if (known.length && known.every(key => observed.some(w => w.key === key && w.used_pct < 100
    && (w.resets_at == null || Date.parse(w.resets_at) > checked)))) return null;

  const exhausted = observed.filter(w => w.used_pct === 100 && (w.resets_at == null || Date.parse(w.resets_at) > at));
  const keys = known.length ? known : exhausted.map(w => w.key);
  if (!keys.length) return hold;
  // A runtime without a reset time gets a short initial hold, extended if the probe identifies a later reset.
  const reset = hold.quota?.provisional ? Math.max(until, ...exhausted.filter(w => keys.includes(w.key) && w.resets_at)
    .map(w => Date.parse(w.resets_at!))) : until;
  return { ...hold, until: new Date(reset).toISOString(), quota: { ...hold.quota, since: hold.quota?.since ?? 0, keys } };
}
