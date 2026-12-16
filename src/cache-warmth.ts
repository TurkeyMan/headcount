/**
 * T-281: per-turn cache telemetry and the session cache-warmth estimate.
 *
 * No provider says whether a prefix is still cached. Like Claude Code, we infer it: the session's last model call plus the TTL
 * its cache writes used. The ledger confirms it after the fact (the next turn's first call reads or rewrites the prefix).
 */

/** Why a turn ran. Closed list: anything else is recorded as `other` (agreed with @riley in C-840). A turn can have several,
 *  because prompts queued while a session is busy merge into one turn. */
export const WAKE_CAUSES = [
  'start',          // the first turn of a new session (spawn, assignment, a fresh start for an agent with no session)
  'addressed',      // a notice addressed to the agent: a 1:1 message, an @mention by a manager, a decision asked or answered
  'notice',         // any other notice (ticket and group traffic)
  'typed',          // a human typed into this session (session.input)
  'announcement',   // a broadcast that wakes idle recipients
  'nudge',          // the idle rest-note nudge (staff.nudged)
  'restart_resume', // the host restarted mid-turn
  'pause_resume',   // resumed after "Pause now" stopped the turn
  'revival',        // a retired worker brought back
  'handover',       // asked to hand over, or the successor session of a handover
  'review',         // a review round for a reviewer
  'requeue',        // input carried to the next turn by the host (unanswered steers, a retry, a successor after failure)
  'switch',         // a model or account change was applied at the start of this turn
  'cli',            // queued from the command line
  'post_task_query', // reserved for T-282: a human talking to a finished worker's last session
  'other',
] as const;
export type WakeCause = typeof WAKE_CAUSES[number];

const known = new Set<string>(WAKE_CAUSES);

/** Parse a stored wake list (sessions.prompt_wake, ledger.wake), tolerating NULL and junk. */
export function parseWake(json: string | null | undefined): WakeCause[] {
  if (!json) return [];
  try { const v = JSON.parse(json); return Array.isArray(v) ? v.map(x => known.has(x) ? x as WakeCause : 'other') : []; }
  catch { return []; }
}

/** The union of wake lists, in WAKE_CAUSES order, as stored JSON. Unknown tags become `other`. */
export function mergeWake(...parts: (string | null | undefined | readonly string[])[]): string {
  const seen = new Set<WakeCause>();
  for (const p of parts) for (const c of typeof p === 'string' || p == null ? parseWake(p) : p) seen.add(known.has(c) ? c as WakeCause : 'other');
  return JSON.stringify(WAKE_CAUSES.filter(c => seen.has(c)));
}

/** What a turn's model calls said about the cache, beyond the spend totals. null = not reported. */
export type TurnCache = {
  cache_write_5m: number | null;
  cache_write_1h: number | null;
  first_cache_read: number | null;
  first_cache_write: number | null;
  context_tokens: number | null;
  last_call_at: string | null;
};
export const NO_TURN_CACHE: TurnCache = { cache_write_5m: null, cache_write_1h: null, first_cache_read: null, first_cache_write: null, context_tokens: null, last_call_at: null };

/** Anthropic usage as it appears on assistant messages and results. */
type ClaudeUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null };

/** Collects a Claude turn's cache telemetry from the SDK message stream. Main thread only: subagent calls (parent_tool_use_id set)
 *  have their own prefixes. The 5m/1h split comes from each result's main-loop usage, summed over the turn's results. */
export class ClaudeCacheTap {
  private first: ClaudeUsage | undefined;
  private last: ClaudeUsage | undefined;
  private lastAt: string | null = null;
  private w5: number | null = null;
  private w1: number | null = null;

  assistant(m: { parent_tool_use_id?: string | null; message?: { usage?: ClaudeUsage } }, at = new Date().toISOString()) {
    const u = m.message?.usage;
    if (!u || m.parent_tool_use_id) return;
    this.first ??= u;
    this.last = u;
    this.lastAt = at;
  }

  result(m: { usage?: ClaudeUsage }) {
    const c = m.usage?.cache_creation;
    if (!c) return;
    if (typeof c.ephemeral_5m_input_tokens === 'number') this.w5 = (this.w5 ?? 0) + c.ephemeral_5m_input_tokens;
    if (typeof c.ephemeral_1h_input_tokens === 'number') this.w1 = (this.w1 ?? 0) + c.ephemeral_1h_input_tokens;
  }

  done(): TurnCache {
    const n = (v: number | null | undefined) => typeof v === 'number' ? v : null;
    const l = this.last;
    return {
      cache_write_5m: this.w5, cache_write_1h: this.w1,
      first_cache_read: n(this.first?.cache_read_input_tokens), first_cache_write: n(this.first?.cache_creation_input_tokens),
      context_tokens: l ? (l.input_tokens ?? 0) + (l.cache_read_input_tokens ?? 0) + (l.cache_creation_input_tokens ?? 0) + (l.output_tokens ?? 0) : null,
      last_call_at: this.lastAt,
    };
  }
}

/** Codex: the first update's `last` is the turn's first model call; the latest update's `last` is its last call. */
type CodexTokens = { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number };
export function codexTurnCache(first: { last: CodexTokens } | undefined, latest: { last?: CodexTokens } | undefined, lastAt: string | null): TurnCache {
  if (!first) return NO_TURN_CACHE;
  const l = latest?.last;
  return {
    cache_write_5m: null, cache_write_1h: null,
    first_cache_read: first.last.cachedInputTokens ?? null,
    // Codex reports no write count on most backends; absent is unknown, not zero
    first_cache_write: typeof first.last.cacheWriteInputTokens === 'number' ? first.last.cacheWriteInputTokens : null,
    context_tokens: l ? (l.inputTokens || 0) + (l.outputTokens || 0) : null,   // Codex inputTokens already include cached input
    last_call_at: lastAt,
  };
}

/** Seconds between a previous turn's end and this one's start; null when either is unknown. */
export function idleGapSeconds(previousAt: string | null | undefined, startedAt: string): number | null {
  if (!previousAt) return null;
  const d = Date.parse(startedAt) - Date.parse(previousAt);
  return Number.isFinite(d) ? Math.max(0, Math.round(d / 1000)) : null;
}

export const CLAUDE_TTL_S = { '5m': 300, '1h': 3600 } as const;
/** Codex retention is a minimum and its backend policy unpublished: a guess, tuned later from first_cache_read against idle_gap_s (C-840). */
export const CODEX_LIKELY_WARM_S = 600;

export type WarmthRow = {
  runtime: string | null; at: string; started_at: string | null; last_call_at: string | null; tokens_in: number | null; tokens_out: number | null;
  cache_read: number | null; cache_write: number | null; cache_write_5m: number | null; cache_write_1h: number | null; context_tokens: number | null;
};

/** A row that proves a model call reached the provider (and so refreshed or wrote the cache). A failed turn that never made a call
 *  still gets a ledger row; it must not refresh warmth. T-281 rows need an observed call time; older rows, some reported tokens. */
export const madeCall = (r: WarmthRow) => r.last_call_at != null
  || (r.started_at == null && [r.tokens_in, r.tokens_out, r.cache_read, r.cache_write].some(v => (v ?? 0) > 0));
export type Warmth = {
  state: 'warm' | 'cold' | 'likely_warm' | 'unknown';
  runtime: 'claude' | 'codex' | 'gemini';
  warm_until: string | null;        // Claude only
  remaining_s: number | null;       // Claude only, 0 when cold
  ttl: '5m' | '1h' | null;
  ttl_basis: 'observed' | 'assumed' | null;
  last_call_at: string | null;      // the anchor used (last model call, else turn end)
  last_hit_ratio: number | null;    // the last turn's cache_read share of its input, 0..1
  context_tokens: number | null;    // about what a cold resume re-reads
  note: string;
};

/**
 * The warmth of a session's prompt cache from its ledger rows, newest first. Claude: anchor + TTL, where the TTL is the one its
 * most recent cache writes actually used (observed), else the account kind's default (assumed: subscription 1h, API key 5m).
 * Codex: "likely warm" for CODEX_LIKELY_WARM_S after a turn that read cache, never a countdown.
 */
export function estimateWarmth(allRows: WarmthRow[], accountKind: string | null, nowMs = Date.now()): Warmth | null {
  if (!allRows.length) return null;
  // Only turns that reached the provider count: a failed no-call turn neither refreshes nor creates a cache (review T-281 r1).
  const rows = allRows.filter(madeCall);
  const last = rows[0];
  if (!last) return { state: 'unknown', runtime: allRows[0].runtime === 'codex' || allRows[0].runtime === 'gemini' ? allRows[0].runtime : 'claude', warm_until: null, remaining_s: null, ttl: null, ttl_basis: null,
    last_call_at: null, last_hit_ratio: null, context_tokens: null, note: 'No turn of this session is known to have reached the model.' };
  const runtime = last.runtime === 'codex' || last.runtime === 'gemini' ? last.runtime : 'claude';
  const anchor = last.last_call_at ?? last.at;
  const total = (last.tokens_in ?? 0) + (last.cache_read ?? 0) + (last.cache_write ?? 0);
  const ratio = last.tokens_in != null && last.cache_read != null && last.cache_write != null && total > 0 ? last.cache_read / total : null;
  const ctx = rows.find(r => r.context_tokens != null)?.context_tokens ?? null;
  const age = (nowMs - Date.parse(anchor)) / 1000;
  if (runtime === 'codex') {
    const read = (last.cache_read ?? 0) > 0;
    return { state: read && age < CODEX_LIKELY_WARM_S ? 'likely_warm' : 'unknown', runtime, warm_until: null, remaining_s: null, ttl: null, ttl_basis: null,
      last_call_at: anchor, last_hit_ratio: ratio, context_tokens: ctx,
      note: 'Codex: retention is unpublished; "likely warm" is a guess for a few minutes after a turn that read cache.' };
  }
  if (runtime === 'gemini') return { state: 'unknown', runtime, warm_until: null, remaining_s: null, ttl: null, ttl_basis: null, last_call_at: anchor, last_hit_ratio: ratio, context_tokens: ctx,
    note: 'Gemini (Antigravity): cache retention is unpublished; no warmth is estimated.' };
  // The newest row that wrote with a known TTL decides; a mixed turn counts as 1h only if no 5m writes appeared (overage drops to 5m).
  const split = rows.find(r => (r.cache_write_5m ?? 0) + (r.cache_write_1h ?? 0) > 0);
  const ttl: '5m' | '1h' = split ? ((split.cache_write_5m ?? 0) > 0 ? '5m' : '1h') : accountKind === 'api_key_env' ? '5m' : '1h';
  const until = Date.parse(anchor) + CLAUDE_TTL_S[ttl] * 1000;
  const remaining = Math.max(0, Math.round((until - nowMs) / 1000));
  return { state: remaining > 0 ? 'warm' : 'cold', runtime, warm_until: new Date(until).toISOString(), remaining_s: remaining, ttl, ttl_basis: split ? 'observed' : 'assumed',
    last_call_at: anchor, last_hit_ratio: ratio, context_tokens: ctx,
    note: split ? `TTL ${ttl} as the last cache writes used.` : `TTL ${ttl} assumed from the account kind; no cache-write split reported yet.` };
}

/** "warm 34m" / "cold" / "likely warm" / "" for the UI chip. */
export function warmthLabel(w: Warmth | null): string {
  if (!w) return '';
  if (w.state === 'warm') return `warm ${Math.max(1, Math.ceil((w.remaining_s ?? 0) / 60))}m`;
  if (w.state === 'likely_warm') return 'likely warm';
  return w.state === 'cold' ? 'cold' : '';
}
