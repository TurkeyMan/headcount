// T-304: cost and token burn for one context (company, project, worker, session, ticket) over a time window.
// Read-only over the ledger (one row per finished turn, T-41). Agreed in C-874 (T-281 columns) and C-875 (indexes, attribution).
//
// Cost is never one number. Every Claude figure is the Claude SDK's own estimate (`total_cost_usd`), split only by the basis of the
// account's *current* kind: an API-key account spends real money, a sign-in is covered by its plan. Codex reports no cost; the
// partial T-8 API-equivalent estimate stands beside it. Accounts that run no sessions (Gemini API keys) are listed as unavailable.
// Antigravity sign-ins report tokens with no cost; their turns carry an estimated subscription allocation of the account's plan.
import { codexCostEstimate, type CostGroup } from './codex-cost.ts';
import { summarize, type EstimateRow } from './agy-quota.ts';
import { PLAN_ESTIMATE_SELECT } from './agy-clusters.ts';
import { isRunnable } from './providers.ts';
import { HarnessError, type Harness } from './harness.ts';

export const BURN_WINDOWS = ['1h', '24h', '7d', '30d', 'all'] as const;
export type BurnWindow = typeof BURN_WINDOWS[number];
export const BURN_SCOPES = ['company', 'project', 'staff', 'session', 'ticket'] as const;
export type BurnScope = typeof BURN_SCOPES[number];

const HOUR = 3600, DAY = 86400;
const SPAN: Record<Exclude<BurnWindow, 'all'>, number> = { '1h': HOUR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY };
const BUCKET: Record<Exclude<BurnWindow, 'all'>, number> = { '1h': 300, '24h': HOUR, '7d': 6 * HOUR, '30d': DAY };
/** The chart never draws more than this many buckets; all-time history coarsens to fit, its totals stay exact. */
export const MAX_BUCKETS = 120;

type Filter = { where: string; params: (string | number)[]; label: string; ref: string | null };

function scopeFilter(h: Harness, scope: BurnScope, id: string | undefined): Filter {
  const need = () => { if (!id) throw new HarnessError(`A ${scope} burn view needs an id`); return id; };
  switch (scope) {
    case 'company': return { where: '1', params: [], label: 'Company', ref: null };
    case 'project': {
      const p = h.project(need());
      // C-875: the ticket captured on each turn, joined to that ticket's *current* project.
      return { where: 'l.ticket_id IN (SELECT id FROM tickets WHERE project_id=?)', params: [p.id], label: p.name, ref: 'P:' + p.slug };
    }
    case 'staff': { const s = h.staff(need()); return { where: 'l.staff_id=?', params: [s.id], label: '@' + s.handle, ref: '@' + s.handle }; }
    case 'session': {
      const s = h.session(Number(need().replace(/^S-?/i, '')));
      return { where: 'l.session_id=?', params: [s.id], label: `S-${s.id}`, ref: `S-${s.id}` };
    }
    case 'ticket': {
      const t = h.ticket(Number(need().replace(/^T-?/i, '')));
      return { where: 'l.ticket_id=?', params: [t.id], label: `T-${t.id} ${t.title}`, ref: `T-${t.id}` };
    }
    default: throw new HarnessError(`Unknown burn scope: ${scope}`);
  }
}

/** T-281 columns (cache_write_5m/1h) exist only once its migration has run. Older databases report the split as unavailable. */
const hasSplit = (h: Harness) => {
  const cols = new Set(h.db.all<{ name: string }>('PRAGMA table_info(ledger)').map(c => c.name));
  return cols.has('cache_write_5m') && cols.has('cache_write_1h');
};

// A turn with no account (host default) or a deleted one has no known basis: it could have run on either kind.
const BASIS = `CASE WHEN l.runtime<>'claude' THEN 'other' WHEN a.kind='api_key_env' THEN 'api_key'
  WHEN a.kind IN ('config_dir','default') THEN 'signin' ELSE 'unknown' END`;

type Row = {
  k: string | number | null; runtime: string; basis: string; turns: number; priced: number; usd: number | null; counted: number;
  tin: number | null; tout: number | null; cread: number | null; cwrite: number | null;
  split_turns: number; w5m: number | null; w1h: number | null; split_write: number | null;
};

const aggregate = (split: boolean) => `COUNT(*) turns, SUM(l.cost_usd IS NOT NULL) priced, SUM(l.cost_usd) usd, SUM(l.tokens_out IS NOT NULL) counted,
  SUM(l.tokens_in) tin, SUM(l.tokens_out) tout, SUM(l.cache_read) cread, SUM(l.cache_write) cwrite,
  ${split ? `SUM(l.cache_write_5m IS NOT NULL OR l.cache_write_1h IS NOT NULL) split_turns, SUM(l.cache_write_5m) w5m, SUM(l.cache_write_1h) w1h,
  SUM(CASE WHEN l.cache_write_5m IS NOT NULL OR l.cache_write_1h IS NOT NULL THEN l.cache_write END) split_write`
    : '0 split_turns, NULL w5m, NULL w1h, NULL split_write'}`;

export type BurnTotals = ReturnType<typeof totalsOf>;

function totalsOf(rows: Row[], groups: CostGroup[], plan: EstimateRow[], split: boolean) {
  const sum = (f: (r: Row) => number | null) => rows.reduce<number | null>((n, r) => f(r) == null ? n : (n ?? 0) + f(r)!, null);
  const reported = (basis: string, runtime?: string) => {
    const rs = rows.filter(r => r.basis === basis && (!runtime || r.runtime === runtime));
    return { turns: rs.reduce((n, r) => n + r.turns, 0), priced_turns: rs.reduce((n, r) => n + r.priced, 0),
      usd: rs.reduce<number | null>((n, r) => r.usd == null ? n : (n ?? 0) + r.usd, null) };
  };
  const runtimes = [...new Set(rows.map(r => r.runtime))].sort().map(runtime => {
    const rs = rows.filter(r => r.runtime === runtime);
    return { runtime, turns: rs.reduce((n, r) => n + r.turns, 0),
      tokens: rs.reduce((n, r) => n + (r.tin ?? 0) + (r.tout ?? 0) + (r.cread ?? 0) + (r.cwrite ?? 0), 0) };
  });
  const turns = rows.reduce((n, r) => n + r.turns, 0);
  const codex = codexCostEstimate(groups);
  const agy = summarize(plan);
  const claudeTurns = rows.filter(r => r.runtime === 'claude').reduce((n, r) => n + r.turns, 0);
  const priced = rows.reduce((n, r) => n + r.priced, 0);
  return {
    turns,
    tokens: { input: sum(r => r.tin), output: sum(r => r.tout), cache_read: sum(r => r.cread), cache_write: sum(r => r.cwrite),
      counted_turns: rows.reduce((n, r) => n + r.counted, 0) },
    // C-874: main-loop split only (5m + 1h ≤ cache_write). NULL is "not reported", never 0; `unsplit` is the gap on split turns.
    cache_write_split: !split ? null : (() => {
      const w5m = sum(r => r.w5m), w1h = sum(r => r.w1h), splitWrite = sum(r => r.split_write);
      const turnsSplit = rows.reduce((n, r) => n + r.split_turns, 0);
      return { turns: turnsSplit, of_turns: turns, w5m, w1h, unsplit: turnsSplit ? Math.max(0, (splitWrite ?? 0) - (w5m ?? 0) - (w1h ?? 0)) : null };
    })(),
    // Claude SDK estimates by the account's current kind. Not an invoice even on an API key.
    claude: { api_key: reported('api_key'), signin: reported('signin'), unknown: reported('unknown'), turns: claudeTurns },
    // A runtime other than Claude that did report a cost (none today): kept apart, labelled by runtime.
    other_reported: [...new Set(rows.filter(r => r.basis === 'other' && r.priced).map(r => r.runtime))].map(runtime => ({ runtime, ...reported('other', runtime) })),
    codex_estimate: codex,
    // Antigravity turns: estimated subscription allocation of the account's plan, never a bill (agy-quota.ts).
    agy_estimate: agy,
    // Turns with neither a reported cost nor any part of an estimate.
    unpriced_turns: turns - priced - codex.covered_turns - agy.estimated_turns,
    runtimes,
  };
}

/** The sum of every Claude SDK estimate in a totals record, or null when none reported a cost. */
const claudeSdkUsd = (c: BurnTotals['claude']) => {
  const parts = [c.api_key.usd, c.signin.usd, c.unknown.usd];
  return parts.every(v => v == null) ? null : parts.reduce<number>((n, v) => n + (v ?? 0), 0);
};

const isoAt = (s: number) => new Date(s * 1000).toISOString();

export function burnOf(h: Harness, scope: BurnScope, id: string | undefined, window: BurnWindow = '7d', at = new Date()) {
  if (!BURN_SCOPES.includes(scope)) throw new HarnessError(`Unknown burn scope: ${scope}`);
  if (!BURN_WINDOWS.includes(window)) throw new HarnessError(`Unknown burn window: ${window}; use ${BURN_WINDOWS.join(', ')}`);
  const f = scopeFilter(h, scope, id), split = hasSplit(h);
  const end = Math.floor(at.getTime() / 1000);
  // Time filters stay on raw `at` so SQLite can range-scan ledger_at / ledger_staff_time (C-875).
  const range = (from: number | null) => from == null ? { sql: '', params: [] as string[] } : { sql: ' AND l.at>=?', params: [isoAt(from)] };
  const from = (sql: string) => `FROM ledger l LEFT JOIN accounts a ON a.id=l.account_id WHERE ${f.where}${sql}`;

  const rowsBy = (key: string, r: { sql: string; params: string[] }) => h.db.all<Row>(
    `SELECT ${key} k, l.runtime runtime, ${BASIS} basis, ${aggregate(split)} ${from(r.sql)} GROUP BY k, l.runtime, basis`, ...f.params, ...r.params);
  // Grouped before repricing so each model keeps its own rates, as Harness.spendOf does.
  const codexBy = (key: string, r: { sql: string; params: string[] }) => h.db.all<CostGroup & { k: string | number | null }>(
    `SELECT ${key} k, l.model model, COUNT(*) turns, 1.0 weight, SUM(l.tokens_in) tokens_in, SUM(l.tokens_out) tokens_out,
       SUM(l.cache_read) cache_read, SUM(l.cache_write) cache_write
     ${from(r.sql)} AND l.runtime='codex' AND l.cost_usd IS NULL
     GROUP BY k, l.model, l.tokens_in IS NULL, l.tokens_out IS NULL, l.cache_read IS NULL`, ...f.params, ...r.params);
  const agyBy = (key: string, r: { sql: string; params: string[] }) => h.db.all<EstimateRow & { k: string | number | null }>(
    `SELECT ${key} k, ${PLAN_ESTIMATE_SELECT} FROM ledger l LEFT JOIN accounts a ON a.id=l.account_id LEFT JOIN quota_estimates e ON e.ledger_id=l.id
     WHERE ${f.where}${r.sql} AND l.runtime='gemini' GROUP BY 1, 4, 5`, ...f.params, ...r.params);
  const totalsIn = (r: { sql: string; params: string[] }) => totalsOf(rowsBy('NULL', r), codexBy('NULL', r), agyBy('NULL', r), split);

  const first = h.db.get<{ at: string | null }>(`SELECT MIN(l.at) at ${from('')}`, ...f.params)!.at;
  let start: number, bucket: number;
  if (window === 'all') {
    start = first ? Math.floor(Date.parse(first) / 1000) : end - DAY;
    bucket = [DAY, 7 * DAY, 28 * DAY, 91 * DAY, 364 * DAY].find(b => (end - start) / b <= MAX_BUCKETS) ?? 364 * DAY;
  } else { start = end - SPAN[window]; bucket = BUCKET[window]; }
  const winRange = range(window === 'all' ? null : start);
  const totals = totalsIn(winRange);

  // Buckets are aligned to the Unix epoch (UTC days); a turn lands in the bucket in which it finished (`at`).
  const bk = `(CAST(strftime('%s', l.at) AS INTEGER) / ${bucket}) * ${bucket}`;
  const rows = rowsBy(bk, winRange), groups = codexBy(bk, winRange), plans = agyBy(bk, winRange);
  const series: ReturnType<typeof point>[] = [];
  function point(t: number) {
    const tt = totalsOf(rows.filter(r => r.k === t), groups.filter(g => g.k === t), plans.filter(p => p.k === t), split);
    return { t: isoAt(t), turns: tt.turns, tokens: tt.tokens, claude_api_key_usd: tt.claude.api_key.usd, claude_signin_usd: tt.claude.signin.usd, claude_unknown_usd: tt.claude.unknown.usd,
      other_reported_usd: tt.other_reported.reduce<number | null>((n, o) => o.usd == null ? n : (n ?? 0) + o.usd, null),
      codex_estimate_usd: tt.codex_estimate.usd, codex_turns: tt.codex_estimate.turns, codex_covered_turns: tt.codex_estimate.covered_turns,
      agy_estimate_usd: tt.agy_estimate.usd, agy_turns: tt.agy_estimate.turns, agy_covered_turns: tt.agy_estimate.estimated_turns,
      unpriced_turns: tt.unpriced_turns };
  }
  for (let t = Math.floor(start / bucket) * bucket; t <= end; t += bucket) series.push(point(t));

  // Who or what the burn went to, one level down. Company: projects (with "no ticket" kept apart from "no project") and staff.
  const breakdown = (dim: string, key: string, label: (k: string | number | null) => string, ref: (k: string | number | null) => string | null) => {
    const rs = rowsBy(key, winRange), gs = codexBy(key, winRange), ps = agyBy(key, winRange);
    return { by: dim, rows: [...new Set(rs.map(r => r.k))].map(k => {
      const tt = totalsOf(rs.filter(r => r.k === k), gs.filter(g => g.k === k), ps.filter(p => p.k === k), split);
      // Null when no turn in the row reported any token count: unknown, not zero.
      const parts = [tt.tokens.input, tt.tokens.output, tt.tokens.cache_read, tt.tokens.cache_write];
      const tokens = parts.every(v => v == null) ? null : parts.reduce<number>((n, v) => n + (v ?? 0), 0);
      return { key: k, label: label(k), ref: ref(k), turns: tt.turns, tokens,
        claude_sdk_usd: claudeSdkUsd(tt.claude),
        codex_estimate_usd: tt.codex_estimate.usd, codex_turns: tt.codex_estimate.turns, codex_covered_turns: tt.codex_estimate.covered_turns,
        agy_estimate_usd: tt.agy_estimate.usd, agy_turns: tt.agy_estimate.turns, agy_covered_turns: tt.agy_estimate.estimated_turns };
    }).sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || b.turns - a.turns).slice(0, 25) };
  };
  const handle = (k: string | number | null) => { try { return '@' + h.staff(Number(k)).handle; } catch { return `staff ${k}`; } };
  const staffBy = () => breakdown('staff', 'l.staff_id', handle, handle);
  const ticketBy = () => breakdown('ticket', 'l.ticket_id', k => k == null ? 'No ticket' : `T-${k} ${h.db.get<{ title: string }>('SELECT title FROM tickets WHERE id=?', k)?.title ?? ''}`.trim(),
    k => k == null ? null : `T-${k}`);
  const projectKey = `CASE WHEN l.ticket_id IS NULL THEN '-no-ticket' ELSE COALESCE((SELECT p.slug FROM tickets t JOIN projects p ON p.id=t.project_id WHERE t.id=l.ticket_id), '-no-project') END`;
  const projectBy = () => breakdown('project', projectKey,
    k => k === '-no-ticket' ? 'No ticket' : k === '-no-project' ? 'Ticket without a project' : (h.db.get<{ name: string }>('SELECT name FROM projects WHERE slug=?', k)?.name ?? String(k)),
    k => k === '-no-ticket' || k === '-no-project' ? null : `P:${k}`);
  const breakdowns = scope === 'company' ? [projectBy(), staffBy()] : scope === 'project' ? [staffBy(), ticketBy()]
    : scope === 'staff' ? [ticketBy()] : scope === 'ticket' ? [staffBy()] : [];

  const quick = Object.fromEntries((['1h', '24h', '7d', 'all'] as const).map(w => [w, w === window ? totals : totalsIn(range(w === 'all' ? null : end - SPAN[w]))]));
  return {
    scope: { kind: scope, ref: f.ref, label: f.label }, window, generated_at: isoAt(end),
    start: window === 'all' && !first ? null : isoAt(start), first_turn_at: first, bucket_s: bucket,
    totals, quick, series, breakdowns,
    split_available: split,
    unavailable: h.accounts().filter(a => !isRunnable(a)).map(a => ({ account: a.name, provider: a.provider,
      reason: 'This provider records no turns in the ledger, so its cost, credits and tokens are unknown (not zero).' })),
    notes: {
      claude: 'Claude cost is the Claude SDK estimate (total_cost_usd), not an invoice. The basis comes from the account\'s current kind: API-key accounts spend money; sign-in accounts draw on a subscription. Turns with no account or a deleted one have an unknown basis.',
      codex: 'Codex reports no cost. Its figure is the partial API-equivalent estimate (T-8): hypothetical, not a bill.',
      gemini: 'Antigravity reports tokens but no cost or credits. Its figure is an estimated subscription allocation of the plan set on the account, not a bill; turns without trustworthy quota evidence or a plan stay unpriced, never zero.',
      ...(scope === 'project' || scope === 'company' ? { attribution: 'Project totals use each turn\'s ticket and that ticket\'s current project; moving a ticket moves its history. Turns with no ticket belong to no project.' } : {}),
      time: 'Turns are counted when they finish. Buckets are aligned to UTC.',
    },
  };
}
