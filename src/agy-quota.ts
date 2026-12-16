// Antigravity plans and the estimated subscription allocation of agy turns.
//
// agy reports quota as the fraction of each model group's weekly limit that remains; it reports no balance, spend or tier.
// A turn's estimate is the share of the plan's weekly amount its cluster of turns used, never a bill or a quota conversion:
//   weekly amount = monthly USD x 12 / 52, split between the weekly groups by fixed weights (a Headcount assumption);
//   a cluster of overlapping turns on one sign-in takes the change in each group's weekly fraction between a probe before its
//   first turn and a probe after its last, and allocates it to its turns by their tokens.
// Evidence that cannot be trusted withholds attribution: probes that disagree or have a failed read, a missing or invalid
// fraction, a reset or a rising fraction inside the cluster, turns without usable token counts or records, or a cluster the
// host abandoned. The 5-hour buckets
// smooth global capacity and are never used. Paid credit overages are outside this estimate.

export const AGY_PLAN_SOURCE = 'https://gemini.google/us/subscriptions/';
export const AGY_PLAN_CHECKED = '2026-12-16';
/** US list prices, per month. Free is a known $0. */
export const AGY_PLANS: readonly { id: string; label: string; usd_month: number }[] = Object.freeze([
  { id: 'free', label: 'Free', usd_month: 0 },
  { id: 'ai-plus', label: 'Google AI Plus', usd_month: 4.99 },
  { id: 'ai-pro', label: 'Google AI Pro', usd_month: 19.99 },
  { id: 'ai-ultra-5x', label: 'Google AI Ultra 5x', usd_month: 99.99 },
  { id: 'ai-ultra-20x', label: 'Google AI Ultra 20x', usd_month: 199.99 },
]);
export const CUSTOM_PLAN = 'custom';

export const ALLOCATION_VERSION = 'agy-weekly-v1';
/** Fixed weekly-group weights (Headcount assumption: Google gives no split). A missing group's weight is never shifted. */
export const GROUP_WEIGHTS: Readonly<Record<string, number>> = Object.freeze({ 'gemini-weekly': 0.5, '3p-weekly': 0.5 });
export const GROUP_LABELS: Readonly<Record<string, string>> = Object.freeze({ 'gemini-weekly': 'Gemini', '3p-weekly': 'Claude/GPT' });
/** Weekly amount from a monthly price. */
export const weeklyUsd = (usdMonth: number) => usdMonth * 12 / 52;

export const METHOD = 'Estimated subscription allocation, not a bill. Weekly amount = monthly plan price × 12/52, split 50/50 between the Gemini and the Claude/GPT weekly limits (a Headcount assumption). '
  + 'Each cluster of overlapping turns on one sign-in is charged the change in each weekly fraction between agreeing quota probes taken before its first turn and after its last, '
  + 'shared between its turns by tokens (input + cache reads + output). Conflicting, failed or missing probe reads, resets, rising fractions, turns without token counts or records and abandoned clusters leave turns unestimated, never zero. '
  + 'Assumes nothing else used the sign-in during the cluster. 5-hour limits and paid credit overages are excluded. The price is the plan set on the account when the cluster started.';

/** The plan an account names: a preset, or custom with its own monthly price. */
export type AccountPlan = { id: string; label: string; usd_month: number; custom: boolean };

export function resolvePlan(plan: string | null | undefined, usdMonth: number | null | undefined): AccountPlan | null {
  if (!plan) return null;
  if (plan === CUSTOM_PLAN) return usdMonth != null && Number.isFinite(usdMonth) && usdMonth >= 0 ? { id: CUSTOM_PLAN, label: 'Custom', usd_month: usdMonth, custom: true } : null;
  const p = AGY_PLANS.find(x => x.id === plan);
  return p ? { ...p, custom: false } : null;
}

/** Validate a plan setting: '' clears it; custom needs a finite, non-negative monthly price under $100k. */
export function checkPlan(plan: string, usdMonth: number | null | undefined): { plan: string | null; usd_month: number | null } | string {
  if (!plan) return { plan: null, usd_month: null };
  if (plan === CUSTOM_PLAN) {
    if (usdMonth == null || !Number.isFinite(usdMonth) || usdMonth < 0 || usdMonth >= 100_000) return 'A custom plan needs its monthly price in USD (0 or more).';
    return { plan, usd_month: Math.round(usdMonth * 100) / 100 };
  }
  if (!AGY_PLANS.some(p => p.id === plan)) return `Unknown plan "${plan}". Use one of ${AGY_PLANS.map(p => p.id).join(', ')}, or "${CUSTOM_PLAN}" with plan_usd_month.`;
  return { plan, usd_month: null };
}

// ── probes ──

/** One weekly bucket as one read reported it. */
export type BucketRead = { remaining: number | null; reset: string | null };
/** One `agy usage --json` read: weekly buckets by id, or why it failed. */
export type QuotaRead = { buckets: Record<string, BucketRead> } | { error: string };

/** Weekly buckets from `agy usage --json`. A fraction outside [0,1] is kept as null (invalid), never as a number. */
export function parseWeekly(text: string): QuotaRead {
  let body: any; try { body = JSON.parse(text); } catch { return { error: 'unreadable JSON' }; }
  const groups = body?.command?.data?.groups;
  if (!Array.isArray(groups)) return { error: 'no quota groups' };
  const buckets: Record<string, BucketRead> = {};
  for (const g of groups) for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
    if (b?.window !== 'weekly' || typeof b?.id !== 'string') continue;
    const f = b.remaining_fraction;
    buckets[b.id] = { remaining: typeof f === 'number' && Number.isFinite(f) && f >= 0 && f <= 1 ? f : null,
      reset: typeof b.reset_time === 'string' && Number.isFinite(Date.parse(b.reset_time)) ? new Date(b.reset_time).toISOString() : null };
  }
  return { buckets };
}

/** Per bucket: agreed (every read succeeded and gave the same fraction and reset), conflict, invalid or missing. */
export type BucketEvidence =
  | { state: 'agreed'; remaining: number; reset: string | null }
  | { state: 'conflict' | 'invalid' | 'missing'; values: BucketRead[] };
export type ProbeEvidence = { at: string; reads: number; failed: number; errors?: string[]; buckets: Record<string, BucketEvidence>; stopped?: 'conflict' };

const same = (a: BucketRead, b: BucketRead) => a.remaining === b.remaining && a.reset === b.reset;

/**
 * Fold reads into evidence. Agreement is only a consistency check: it cannot prove freshness. A failed or timed-out read
 * could have disagreed, so with any failure no bucket is agreed: each is missing, unless the reads that did succeed already
 * conflict, which stays a conflict and is counted as one.
 */
export function qualify(reads: QuotaRead[], at: string): ProbeEvidence {
  const ok = reads.filter((r): r is { buckets: Record<string, BucketRead> } => 'buckets' in r);
  const errors = [...new Set(reads.flatMap(r => 'error' in r ? [r.error] : []))];
  const ids = new Set(ok.flatMap(r => Object.keys(r.buckets)));
  for (const id of Object.keys(GROUP_WEIGHTS)) ids.add(id);
  const buckets: Record<string, BucketEvidence> = {};
  for (const id of ids) {
    const values = ok.map(r => r.buckets[id]).filter((v): v is BucketRead => !!v);
    const distinct = values.filter((v, i) => values.findIndex(w => same(v, w)) === i);
    if (distinct.length > 1) buckets[id] = { state: 'conflict', values: distinct };
    else if (errors.length || !values.length || values.length < ok.length) buckets[id] = { state: 'missing', values: distinct };
    else if (distinct[0].remaining == null) buckets[id] = { state: 'invalid', values: distinct };
    else buckets[id] = { state: 'agreed', remaining: distinct[0].remaining, reset: distinct[0].reset };
  }
  const conflict = Object.values(buckets).some(b => b.state === 'conflict');
  return { at, reads: reads.length, failed: reads.length - ok.length, ...(errors.length ? { errors } : {}), buckets, ...(conflict ? { stopped: 'conflict' as const } : {}) };
}

/**
 * Read slots shared by every probe of one sign-in. A read holds its slot until it settles, not until its probe stops
 * waiting, so a read that outlives its probe's budget still counts against the cap for the next probe.
 */
export class ReadSlots {
  readonly size: number;
  private busy = 0;
  private waiting: (() => void)[] = [];
  constructor(size = 3) { this.size = size; }
  get inUse() { return this.busy; }
  /** A slot, or false if none frees before `deadline`. */
  acquire(deadline: number): Promise<boolean> {
    if (this.busy < this.size) { this.busy++; return Promise.resolve(true); }
    return new Promise(resolve => {
      const take = () => { clearTimeout(timer); this.busy++; resolve(true); };
      const timer = setTimeout(() => { this.waiting = this.waiting.filter(w => w !== take); resolve(false); }, Math.max(0, deadline - Date.now()));
      this.waiting.push(take);
    });
  }
  release() {
    this.busy = Math.max(0, this.busy - 1);
    this.waiting.shift()?.();
  }
}

/**
 * Up to `max` reads, at most `concurrency` at a time, within `budgetMs`; stops at the first conflict. A failed or timed-out
 * read is kept as evidence and leaves the probe without agreement. Reads run in `slots`, shared per sign-in, so reads a
 * timed-out probe left running still limit the next one.
 */
export async function probe(read: () => Promise<QuotaRead>, opts: { max?: number; concurrency?: number; budgetMs?: number; now?: () => string; slots?: ReadSlots } = {}): Promise<ProbeEvidence> {
  const max = opts.max ?? 6, concurrency = Math.max(1, Math.min(opts.concurrency ?? 3, max)), deadline = Date.now() + (opts.budgetMs ?? 15_000);
  const slots = opts.slots ?? new ReadSlots(concurrency);
  const at = (opts.now ?? (() => new Date().toISOString()))(), reads: QuotaRead[] = [];
  let started = 0, stop = false;
  const worker = async () => {
    while (!stop && started < max && Date.now() < deadline) {
      started++;
      if (!await slots.acquire(deadline)) { reads.push({ error: 'timed out' }); break; }
      if (stop) { slots.release(); break; }
      const running = read().catch(e => ({ error: String((e as Error)?.message ?? e) }) as QuotaRead);
      void running.finally(() => slots.release());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([running,
        new Promise<QuotaRead>(res => { timer = setTimeout(() => res({ error: 'timed out' }), Math.max(0, deadline - Date.now())); })]);
      clearTimeout(timer);
      if (stop) break;
      reads.push(r);
      if (qualify(reads, at).stopped) stop = true;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return qualify(reads, at);
}

// ── clusters ──

export type GroupDelta = { bucket: string; weight: number; state: 'measured'; used: number }
  | { bucket: string; weight: number; state: 'conflict' | 'invalid' | 'missing' | 'reset' | 'rising' | 'outside use' };

/**
 * The change in each weighted weekly bucket across a cluster. Both boundaries must agree on the same reset interval.
 * `previous` is the after-probe of the sign-in's last closed cluster: a fall since then, in the same interval, is use
 * Headcount did not run, so the sign-in is shared and this cluster's change cannot be trusted to be its own.
 */
export function clusterDeltas(before: ProbeEvidence | null, after: ProbeEvidence | null, previous?: ProbeEvidence | null): GroupDelta[] {
  return Object.entries(GROUP_WEIGHTS).map(([bucket, weight]): GroupDelta => {
    const b = before?.buckets[bucket], a = after?.buckets[bucket], p = previous?.buckets[bucket];
    if (!b || !a) return { bucket, weight, state: 'missing' };
    if (b.state === 'conflict' || a.state === 'conflict') return { bucket, weight, state: 'conflict' };
    if (b.state !== 'agreed' || a.state !== 'agreed') return { bucket, weight, state: b.state === 'invalid' || a.state === 'invalid' ? 'invalid' : 'missing' };
    // An unused group may report no reset time and gain one once used; a known reset that changed or vanished is a new interval.
    if (b.reset && a.reset !== b.reset) return { bucket, weight, state: 'reset' };
    if (a.remaining > b.remaining) return { bucket, weight, state: 'rising' };
    if (p?.state === 'agreed' && (p.reset === b.reset || !p.reset) && b.remaining < p.remaining) return { bucket, weight, state: 'outside use' };
    return { bucket, weight, state: 'measured', used: b.remaining - a.remaining };
  });
}

/** A turn in a cluster and its token counts. */
export type ClusterTurn = { ledger_id: number; tokens_in: number | null; tokens_out: number | null; cache_read: number | null };
/** Input + cache reads + output, each counted once; null when no count is usable. */
export const tokenWeight = (t: ClusterTurn) => {
  const parts = [t.tokens_in, t.cache_read, t.tokens_out];
  if (parts.every(p => p == null) || parts.some(p => p != null && (!Number.isFinite(p) || p < 0))) return null;
  const n = parts.reduce<number>((s, p) => s + (p ?? 0), 0);
  return n > 0 ? n : null;
};

export type EstimateStatus = 'estimated' | 'partial' | 'unestimated';
export type TurnEstimate = { ledger_id: number; usd: number | null; status: EstimateStatus; reason: string | null };

/**
 * Allocate a closed cluster. usdWeek null = no plan set (unknown). Each weighted group either contributes
 * usdWeek × weight × used, or leaves its fixed share unattributed (partial). A turn without a usable weight, including one
 * the cluster ran but could not record (`unrecorded`), leaves the whole cluster unallocated: the recorded turns would
 * otherwise take its share.
 */
export function allocate(turns: ClusterTurn[], deltas: GroupDelta[], usdWeek: number | null, unrecorded = 0): TurnEstimate[] {
  const none = (reason: string) => turns.map(t => ({ ledger_id: t.ledger_id, usd: null, status: 'unestimated' as const, reason }));
  if (unrecorded > 0) return none('unrecorded turn');
  if (usdWeek == null) return none('no plan');
  const measured = deltas.filter((d): d is Extract<GroupDelta, { state: 'measured' }> => d.state === 'measured');
  const failed = deltas.filter(d => d.state !== 'measured');
  if (!measured.length) return none([...new Set(failed.map(d => d.state))].join('/'));
  const weights = turns.map(tokenWeight);
  if (weights.some(w => w == null)) return none('missing token counts');
  // A partial turn names what was measured and what was withheld, so a $0 reads as "zero observed there", not as the turn's cost.
  const label = (d: GroupDelta) => GROUP_LABELS[d.bucket] ?? d.bucket;
  const partial = failed.length ? `measured ${measured.map(label).join(', ')}; withheld ${failed.map(d => `${label(d)} (${d.state})`).join(', ')}` : null;
  const total = measured.reduce((s, d) => s + usdWeek * d.weight * d.used, 0);
  const sum = (weights as number[]).reduce((s, w) => s + w, 0);
  return turns.map((t, i) => ({ ledger_id: t.ledger_id, usd: total * weights[i]! / sum, status: partial ? 'partial' : 'estimated', reason: partial }));
}

/** Totals over turn estimates for a view: never a bill; counts say how much is covered and why the rest is not. */
export type EstimateRow = { turns: number; usd: number | null; status: EstimateStatus | 'pending'; reason: string | null };
export function summarize(rows: EstimateRow[]) {
  const count = (s: EstimateRow['status']) => rows.filter(r => r.status === s).reduce((n, r) => n + r.turns, 0);
  const reasons: Record<string, number> = {};
  for (const r of rows) if (r.status === 'unestimated' && r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + r.turns;
  const total = (s: EstimateRow['status']) => { const rs = rows.filter(r => r.status === s && r.usd != null); return rs.length ? rs.reduce((n, r) => n + r.usd!, 0) : null; };
  const partials: Record<string, { turns: number; usd: number | null }> = {};
  for (const r of rows) if (r.status === 'partial') {
    const p = partials[r.reason ?? 'partial'] ??= { turns: 0, usd: null };
    p.turns += r.turns; if (r.usd != null) p.usd = (p.usd ?? 0) + r.usd;
  }
  return {
    // The headline counts fully estimated turns only: with none, the estimate is unavailable (null), never the partial $.
    usd: count('estimated') ? total('estimated') : null,
    turns: rows.reduce((n, r) => n + r.turns, 0), estimated_turns: count('estimated'), partial_turns: count('partial'),
    // The measured part of partial turns, by what was measured and withheld; never part of the headline.
    partial_usd: total('partial'), partials,
    unestimated_turns: count('unestimated'), pending_turns: count('pending'),
    // Turns whose probes disagreed in any group, whether that withheld all of the estimate or one group's share.
    conflict_turns: rows.filter(r => r.reason?.includes('conflict')).reduce((n, r) => n + r.turns, 0),
    reasons, allocation_version: ALLOCATION_VERSION, method: METHOD, plan_source: AGY_PLAN_SOURCE, plans_checked: AGY_PLAN_CHECKED,
  };
}
