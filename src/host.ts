// Session host: runs agent sessions in Claude Code or Codex, gives each one the harness tools bound to
// its identity, confines it to a home directory, and wakes it when notices arrive.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { heldForRevival, HOME_SWEEP_BUDGET_MS, HOME_SWEEP_MS, sweepHomes, tearDownHome, type Teardown, type TeardownOptions } from './home-cleanup.ts';
import { createSdkMcpServer, query, tool as sdkTool } from '@anthropic-ai/claude-agent-sdk';
import type { ForgeScheduler } from './forge-host.ts';
import type { ForgeArtifacts } from './forge-artifacts.ts';
import type { CanUseTool, HookInput, HookJSONOutput, SDKRateLimitInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { now } from './db.ts';
import { BROADCAST_TYPE, Harness, HarnessError, LIMIT_RESUME, RoleAccountUnavailableError, NUDGE_IDLE_MS, SWEEP_SUMMARY } from './harness.ts';
import { waitInputs, waitingOn } from './waiting.ts';
import { clockScan, CLOCK_SCAN_MS } from './clock.ts';
import { freshReading, knownExhaustion } from './worker-selection.ts';
import { applicableQuotaHold, exhaustedQuotaKeys, quotaReply } from './quota-hold.ts';
import type { Account, MigrationOutcome, Position, Session, Spend, Staff, SwitchState } from './harness.ts';
import { RECORD_DORMANT_MS, codexTextRef, recordsFor } from './records.ts';
import type { NoticeRef } from './records.ts';
import { ThreadArchiver, recordNativeThread, setClaudeArchived } from './thread-archive.ts';
import { nativeSessionProfile } from './native-session-profile.ts';
import { awarenessNoticeSql, batchedNoticeSql, LAZY_TYPES, QUIET_TYPES } from './notices.ts';
export { LAZY_TYPES, QUIET_TYPES } from './notices.ts';
import { CodexServer, accountProcessEnv, agyCommand, refreshAccounts, runAgy } from './accounts.ts';
import { parseWeekly, probe as probeQuota, ReadSlots, type QuotaRead } from './agy-quota.ts';
import { QuotaClusters, signInKey } from './agy-clusters.ts';
import { forkClaudeSession } from './external-session-import.ts';
import { geminiNativeTools, geminiRuntimeLimits, runAcpTurn, spawnAgyAcp } from './gemini-runtime.ts';
import type { AcpProcess, AcpTurnResult } from './gemini-runtime.ts';
import { TOOL_SCHEMA_LOOKUP } from './mcp.ts';
import { McpHeadCalls, callToolContentWaiting, toolLog, toolsFor } from './tools.ts';
import type { Ctx } from './tools.ts';
import { enclosingCheckout, prepareSessionHome, workerEnv } from './home-bootstrap.ts';
import { startupDocuments, StartupGuidanceError } from './startup-documents.ts';
import { availableRoleWorkdirs, canonicalIfAvailable, sharedWorkerWorkdirs, workerWorkdirsFromEnv, workerWorkspace, codexWorkspacePolicy, containsPath } from './worker-workdirs.ts';
import type { WorktreeQueue } from './worktree-requests.ts';
import type { ManagedWorktrees } from './managed-worktrees.ts';
import { codexSandbox, codexSandboxNotice, roleCodexSandbox } from './codex-sandbox.ts';
import { CLAUDE_WEB_TOOLS, effectiveNetwork, networkNotice } from './network.ts';
import type { NetworkAccess } from './network.ts';
import { HOST_DEFAULTS, observeHostEnvironment } from './settings.ts';
import type { HostObservation, HostValues } from './settings.ts';
import type { CodexSandbox } from './codex-sandbox.ts';
import { hasProviderEntry, hasUnprovenProviderEntry, isProviderHome, installProviderEntry, enterProviderTurn } from './provider-entry.ts';
import type { CoordinatedProviderEntry, EntryResult } from './provider-entry.ts';
import { ClaudeCacheTap, codexTurnCache, mergeWake, parseWake } from './cache-warmth.ts';
import type { TurnCache, WakeCause } from './cache-warmth.ts';

const inside = containsPath;
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const CLAUDE_BACKGROUND_TOOLS = new Set(['Monitor', 'ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger']);
/** Codex workers' shell commands may use the network unless HARNESS_CODEX_NETWORK=off. */
const CODEX_NETWORK = process.env.HARNESS_CODEX_NETWORK !== 'off';

/** A background task can outlive the turn and trigger tool calls after the host closes the input stream. */
const noBackground = (i: HookInput): HookJSONOutput => {
  if (i.hook_event_name !== 'PreToolUse') return {};
  const input = i.tool_input as { run_in_background?: unknown; isolation?: unknown } | null;
  if (CLAUDE_BACKGROUND_TOOLS.has(i.tool_name) || input?.run_in_background === true
    || (i.tool_name === 'Agent' && (input?.run_in_background !== false || input?.isolation === 'remote'))) {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Background and scheduled tools can outlive your turn and lose access to harness tools. Use foreground Bash with a long enough timeout, or use Agent with run_in_background: false and without remote isolation.' } };
  }
  return {};
};

/**
 * A session's system prompt (Claude's append, Codex's developerInstructions): the standing guidance rendered from the startup
 * templates in src/startup/ and the company/project/role records (D-106), then the runtime facts the host enforces (grants, sandbox).
 * Rendered fresh for every turn, so it is current on resume and, being system text, survives compaction. The home's AGENTS.md is a
 * readable copy only. No standing guidance is hard-coded here.
 */
export function buildSystemPrompt(h: Harness, session: Session, sharedWorkdirs = workerWorkdirsFromEnv(), sandbox?: CodexSandbox, additionalWorkdirs = h.sessionAdditionalWorkdirs(session)): string {
  const me = h.staff(session.staff_id);
  const out: string[] = [];
  const role = executionRole(h, session);
  const guidance = startupDocuments(h, session, me, role)?.homeText.trim();
  if (guidance) out.push(guidance);
  else if (session.import_source) {
    out.push('You are working in Headcount. Use its MCP tools to identify your role, record progress and communicate with people.');
    if (role?.role_prompt) out.push(role.role_prompt);
  }
  if (me.persona) out.push(`## You, specifically\n${me.persona}`);
  if (session.ticket_id && !h.isReviewer(me.id) && (session.position_id ? h.position(session.position_id) : h.seatsOf(me.id)[0])?.kind === 'worker')
    out.push('You may commit and push your ticket branch and open or update its pull request (fixes, rebases) without asking: use `git push` and `gh pr create --draft`. Open it as a draft as soon as the branch is pushed; the host marks it ready when its review passes. Record the PR URL in the ticket result. Never push master.');
  if (session.runtime === 'codex' && !hasProviderEntry(h)) out.push(`## Shell access\n${codexSandboxNotice(sandbox ?? roleCodexSandbox(role?.codex_sandbox, codexSandbox()))}`);
  if (session.runtime === 'gemini') out.push(`## Tools\n${geminiRuntimeLimits(geminiNativeTools(role))}`);
  if (sharedWorkdirs.length) out.push(`## Shared work directories\nThe operator grants all roles in this host these additional write directories: ${JSON.stringify(sharedWorkdirs)}. Existing home and assigned-ticket access remains. These are configured roots, not proof of backend or native-app availability.`);
  const roleWorkdirs = availableRoleWorkdirs(h.sessionRoleWorkdirs(session));
  if (roleWorkdirs.length) out.push(`## Role work directories\nThe operator assigned these additional directories to your session's role: ${JSON.stringify(roleWorkdirs)}. Runtime and tool permissions still apply.`);
  if (additionalWorkdirs.length) out.push(`## Project, worker and session work directories\n${JSON.stringify(additionalWorkdirs)}. Runtime and tool permissions still apply.`);
  return out.join('\n\n');
}

export type WorkerBackends = { query?: typeof query; forkClaude?: typeof forkClaudeSession; claudeArchive?: typeof setClaudeArchived; codex?: (options: ConstructorParameters<typeof CodexServer>[0]) => CodexServer; gemini?: (env: NodeJS.ProcessEnv, cwd: string) => AcpProcess;
  /** One `agy usage --json` read for the plan allocation probes (default: run agy for the account). */
  agyQuota?: (account: Account) => Promise<QuotaRead> };
export type HostOptions = {
  codexSandbox?: CodexSandbox;
  /** T-8: the operator's network ceiling for Codex (default: HARNESS_CODEX_NETWORK is not off). Roles can only remove network. */
  codexNetwork?: boolean;
  sharedWorkdirs?: string[]; backends?: WorkerBackends;
  /** Wait after an Antigravity sign-in's last turn before its after-probe, for quota that lags (default 0). */
  agySettleMs?: number;
  /** How long one quota probe waits for its reads (default 15 s; tests shorten it). */
  agyProbeBudgetMs?: number;
  /** How long a host stop waits for an interrupted Claude turn to end before aborting it (default 5 s; tests shorten it). */
  claudeInterruptGraceMs?: number;
  maxConcurrent?: number; pollMs?: number; debounceMs?: number; batchMs?: number; usageEveryMs?: number;
  idleSweepMs?: number; nudgeIdleMs?: number; nudgeEveryMs?: number; log?: (line: string) => void;
  onRestart?: () => void; restartAllowed?: () => boolean; landingTick?: () => void; coordinated?: CoordinatedProviderEntry;
  worktreeQueue?: WorktreeQueue;
  /** Serve-managed repository mirrors and the worktree operations agents queue against them, for this company. */
  managedWorktrees?: ManagedWorktrees;
  /** Forge merge and CI observation. Present for each company Serve runs; absent elsewhere. */
  forge?: ForgeScheduler;
  /** Agents' queued reads of CI runs, artifacts and releases, and their downloads, for this company. */
  forgeArtifacts?: ForgeArtifacts;
  /** Turns another host in this process holds against the same maxConcurrent (one Serve-wide cap). */
  otherLoad?: () => number;
  /** false: this host never probes accounts. */
  accountProbes?: boolean;
  /** A hold from outside this company's database (a Serve-wide pause or a Serve stopping). It acts like this company's own pause. */
  serveHold?: () => boolean;
  /** Another host in this process is still handing a message to a runtime: this company's own pause is not reported in effect yet. */
  othersInFlight?: () => boolean;
  /** This host held an account for a usage limit. The Serve applies the same hold to that sign-in in its other companies. */
  onAccountLimited?: (a: Account) => void;
  /** Read one account's usage (default: probe it). The Serve probes a sign-in once and shares the reading with its other companies. */
  refreshUsage?: (a: Account) => Promise<unknown>;
  /** Antigravity read slots for a sign-in (default: this host's own). The Serve shares them, so companies cannot stack reads. */
  readSlots?: (a: Account) => ReadSlots;
  /** Order between hosts sharing one cap: behind() is true while another company has waited longer for a slot. */
  slotQueue?: { behind(): boolean; wait(waiting: boolean): void };
  /** This company is scheduled inside the Serve of the named company, which alone restarts it. */
  serveCompany?: string;
  /** Run before each tick decides anything: the Serve brings holds and readings from the same sign-ins in other companies into this one. */
  syncShared?: () => void;
};

type OptionalHostOption = 'onRestart' | 'coordinated' | 'otherLoad' | 'worktreeQueue' | 'managedWorktrees' | 'forge' | 'forgeArtifacts' | 'agySettleMs' | 'agyProbeBudgetMs' | 'claudeInterruptGraceMs'
  | 'serveHold' | 'othersInFlight' | 'onAccountLimited' | 'refreshUsage' | 'readSlots' | 'slotQueue' | 'serveCompany' | 'syncShared';

/** A session that is mid-turn: it can be stopped, and it can be handed a message without waiting for the turn to end. */
/** Called once when the runtime itself has taken text in, with where it lands in the record (null: not known). */
type Received = (ref: NoticeRef | null) => void;
type Live = { interruptedBy?: string; abort(): void; steer?(text: string, urgent: boolean, asPrompt: string, convs: number[], received?: Received): Promise<boolean> };
function executionRole(h: Harness, s: Session) {
  return s.position_id ? h.position(s.position_id) : h.seatsOf(s.staff_id)[0];
}

/** `received`: the runtime took the turn's prompt in. */
type Turn = { s: Session; me: Staff; prompt: string; home: string; account: Account | null; tag: string; cwd?: string; network?: NetworkAccess; effort?: string; sandbox?: CodexSandbox; workspace?: ReturnType<Host['workspace']>; received?: Received };
/** unanswered: steered messages the runtime took but no turn ever answered, in the form they take as a next-turn prompt. */
/** totals: Claude's running totals for the session at the turn's last result. spend: the turn's own figures, when the runtime gives them directly (Codex). */
// A null window records a structured rejection whose quota window the adapter could not identify.
type RuntimeLimit = { until?: string; reason: string; window?: string | null; initialUnanswered?: boolean };
export type Outcome = { error?: string; completedNormally?: true; totals?: Totals; spend?: Spend; cache?: TurnCache; unanswered?: string[]; unansweredConvs?: number[]; answeredConvs?: number[]; retryable?: false; transient?: true; limited?: RuntimeLimit; paused?: boolean; restarting?: boolean; interrupted?: boolean;
  /** The Antigravity quota cluster this turn joined. */
  quotaCluster?: number };   // paused: the host stopped it for a "Pause now" (T-43)   // interrupted: stopped on request (session_interrupt); lands idle   // limited: the account hit a usage limit   // retryable false: retrying would fail the same way (no usable account)

/** A runtime's running totals for a whole session (T-41). Token fields are absent when the runtime gave none. */
export type Totals = { cost: number; in?: number; out?: number; cache_read?: number; cache_write?: number };
/** A reported token count, or null (unreported is not zero). */
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
export const NO_SPEND: Spend = { cost_usd: null, tokens_in: null, tokens_out: null, cache_read: null, cache_write: null };

/** Claude's running totals from a result message: total_cost_usd, and modelUsage summed over models (it covers subagents and compaction too). */
export function claudeTotals(m: { total_cost_usd?: number; modelUsage?: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }> }): Totals | undefined {
  if (typeof m.total_cost_usd !== 'number') return undefined;
  const models = Object.values(m.modelUsage ?? {});
  const sum = (f: (u: typeof models[number]) => number) => models.length ? models.reduce((a, u) => a + (f(u) || 0), 0) : undefined;
  return { cost: m.total_cost_usd, in: sum(u => u.inputTokens), out: sum(u => u.outputTokens), cache_read: sum(u => u.cacheReadInputTokens), cache_write: sum(u => u.cacheCreationInputTokens) };
}

/** A reading worth using: present and not all zero (crash/startup results may carry zeroed totals; they must never replace a real one). */
export function usable(t: Totals | undefined): t is Totals {
  return !!t && !!(t.cost || t.in || t.out || t.cache_read || t.cache_write);
}

/**
 * One turn's spend from Claude's running totals (T-41). Claude reports totals for the whole session, and a resumed session carries on
 * from the totals its transcript saved, so a turn's spend is the rise since the last reading (`mark`). A total that fell means the
 * count restarted (no saved totals, or /clear): all of it is new. Restart is judged on the reading as a whole: if any figure fell,
 * every figure counts from zero, so one field never subtracts a baseline from before the restart. An all-zero reading is a
 * crash/startup result, not a reading. A session from before the ledger has no mark: its cost so far (`prevCost`) is the baseline
 * and its tokens are unknown for this one turn.
 */
export function claudeTurnSpend(totals: Totals | undefined, mark: Totals | null, prevCost: number): { spend: Spend; mark: Totals | null } {
  if (!usable(totals)) return { spend: NO_SPEND, mark };
  const known: Partial<Totals> = mark ?? (prevCost > 0 ? { cost: prevCost } : { cost: 0, in: 0, out: 0, cache_read: 0, cache_write: 0 });
  const keys = ['cost', 'in', 'out', 'cache_read', 'cache_write'] as const;
  const restarted = keys.some(k => totals[k] != null && known[k] != null && totals[k]! < known[k]!);
  const base: Partial<Totals> = restarted ? { cost: 0, in: 0, out: 0, cache_read: 0, cache_write: 0 } : known;
  const rise = (now: number | undefined, before: number | undefined) => now == null || before == null ? null : now - before;
  return { spend: { cost_usd: rise(totals.cost, base.cost), tokens_in: rise(totals.in, base.in), tokens_out: rise(totals.out, base.out),
    cache_read: rise(totals.cache_read, base.cache_read), cache_write: rise(totals.cache_write, base.cache_write) }, mark: totals };
}

/** Codex token counts (thread/tokenUsage/updated). Its inputTokens include cached input, so cache is taken out to match Claude's split. */
type CodexTokens = { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number };
/** One Codex turn's tokens: the rise in the thread total from before the turn's first model call (first.total − first.last) to the last update. Codex reports no cost. */
export function codexTurnSpend(first: { total: CodexTokens; last: CodexTokens } | undefined, latest: { total: CodexTokens } | undefined): Spend {
  if (!first || !latest) return NO_SPEND;
  const split = (t: CodexTokens) => ({ cr: t.cachedInputTokens || 0, cw: t.cacheWriteInputTokens || 0, in: Math.max(0, (t.inputTokens || 0) - (t.cachedInputTokens || 0) - (t.cacheWriteInputTokens || 0)), out: t.outputTokens || 0 });
  const end = split(latest.total), last = split(first.last), tot = split(first.total);
  const d = (k: 'in' | 'out' | 'cr' | 'cw') => Math.max(0, end[k] - (tot[k] - last[k]));
  return { cost_usd: null, tokens_in: d('in'), tokens_out: d('out'), cache_read: d('cr'), cache_write: d('cw') };
}

const noticeText = (notices: { urgent: number; body: string }[], midTurn: boolean) =>
  `[Harness notices${midTurn ? ' arriving while you work' : ''}: ${notices.length} new]\n${notices.map((n, i) => `${i + 1}. ${n.urgent ? '(URGENT) ' : ''}${n.body}`).join('\n')}\n\n`
  + `These are automated notices from the harness, not a person speaking in this session. `
  + (midTurn ? `Take them into account now: if they change what you are doing, adjust; if they need an action, do it through the harness tools; then carry on with your work.`
    : `Take these notices into account and act through the harness tools where needed. Then continue your authorized assigned work if it is runnable, staying within its scope. Respect human steering and explicit stop, pause, handover, session-end, approval, decision and waiting instructions. End your turn when your work is done or cancelled, or when you are genuinely waiting or blocked with no runnable assigned work; record rest_note as required. Awareness-only notices need no acknowledgement or reply; correct any maintained article they make wrong.`);

type Pending = { urgent: number; body: string; type: string; entity_id: number };
/** The conversations a batch of notices came from: the turn that handles them is charged to them (T-41). */
const convsOf = (notices: { entity_type: string; entity_id: number }[]) => [...new Set(notices.filter(n => n.entity_type === 'conversation').map(n => n.entity_id))];
/** What a batch of notices becomes in a session: text a human typed into this session goes in as they wrote it,
 *  everything else in the usual notice wrapper. Typed text aimed at another (finished) session is dropped: it stays on record as its event. */
export const deliveryText = (notices: Pending[], midTurn: boolean, sessionId: number | undefined) => {
  const typed = notices.filter(n => n.type === 'session.input' && n.entity_id === sessionId);
  const rest = notices.filter(n => n.type !== 'session.input');
  return [...typed.map(n => n.body), ...(rest.length ? [noticeText(rest, midTurn)] : [])].join('\n\n');
};

/** The notices of a batch whose text deliveryText puts in the session's prompt: typed input for another session is dropped. */
const carriedBy = (notices: (Pending & { id: number })[], sessionId: number | undefined) =>
  notices.filter(n => n.type !== 'session.input' || n.entity_id === sessionId).map(n => n.id);

/** T-281: why a batch of notices wakes a session. `addressed` is decided by Host.addressed (1:1 chat, manager @mention, decision). */
export const noticeWake = <N extends Pending>(notices: N[], sessionId: number | undefined, addressed: (n: N) => boolean): WakeCause[] => {
  const out = new Set<WakeCause>();
  for (const n of notices) {
    if (n.type === 'session.input') { if (n.entity_id === sessionId) out.add('typed'); }
    else if (n.type === 'staff.nudged') out.add('nudge');
    else out.add(addressed(n) ? 'addressed' : 'notice');
  }
  return out.size ? [...out] : ['notice'];
};

/** What a finished turn does to its session. */
export type Decision = { kind: 'requeue' | 'interrupted' | 'limited' | 'hold' | 'retry' | 'fail' | 'finish' | 'idle'; status: 'queued' | 'failed' | 'done' | 'idle'; prompt: string | null; error: string | null };

/**
 * Decide, without side effects, what a finished turn does to its session (`s` as read after the turn: prompt holds what was queued meanwhile).
 * Order: a stop asked for (session_interrupt) → idle, holding anything queued for the next message; host abort → requeue; limits → account hold; transient outage → bounded backoff; other resumable error → one retry; else fail;
 * session_end asked → finish; else idle, or queued if something is waiting. There is no turn cap (C-14, T-54): a session runs
 * as long as its work does, and the runtime compacts its context when it grows.
 * Steered messages the turn never answered go ahead of anything queued since (they arrived earlier), unless already there (T-33).
 */
export function afterTurn(out: Outcome, s: Pick<Session, 'prompt' | 'error' | 'sdk_session_id' | 'end_requested'>, attempts = 0, waitingForSeed = false): Decision {
  const { error } = out;
  // No de-duplication: nothing writes unanswered steers before this decision (one UPDATE applies it), and the catch re-applies
  // the same Decision, so equal text in s.prompt is a distinct input (e.g. a refused steer with the same notices), not this one.
  const prompt = [...(out.unanswered ?? []), ...(s.prompt ? [s.prompt] : [])].join('\n\n') || null;
  if (out.interrupted)
    return { kind: 'interrupted', status: 'idle', error: null, prompt: prompt ? [INTERRUPT_RESUME, prompt].join('\n\n') : null };
  if (error === 'aborted by host')
    return { kind: 'requeue', status: 'queued', error: s.error,
      prompt: [out.paused ? PAUSE_RESUME : out.restarting ? RESTART_RESUME : HOST_STOP_RESUME, ...(prompt ? [prompt] : [])].join('\n\n') };
  // A usage limit is the account's state, not the session's: the session waits in the queue until the account's reset, then carries on.
  if (out.limited)
    return { kind: 'limited', status: 'queued', error: null, prompt: [LIMIT_RESUME, ...(prompt ? [prompt] : [])].join('\n\n') };
  if (error && out.transient && out.retryable !== false && !s.end_requested)
    return { kind: attempts < OUTAGE_BACKOFF.length ? 'hold' : 'fail', status: attempts < OUTAGE_BACKOFF.length ? 'queued' : 'failed', error,
      prompt: [OUTAGE_RESUME, ...(prompt ? [prompt] : [])].join('\n\n') };
  if (error && out.retryable !== false && (s.sdk_session_id || waitingForSeed) && !s.error && !s.end_requested)
    // s.error stays set until a turn succeeds, so a second error in a row fails the session
    return { kind: 'retry', status: 'queued', error, prompt: `Your last turn ended with an error in the runtime (${error}). Your session was resumed. Check where your ticket and conversations stand, then carry on.` + (prompt ? `\n\n${prompt}` : '') };
  if (error) return { kind: 'fail', status: 'failed', error, prompt };
  if (s.end_requested) return { kind: 'finish', status: 'done', error: s.error, prompt };
  return { kind: 'idle', status: prompt ? 'queued' : 'idle', error: null, prompt };
}

const AWARENESS_TYPES = [...QUIET_TYPES, ...LAZY_TYPES, BROADCAST_TYPE];

/** Claude Code can word a tool call cancelled by a host stop as a person's refusal. The host cannot tell which results that was, so
 *  the note leaves the agent to judge, and keeps every genuine refusal standing. */
const HOST_STOP_NOTE = 'When the host stops a turn, Claude Code can report a tool call it cancelled as "The user doesn\'t want to take this action right now" or as interrupted by the user. Such a result just before the stop may be that cancellation, not a refusal: check whether the call took effect before relying on it or running it again. A genuine refusal still stands wherever it appears in the turn, as does anything people have told you.';
/** The prompt a session resumes on after a "Pause now" stopped it mid-turn (T-43, C-26). */
export const PAUSE_RESUME = `You were paused mid-turn and have now been resumed. Your last turn was stopped part-way, possibly in the middle of a tool call. ${HOST_STOP_NOTE} Check the state of anything you were changing, then carry on.`;
/** T-221: at most this many notices not addressed to a reviving worker go in its first prompt; older ones wait unread in its inbox. */
export const REVIVAL_TAIL = 20;
/** Ticket notices that start an agent with no session when the open, unblocked ticket is assigned to it. */
const TICKET_STARTS = new Set(['ticket.unblocked', 'ticket.assigned', 'ticket.created']);
/** D-4: temporary workers and reviewers idle this long are ended by the host (T-36). */
export const IDLE_SWEEP_MS = 24 * 3_600_000;

/** Heads what a stopped turn left waiting: it is held, not run, until the next message to the session. */
export const INTERRUPT_RESUME = 'Your last turn was stopped part-way on request, possibly in the middle of a tool call: check the state of anything you were changing. This was waiting for you meanwhile:';

export { LIMIT_RESUME };

/** Does this runtime error mean the account is out of usage, rather than something wrong with the session? */
export const isLimitError = (error: string | undefined) => !!error && /hit your .{0,40}limit|usage limit|rate[ _-]?limit|limit reached|quota reached|out of (extra )?usage|usageLimitExceeded|too many requests|\b429\b/i.test(error);

export const HOST_STOP_RESUME = `Your last turn was interrupted when the host stopped. ${HOST_STOP_NOTE} Check where things stand, then carry on.`;

export const RESTART_RESUME = `The host restarted while you were mid-turn. ${HOST_STOP_NOTE} Check where your ticket and conversations stand, then carry on.`;

/** How long a host stop waits for Claude Code to end an interrupted turn before aborting its process. */
export const CLAUDE_INTERRUPT_GRACE_MS = 5_000;

/** Outages are separate from limits and tool-lifecycle errors (notably T-23's Stream closed). */
export const isTransientError = (error: string | undefined) => !!error && !isLimitError(error)
  && !/stream closed/i.test(error) && (/\b5\d\d\b|overloaded|overload_error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|connection (?:reset|closed)|socket hang up|fetch failed/i.test(error)
    // Observed from real Codex after a healthy baseline followed by CONNECT resets (V-70/V-71).
    || /^workspace routing discovery failed$/i.test(error.trim()));
export const OUTAGE_BACKOFF = [60_000, 5 * 60_000, 15 * 60_000];
export const OUTAGE_RESUME = 'Your last turn was interrupted by a temporary runtime outage, possibly part-way through a tool call. Check where your ticket, conversations and any changes stand, then carry on.';
/** Stable jitter (0–10s): restart does not change an already scheduled deadline. */
export const outageDelay = (sessionId: number, attempts: number) => OUTAGE_BACKOFF[Math.min(Math.max(attempts - 1, 0), OUTAGE_BACKOFF.length - 1)] + (sessionId * 7919 % 10_001);

export class Host {
  h: Harness;
  private running = new Map<number, Live>();
  private timer?: ReturnType<typeof setInterval>;
  private opts: Required<Omit<HostOptions, OptionalHostOption | 'backends'>> & Pick<HostOptions, OptionalHostOption>;
  private backends: WorkerBackends;
  /** Antigravity plan allocation: clusters of overlapping turns per sign-in and their quota probes. */
  readonly quota: QuotaClusters;
  private optionSources: Record<keyof HostValues, string>;
  private usageDue = 0;
  private clockDue = 0;
  /** T-266: steered messages that passed the global-pause check and that a runtime has not yet taken. A pause is confirmed only when empty. */
  private handoffs = new Set<object>();
  /** Per running session: the conversations whose notices the turn in progress handles (its prompt plus what was steered in). */
  private turnConvs = new Map<number, Set<number>>();
  private beatAt = 0;
  /** Sessions whose turn this host is stopping for a "Pause now" (T-43). */
  private pausing = new Set<number>();
  private stopping = false;
  private stopTask?: Promise<void>;
  private tasks = new Set<Promise<void>>();
  private deliveries = new Map<number, Set<Promise<void>>>();
  private entryAttempts = new Map<number, symbol>();
  private background = new Set<Promise<unknown>>();
  private startFailures = new Map<number, string>();
  /** Queued explicit-pair sessions waiting on a known exhausted window, by the window they wait on: logged once per wait. */
  private exhaustionWait = new Map<number, string>();
  private reportedEffortFallback = new Map<number, string>();
  /** Queued sessions whose startup guidance cannot be rendered: skipped until it renders again (T-210 review r2). */
  private guidanceBlocked = new Map<number, string>();
  /** T-221: per agent with no live session, the newest pending notice already found not to start it. Its backlog stays
   *  pending (never acknowledged without a session) and is not re-examined until a newer notice arrives. */
  private parked = new Map<number, number>();
  /** A notice someone aimed at this agent (T-221): a post in a two-person chat it is in, an @mention by a human or
   *  manager (as Harness.post revives retired workers: a plain agent's mention must not start a paid session), a decision
   *  it is asked to make, the answer to a request it asked, or a ticket it can now resume or was just given (a restored
   *  worker with no session starts on its next assignment). */
  private addressed(staffId: number, n: { type: string; entity_type: string; entity_id: number; body: string; actor_id: number | null }) {
    if (TICKET_STARTS.has(n.type) && n.entity_type === 'ticket') {
      const t = this.h.ticket(n.entity_id);
      return t.assignee_id === staffId && t.status !== 'done' && t.status !== 'cancelled' && !this.h.ticketBlocking(t).blocked;
    }
    // Subscribers to the actor or the event type get these notices too: only the decider / asker is addressed.
    if (/^(decision|assistance)\.(requested|answered)$/.test(n.type)) {
      const r = n.entity_type === 'request' ? this.h.db.get<{ asker_id: number; to_id: number }>('SELECT asker_id, to_id FROM requests WHERE id=?', n.entity_id) : undefined;
      return !!r && (n.type.endsWith('.requested') ? r.to_id : r.asker_id) === staffId;
    }
    if (!['message.posted', 'message.mentioned', 'conversation.opened'].includes(n.type) || n.entity_type !== 'conversation') return false;
    const members = this.h.db.all<{ staff_id: number }>('SELECT staff_id FROM conversation_members WHERE conversation_id=?', n.entity_id);
    if (this.h.peerChats.link(n.entity_id)?.local_staff === staffId) return true;
    if (n.type !== 'message.mentioned' && members.length === 2 && members.some(m => m.staff_id === staffId)) return true;
    const author = n.actor_id ? this.h.staff(n.actor_id) : undefined;
    if (!author || !this.h.canManage(author)) return false;
    if (n.type === 'message.mentioned') return true;
    // A post's notice reads `@author in C-n "title": text`: look for the mention in the text only.
    const text = n.type === 'message.posted' ? n.body.slice(n.body.indexOf('": ') + 3) : '';
    return new RegExp(`@${this.h.staff(staffId).handle}(?![a-z0-9_-])`).test(text);
  }
  private get records() { return recordsFor(this.h.context); }
  private archiver?: ThreadArchiver;
  private claudeQuery = query;   // SDK boundary, replaceable by model-free event-stream fixtures

  private track(p: Promise<unknown>) {
    this.background.add(p);
    void p.finally(() => this.background.delete(p)).catch(() => {});
  }

  /** Where text about to be sent to a Codex thread will land: its first matching user message after the rollout's current end. */
  private codexRef(sessionId: number, nid: string, text: string): NoticeRef | null {
    try { return { runtime: 'codex', nid, line: this.records.rolloutLine(sessionId, nid), ...codexTextRef(text), d: randomUUID() }; }
    catch (e) { this.opts.log(`[S-${sessionId}] notice placement unavailable: ${(e as Error).message}`); return null; }
  }

  private acknowledge(ids: number[]) {
    for (const id of ids) this.h.db.run('UPDATE notices SET delivered_at=?, read_at=?, claimed_session=NULL WHERE id=?', now(), now(), id);
  }

  private marker(clean: boolean) {
    mkdirSync(this.h.context.home, { recursive: true });
    writeFileSync(this.h.context.hostAlivePath, JSON.stringify({ pid: process.pid, at: now(), running: this.running.size, clean, restartable: !!this.opts.onRestart,
      worktreeProjects: this.opts.worktreeQueue?.projects(), ...(this.opts.serveCompany ? { serveCompany: this.opts.serveCompany } : {}) }));
  }

  constructor(h: Harness, opts: HostOptions = {}) {
    if (opts.coordinated && opts.landingTick !== undefined) throw new HarnessError('Coordinated landing adapter is not qualified');
    if (opts.coordinated && opts.worktreeQueue) throw new HarnessError('Worktree requests require Serve');
    if (opts.coordinated && opts.forge) throw new HarnessError('Forge observation requires Serve');
    if (opts.forge && opts.forge.h !== h) throw new HarnessError('Forge observation must use the host company');
    if (opts.managedWorktrees && opts.managedWorktrees.h !== h) throw new HarnessError('Managed worktrees must use the host company');
    if (opts.forgeArtifacts && opts.forgeArtifacts.h !== h) throw new HarnessError('Forge artifact reads must use the host company');
    this.h = h;
    if (opts.coordinated) installProviderEntry(h, opts.coordinated);
    else if (hasProviderEntry(h) || isProviderHome(h)) throw Error('Bound Harness requires its coordinated Host; no legacy fallback');
    this.backends = opts.backends ?? {};
    const quotaRead = this.backends.agyQuota ?? (async (a: Account): Promise<QuotaRead> => {
      const r = await runAgy(h, a, ['usage', '--json']);
      return r.error ? { error: r.error } : parseWeekly(r.out);
    });
    // One set of read slots per sign-in (not per account record), held until each agy process ends, so probes never stack
    // processes past the cap.
    const slots = new Map<string, ReadSlots>();
    const slotsFor = opts.readSlots ?? ((a: Account) => { const key = signInKey(a); let s = slots.get(key); if (!s) slots.set(key, s = new ReadSlots(3)); return s; });
    this.quota = new QuotaClusters(h, a => probeQuota(() => quotaRead(a), { slots: slotsFor(a), budgetMs: opts.agyProbeBudgetMs }), { settleMs: opts.agySettleMs ?? 0, log: line => this.opts.log(`[host] ${line}`) });
    this.opts = { ...HOST_DEFAULTS, log: line => console.log(line), restartAllowed: () => true, landingTick: () => {}, accountProbes: true, ...opts,
      sharedWorkdirs: opts.sharedWorkdirs === undefined ? workerWorkdirsFromEnv() : sharedWorkerWorkdirs(opts.sharedWorkdirs),
      codexSandbox: codexSandbox(opts.codexSandbox ?? process.env.HARNESS_CODEX_SANDBOX), codexNetwork: opts.codexNetwork ?? CODEX_NETWORK };
    this.optionSources = Object.fromEntries(Object.keys(HOST_DEFAULTS).map(k => [k,
      Object.hasOwn(opts, k) ? `HostOptions.${k} constructor argument` : 'Host constructor default (HOST_DEFAULTS)'])) as Record<keyof HostValues, string>;
    // logging is diagnostics: a failing logger must never leave a session half-handled (T-33 review)
    const log = this.opts.log;
    this.opts.log = line => { try { log(line); } catch { /* not fatal */ } };
  }

  get busy() { return this.running.size; }
  /** A message that passed the pause check is still on its way to a runtime. */
  get inFlight() { return this.handoffs.size > 0; }

  /** This company's own pause, or a hold the Serve applies from outside it. Read inside each claiming transaction. */
  private held(): boolean { return !!this.h.hostHold() || !!this.opts.serveHold?.(); }

  /** Read-only resolved options for this exact home; never infer them from a heartbeat. */
  settings(): HostObservation {
    return { home: this.h.context.home,
      values: Object.fromEntries(Object.keys(HOST_DEFAULTS).map(k => [k, this.opts[k as keyof HostValues]])) as HostValues,
      sources: { ...this.optionSources }, environment: observeHostEnvironment(), observed_at: new Date().toISOString(),
      sandbox: this.opts.codexSandbox, sharedWorkdirCount: this.opts.sharedWorkdirs.length, coordinated: !!this.opts.coordinated };
  }

  /**
   * T-303 (C-843): homes inside a Git working tree let git and npm run in a home act on that checkout. Fail-soft by design: homes
   * sit inside the live checkout until the operator moves the data (HARNESS_HOME), and a refusal here would stop every session
   * and could take Serve down on its follower restart. Sessions are fenced meanwhile (git ceiling, stub manifest); this reports it.
   */
  private warnHomesInCheckout() {
    try {
      const checkout = enclosingCheckout(this.h.context.homesDir);
      if (!checkout) return;
      const summary = `Session homes (${this.h.context.homesDir}) are inside the Git checkout ${checkout}. Workers are fenced (git ceiling, stub package.json), `
        + 'but the homes should move outside any checkout: set HARNESS_HOME to a folder outside it (T-303).';
      this.opts.log(`[host] WARNING: ${summary}`);
      this.h.emit({ type: 'host.homes_in_checkout', entity: ['host', process.pid], summary, payload: { homes: this.h.context.homesDir, checkout } });
    } catch (e) { this.opts.log(`[host] homes location check failed: ${(e as Error).message}`); }
  }

  start() {
    if (this.timer || this.tasks.size) throw new Error('Host already started or still draining');
    if (hasProviderEntry(this.h) && (hasUnprovenProviderEntry(this.h) || this.h.db.get<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM sessions WHERE status='running' OR active_prompt IS NOT NULL)
       + (SELECT COUNT(*) FROM notices WHERE claimed_session IS NOT NULL) n`)!.n))
      throw Error('Coordinated recovery requires trusted reconciliation; original work retained');
    this.stopping = false;
    this.stopTask = undefined;
    // T-234 (C-741): never a silent substitute default. Logged once per host start.
    const disabledDefault = this.h.disabledDefaultAccountWarning();
    if (disabledDefault) this.opts.log(`[host] WARNING: ${disabledDefault}`);
    if (this.opts.accountProbes && !hasProviderEntry(this.h)) {
      let agy = false;
      try { agyCommand(); agy = true; } catch { /* not installed: nothing to register */ }
      const added = agy ? this.h.ensureAgyAccount() : null;
      if (added) this.opts.log(`[host] registered this machine's Antigravity CLI sign-in as account ${added}`);
    }
    this.warnHomesInCheckout();
    this.sweepHomes(true);
    // No turn survives a restart: any live transcript marker left is stale.
    try { this.records.clearLive(); } catch (e) { this.opts.log(`[host] stale live transcripts could not be cleared: ${(e as Error).message}`); }
    try { this.quota.recover(); } catch (e) { this.opts.log(`[host] quota clusters could not be recovered: ${(e as Error).message}`); }
    let clean = false;
    try { clean = JSON.parse(readFileSync(this.h.context.hostAlivePath, 'utf8')).clean === true; } catch { /* first or unclean start */ }
    this.opts.log(`[host] previous exit: ${clean ? 'clean' : 'unclean or first start'}`);
    this.h.db.tx(() => {
      for (const s of this.h.db.all<Session>(`SELECT * FROM sessions WHERE status='running'`)) {
        if (s.interrupt_by && !s.end_requested) {
          // A crash between the request and the outcome must not resurrect the stopped turn.
          this.h.db.run(`UPDATE sessions SET status='idle', active_prompt=NULL, pause_now=0, interrupt_by=NULL,
            error=NULL, first_prompt_state=2, turns=turns+1, updated_at=? WHERE id=?`, now(), s.id);
          continue;
        }
        const active: { text: string; convs: number[]; wake?: string[] } | null = s.active_prompt ? JSON.parse(s.active_prompt) : null;
        const prompt = [s.pause_now ? PAUSE_RESUME : RESTART_RESUME, active?.text, s.prompt].filter(Boolean).join('\n\n');
        const convs = [...new Set([...(active?.convs ?? []), ...JSON.parse(s.prompt_convs || '[]')])];
        // T-281: the interrupted turn's causes stay, plus why it runs again
        const wake = mergeWake([s.pause_now ? 'pause_resume' : 'restart_resume'], active?.wake ?? [], s.prompt ? s.prompt_wake : null);
        this.h.db.run(`UPDATE sessions SET status='queued', prompt=?, prompt_convs=?, prompt_wake=?, active_prompt=NULL, pause_now=0, interrupt_by=NULL, updated_at=? WHERE id=?`, prompt, JSON.stringify(convs), wake, now(), s.id);
      }
      // All previous runtimes are gone: replay only notices whose outcome was not committed.
      this.h.db.run('UPDATE notices SET claimed_session=NULL WHERE claimed_session IS NOT NULL');
    });
    this.marker(false);
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { this.opts.log(`[host] tick failed: ${e}`); } }, this.opts.pollMs);
    this.tick();
  }

  stop(graceMs = 500, timeoutMs = 20_000, pending: Promise<unknown>[] = []): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.stopping = true;
    for (const task of pending) this.track(task);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.opts.forge) this.track(this.opts.forge.stop());
    if (this.opts.managedWorktrees) this.track(this.opts.managedWorktrees.stop());
    if (this.opts.forgeArtifacts) this.track(this.opts.forgeArtifacts.stop());
    this.stopTask = (async () => {
      const wait = async (ms: number) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settled = async () => {
          do { await Promise.all([...this.tasks, ...this.background]); } while (this.tasks.size || this.background.size);
          return true;
        };
        try { return await Promise.race([settled(), new Promise<boolean>(r => { timer = setTimeout(() => r(false), ms); })]); }
        finally { if (timer) clearTimeout(timer); }
      };
      if (!await wait(graceMs)) {
        for (const live of this.running.values()) live.abort();
        if (!await wait(timeoutMs)) throw new Error('Host drain timed out; startup will recover unfinished work');
      }
      if (this.h.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE status='running'`)!.n)
        throw new Error('Host drain left running sessions; refusing clean marker');
      if (hasUnprovenProviderEntry(this.h)) throw new Error('Provider whole-tree outcome unproven; refusing clean marker');
      const checkpoint = this.h.db.get<{ busy: number }>('PRAGMA wal_checkpoint(TRUNCATE)');
      if (checkpoint?.busy) throw new Error('WAL checkpoint busy; refusing clean marker');
      this.marker(true);
    })();
    return this.stopTask;
  }

  /** T-221/T-222: an agent the host cannot start is never silent. Logged once per distinct reason, and recorded on the staff
   *  row for the agent page; the row is written only when the reason differs from the recorded one (a stuck agent does not
   *  rewrite it every tick). Called after the failed transaction rolled back, so a failed write here cannot undo the rollback
   *  that keeps the notices pending. queuePrompt clears the record on the next start, from whichever path. */
  private reportStartFailure(staffId: number, reason: string) {
    if (this.startFailures.get(staffId) !== reason) {
      this.startFailures.set(staffId, reason);
      this.opts.log(`[host] cannot start @${this.h.staff(staffId).handle}: ${reason}`);
    }
    try { this.h.recordStartFailure(staffId, reason); }
    catch (e) { this.opts.log(`[host] could not record why @${this.h.staff(staffId).handle} cannot start: ${e}`); }
  }

  /** One scheduling pass: launch queued sessions, turn pending notices into wake-ups or mid-turn messages, keep usage readings fresh. */
  tick() {
    if (this.stopping) return;
    // Act before delivering notices, even during a global hold. Web and MCP can be separate processes.
    for (const { id, handle } of this.h.db.all<{ id: number; handle: string }>(
      `SELECT s.id, a.handle FROM sessions s JOIN staff a ON a.id=s.interrupt_by WHERE s.status='running'`)) {
      const live = this.running.get(id);
      if (!live || live.interruptedBy) continue;
      live.interruptedBy = handle;
      if (!this.pausing.has(id)) live.abort();
    }
    let restart: { pid: number } | undefined;
    try { restart = JSON.parse(readFileSync(this.h.context.hostRestartPath, 'utf8')); } catch { /* no request */ }
    if (restart && (restart.pid !== process.pid || this.opts.restartAllowed())) {
      rmSync(this.h.context.hostRestartPath, { force: true });
      if (restart.pid === process.pid && this.opts.onRestart) {
        this.opts.onRestart();
        return;
      }
    }
    if (!this.opts.coordinated) this.opts.landingTick();
    try {
      this.opts.worktreeQueue?.tick((session, staff) => {
        const shared = [...this.opts.sharedWorkdirs, ...this.h.grantedDirs(staff)];
        if (session === null) return shared;
        const s = this.h.session(session);
        return s.home_dir ? [s.home_dir, ...shared, ...availableRoleWorkdirs(this.h.sessionRoleWorkdirs(s))] : [];
      });
    } catch (error) { this.opts.log('[host] worktree request failed: ' + (error as Error).message); }
    // One managed worktree operation at a time per company, asynchronously; stop() aborts it and it reruns after restart.
    try {
      const work = this.opts.managedWorktrees?.tick();
      if (work) this.track(work);
    } catch (error) { this.opts.log('[host] managed worktree work failed: ' + (error as Error).message); }
    // Retired workers' Codex threads and Claude sessions, one archive at a time; stop() drains it and anything unfinished stays pending.
    try {
      this.archiver ??= new ThreadArchiver(this.h, { log: line => this.opts.log(line), server: this.backends.codex, claude: this.backends.claudeArchive });
      const work = this.archiver.tick();
      if (work) this.track(work);
    } catch (error) { this.opts.log('[host] thread archive failed: ' + (error as Error).message); }
    // Forge artifact reads and downloads, each kind in its own bounded slots and apart from the forge cycle; stop() aborts them.
    try {
      const work = this.opts.forgeArtifacts?.tick();
      if (work) this.track(work);
    } catch (error) { this.opts.log('[host] forge artifact work failed: ' + (error as Error).message); }
    // At most one forge cycle runs at a time; stop() drains it.
    try {
      const cycle = this.opts.forge?.tick();
      if (cycle) this.track(cycle);
    } catch (error) { this.opts.log('[host] forge observation failed: ' + (error as Error).message); }
    // a heartbeat, so the web UI can tell people whether anything is actually running the agents
    if (Date.now() - this.beatAt > 4000) { this.beatAt = Date.now(); try { this.marker(false); } catch { /* not fatal */ } }
    // T-238: finish live handovers whose brief has reached its target, before this tick delivers what they pass on
    try { for (const line of this.h.completeLiveHandovers()) this.opts.log(`[host] ${line}`); }
    catch (e) { this.opts.log(`[host] live handover completion failed: ${(e as Error).message}`); }
    try { this.opts.syncShared?.(); }
    catch (e) { this.opts.log(`[host] shared sign-in sync failed: ${(e as Error).message}`); }
    const time = Date.now();
    const cutoff = new Date(time - this.opts.debounceMs).toISOString();
    const batchCutoff = new Date(time - this.opts.batchMs).toISOString();
    // T-266 global pause: turns in progress run to the end; nothing new is delivered (no steering, wake-ups or announcements), no queued
    // session starts, and no nudge or idle sweep acts on agents that are idle only because of the hold. "Pause now" stops still apply.
    const hold = this.h.hostHold(), globalHold = !!hold || !!this.opts.serveHold?.();
    // Two-phase pause: the row stops new decisions at once; it is confirmed (reported in effect) only when no message that passed the
    // check is still on its way to a runtime. Every handoff checks the row synchronously before registering, so none can start after this.
    // A Serve-wide pause also holds the other companies' hosts, so their handoffs count too.
    if (hold && !hold.confirmed_at && !this.handoffs.size && !this.opts.othersInFlight?.() && this.h.confirmHostHold())
      this.opts.log('[host] global pause in effect');
    // Derive the deadline from durable notices so later arrivals and restarts cannot postpone a batched wake.
    const awareness = awarenessNoticeSql(QUIET_TYPES), batched = batchedNoticeSql();
    const pending = globalHold ? [] : this.h.db.all<{ staff_id: number; last: number; newest: string | null; oldest_batch: string | null; urgent: number }>(
      `SELECT n.staff_id, MAX(n.id) AS last, MAX(n.urgent) AS urgent,
              MAX(CASE WHEN NOT ${awareness} AND NOT ${batched} THEN n.created_at END) AS newest,
              MIN(CASE WHEN ${batched} THEN n.created_at END) AS oldest_batch
         FROM notices n JOIN staff s ON s.id=n.staff_id JOIN events e ON e.id=n.event_id
        WHERE n.delivered_at IS NULL AND n.claimed_session IS NULL AND e.type<>? AND s.kind='agent' AND s.status='active' GROUP BY n.staff_id`, BROADCAST_TYPE);
    for (const p of pending) {
      const due = p.oldest_batch !== null && p.oldest_batch <= batchCutoff;
      if (!p.urgent && !due && (p.newest === null || p.newest > cutoff)) continue;
      const live = this.h.activeSession(p.staff_id);
      if (live?.status === 'queued') continue;                   // Batched and FYI notices join the turn at claim.
      if (live?.status === 'running') {
        if (live.interrupt_by) continue; // Fresh messages should wake the idle session after the stop.
        const steer = this.running.get(live.id)?.steer;
        if (!steer) continue;                                    // still starting up
        // T-266: re-checked in the claiming transaction (BEGIN IMMEDIATE serializes with host_pause): a pause committed since the
        // tick's first read takes nothing, so nothing is steered after the pause was acknowledged
        const notices = this.h.db.tx(() => this.held() ? undefined : this.h.takeNotices(p.staff_id, live.id));
        if (!notices) continue;
        const ids = notices.map(n => n.id);
        const text = deliveryText(notices, true, live.id);
        if (!text) { this.acknowledge(ids); continue; }
        this.transcript(live.id, `STEER ${text}`);
        const asPrompt = deliveryText(notices, false, live.id), convs = convsOf(notices);
        // Claimed is not received: the notices wait until the runtime takes the steer in, or ride the next turn if it refuses.
        const carried = carriedBy(notices, live.id), received: Received = ref => {
          try { this.h.receiveNotices(carried, live.id, ref); }
          catch (e) { this.opts.log(`[S-${live.id}] could not record notice delivery: ${(e as Error).message}`); }   // bookkeeping only
        };
        const delivery = steer(text, !!p.urgent, asPrompt, convs, received).catch(() => false).then(ok => {
          if (ok) for (const c of convs) this.turnConvs.get(live.id)?.add(c);   // the turn in progress handles them: it is charged to them too
          else this.h.db.tx(() => {     // the turn ended first: it becomes the next turn
            const next = this.h.queuePrompt(p.staff_id, asPrompt, { conversations: convs, wake: noticeWake(notices, live.id, n => this.addressed(p.staff_id, n)) });
            this.h.carryNotices(carried, next);
            this.acknowledge(ids);
          });
        });
        const pending = this.deliveries.get(live.id) ?? new Set<Promise<void>>();
        pending.add(delivery); this.deliveries.set(live.id, pending);
        // Keep failures until runTurn awaits the batch: acknowledging a failed queue handoff would lose input.
        void delivery.catch(e => this.opts.log(`[host] delivery failed: ${e}`));
        continue;
      }
      // T-221: a direct message, an @mention or a decision starts any agent, worker-pool agents and agents whose last
      // session failed included, as does an open ticket assigned to it. Other ticket and group traffic does not; it
      // stays pending, unacknowledged, and goes out with its next start. Decided before anything is taken.
      const reviving = !live && !this.h.seatsOf(p.staff_id).some(x => x.kind === 'standing');
      if (reviving) {
        if (this.parked.get(p.staff_id) === p.last) continue;
        if (!this.h.peekNotices(p.staff_id).some(n => this.addressed(p.staff_id, n))) { this.parked.set(p.staff_id, p.last); continue; }
        this.parked.delete(p.staff_id);
      }
      // Atomic idle wake-up: notice acknowledgement cannot outlive its queued prompt.
      try {
        this.h.db.tx(() => {
          if (this.held()) return;                        // T-266: paused since the tick's first read; nothing is taken
          let notices = this.h.takeNotices(p.staff_id);   // may include rows that arrived since the peek: harmless, not re-decided
          let more = '';
          if (reviving) {
            // A worker parked for days must not wake on a huge prompt: what is addressed to it in full, plus the newest
            // REVIVAL_TAIL others. The rest are taken by this start but left unread in its inbox, and the prompt says so.
            const others = notices.filter(n => !this.addressed(p.staff_id, n));
            const older = new Set(others.sort((a, b) => a.id - b.id).slice(0, Math.max(0, others.length - REVIVAL_TAIL)).map(n => n.id));
            if (older.size) {
              notices = notices.filter(n => !older.has(n.id));
              for (const id of older) this.h.db.run('UPDATE notices SET read_at=NULL WHERE id=?', id);
              more = `\n\n[${older.size} older notice${older.size === 1 ? '' : 's'} from while you had no session are unread in your inbox; read them with inbox only if they bear on your work.]`;
            }
          }
          const text = deliveryText(notices, false, live?.id);
          const resumed = !live ? notices.findLast(n => TICKET_STARTS.has(n.type) && this.addressed(p.staff_id, n)) : undefined;
          if (text) {
            const queued = this.h.queuePrompt(p.staff_id, text + more + this.unreadLine(p.staff_id), { ticket_id: resumed?.entity_id ?? undefined, conversations: convsOf(notices),
              wake: noticeWake(notices, live?.id, n => this.addressed(p.staff_id, n)) });
            this.h.carryNotices(carriedBy(notices, live?.id), queued);
          }
        });
        this.startFailures.delete(p.staff_id);
      } catch (error) {
        // The transaction rolls back notice delivery. Other agents and usage refresh keep running.
        if (!(error instanceof RoleAccountUnavailableError)) throw error;
        // T-221/T-222: never silent. Log once per distinct reason; the notices stay pending for the next try.
        this.reportStartFailure(p.staff_id, error.message);
      }
    }
    if (!globalHold) this.routeBroadcasts();
    // T-43 "Pause now": stop the running turn; afterTurn requeues it (a host abort, not an error) to carry on when resumed
    for (const { id } of this.h.db.all<{ id: number }>(`SELECT id FROM sessions WHERE status='running' AND pause_now=1`)) {
      const live = this.running.get(id);
      if (!live) continue;                                       // not started by this host yet; runTurn clears the flag
      this.h.db.run('UPDATE sessions SET pause_now=0 WHERE id=?', id);
      if (live.interruptedBy) continue;
      this.pausing.add(id);
      this.transcript(id, 'PAUSED: stopping the turn in progress');
      this.opts.log(`[S-${id}] paused: stopping the turn in progress`);
      live.abort();
    }
    // a paused agent's queued session waits, including a worker's first one (T-43)
    // With other companies' hosts on the same cap, a company that found no free slot is first for the next one.
    let waiting = false;
    for (const s of globalHold ? [] : this.h.db.all<Session>(`SELECT x.* FROM sessions x JOIN staff st ON st.id=x.staff_id WHERE x.status='queued' AND st.status<>'paused' ORDER BY x.updated_at`)) {
      if (this.running.size + (this.opts.otherLoad?.() ?? 0) >= this.opts.maxConcurrent || this.opts.slotQueue?.behind()) { waiting = true; break; }
      if (this.running.has(s.id)) continue;
      if (this.guidanceBlocked.has(s.id) && this.guidanceProblem(s)) continue;   // waits for its guidance to be corrected
      this.guidanceBlocked.delete(s.id);
      if (s.error) {
        const outage = this.outageState(s.id);
        if (outage.heldAt && Date.now() < Date.parse(outage.heldAt) + outageDelay(s.id, outage.attempts)) continue;
      }
      const { account: a, model } = this.h.dispatchTarget(s);
      if (a) {
        const hold = this.dispatchHold(a, model);
        if (hold) {
          if (!this.h.switchState(s).pending) this.onExhausted(s, a, hold);
          continue;
        }
        if (this.waitsOnExhaustion(s, a, model)) continue;
        if (this.movesOnKnownExhaustion(s, a, model)) continue;
      }
      this.exhaustionWait.delete(s.id);
      this.migrationWait.delete(s.id);
      void this.runTurn(s.id);
      this.opts.slotQueue?.wait(false);   // served: any further turn queues behind the companies already waiting
    }
    this.opts.slotQueue?.wait(waiting);
    this.sweepHomes();
    if (!globalHold) this.sweep();
    this.compressRecords();
    if (!globalHold) this.nudge();
    if (Date.now() >= this.clockDue) {
      this.h.db.tx(() => { for (const e of clockScan(this.h)) this.h.emit(e); });
      this.clockDue = Date.now() + CLOCK_SCAN_MS;
    }
    if (this.opts.accountProbes && Date.now() >= this.usageDue) {
      this.usageDue = Date.now() + this.opts.usageEveryMs;
      const refresh = this.opts.refreshUsage;
      this.track((refresh ? Promise.all(this.h.accounts().filter(a => !a.disabled_at).map(a => refresh(a))) : refreshAccounts(this.h))
        .catch(e => this.opts.log(`[host] usage check failed: ${e}`)));
    }
  }

  private routeBroadcasts() {
    const { db } = this.h;
    for (const { staff_id } of db.all<{ staff_id: number }>('SELECT DISTINCT staff_id FROM notices WHERE broadcast_pending=1')) {
      db.tx(() => {
        if (this.held()) return;   // T-266: paused since the tick's first read
        const recipient = this.h.staff(staff_id);
        const live = recipient.kind === 'agent' && recipient.status === 'active' ? this.h.activeSession(staff_id) : undefined;
        if (live?.status === 'idle' && !live.end_requested) {
          const notices = db.all<{ id: number; body: string }>(`
            SELECT n.id, n.body FROM notices n JOIN events e ON e.id=n.event_id
            WHERE n.staff_id=? AND n.broadcast_pending=1
              AND (json_extract(e.payload, '$.delivery')='wake_all_idle' OR ?=1 OR EXISTS (
                SELECT 1 FROM tickets t WHERE t.id=? AND t.status NOT IN ('done','cancelled')
                  AND (t.assignee_id=? OR t.owner_id=?)
                  AND t.id IN (SELECT value FROM json_each(e.payload, '$.related_tickets'))))
            ORDER BY n.id`, staff_id, recipient.broadcast_wake, live.ticket_id, staff_id, staff_id);
          if (notices.length) {
            const text = '[Announcements. Do not acknowledge or reply. Carry out requested actions within your authorized scope.]\n'
              + notices.map(n => `- ${n.body}`).join('\n');
            this.h.queuePrompt(staff_id, text + this.unreadLine(staff_id), { wake: ['announcement'] });
            this.acknowledge(notices.map(n => n.id));
          }
        }
        // Resolve once. An inbox-only notice stays unread and cannot wake a later, unrelated turn.
        db.run('UPDATE notices SET broadcast_pending=0 WHERE staff_id=? AND broadcast_pending=1', staff_id);
      });
    }
  }

  /** Durable consecutive attempts; success resets the series. Incoming prompts never move a hold's deadline. */
  private outageState(sessionId: number): { attempts: number; heldAt?: string } {
    const events = this.h.db.all<{ type: string; created_at: string }>(
      `SELECT type, created_at FROM events WHERE entity_type='session' AND entity_id=?
       AND type IN ('session.held','session.retried','session.recovered') ORDER BY id DESC`, sessionId);
    const end = events.findIndex(e => e.type === 'session.recovered');
    const series = end < 0 ? events : events.slice(0, end);
    return { attempts: series.length, heldAt: series.find(e => e.type === 'session.held')?.created_at };
  }

  /** Ask for a fresh usage reading soon (a session just reported a limit moving), at most once a minute. */
  /**
   * Erase a finished session's home (see tearDownHome). On Windows a process that is still exiting can hold the directory for a
   * moment, so a failure is never fatal: the home sweep finds it again on a later tick or after a restart.
   */
  private removeHome(dir: string) {
    try { this.reportTeardown(dir, tearDownHome(this.h, dir, this.teardownOptions())); }
    catch (e) { this.reportHomeFailure(dir, (e as Error).message); }
  }

  /**
   * Managed worktrees are released only after their home has been removed: a kept, refused or failed home keeps its records.
   * The removal itself already unlinks every link without following it. Their mirrors count as approved repositories, so their
   * registrations are pruned with the rest.
   */
  private teardownOptions(): TeardownOptions {
    const managed = this.opts.managedWorktrees;
    return managed ? { trustedRepos: [managed.mirrorRoot], afterRemove: dir => {
      try { managed.releaseHome(dir); }
      catch (e) { this.opts.log(`[host] could not release managed worktrees in ${dir}: ${(e as Error).message}`); }
    } } : {};
  }

  /** Ended homes on disk, found from the homes folders themselves: nothing about them is held only in memory. */
  private homesDue = 0;
  private homeNotes = new Map<string, string>();
  private sweepHomes(force = false) {
    if (!force && Date.now() < this.homesDue) return;
    this.homesDue = Date.now() + HOME_SWEEP_MS;
    let swept;
    try { swept = sweepHomes(this.h, Date.now(), undefined, HOME_SWEEP_BUDGET_MS, this.teardownOptions()); } catch (e) { this.opts.log(`[host] home sweep failed: ${(e as Error).message}`); return; }
    if (swept.more) this.homesDue = 0;   // carry on next tick
    for (const home of swept.removed) this.homeNotes.delete(home);
    if (swept.removed.length) this.opts.log(`[host] removed ${swept.removed.length} ended session home(s)`);
    for (const { home, why } of swept.kept) this.noteHome(home, `[host] kept ${home}: ${why}`);
    for (const { home, error } of swept.failed) this.reportHomeFailure(home, error);
    this.reportPrunes(swept.pruneFailed);
  }

  private reportTeardown(home: string, t: Teardown) {
    if (t.detached.length) this.opts.log(`[host] detached worktree(s) ${t.detached.join(', ')}`);
    if (t.untrusted?.length) this.opts.log(`[host] left the registration of worktree(s) outside approved repositories: ${t.untrusted.join(', ')}`);
    this.reportPrunes(t.pruneFailed ?? []);
    if (t.removed) this.homeNotes.delete(home);
    else if (t.kept && !t.live) this.noteHome(home, `[host] kept ${home}: ${t.kept}`);
  }

  /** Each home's state is logged once per change, not on every sweep. */
  private noteHome(home: string, line: string) {
    if (this.homeNotes.get(home) === line) return;
    this.homeNotes.set(home, line);
    this.opts.log(line);
  }
  /** A failed prune stays recorded and is retried by every sweep; each repository's error is logged once per change. */
  private reportPrunes(failed: readonly string[]) {
    for (const f of failed) this.noteHome(`prune:${f.split(': ')[0]}`, `[host] git worktree prune failed for ${f}. Retrying on a later sweep.`);
  }
  private reportHomeFailure(home: string, error: string) { this.noteHome(home, `[host] could not remove ${home}: ${error}. Retrying on a later sweep.`); }

  /** A note of group chats with unread messages the person was not woken for. Rides on a wake-up that is happening anyway. */
  private unreadLine(staffId: number): string {
    const groups = this.h.unreadGroups(staffId);
    return groups.length ? `

[Unread in group chats, not addressed to you: ${groups.map(g => `C-${g.id} "${g.title}" (${g.unread})`).join(', ')}. Read them only if they bear on your work: conv_read with a limit of the unread count.]` : '';
  }

  /** The account a session runs on: fixed once it has run, otherwise the one it would get now. */
  accountOf(s: Session): Account | null {
    if (s.account_id) return this.h.account(s.account_id);
    const me = this.h.staff(s.staff_id);
    return this.h.runtimeFor(me, s.position_id ? this.h.position(s.position_id) : undefined).account ?? this.h.defaultAccount() ?? null;
  }

  // ───────────────────────── session records and switching (T-7) ─────────────────────────

  /** Rollout files of Codex threads, as the app-server reported them. */
  private codexPaths = new Map<string, string>();

  /** The profile directory a session's account signs in from (undefined: the machine's own). */
  private profileDir(s: Session): string | undefined {
    const a = s.account_id ? this.h.account(s.account_id) : null;
    return a?.kind === 'config_dir' ? a.value : undefined;
  }

  /**
   * Make sure the record holds the session's current native segment: sessions that ran before records existed are imported from
   * the runtime's own copy, Codex rollouts are brought up to date. Bookkeeping: a failure is logged, never fatal.
   */
  captureRecord(s: Session) {
    const nid = s.sdk_session_id;
    if (!nid || s.runtime === 'gemini') return;   // Gemini turns are written to the record as they run: there is no native copy to import
    try {
      this.h.validateImportProfile(s, s.account_id ? this.h.account(s.account_id) : null);
      const { file } = this.records.captureSession(s.launch_cwd ? { ...s, home_dir: s.launch_cwd } : s, this.profileDir(s), this.codexPaths.get(nid));
      if (file) this.codexPaths.set(nid, file);
    } catch (e) { this.opts.log(`[S-${s.id}] could not update its record: ${(e as Error).message}`); }
  }

  /**
   * The session's account now points to another native profile than its native session lives in. Codex threads and Antigravity
   * sessions belong to their profile, so the old id is dropped and the next turn starts a new one seeded from the record, as an
   * account switch does. Claude sessions resume from the record itself, so their id carries over, as it does across accounts.
   */
  private rebindProfile(s: Session, account: Account): string | undefined {
    const h = this.h, nid = s.sdk_session_id!, runtime = s.runtime ?? 'claude';
    if (runtime === 'claude') return;
    if (runtime === 'gemini') {
      const hist = this.records.history(s.id, nid, { ancestors: true });
      h.db.tx(() => {
        h.db.run('UPDATE sessions SET sdk_session_id=NULL, usage_mark=NULL WHERE id=?', s.id);
        h.setSwitchState(s.id, { ...h.switchState(s), ...(hist.length ? { seed: { from_nid: nid, mode: 'translated' as const } } : {}) });
      });
    } else h.db.tx(() => {
      h.db.run('UPDATE sessions SET sdk_session_id=NULL WHERE id=?', s.id);
      h.setSwitchState(s.id, { ...h.switchState(s), seed: { from_nid: nid, mode: 'raw' } });
    });
    this.records.recordMark(s.id, { type: 'switch', mode: 'profile', from: { runtime, model: s.model, account: account.name, nid }, to: { runtime, model: s.model, account: account.name } });
    this.transcript(s.id, `PROFILE CHANGED: ${account.name} now points to another native profile; continuing in a new ${runtime} session with the recorded history`);
    return `[Account ${account.name} now signs in from a different profile than your session ran in, so your session continues in a new native session there. Your history came with it; check the state of anything you were in the middle of before carrying on.]`;
  }

  /**
   * Apply a pending model/account change before a turn. Same runtime: the session resumes on the new model with its history as
   * it is (Claude resumes from the record, so another account works too; Codex on another account gets a new thread seeded with
   * the recorded items, minus reasoning that only the old account can read). Across runtimes or Antigravity sign-ins, visible
   * history is translated into a new native session. Returns a note for the agent, or nothing if there was nothing to apply.
   */
  private async applySwitch(s: Session, home: string, me: Staff): Promise<string | undefined> {
    const h = this.h, st = h.switchState(s), p = st.pending;
    if (!p) return;
    if (s.import_pending) throw new Error('Finish importing the native session before changing its model or account.');
    const fromRt = s.runtime ?? 'claude', fromAcct = s.account_id ? h.account(s.account_id) : null;
    const target = h.resolveSessionTarget(s, p);
    const { account: acct, runtime: toRt, model } = target;
    const nid = s.sdk_session_id;
    const historyNid = nid ?? st.seed?.from_nid;
    const say = (rt: string, m: string | null, a: Account | null) => `${m ?? 'its default model'} (${rt}${a ? `, account ${a.name}` : ''})`;
    const set = (cols: Record<string, string | number | null>, extra: Partial<SwitchState> = {}) => {
      cols.effort = p.effort ?? null;
      const keys = Object.keys(cols);
      h.db.tx(() => {
        h.db.run(`UPDATE sessions SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=?`, ...keys.map(k => cols[k]), s.id);
        // A requested switch replaces the person's own pair, so the session no longer waits on that pair's account.
        h.setSwitchState(s.id, { ...st, pending: undefined, explicit: undefined, backend_default: p.model === null ? true : p.model === undefined && acct?.id === s.account_id ? st.backend_default : undefined, ...extra });
      });
    };
    if (!historyNid) {   // Nothing has run natively yet: just run on the target from the start.
      set({ model, account_id: acct?.id ?? null, runtime: toRt });
      return;
    }
    if (nid) this.captureRecord(s);
    const from = say(fromRt, s.model, fromAcct), to = say(toRt, model, acct);
    let note: string, mode: string;
    if (!nid && toRt === fromRt) {   // A different model or account of the same runtime can use the existing seed.
      set({ model, account_id: acct?.id ?? null });
      note = `[Your session now runs on ${to}.]`; mode = 'retarget';
    } else if (nid && toRt === fromRt && (toRt !== 'gemini' || h.keepsAgySession(s, target))) {
      if (toRt === 'codex' && acct?.id !== s.account_id) set({ model, account_id: acct?.id ?? null, sdk_session_id: null }, { seed: { from_nid: nid, mode: 'raw' } });
      // Carried to another account (Claude from the record, Antigravity on the same sign-in), the native session now belongs to
      // that account's profile. On the same account it keeps the profile it ran in, so the dispatch check still sees a move.
      else set({ model, account_id: acct?.id ?? null, ...(acct && s.native_profile && acct.id !== s.account_id ? { native_profile: nativeSessionProfile(acct) } : {}) });
      note = `[Your session was moved from ${from} to ${to}. Your full history came with it.]`; mode = 'resume';
    } else {
      // A target that never accepted its seed has no history of its own. Translate from the original segment again.
      const hist = this.records.history(s.id, historyNid, { ancestors: true });
      if (!hist.length) throw new Error(nid && fromRt === 'gemini'
        ? 'this Gemini session has no recorded history to carry over; use session_handover to continue from a brief'
        : `the record holds no history for native session ${historyNid}`);
      if (toRt === 'claude') {
        const { nid: fresh, entries } = this.records.toClaudeEntries(hist, { cwd: home, model });
        this.records.appendClaude(s.id, fresh, entries);
        set({ runtime: 'claude', model, account_id: acct?.id ?? null, sdk_session_id: fresh, usage_mark: null }, { seed: undefined });
      } else set({ runtime: toRt, model, account_id: acct?.id ?? null, sdk_session_id: null, usage_mark: null }, { seed: { from_nid: historyNid, mode: 'translated' } });
      note = `[Your session was moved from ${from} to ${to}. Your earlier history was carried over as text: past tool calls and results are written out, your earlier reasoning did not carry over, and your tools may be named differently now. Check the state of anything you were in the middle of before carrying on.]`;
      mode = 'translated';
    }
    if (p.auto) note = `[Host] Your account ${p.auto.from} ran out of quota (${p.auto.reason}), and your role moves waiting work to another account. ${note}`;
    this.records.recordMark(s.id, { type: 'switch', mode, from: { runtime: fromRt, model: s.model, account: fromAcct?.name ?? null, nid }, to: { runtime: toRt, model, account: acct?.name ?? null }, by: p.by, ...(p.auto ? { auto: p.auto } : {}) });
    h.emit({ type: 'session.switched', entity: ['session', s.id], actor: p.by ?? undefined, notify: h.managersOf(me).map(m => m.id).filter(id => id !== p.by),
      summary: `S-${s.id} (@${me.handle}) moved from ${from} to ${to}${mode === 'translated' ? ' (history translated)' : ''}${p.auto ? ` because ${p.auto.from} ran out` : ''}` });
    this.transcript(s.id, `SWITCHED ${from} → ${to} (${mode})`);
    return note;
  }

  /**
   * A person's own account|model pair is never moved to another account, so it must not start into a quota it is known to have
   * used up: it waits while a fresh successful usage reading shows an applicable window at 100% that has not reset. Checked
   * again every tick, so a reset or a refreshed reading releases it. Nothing is paused: one model's bucket says nothing about the
   * account's other models.
   */
  private waitsOnExhaustion(s: Session, a: Account, model: string | null): boolean {
    const st = this.h.switchState(s);
    const known = st.explicit && !st.pending ? knownExhaustion(a, model) : null;
    if (!known) return false;
    if (this.exhaustionWait.get(s.id) !== known.key) {
      this.exhaustionWait.set(s.id, known.key);
      const until = known.resets_at ? ` until ${known.resets_at}` : ' until usage is refreshed';
      this.transcript(s.id, `WAITING: ${a.name} has used all of ${known.key} for ${model}${until}`);
      this.opts.log(`[S-${s.id}] waiting: ${a.name} ${known.key} exhausted for ${model}${until}`);
    }
    return true;
  }

  /** Last reported reason each queued session is still waiting on an exhausted account, so it is reported once per reason. */
  private migrationWait = new Map<number, string>();

  /**
   * Queued work on an exhausted account: its role may move it (Harness.migrateExhausted). A coordinated provider keeps its own
   * account handling. A move takes effect from the next tick; a wait is reported once to the agent's managers.
   */
  private onExhausted(s: Session, a: Account, why: { reason: string; until?: string }): MigrationOutcome['outcome'] {
    if (this.opts.coordinated || hasProviderEntry(this.h)) return 'skip';
    const h = this.h;
    let r: MigrationOutcome;
    try { r = h.migrateExhausted(s.id, { account_id: a.id, ...why }); }
    catch (e) { r = { outcome: 'wait', reason: (e as Error).message }; }
    if (r.outcome === 'skip') return r.outcome;
    if (r.outcome !== 'wait') {
      this.migrationWait.delete(s.id);
      this.opts.log(`[S-${s.id}] ${a.name} ran out: ${r.outcome === 'swap' ? 'switching' : `handed over to S-${r.session}`} to ${r.to}`);
      return r.outcome;
    }
    if (this.migrationWait.get(s.id) === r.reason) return r.outcome;
    this.migrationWait.set(s.id, r.reason);
    const me = h.staff(s.staff_id);
    this.opts.log(`[S-${s.id}] ${a.name} ran out; waiting for it: ${r.reason}`);
    h.emit({ type: 'session.migration_waiting', entity: ['session', s.id], notify: h.managersOf(me).map(m => m.id),
      summary: `@${me.handle}'s account ${a.name} ran out and S-${s.id} waits for it${why.until ? ` (until ${new Date(why.until).toLocaleString()})` : ''}: ${r.reason}`,
      payload: { account: a.name, reason: r.reason, until: why.until ?? null } });
    return r.outcome;
  }

  /**
   * A fresh successful usage reading shows the session's applicable window at 100% before any hold was set. When its role moves
   * such work, it moves now rather than spending a turn to find out; otherwise it starts as before and a limit hit pauses the
   * account. Pinned pairs are handled by waitsOnExhaustion; a pending switch dispatches toward its own target.
   */
  private movesOnKnownExhaustion(s: Session, a: Account, model: string | null): boolean {
    const st = this.h.switchState(s);
    if (st.explicit || st.pending || s.account_id !== a.id) return false;
    const known = knownExhaustion(a, model);
    if (!known) return false;
    return this.onExhausted(s, a, { reason: `${known.key} used up`, until: known.resets_at ?? undefined }) !== 'skip';
  }

  /** Expire account storage only after every hold has elapsed. Dispatch checks each model independently. */
  private dispatchHold(a: Account, model: string | null) {
    const holds = this.h.accountHolds(a);
    if (!holds.length && a.usage_json && JSON.parse(a.usage_json).paused_until) {
      this.h.pauseAccount(a.id, null);
      this.opts.log(`[host] ${a.name}: limit reset time reached, resuming its sessions`);
      this.usageSoon();
    }
    return applicableQuotaHold(a.provider, holds, model);
  }

  /**
   * Hold the account until its reset or a newer quota reading confirms recovery. Without a runtime reset,
   * hold for at least 15 minutes unless usage confirms recovery, and let the next probe extend that deadline.
   */
  private pauseFor(a: Account, limited: RuntimeLimit, me: Staff) {
    const h = this.h, since = Date.now(), current = h.account(a.id), holds = h.accountHolds(current);
    const runtimeReset = Date.parse(limited.until ?? '');
    const provisional = !(runtimeReset > since);
    const until = new Date(provisional ? since + 15 * 60_000 : runtimeReset).toISOString();
    const keys = limited.window === undefined ? exhaustedQuotaKeys(freshReading(current, since), since)
      : limited.window === null ? [] : [limited.window];
    h.setAccountHolds(a.id, [...holds, { until, reason: limited.reason,
      quota: { since, keys, provisional, ...(limited.window === null ? { unclassified: true } : {}) } }]);
    try { this.opts.onAccountLimited?.(a); }
    catch (e) { this.opts.log(`[host] ${a.name}: could not hold the same sign-in in other companies: ${(e as Error).message}`); }
    this.usageSoon();
    if (!holds.length) {
      this.opts.log(`[host] ${a.name}: usage limit reached (${limited.reason}); holding affected sessions until ${until}`);
      h.emit({ type: 'account.limited', entity: ['account', a.id], actor: me.id, urgent: true,
        notify: h.staffList().filter(x => x.kind === 'human' && x.status === 'active').map(x => x.id),
        summary: `The ${a.name} account reached a usage limit (${limited.reason}). Affected sessions wait until ${new Date(until).toLocaleString()} and resume by themselves.` });
    }
  }

  private usageSoon() { this.usageDue = Math.min(this.usageDue, Date.now() + 60_000); }

  /** The session's transcript is diagnostics: a failed write must never change what happens to the session (T-33 review). */
  private transcript(sessionId: number, line: string) {
    try {
      mkdirSync(this.h.context.logsDir, { recursive: true });
      appendFileSync(join(this.h.context.logsDir, `S-${sessionId}.log`), `[${now()}] ${line}\n`);
    } catch { /* not fatal */ }
  }

  /** Directories this session may write to: its home, plus whatever the staff member's open assigned tickets currently grant.
   *  Re-read on every call, so a ticket assigned to a standing agent mid-session takes effect without a new session (T-18).
   *  The session's own ticket grants nothing unless they are its assignee. Shared operator roots apply to every role (D60). */
  private workspace(session: Session) {
    const roleWorkdirs = availableRoleWorkdirs(this.h.sessionRoleWorkdirs(session));
    const additionalWorkdirs = this.h.sessionAdditionalWorkdirs(session);
    return { roleWorkdirs, additionalWorkdirs, ...workerWorkspace(session.home_dir!, this.opts.sharedWorkdirs,
      this.h.grantedDirs(session.staff_id), [...roleWorkdirs, ...additionalWorkdirs]) };
  }

  /** T-8: the network this session gets on its next turn, from its role (the session's position, else the first seat) and the operator ceiling. */
  network(session: Session, sandbox = this.sessionSandbox(session)): NetworkAccess {
    const role = executionRole(this.h, session);
    return effectiveNetwork({ role: role?.network, runtime: session.runtime, codexSandbox: sandbox, codexNetworkEnv: this.opts.codexNetwork,
      geminiFullAccess: role?.codex_sandbox === 'full' });
  }

  private sessionSandbox(session: Session): CodexSandbox {
    return roleCodexSandbox(executionRole(this.h, session)?.codex_sandbox, this.opts.codexSandbox);
  }

  /** Operator diagnostics only: configured paths, not effective-policy attestation. */
  workspaceView(sessionId: number, sandbox?: CodexSandbox) {
    const s = this.h.session(sessionId);
    return { backend: s.runtime ?? 'claude', ...(s.runtime === 'codex' && !hasProviderEntry(this.h) ? { codexSandbox: sandbox ?? this.sessionSandbox(s) } : {}), sharedWorkdirs: [...this.opts.sharedWorkdirs],
      ...this.workspace(s),
      status: 'configured' as const };
  }

  private policy(sessionId: number, extra = this.h.sessionAdditionalWorkdirs(this.h.session(sessionId)), runtimeCwd?: string): CanUseTool {
    return async (toolName, input, o) => {
      if (toolName.startsWith('mcp__harness__')) return { behavior: 'allow' };
      const session = this.h.session(sessionId);
      const { cwd: home, writableDirectories: allowed } = workerWorkspace(session.home_dir!, this.opts.sharedWorkdirs, this.h.grantedDirs(session.staff_id));
      const roleWorkdirs = availableRoleWorkdirs(this.h.sessionRoleWorkdirs(session));
      const ok = (p: string) => {
        if (allowed.some(d => inside(d, p))) return true;
        if (this.h.additionalWorkdirContains(extra, p)) return true;
        if (!roleWorkdirs.some(d => inside(d, p))) return false;
        const canonical = canonicalIfAvailable(p);
        return !!canonical && roleWorkdirs.some(d => inside(d, p) && inside(d, canonical));
      };
      const deny = (p: string) => ({ behavior: 'deny' as const,
        message: `${p} is outside your workspace. You may write in your home directory and your assigned-ticket/operator-configured work directories (${[...new Set([...allowed, ...roleWorkdirs, ...extra])].join(', ')}). If the task needs another location, ask the ticket owner to grant it, or escalate.` });
      if (FILE_WRITE_TOOLS.has(toolName)) {
        const target = String(input.file_path ?? input.notebook_path ?? '');
        return target && ok(resolve(runtimeCwd ?? home, target)) ? { behavior: 'allow' } : deny(target || '(no path)');
      }
      if (toolName === 'Bash' && o.blockedPath && !ok(o.blockedPath)) return deny(o.blockedPath);
      return { behavior: 'allow' };
    };
  }

  /** Why this session's startup guidance cannot be rendered now, if it cannot. */
  private guidanceProblem(s: Session): string | undefined {
    const me = this.h.staff(s.staff_id);
    try { startupDocuments(this.h, s, me, s.position_id ? this.h.position(s.position_id) : this.h.seatsOf(me.id)[0]); }
    catch (e) { if (e instanceof StartupGuidanceError) return e.message; throw e; }
  }

  /**
   * A worker must not run without its guidance, and retrying cannot help until someone corrects the record. The claim rolled back,
   * so the session stays queued with its input; record the reason on it, tell the agent's managers once per reason, and let tick
   * skip it until the guidance renders again.
   */
  private blockOnGuidance(s: Session, me: Staff, tag: string, reason: string) {
    this.guidanceBlocked.set(s.id, reason);
    const error = `Cannot start: ${reason}`;
    if (this.h.session(s.id).error === error) return;          // already reported (e.g. before a host restart)
    this.h.db.tx(() => {
      this.h.db.run('UPDATE sessions SET error=?, updated_at=? WHERE id=?', error, now(), s.id);
      this.h.emit({ type: 'session.guidance_blocked', entity: ['session', s.id], actor: me.id, notify: this.h.managersOf(me).map(m => m.id),
        summary: `S-${s.id} (@${me.handle}) cannot start: ${reason}. Its queued input is kept; it starts once the guidance is corrected.` });
    });
    this.opts.log(`${tag} cannot start: ${reason}`);
  }

  /** Run one turn of a session: deliver its pending prompt and let the agent work until it stops. */
  runTurn(sessionId: number, onCompleted?: () => void): Promise<void> {
    if (this.stopping || this.running.has(sessionId)) return Promise.resolve();
    if (hasProviderEntry(this.h)) {
      const current = this.h.session(sessionId);
      if (current.status !== 'queued' || current.active_prompt) return Promise.resolve();
    }
    const task = this.doRunTurn(sessionId, onCompleted);
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(e => this.opts.log(`[host] turn failed: ${e}`));
    return task;
  }

  /** Keep file verification/publication and the durable running transition atomic with company backfill. */
  private claimTurn(s: Session, me: Staff, tag: string) {
    const h = this.h;
    const given = s.prompt;
    const taskMessage = given ?? 'Continue.';
    let startingPoints = '';
    // A new ticket session starts with what the organisation already knows about the subject, so the first move is to read and ask, not to explore.
    // never run before (a session gets its token on its first turn); a session switched to Codex has no thread yet but has run
    const firstRun = !h.db.get<{ token: string | null }>('SELECT token FROM sessions WHERE id=?', s.id)!.token;
    const prepareFirstPrompt = firstRun && !s.first_prompt_state;
    if (prepareFirstPrompt && s.ticket_id) {
      const t = h.ticket(s.ticket_id), known = h.whoKnows(`${t.title} ${h.tagsOf('ticket', t.id).join(' ')}`, me.id, 3);
      const lines = [
        known.already_written.length ? `Articles: ${known.already_written.join('; ')}` : '',
        known.past_work.length ? `Finished work on similar ground: ${known.past_work.join('; ')}` : '',
        known.people.length ? `People with context: ${known.people.map(p => `${p.who} (${p.because.slice(0, 2).join(', ')})`).join('; ')}` : '',
      ].filter(Boolean);
      if (lines.length) startingPoints = `\n\n[Starting points the harness found for this ticket. Read and ask before exploring from scratch.]\n${lines.join('\n')}`;
      // T-315: the author meets the review criteria while choosing an approach, not first in a review verdict. Reviewers get their round's snapshot instead.
      const criteria = t.assignee_id === me.id ? h.renderReviewCriteria(t) : [];
      if (criteria.length) startingPoints += `\n\n[Review criteria for this ticket. Every review round checks each by id, so let them shape your approach; ticket_get shows the current list.]\n${criteria.slice(1).join('\n')}`;
    }
    let home = s.home_dir ?? join(h.context.homesDir, `S-${s.id}-${me.handle}`);
    const role = s.position_id ? h.position(s.position_id) : h.seatsOf(me.id)[0];
    const task = prepareFirstPrompt ? { message: taskMessage, startingPoints } : undefined;
    const repository = startupDocuments(h, s, me, role, task);
    if (repository) {
      const companyDatabase = h.db.get<{ file: string }>("SELECT file FROM pragma_database_list WHERE name='main'")?.file;
      if (!companyDatabase) throw new Error('Home bootstrap requires an owning company database');
      if (!s.home_dir) home = join(dirname(companyDatabase), 'homes', `S-${s.id}-${me.handle}`);
    }
    for (const diagnostic of repository?.diagnostics ?? []) this.opts.log(`${tag} ${diagnostic}`);
    const { taskPrompt: renderedTask } = prepareSessionHome(home, repository);   // AGENTS.md in a new home is a readable copy
    // Claim piggyback notices in the same transaction as the active prompt. The worker's first
    // prompt already provides the current criteria, so omit a criteria snapshot for that same ticket.
    const notices = h.takeNotices(s.staff_id, undefined, true);
    const firstTicket = prepareFirstPrompt && s.ticket_id && h.ticket(s.ticket_id).assignee_id === me.id ? s.ticket_id : null;
    const noticePrompt = deliveryText(notices.map(n => firstTicket !== null && n.entity_type === 'ticket' && n.entity_id === firstTicket
      ? { ...n, body: n.body.split('\nReview criteria (')[0] } : n), false, s.id);
    const prompt = [renderedTask ?? taskMessage + startingPoints, noticePrompt].filter(Boolean).join('\n\n');
    const dispatch = [renderedTask ?? given, noticePrompt].filter(Boolean).join('\n\n') || null;
    const firstPromptState = renderedTask === undefined ? s.first_prompt_state ?? 0 : 1;
    const startConvs = [...new Set<number>([...JSON.parse(s.prompt_convs || '[]'), ...convsOf(notices)])];
    // T-281: why this turn runs. A queued prompt with no recorded cause predates T-281 or came another way: `other`.
    const startWake = parseWake(mergeWake(s.prompt_wake, firstRun ? ['start'] : [],
      notices.length ? noticeWake(notices, s.id, n => this.addressed(s.staff_id, n)) : []));
    if (!startWake.length) startWake.push('other');
    const startedAt = now();
    h.db.run(`UPDATE sessions SET status='running', active_prompt=?, prompt=NULL, prompt_convs='[]', prompt_wake='[]', first_prompt_state=?, pause_now=0, interrupt_by=NULL, home_dir=?, updated_at=? WHERE id=?`, JSON.stringify({ text: dispatch, convs: startConvs, wake: startWake }), firstPromptState, home, startedAt, s.id);
    // Every notice this prompt carries, queued earlier or joining now: received once the runtime takes the prompt in.
    h.carryNotices(carriedBy(notices, s.id), s.id);
    const startNotices = h.db.all<{ id: number }>('SELECT id FROM notices WHERE carried_session=? AND received_at IS NULL', s.id).map(n => n.id);
    return { home, prompt, dispatch, firstPromptState, firstRun, startConvs, startWake, startedAt, startNotices };
  }

  private async doRunTurn(sessionId: number, onCompleted?: () => void): Promise<void> {
    const h = this.h;
    let aborted = false;
    const coordinated = hasProviderEntry(h), entryAbort = new AbortController();
    const entryAttempt = Symbol('provider attempt');
    if (coordinated) this.entryAttempts.set(sessionId, entryAttempt);
    this.running.set(sessionId, { abort: () => { aborted = true; entryAbort.abort(); } });
    let s = h.session(sessionId);
    const me: Staff = h.staff(s.staff_id), tag = `[S-${sessionId} @${me.handle}]`;
    let prepared: ReturnType<Host['claimTurn']> | undefined, refusal: string | null = null;
    try {
      prepared = h.db.tx(() => {
        s = h.session(sessionId);
        // T-266: the durable boundary for the global pause. host_pause commits in its own BEGIN IMMEDIATE transaction, so a turn is
        // claimed only if no pause committed first; one committed after this is a turn already in progress, which finishes.
        if (s.status !== 'queued' || this.held()) return;
        // T-234: a session that resolves its account now (not pinned at queue time) never starts on a disabled one,
        // nor on a substitute. It stays queued with its input and its notices stay pending; the reason is reported below.
        // Eligibility and pinning share this claim's BEGIN IMMEDIATE transaction, serialized with account disabling: either the
        // enabled account is pinned first (and a later disable reports this live session), or the disable wins and we refuse.
        if (!s.account_id && !s.runtime) {
          const pos = s.position_id ? h.position(s.position_id) : undefined;
          refusal = h.runtimeAccountRefusal(me, pos);
          if (refusal) return;
          const rt = h.runtimeFor(me, pos), account = rt.account ?? h.defaultAccount();
          if (account) {
            h.db.run('UPDATE sessions SET account_id=?, model=?, runtime=? WHERE id=?', account.id, rt.model, rt.provider, s.id);
            s = h.session(sessionId);
          }
        }
        try {
          h.importedSessionCwd(s);
          if (s.import_pending) h.validateImportProfile(s, this.accountOf(s));
          else if (s.import_fork) h.validateImportProfile(s, h.dispatchTarget(s).account);
        } catch (error) { refusal = (error as Error).message; return; }
        const claimed = this.claimTurn(s, me, tag);
        // A session that starts settles any earlier start failure: this one never passes through queuePrompt again.
        if (h.staff(me.id).start_error !== null) h.db.run('UPDATE staff SET start_error=NULL, start_error_at=NULL WHERE id=?', me.id);
        return claimed;
      });
    } catch (error) {
      this.running.delete(sessionId);
      this.entryAttempts.delete(sessionId);
      if (error instanceof StartupGuidanceError) return this.blockOnGuidance(s, me, tag, error.message);
      throw error;
    }
    // T-222 surface, written after the claim transaction has ended: once-per-reason log plus staff.start_error for the agent page.
    if (refusal) this.reportStartFailure(me.id, `S-${sessionId} is waiting: ${refusal}`);
    else if (prepared) this.startFailures.delete(me.id);
    if (!prepared) { this.running.delete(sessionId); this.entryAttempts.delete(sessionId); return; }
    const { home, dispatch, firstPromptState, firstRun, startConvs, startedAt, startNotices } = prepared;
    // The runtime's acceptance of this turn's prompt delivers what it carries; a runtime that cannot say when (Gemini, a
    // coordinated entry) is taken to have it once the turn ends without handing the prompt back.
    let startReceived = false, startRef: NoticeRef | null = null;
    const receivedStart: Received = ref => {
      if (startReceived) return;
      startReceived = true;
      try { h.receiveNotices(startNotices, sessionId, ref); }
      catch (e) { this.opts.log(`${tag} could not record notice delivery: ${(e as Error).message}`); }   // bookkeeping only
    };
    let { prompt } = prepared;
    const startWake: WakeCause[] = [...prepared.startWake];
    this.turnConvs.set(sessionId, new Set(startConvs));
    // Account, runtime and model are fixed when a session first runs: its transcript lives with that sign-in, so a resume must use the same one.
    if (firstRun) {
      if (h.switchState(s).from_session !== undefined && s.runtime) {
        // Handover starts fresh natively, but inherits the source's execution settings before explicit target options apply.
        h.db.run('UPDATE sessions SET token=? WHERE id=?', randomBytes(24).toString('hex'), sessionId);
      } else {
        // A disconnected/company-seeded session may already have a validated fixed execution tuple.
        const rt = s.account_id && s.runtime
          ? { account: h.account(s.account_id), model: s.model, provider: s.runtime }
          : h.runtimeFor(me, s.position_id ? h.position(s.position_id) : undefined);
        const account = rt.account ?? h.defaultAccount();
        h.db.run('UPDATE sessions SET model=?, account_id=?, runtime=?, token=? WHERE id=?', rt.model, account?.id ?? null, rt.provider, randomBytes(24).toString('hex'), sessionId);
      }
      h.emit({ type: 'session.started', entity: ['session', sessionId], actor: me.id, lazyForManagers: true, summary: `S-${sessionId} started for @${me.handle}${s.ticket_id ? ` on T-${s.ticket_id}` : ''}` });
    }
    s = h.session(sessionId);
    // T-7: a model or account change waiting for this turn (or a handover's target, on a successor's first turn)
    try {
      const note = await this.applySwitch(s, home, me);
      if (note) {
        prompt = `${note}\n\n${prompt}`;
        startWake.push('switch');
        // Durable before any provider call, on every path: a restart from here on requeues with the switch cause (review T-281 r1).
        const active = h.session(sessionId).active_prompt;
        if (active) h.db.run('UPDATE sessions SET active_prompt=? WHERE id=?', JSON.stringify({ ...JSON.parse(active), wake: startWake }), sessionId);
      }
    } catch (e) {
      this.opts.log(`${tag} could not switch: ${(e as Error).message}`);
      this.transcript(sessionId, `SWITCH FAILED ${(e as Error).message}`);
      h.db.tx(() => {
        const state = h.switchState(h.session(sessionId)), requester = state.pending?.by;
        h.setSwitchState(sessionId, { ...state, pending: undefined });
        h.emit({ type: 'session.switch_failed', entity: ['session', sessionId], urgent: true,
          notify: [...new Set([...h.managersOf(me).map(m => m.id), ...(requester ? [requester] : [])])],
          summary: `S-${sessionId} (@${me.handle}) could not switch and carries on as it was: ${(e as Error).message}` });
      });
    }
    s = h.session(sessionId);
    const account = s.account_id ? h.account(s.account_id) : null;
    // A native session is resumed only in the profile its last turn ran in: one queued meanwhile (a revival, a wake) whose account
    // now points elsewhere continues in a new native session there, carrying its history.
    if (account && s.native_profile && s.sdk_session_id && !s.import_pending && nativeSessionProfile(account) !== s.native_profile) {
      const note = this.rebindProfile(s, account);
      if (note) { prompt = `${note}\n\n${prompt}`; s = h.session(sessionId); }
    }
    const hasUnreadBroadcast = h.db.get(
      'SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.read_at IS NULL AND e.type=? LIMIT 1',
      me.id, BROADCAST_TYPE);
    // T-8: enforced per turn on the host's own backends; the agent hears of a change once, appended to the turn it takes effect in
    // (like the broadcast hint). The coordinated provider contract carries no network setting, so such turns neither apply nor
    // announce it; the Roles editor, position_define and the person card say it is not applied (NETWORK_NOT_APPLIED).
    const sandbox = this.sessionSandbox(s);
    const network = coordinated ? undefined : this.network(s, sandbox);
    const networkLine = network && networkNotice(s.network_told, network);
    const workspace = this.workspace(s);
    const reportedWorkdirs = JSON.stringify(workspace.additionalWorkdirs);
    const workdirsLine = reportedWorkdirs !== (s.workdirs_told ?? '[]')
      ? `[Project, worker and session write folders for this turn: ${reportedWorkdirs}. Home and other grants are separate.]` : '';
    const providerPrompt = (hasUnreadBroadcast
      ? prompt + '\n\n[There are unread announcements in your Inbox. Use inbox(broadcasts_only=true, mark_read=true) to read them. No acknowledgement or reply is expected.]'
      : prompt) + (networkLine ? '\n\n' + networkLine : '') + (workdirsLine ? '\n\n' + workdirsLine : '');
    this.opts.log(`${tag} turn ${s.turns + 1} (${s.runtime ?? 'claude'}${s.model ? ` ${s.model}` : ''}${account ? `, ${account.name}` : ''})${` ← ${prompt.split('\n')[0].slice(0, 120)}`}`);
    this.transcript(sessionId, `PROMPT ${providerPrompt}`);
    try {
      const workspace = this.workspaceView(sessionId, sandbox);
      this.opts.log(`${tag} ${workspace.backend} configured write roots: ${JSON.stringify(workspace.writableDirectories)}`);
      this.transcript(sessionId, `CONFIGURED WORKDIRS ${JSON.stringify(workspace)}`);
      if (s.runtime === 'codex' && !coordinated) {
        this.opts.log(`${tag} ${codexSandboxNotice(sandbox)}`);
        this.transcript(sessionId, codexSandboxNotice(sandbox));
      }
    } catch { this.opts.log(`${tag} configured workdir report unavailable`); } // diagnostics must not strand a running turn

    let out: Outcome;
    let initialCarried = false;
    let invalidExecution: string | undefined;
    try {
      h.validateSessionExecution(s);
      h.validateImportProfile(s, account);
    } catch (e) { invalidExecution = (e as Error).message; }
    const turnModel = h.quotaModel(s.runtime, s.model, h.switchState(s).backend_default);
    if (invalidExecution) {
      // No provider saw this work. Retain it for recovery and do not automatically retry an incompatible execution tuple.
      out = { error: invalidExecution, retryable: false, unanswered: [prompt], unansweredConvs: startConvs };
      initialCarried = true;
    } else if (h.accountPause(account, turnModel)) {
      // A hold may arrive after claim, or a failed switch may leave the turn on its held source.
      out = { error: 'aborted by host', unanswered: [prompt], unansweredConvs: startConvs };
      initialCarried = true;
    } else try {
      const { value, default_effort, unsupported } = h.sessionEffort(s);
      if (unsupported && this.reportedEffortFallback.get(s.id) !== unsupported) {
        this.reportedEffortFallback.set(s.id, unsupported);
        this.opts.log(`${tag} effort "${unsupported}" unavailable for ${s.model ?? 'the active model'}; using runtime default`);
      } else if (!unsupported) this.reportedEffortFallback.delete(s.id);
      const turn: Turn = { s, me, prompt: providerPrompt, home, cwd: h.importedSessionCwd(s) ?? home, account, tag, network, sandbox, effort: value ?? undefined, workspace, received: receivedStart };
      if (s.runtime === 'gemini' && !coordinated) startRef = { runtime: 'gemini', seq: this.records.recordSeq(sessionId), d: randomUUID() };
      // Where this turn's native session lives, so a revival reopens the session only while its account still points there.
      if (account) h.db.run('UPDATE sessions SET native_profile=? WHERE id=?', nativeSessionProfile(account), sessionId);
      // Publish the effort sent to the runtime with the active prompt. Later configuration edits apply to the next turn.
      if (coordinated || !aborted) {
        h.db.run('UPDATE sessions SET active_prompt=? WHERE id=?', JSON.stringify({
          text: coordinated ? prompt : dispatch, convs: startConvs, wake: startWake, effort: { value, default_effort },
        }), sessionId);
      }
      if (coordinated) {
        let result: EntryResult<Outcome>;
        if (aborted || !account || !s.runtime || !s.model) result = { kind: 'denied', reason: 'Stopped or unresolved execution tuple' };
        else if (s.runtime === 'gemini') result = { kind: 'denied', reason: 'The coordinated provider contract has no Gemini runtime' };
        else result = await enterProviderTurn(h, {
          company: h.context.id, companyHome: h.context.home, request: `S-${s.id}:turn-${s.turns + 1}`,
          reason: 'turn', session: s.id, turn: s.turns + 1, account: account.id, runtime: s.runtime,
          model: s.model, effort: turn.effort, home, prompt: providerPrompt, workdirs: workspace.writableDirectories,
        }, { signal: entryAbort.signal, onLive: live => {
          if (typeof live?.abort !== 'function' || (live.steer !== undefined && typeof live.steer !== 'function'))
            throw Error('Invalid coordinated runtime control');
          if (entryAbort.signal.aborted || this.entryAttempts.get(sessionId) !== entryAttempt) { live.abort(); return; }
          this.running.set(sessionId, { abort: () => { aborted = true; entryAbort.abort(); live.abort(); },
            // The coordinated contract reports acceptance only as the steer's result, with no record placement.
            steer: live.steer ? (text, urgent, asPrompt, convs, took) => this.entryAttempts.get(sessionId) === entryAttempt && !entryAbort.signal.aborted
              ? live.steer!(text, urgent, asPrompt, convs).then(ok => { if (ok) took?.(null); return ok; }) : Promise.resolve(false) : undefined });
        } });
        if (result.kind !== 'completed') {
          await Promise.all(this.deliveries.get(sessionId) ?? []);
          h.db.tx(() => {
            if (result.kind === 'denied') {
              const current = h.session(sessionId), queued = current.prompt;
              const convs = [...new Set([...startConvs, ...JSON.parse(current.prompt_convs || '[]') as number[]])];
              h.db.run(`UPDATE sessions SET status='queued', active_prompt=NULL, prompt=?, prompt_convs=?, prompt_wake=?, error=?, updated_at=? WHERE id=?`,
                [prompt, queued].filter(Boolean).join('\n\n'), JSON.stringify(convs), mergeWake(startWake, queued ? current.prompt_wake : null), result.reason, now(), sessionId);
              // No admission/runtime exposure: claims are replayable, not acknowledged.
              h.db.run('UPDATE notices SET claimed_session=NULL WHERE claimed_session=?', sessionId);
            } else {
              // Unknown start remains running/active with claims intact. No automatic recovery/retry.
              h.db.run('UPDATE sessions SET error=?, updated_at=? WHERE id=?', result.reason, now(), sessionId);
            }
          });
          this.deliveries.delete(sessionId); this.turnConvs.delete(sessionId); this.running.delete(sessionId); this.entryAttempts.delete(sessionId);
          return; // No turn ledger, count increment, acknowledgement or capacity release.
        }
        out = result.value; // Application result only; authority release is absent here.
      } else out = aborted ? { error: 'aborted by host' } : await (s.runtime === 'codex' ? this.runCodex(turn) : s.runtime === 'gemini' ? this.runGemini(turn) : this.runClaude(turn));
    } catch (e) {
      if (coordinated) {
        // Any failure after entering this boundary is uncertain, not a retry or acknowledgement.
        try { h.db.run('UPDATE sessions SET error=?, updated_at=? WHERE id=?', 'Coordinated entry/bookkeeping uncertain', now(), sessionId); }
        finally { this.deliveries.delete(sessionId); this.turnConvs.delete(sessionId); this.running.delete(sessionId); this.entryAttempts.delete(sessionId); }
        return;
      }
      out = { error: (e as Error).message, ...(isTransientError((e as Error).message) ? { transient: true as const } : {}) };
    }
    // Complete claim-to-queue transfers before committing this turn's acknowledgements.
    try { await Promise.all(this.deliveries.get(sessionId) ?? []); }
    catch (error) {
      if (!coordinated) throw error;
      try { h.db.run('UPDATE sessions SET error=?, updated_at=? WHERE id=?', 'Coordinated delivery handoff uncertain', now(), sessionId); }
      finally { this.deliveries.delete(sessionId); this.turnConvs.delete(sessionId); this.running.delete(sessionId); this.entryAttempts.delete(sessionId); }
      return; // Failed claim-to-queue transfer must not become acknowledgement.
    }
    this.deliveries.delete(sessionId);
    let interruptedBy = this.running.get(sessionId)?.interruptedBy;
    this.running.delete(sessionId);
    this.entryAttempts.delete(sessionId);
    // Detect a raw usage limit before shutdown replaces the runtime error.
    if (out.error && !out.limited && isLimitError(out.error)) out.limited = { reason: out.error.replace(/^.*?(you'?ve hit|usage limit|rate limit)/i, '$1').slice(0, 160) };
    // Shutdown can start before the scheduler sees a stop. Retain only separate steers if
    // the outcome transaction finds a request after restart bookkeeping prepared a replay.
    const steers = { unanswered: out.unanswered, unansweredConvs: out.unansweredConvs };
    const interruptedDuringStop = this.stopping && !!out.error;
    if (this.stopping && !h.session(sessionId).end_requested) out = { ...out, error: 'aborted by host', restarting: true };
    if (this.pausing.delete(sessionId) && out.error === 'aborted by host') out.paused = true;
    // An explicit stop discards the active input even before SDK initialization or during shutdown.
    if (interruptedBy && !h.session(sessionId).end_requested)
      out = { ...out, interrupted: true, error: 'aborted by host', limited: undefined, paused: false };
    // T-43 review: a host abort (Pause now, host stop) before the runtime established a resumable session would lose what the
    // turn was given, since the prompt was cleared when it started: carry it into the requeue, as the limit branch below does.
    if (!out.interrupted && !initialCarried && out.error === 'aborted by host' && dispatch && (interruptedDuringStop || !h.session(sessionId).sdk_session_id)) {
      out.unanswered = [dispatch, ...(out.unanswered ?? [])]; out.unansweredConvs = [...startConvs, ...(out.unansweredConvs ?? [])];
      initialCarried = true;
    }
    const allConvs = [...this.turnConvs.get(sessionId) ?? []];
    this.turnConvs.delete(sessionId);
    if (out.limited) {
      try {
        const acct = this.accountOf(h.session(sessionId));
        if (acct) this.pauseFor(acct, out.limited, me);
        // the turn never got going in the runtime: what it was given must not be lost
        if (!initialCarried && (out.limited.initialUnanswered || !h.session(sessionId).sdk_session_id)) {
          out.unanswered = [prompt, ...(out.unanswered ?? [])]; out.unansweredConvs = [...startConvs, ...(out.unansweredConvs ?? [])]; initialCarried = true;
        }
      } catch (e) { this.opts.log(`${tag} could not pause the account: ${(e as Error).message}`); }
    }
    if (!out.interrupted && firstPromptState === 1 && !initialCarried && out.error && !h.session(sessionId).sdk_session_id) {
      out.unanswered = [prompt, ...(out.unanswered ?? [])];
      out.unansweredConvs = [...startConvs, ...(out.unansweredConvs ?? [])];
      initialCarried = true;
    }
    // A target that rejected the seed also missed the active prompt. Retry both on the same Headcount session.
    if (!out.interrupted && !initialCarried && out.error && h.switchState(h.session(sessionId)).seed) {
      out.unanswered = [dispatch || 'Continue.', ...(out.unanswered ?? [])];
      out.unansweredConvs = [...startConvs, ...(out.unansweredConvs ?? [])];
      initialCarried = true;
    }
    // A saved native id does not prove the model consumed its input. Prefer duplicate delivery over loss.
    if (!initialCarried && out.transient && out.error !== 'aborted by host' && !out.limited) {
      out.unanswered = [...(out.unanswered ?? []), dispatch || 'Continue.'];
      out.unansweredConvs = [...(out.unansweredConvs ?? []), ...startConvs];
      initialCarried = true;
    }
    const nextFirstPromptState = firstPromptState === 1 && !initialCarried ? 2 : firstPromptState;
    // T-41: steers the turn never answered are requeued as text (afterTurn), so their conversations go with them to the next turn
    // and are not charged to this one, unless this turn also handled something else from them (its own prompt, or a steer it answered).
    const carried = [...new Set(out.unansweredConvs ?? [])];
    const handled = new Set([...(h.session(sessionId).sdk_session_id ? startConvs : []), ...(out.answeredConvs ?? [])]);
    const convs = allConvs.filter(c => !carried.includes(c) || handled.has(c));
    // T-41: the turn's spend goes on the ledger whatever happens to the session next. Bookkeeping only: a failure here is logged
    // and never changes what happens to the session.
    let cost = 0, ledgerId: number | null = null;
    try {
      const cur = h.session(sessionId);
      let spend = NO_SPEND, mark: Totals | null = cur.usage_mark ? JSON.parse(cur.usage_mark) : null;
      if (cur.runtime === 'codex' || cur.runtime === 'gemini') spend = out.spend ?? NO_SPEND;
      else ({ spend, mark } = claudeTurnSpend(out.totals, mark, cur.cost_usd));
      cost = spend.cost_usd ?? 0;
      h.db.tx(() => {
        h.db.run('UPDATE sessions SET usage_mark=?, cost_usd=cost_usd+? WHERE id=?', mark ? JSON.stringify(mark) : null, cost, sessionId);
        ledgerId = h.recordTurn(cur, spend, convs, { started_at: startedAt, wake: startWake, cache: out.cache });
      });
    } catch (e) { this.opts.log(`${tag} could not record the turn's spend: ${(e as Error).message}`); }
    if (out.quotaCluster != null) try { this.quota.end(out.quotaCluster, ledgerId); }
      catch (e) { this.opts.log(`${tag} could not close the turn's quota cluster: ${(e as Error).message}`); }
    // T-8: only a turn that completed has shown the agent its network line; a failed one announces it again next time
    if (workdirsLine && !out.error) h.db.run('UPDATE sessions SET workdirs_told=? WHERE id=?', reportedWorkdirs, sessionId);
    if (network && network.label !== s.network_told && !out.error) try { h.db.run('UPDATE sessions SET network_told=? WHERE id=?', network!.label, sessionId); }
    catch (e) { this.opts.log(`${tag} could not record the network notice: ${(e as Error).message}`); }
    // What happens to the session is decided once, before anything is written, by afterTurn(). The normal path applies it with
    // its events and logs; if that throws part-way, the catch re-applies the same decision's status/prompt/error (T-33 review).
    let decision: Decision | undefined;
    const decide = (outcome: Outcome, row: Session) => {
      if (outcome.restarting && !outcome.interrupted && row.interrupt_by && !row.end_requested) {
        interruptedBy = h.staff(row.interrupt_by).handle;
        return afterTurn({ ...steers, interrupted: true }, row);
      }
      return afterTurn(outcome, row, row.error ? this.outageState(sessionId).attempts : 0, !!h.switchState(row).seed);
    };
    // Retry history joins upstream's state/input/claim/successor transaction, including recovery.
    const recordRetry = (d: Decision, row: Session) => {
      if ((d.kind === 'hold' || d.kind === 'retry') && !row.error && this.outageState(sessionId).attempts)
        h.emit({ type: 'session.recovered', entity: ['session', sessionId], actor: me.id, summary: `S-${sessionId} previous runtime error had recovered before this turn` });
      const type = d.kind === 'hold' ? 'session.held' : d.kind === 'retry' ? 'session.retried' : !out.error && row.error ? 'session.recovered' : null;
      const publicError = d.error;
      if (type) h.emit({ type, entity: ['session', sessionId], actor: me.id,
        summary: `S-${sessionId} (@${me.handle}) ${d.kind === 'hold' ? 'held after runtime outage' : d.kind === 'retry' ? 'retrying runtime error' : 'recovered'}${publicError ? `: ${publicError}` : ''}` });
    };
    // T-41: conversations travel with whatever prompt the decision leaves queued: those queued meanwhile plus the unanswered steers'
    const convsFor = (d: Decision, row: Session) => {
      const extra = d.kind === 'interrupted' ? steers.unansweredConvs ?? [] : carried;
      return d.prompt ? [...new Set([...JSON.parse(row.prompt_convs || '[]') as number[], ...extra])] : [];
    };
    // T-281: causes travel the same way: those of prompts queued meanwhile, plus why the host carried anything of this turn over
    const wakeFor = (d: Decision, row: Session) => !d.prompt ? '[]' : mergeWake(row.prompt ? row.prompt_wake : null,
      d.prompt !== row.prompt ? [out.paused ? 'pause_resume' : 'requeue', ...(initialCarried && d.kind !== 'interrupted' ? startWake : [])] : []);
    // Notice delivery follows the text. A prompt not handed back was taken, unless a stop discarded it (those notices leave the
    // session's list). Claimed steers the runtime never took in ride in the decision's prompt, so they wait on it.
    const settleNotices = (d: Decision) => {
      if (d.kind === 'interrupted' && !startReceived)
        h.db.run(`UPDATE notices SET carried_session=NULL WHERE id IN (${startNotices.map(() => '?').join(',') || 'NULL'}) AND received_at IS NULL`, ...startNotices);
      else if (!initialCarried) receivedStart(startRef);
      if (d.prompt) h.db.run('UPDATE notices SET carried_session=? WHERE claimed_session=? AND received_at IS NULL', sessionId, sessionId);
    };
    const carryToStandingSuccessor = (d: Decision, row: Session, conversations: number[]) => {
      if (d.kind !== 'fail' || !d.prompt || !h.seatsOf(me.id).some(x => x.kind === 'standing')) return;
      try {
        // The same transaction retires the old row and preserves the prepared input on its successor.
        const successor = h.queuePrompt(me.id, d.prompt, { conversations, wake: [...parseWake(wakeFor(d, row)), 'requeue'] });
        h.moveCarriedNotices(sessionId, successor);   // what the prompt carries waits on the session that now holds it
        if (nextFirstPromptState === 1) h.db.run('UPDATE sessions SET first_prompt_state=1 WHERE id=?', successor);
      } catch (error) {
        // Account selection fails before inserting a successor. The failed row retains its prepared input.
        if (!(error instanceof RoleAccountUnavailableError)) throw error;
        this.opts.log(`${tag} could not queue a successor: ${error.message}`);
        this.reportStartFailure(me.id, error.message);
      }
    };
    try {
      const { unanswered = [] } = out;
      const { kind, status, error } = h.db.tx(() => {
        s = h.session(sessionId);
        const d = decide(out, s);
        decision = d;
        const nextConvs = convsFor(d, s);
        h.db.run(`UPDATE sessions SET active_prompt=NULL, status=?, prompt=?, prompt_convs=?, prompt_wake=?, first_prompt_state=?, error=?, pause_now=0, interrupt_by=NULL, turns=turns+1, updated_at=?, ended_at=CASE WHEN ?='failed' THEN ? ELSE ended_at END WHERE id=?`,
          d.kind === 'finish' ? 'running' : d.status, d.prompt, JSON.stringify(nextConvs), wakeFor(d, s), d.kind === 'interrupted' ? 2 : nextFirstPromptState, d.error, now(), d.status, now(), sessionId);   // finish() itself closes the session
        settleNotices(d);
        this.h.db.run('UPDATE notices SET delivered_at=?, read_at=?, claimed_session=NULL WHERE claimed_session=?', now(), now(), sessionId);
        carryToStandingSuccessor(d, s, nextConvs);
        recordRetry(d, s);
        return d;
      });
      const publicError = error;
      if (kind !== 'interrupted' && unanswered.length) this.transcript(sessionId, `REQUEUED ${unanswered.length} steered message(s) the turn never answered`);
      const managers = h.managersOf(me).map(m => m.id);
      if (kind === 'interrupted') {
        this.transcript(sessionId, 'TOOL Turn interrupted by @' + interruptedBy);
        this.opts.log(`${tag} stopped mid-turn on request; idle`);
      } else if (kind === 'requeue' && out.paused) {
        this.transcript(sessionId, 'PAUSED mid-turn; requeued to carry on when resumed');
        this.opts.log(`${tag} paused mid-turn; waits for resume`);
      } else if (kind === 'retry') {
        this.transcript(sessionId, `RETRY after error: ${error}`);
        this.opts.log(`${tag} error, resuming once: ${publicError}`);
      } else if (kind === 'hold') {
        this.transcript(sessionId, `HELD after runtime outage: ${error}`);
        this.opts.log(`${tag} held after outage; retry in ${outageDelay(sessionId, this.outageState(sessionId).attempts)}ms: ${publicError}`);
      } else if (kind === 'limited') {
        this.transcript(sessionId, `HELD the account reached its usage limit: ${out.limited?.reason ?? ''}`);
        this.opts.log(`${tag} held: account at its usage limit`);
      } else if (kind === 'fail') {
        h.emit({ type: 'session.failed', entity: ['session', sessionId], actor: me.id, urgent: true, notify: managers,
          summary: `S-${sessionId} (@${me.handle}${s.ticket_id ? `, T-${s.ticket_id}` : ''}) failed: ${publicError}` });
        if (s.ticket_id) h.noteTicket(s.ticket_id, me.id, `Session S-${sessionId} failed: ${publicError}`.slice(0, 240));
        this.opts.log(`${tag} FAILED: ${publicError}`);
      } else if (kind === 'finish') {
        this.finish(h.session(sessionId));
        this.opts.log(`${tag} ended: ${s.summary ?? ''}`);
      } else if (kind === 'idle') this.opts.log(`${tag} ${status}${cost ? ` ($${cost.toFixed(3)})` : ''}`);
      // A completed application turn is enough to settle the dormant pilot fixture. It is not process-tree proof.
      if (!this.stopping && out.completedNormally && !out.error && !out.limited) onCompleted?.();
    } catch (e) {
      this.opts.log(`${tag} bookkeeping after the turn failed: ${(e as Error).stack}`);
      // The same decision, re-applied if the session row was never moved on. If no decision was reached, the state can't be
      // trusted to decide on: fail the session, keeping what was waiting for it.
      try {
        const cur = h.session(sessionId);
        if (cur.status === 'running') {
          const d = decision ?? decide({ ...out, error: out.error ?? 'bookkeeping after the turn failed', retryable: false }, cur);
          const nextConvs = convsFor(d, cur);
          h.db.tx(() => {
            h.db.run(`UPDATE sessions SET active_prompt=NULL, status=?, prompt=?, prompt_convs=?, prompt_wake=?, first_prompt_state=?, error=?, interrupt_by=NULL, ended_at=CASE WHEN ? IN ('failed','done') THEN ? ELSE ended_at END WHERE id=?`,
              d.status, d.prompt, JSON.stringify(nextConvs), wakeFor(d, cur), d.kind === 'interrupted' ? 2 : nextFirstPromptState, d.error, d.status, now(), sessionId);
            settleNotices(d);
            h.db.run('UPDATE notices SET delivered_at=?, read_at=?, claimed_session=NULL WHERE claimed_session=?', now(), now(), sessionId);
            carryToStandingSuccessor(d, cur, nextConvs);
            recordRetry(d, cur);
          });
        }
      } catch { /* nothing more to do */ }
    }
  }

  /** A turn in Claude Code, through the Agent SDK. The harness tools are served in-process. */
  private async runClaude({ s, me, prompt, home, cwd = home, account, tag, effort, workspace = this.workspace(s), sandbox = this.sessionSandbox(s), network = this.network(s, sandbox), received }: Turn): Promise<Outcome> {
    const h = this.h, sessionId = s.id, ac = new AbortController();
    const heads = new McpHeadCalls(), toolStop = new AbortController();
    const ctx: Ctx = { h, staffId: me.id, sessionId, home, heads };
    const server = createSdkMcpServer({
      name: 'harness',
      tools: toolsFor(h, me.id).map(t => sdkTool(t.name, t.description, t.shape, async (args, extra) => {
        try {
          const request = (extra as { signal?: AbortSignal } | undefined)?.signal;
          const signal = request ? AbortSignal.any([toolStop.signal, request]) : toolStop.signal;
          const content = await callToolContentWaiting({ ...ctx, signal }, t.name, args);   // attachment_view returns an image block
          this.transcript(sessionId, toolLog(t.name, args));
          return { content };
        } catch (e) {
          if (!(e instanceof HarnessError)) this.opts.log(`${tag} tool ${t.name} crashed${t.name === 'broadcast_notice' ? '' : `: ${(e as Error).stack}`}`);
          this.transcript(sessionId, toolLog(t.name, args, e));
          return { content: [{ type: 'text' as const, text: (e as Error).message }], isError: true };
        }
      })),
    });

    // Input stays open for the whole turn so that messages can be handed to the agent while it works. Claude Code
    // echoes each message back when it takes it in; the turn is over when a result arrives with nothing left unread.
    // Each message carries a uuid, and every result lists the uuids it consumed, so a steered message that no result
    // ever took (the run failed or was stopped first) is handed back to be requeued rather than lost (T-33).
    const queue: SDKUserMessage[] = [];
    let wake: (() => void) | undefined, closed = false, unread = 0;
    let rejected: SDKRateLimitInfo | undefined;   // a usage limit the runtime reported refusing this turn
    const sent = new Map<string, { urgent: boolean; asPrompt?: string; convs?: number[]; received?: Received }>(), replayed = new Set<string>(), answered = new Set<string>();
    const push = (text: string, priority?: 'now' | 'next', asPrompt?: string, convs?: number[], received?: Received) => {
      unread++;
      const uuid = randomUUID();
      sent.set(uuid, { urgent: priority === 'now', asPrompt, convs, received });
      queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid, ...(priority ? { priority } : {}) } as SDKUserMessage);
      wake?.();
      return uuid;
    };
    const close = () => { closed = true; wake?.(); };
    // T-266: a steered message is handed to Claude Code only when the generator yields it, and the SDK has taken it once it asks for
    // the next input (for-await: the loop body, including its write to the CLI, completes first). The hold is checked at the yield; a
    // message withheld because a pause committed after it was queued is never shown to the agent: it stays in `sent` unanswered, so
    // the turn hands it back and afterTurn requeues it as the next turn, which waits for the resume. A message that passed the check
    // is in flight until the SDK takes it; the host does not confirm a pause while any handoff is in flight (see tick), so a pause is
    // never reported in effect while a message can still reach an agent.
    const withheld = new Set<string>();
    let completedNormally = false;
    let settled = false;   // a successful result arrived while messages were still unread
    let stopping = false;  // the host is stopping this turn: nothing more is handed to the runtime
    const held = () => this.held();
    const handoffs = this.handoffs, mine = new Set<object>();
    async function* input(): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        while (queue.length) {
          const next = queue.shift()!;
          if (!sent.get(next.uuid!)?.asPrompt) { yield next; continue; }
          if (held() || stopping) {
            withheld.add(next.uuid!); unread = Math.max(0, unread - 1);
            if (settled && unread === 0) close();   // the turn was only waiting for this message
            continue;
          }
          const handoff = {};
          handoffs.add(handoff); mine.add(handoff);
          try { yield next; } finally { handoffs.delete(handoff); mine.delete(handoff); }
        }
        if (closed) return;
        await new Promise<void>(r => { wake = r; });
      }
    }
    // settingSources stays empty (D-71): standing guidance arrives in the system prompt (buildSystemPrompt), not from home files.
    const initial = push(prompt, undefined, undefined, undefined, received);
    // A host stop (restart, Pause now, Stop turn) first asks Claude Code to interrupt the turn. Aborting at once ends its stdin, but
    // on Windows the SDK kills the process only seconds later; meanwhile the model keeps calling tools, and every permission check
    // that can no longer be answered comes back as "The user doesn't want to take this action right now. STOP...", which the
    // resumed agent reads as a person's refusal. The abort still follows if the interrupt fails or the turn does not end in time.
    let run: ReturnType<typeof query> | undefined, stopTimer: ReturnType<typeof setTimeout> | undefined;
    const hardStop = () => { ac.abort(); close(); };
    this.running.set(sessionId, {
      abort: () => {
        if (stopping) return;
        stopping = true;
        toolStop.abort();
        if (typeof run?.interrupt !== 'function') return hardStop();
        stopTimer = setTimeout(hardStop, this.opts.claudeInterruptGraceMs ?? CLAUDE_INTERRUPT_GRACE_MS);
        // cancelQueued (accepted by the installed SDK, not yet in its types): messages Claude Code has read but not started must not
        // start a turn once input closes. They are unanswered, so the host requeues them.
        (run.interrupt as (o?: { cancelQueued?: boolean }) => Promise<unknown>).call(run, { cancelQueued: true }).catch(hardStop);
      },
      steer: async (text, urgent, asPrompt, convs, took) => { if (closed || stopping) return false; push(text, urgent ? 'now' : 'next', asPrompt, convs, took); return true; },
    });

    const accountEnvironment = accountProcessEnv(this.h, account);   // T-311: Gemini key variables withheld
    // Claude serves the harness tools in-process, so its CLI and shell get no HARNESS_* at all (T-303).
    const env = workerEnv(accountEnvironment.env, home), envError = accountEnvironment.error;
    let error = envError, totals: Totals | undefined;
    const cacheTap = new ClaudeCacheTap();
    try {
      if (error) throw new Error(error);
      if (s.import_pending && s.import_source && !s.sdk_session_id) {
        h.validateImportProfile(s, s.account_id ? h.account(s.account_id) : null);
        const nid = await (this.backends.forkClaude ?? forkClaudeSession)(env, s.import_source, cwd);
        const added = this.records.importClaude(sessionId, nid, env.CLAUDE_CONFIG_DIR || this.profileDir(s), cwd);
        if (!added) throw new Error('Claude Code created a fork but its history could not be read.');
        h.db.run('UPDATE sessions SET sdk_session_id=?, import_pending=0 WHERE id=?', nid, sessionId);
        // The fork was just written to this account's profile; that is where it is archived when the worker retires.
        if (account) recordNativeThread(h, { runtime: 'claude', thread: nid, session: sessionId, staff: s.staff_id, account });
        s = h.session(sessionId);
      }
      this.captureRecord(s);   // T-7: import missing native entries before resuming from the record
      run =(this.backends.query ?? this.claudeQuery)({
        prompt: input(),
        options: {
          cwd,
          additionalDirectories: cwd === home ? workspace.additionalDirectories : [...workspace.additionalDirectories, home],
          systemPrompt: { type: 'preset', preset: 'claude_code', append: buildSystemPrompt(h, s, this.opts.sharedWorkdirs, undefined, workspace.additionalWorkdirs) },
          mcpServers: { harness: server },
          canUseTool: this.policy(sessionId, workspace.additionalWorkdirs, cwd),
          // A hook, not canUseTool: Claude Code auto-allows read-only commands (e.g. `sleep`) without asking canUseTool.
          hooks: { PreToolUse: [{ hooks: [async (i) => noBackground(i)] }] },
          permissionMode: 'default',
          // Network off removes Claude's web tools. It does not restrict Bash networking on native Windows.
          disallowedTools: [...CLAUDE_BACKGROUND_TOOLS, ...(network.on ? [] : CLAUDE_WEB_TOOLS)],
          settingSources: [],                   // isolated: no user/project settings, memory files or extra MCP servers leak in
          model: h.quotaModel('claude', s.model, h.switchState(s).backend_default) ?? undefined,
          effort: effort as import('@anthropic-ai/claude-agent-sdk').Options['effort'],
          env,
          resume: s.sdk_session_id ?? undefined,
          // T-7: the harness's record is the transcript's durable copy: every entry is mirrored into it, and a resume is served from it
          sessionStore: this.records.claudeStore(sessionId) as never,
          // The SDK otherwise batches mirror frames until a result or size threshold. Store-backed resumes write
          // their native transcript under a temporary config directory, outside our configured-profile fallback.
          sessionStoreFlush: 'eager',
          abortController: ac,
          extraArgs: { 'replay-user-messages': null },
        },
      });
      for await (const m of run) {
        if (m.type === 'system' && m.subtype === 'init') {
          h.db.run('UPDATE sessions SET sdk_session_id=?, model=COALESCE(model, ?) WHERE id=?', m.session_id, m.model ?? null, sessionId);   // record the model actually in use
          // A session this turn created is written to this account's profile, where it is archived when the worker retires. A
          // resumed one keeps the profile that created it: a resume from the record can bring it into another profile, which is
          // not Headcount's to archive. An imported original is never Headcount's either.
          if (account && m.session_id !== s.sdk_session_id && m.session_id !== s.import_source)
            recordNativeThread(h, { runtime: 'claude', thread: m.session_id, session: sessionId, staff: s.staff_id, account });
          if (m.session_id !== s.sdk_session_id) try { this.records.recordMark(sessionId, { type: 'segment', runtime: 'claude', nid: m.session_id, model: m.model ?? s.model }); } catch { /* bookkeeping */ }
        }
        else if (m.type === 'user' && 'isReplay' in m && m.isReplay) {
          if (typeof m.message.content === 'string') { unread = Math.max(0, unread - 1); replayed.add(m.uuid); }
          // Claude Code echoes a message when it takes it in, and keeps the uuid it was given as the record entry's id.
          const x = sent.get(m.uuid);
          if (x?.received) { const took = x.received; x.received = undefined; took({ runtime: 'claude', uuid: m.uuid }); }
        }
        else if (m.type === 'rate_limit_event') {
          if (m.rate_limit_info.status === 'rejected') rejected = m.rate_limit_info;
          else rejected = undefined;
          if (m.rate_limit_info.status !== 'allowed') this.usageSoon();
        }
        else if (m.type === 'assistant') {
          cacheTap.assistant(m as never);   // T-281: first and last main-thread call
          for (const block of m.message.content as { type: string; text?: string; name?: string; input?: unknown }[]) {
            if (block.type === 'text' && block.text?.trim()) this.transcript(sessionId, `THINKS ${block.text.trim()}`);
            else if (block.type === 'tool_use' && !block.name?.startsWith('mcp__harness__')) this.transcript(sessionId, `USES ${block.name} ${JSON.stringify(block.input).slice(0, 400)}`);
          }
        } else if (m.type === 'result') {
          cacheTap.result(m as never);   // T-281: this result's main-loop 5m/1h cache-write split
          { const t = claudeTotals(m); if (usable(t)) totals = t; }   // running totals for the session: the latest real reading wins; an all-zero (crash) result never replaces one
          // The installed CLI lists user_message_uuids on every result, error results included (checked on SDK 0.3.341). Without the
          // field, everything echoed counts as consumed. That includes an interrupting urgent message, which is echoed before the
          // interrupted result, so steeredOff below would not match and the turn would be handled as an error (one retry, then failed).
          for (const u of m.user_message_uuids ?? replayed) answered.add(u);
          const failed = m.subtype !== 'success' || m.is_error;
          if (!failed && unread === 0) completedNormally = true;
          // An urgent ('now') message interrupts the turn in progress. If it lands before the model has produced anything, Claude Code
          // reports the interrupted turn as error_during_execution "[ede_diagnostic] result_type=user ... stop_reason=null"
          // (terminal_reason aborted_streaming/aborted_tools), then runs the message as a new turn. That is a steer, not a failure (T-33).
          const steeredOff = failed && m.subtype === 'error_during_execution' && !ac.signal.aborted && !stopping
            && (m.terminal_reason === 'aborted_streaming' || m.terminal_reason === 'aborted_tools')
            && [...sent].some(([u, x]) => x.urgent && !answered.has(u) && !withheld.has(u));
          if (steeredOff) this.transcript(sessionId, `INTERRUPTED by an urgent message; the turn continues on it`);
          else if (failed) { error = m.subtype === 'success' ? String(m.result).slice(0, 500) : `${m.subtype}${'errors' in m && m.errors?.length ? `: ${m.errors.join('; ')}` : ''}`; close(); }
          else if (unread === 0) close();        // otherwise a message arrived too late for this turn and Claude Code starts another on it
          else settled = true;
        }
      }
      if (ac.signal.aborted || stopping) error = 'aborted by host';   // whatever the stopped run reported last
    } catch (e) {
      // The CLI may emit a useful API result before throwing a generic nonzero-exit exception.
      error = ac.signal.aborted || stopping ? 'aborted by host' : error ?? (e as Error).message;
    } finally {
      clearTimeout(stopTimer);
      toolStop.abort();
      heads.close();
      close();
      for (const x of mine) handoffs.delete(x);   // the run is over: nothing of it is still on its way
    }
    const lost = [...sent].filter(([u, x]) => x.asPrompt && !answered.has(u)).map(([, x]) => x);
    const unanswered = lost.map(x => x.asPrompt!), unansweredConvs = lost.flatMap(x => x.convs ?? []);
    const answeredConvs = [...sent].filter(([u]) => answered.has(u)).flatMap(([, x]) => x.convs ?? []);
    const limitType = rejected?.rateLimitType;
    const window = rejected && (!rejected.limitScope && rejected.errorCode !== 'credits_required'
      && limitType && /^(five_hour|seven_day(?:_opus|_sonnet)?)$/.test(limitType) ? `claude:${limitType}` : null);
    const limited = error !== 'aborted by host' && ((rejected && !completedNormally) || isLimitError(error)) ? {
      until: rejected?.resetsAt ? new Date(rejected.resetsAt < 1e12 ? rejected.resetsAt * 1000 : rejected.resetsAt).toISOString() : undefined,
      reason: limitType ? `${LIMIT_NAMES[limitType] ?? limitType} limit` : error?.replace(/^.*?(you'?ve hit|usage limit|rate limit)/i, '$1').slice(0, 160) ?? 'usage limit reached',
      window,
      initialUnanswered: !answered.has(initial),
    } : undefined;
    return { error, ...(completedNormally ? { completedNormally: true as const } : {}), ...(isTransientError(error) ? { transient: true as const } : {}), totals, cache: cacheTap.done(), unanswered, unansweredConvs, answeredConvs, ...(envError ? { retryable: false as const } : {}), ...(limited ? { limited } : {}) };
  }

  /** A turn in Codex, through its app-server. The harness tools are served by a child process that proves which session it is. */
  private async runCodex({ s, me, prompt, home, cwd = home, account, tag, effort, workspace = this.workspace(s), sandbox = this.sessionSandbox(s), network = this.network(s, sandbox), received }: Turn): Promise<Outcome> {
    const h = this.h, sessionId = s.id, toml = (v: unknown) => JSON.stringify(v);
    const token = h.db.get<{ token: string }>('SELECT token FROM sessions WHERE id=?', sessionId)!.token;
    // Only the four variables the harness MCP child needs (env_vars below); its shells get none of them (T-303).
    const env = workerEnv(accountProcessEnv(h, account).env, home, {
      HARNESS_HOME: h.context.home, HARNESS_COMPANY: h.context.id, HARNESS_SESSION: String(sessionId), HARNESS_TOKEN: token });
    // the sandbox cannot write the user's npm cache; give npm one inside the worker's home
    env.npm_config_cache ??= join(home, '.npm-cache');
    // The profile this app-server writes threads to, so a thread created here is archived only there when its worker retires.
    const profile = account ? nativeSessionProfile(account) : null;
    const owned = (thread: string) => { if (account && profile) recordNativeThread(h, { runtime: 'codex', thread, session: sessionId, staff: s.staff_id, account, profile }); };
    const srv = (this.backends.codex ?? (options => new CodexServer(options)))({ env, config: [
      `mcp_servers.harness.command=${toml(process.execPath)}`,
      `mcp_servers.harness.args=${toml(['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'cli.ts'), 'mcp'])}`,
      `mcp_servers.harness.env_vars=${toml(['HARNESS_HOME', 'HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN'])}`,
      'mcp_servers.harness.default_tools_approval_mode="approve"',
      'mcp_servers.harness.startup_timeout_sec=60',
      // T-303: shell commands never see the company selection or session credentials the MCP child is given
      `shell_environment_policy.exclude=${toml(['HARNESS_*'])}`,
      // guidance comes in developerInstructions (buildSystemPrompt); don't also load the home's AGENTS.md copy natively (D-106)
      'project_doc_max_bytes=0',
      // the sandbox that confines shell commands to the session's directories; on Windows the variant that needs no administrator setup
      ...(sandbox === 'confined' && process.platform === 'win32' ? [`windows.sandbox=${toml(process.env.HARNESS_CODEX_WINDOWS_SANDBOX ?? 'unelevated')}`] : []),
      // network for shell commands (package installs, docs, browsers): the role's setting under the operator ceiling (T-8), the same
      // value turn/start sends, so the launch config never contradicts the turn
      ...(sandbox === 'confined' ? [`sandbox_workspace_write.network_access=${network.on}`] : []),
    ] });
    let error: string | undefined, threadId = s.sdk_session_id ?? '', turnId = '', stopped = false, transient = false, limited: Outcome['limited'];
    let aborted = false, completed = false, succeeded = false, appServerExited = false;
    let archiveRecoveryFailed = false;
    // Codex acknowledges acceptance, not an answer to each input. Keep accepted steers until this turn succeeds (T-46).
    // Entries are allocated before the RPC so concurrent replies cannot reorder distinct, even identical, inputs.
    const steers: { asPrompt: string; convs: number[]; accepted: boolean }[] = [], pending = new Set<Promise<boolean>>();
    let usageFirst: Parameters<typeof codexTurnSpend>[0], usageLatest: Parameters<typeof codexTurnSpend>[1] & Parameters<typeof codexTurnCache>[1];   // token counts this turn reported (T-41)
    let usageAt: string | null = null;
    let ended!: () => void;
    const done = new Promise<void>(r => { ended = r; });
    srv.onNotify = (method, p) => {
      if (method === 'item/completed') {
        const it = p.item;
        if (it.type === 'agentMessage' && it.text?.trim()) this.transcript(sessionId, `THINKS ${it.text.trim()}`);
        else if (it.type === 'commandExecution') this.transcript(sessionId, `USES shell ${String(it.command).slice(0, 400)}${it.status === 'failed' || it.status === 'declined' ? ` → ${it.status}` : ''}`);
        else if (it.type === 'fileChange') this.transcript(sessionId, `USES edit ${JSON.stringify((it.changes ?? []).map((c: { path: string }) => c.path)).slice(0, 400)}${it.status === 'failed' || it.status === 'declined' ? ` → ${it.status}` : ''}`);
        else if (it.type === 'mcpToolCall' && it.server !== 'harness') this.transcript(sessionId, `USES ${it.server}.${it.tool} ${JSON.stringify(it.arguments).slice(0, 300)}`);
        else if (it.type === 'webSearch') this.transcript(sessionId, `USES web search ${String(it.query ?? '').slice(0, 200)}`);
      } else if (method === 'turn/started' && p.threadId === threadId && !completed) turnId = p.turn.id;
      else if (method === 'turn/completed') {
        if (p.threadId !== threadId || p.turn.id !== turnId || completed) return;
        completed = true; stopped = true;
        succeeded = p.turn.status === 'completed';
        if (p.turn.status === 'failed') {
          error = codexError(p.turn.error?.message);
          const info = JSON.stringify(p.turn.error?.codexErrorInfo ?? '');
          transient = isTransientError(info) || isTransientError(error);
          if (/usageLimit|rateLimit/i.test(info) || isLimitError(error)) limited = { reason: error.slice(0, 160) };
        }
        else if (p.turn.status === 'interrupted' && !aborted) error = 'turn interrupted';
        ended();
      } else if (method === 'account/rateLimits/updated') this.usageSoon();
      else if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.total && turnId && p.turnId === turnId) { usageFirst ??= p.tokenUsage; usageLatest = p.tokenUsage; usageAt = now(); }   // T-41; T-281 last call time
    };
    void srv.exited.then(() => { if (!error && !stopped) error = `Codex exited unexpectedly: ${srv.stderr.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').pop()?.slice(0, 300) ?? ''}`; ended(); });
    this.running.set(sessionId, {
      abort: () => { aborted = true; stopped = true; error = 'aborted by host'; if (threadId && turnId) void srv.request('turn/interrupt', { threadId, turnId }).catch(() => {}); setTimeout(() => { srv.kill(); ended(); }, 1500); },
      steer: async (text, _urgent, asPrompt, convs, took) => {
        if (!threadId || !turnId || stopped) return false;
        const lands = this.codexRef(sessionId, threadId, text);
        // T-266: the hold is checked and the request written to Codex's stdin (synchronously, in srv.request) inside one BEGIN IMMEDIATE
        // transaction, so host_pause cannot commit between them: a steer is either written before the pause commits or not at all.
        // Refused, it returns false and the caller requeues the text as the next turn, which waits for the resume.
        let sent: Promise<unknown> | undefined;
        if (!this.h.db.tx(() => { if (this.held()) return false; sent = srv.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text }] }, 15_000); return true; }))
          return false;
        const entry = { asPrompt, convs, accepted: false }; steers.push(entry);
        const request = (async () => {
          try { await sent; entry.accepted = true; took?.(lands); return true; } catch { return false; }
        })();
        pending.add(request);
        try { return await request; } finally { pending.delete(request); }
      },
    });
    try {
      await srv.init();
      if (aborted) throw new Error('aborted by host');
      const backendDefault = h.switchState(s).backend_default;
      // Supply the pinned model on resume so Codex reloads its profile defaults instead of restoring prior reasoning settings.
      const common = { cwd, approvalPolicy: 'never', sandbox: sandbox === 'full' ? 'danger-full-access' : 'workspace-write', developerInstructions: buildSystemPrompt(h, s, this.opts.sharedWorkdirs, sandbox, workspace.additionalWorkdirs), model: s.model ?? (backendDefault ? undefined : process.env.HARNESS_CODEX_MODEL) };
      type ThreadResult = { thread: { id: string; path?: string | null }; model?: string; reasoningEffort?: string | null };
      let nativeEffort = effort;
      const openThread = async (method: 'thread/start' | 'thread/resume' | 'thread/fork', params: object) => {
        const result = await srv.request<ThreadResult>(method, params);
        // App Server reports its effective model alongside the thread.
        if (!common.model && typeof result.model === 'string' && result.model.trim()) {
          common.model = result.model.trim();
        }
        if (method === 'thread/fork' && !nativeEffort && result.reasoningEffort && /^(none|minimal|low|medium|high|xhigh)$/.test(result.reasoningEffort))
          nativeEffort = result.reasoningEffort;
        return result.thread;
      };

      const publishThread = () => {
        h.db.tx(() => {
          h.db.run('UPDATE sessions SET sdk_session_id=?, model=COALESCE(model, ?) WHERE id=?', threadId, common.model ?? null, sessionId);
          owned(threadId);
        });
        try { this.records.recordMark(sessionId, { type: 'segment', runtime: 'codex', nid: threadId, model: common.model ?? null }); } catch { /* bookkeeping */ }
      };
      const start = async () => {
        // without a model named, take the account's own default: the profile's configured model may not be one this sign-in can use
        if (!common.model && !backendDefault) common.model = ((await srv.request('model/list', {}).catch(() => ({ data: [] }))).data as { id: string; isDefault?: boolean }[]).find(m => m.isDefault)?.id;
        const t = await openThread('thread/start', common);
        threadId = t.id;
        return t;
      };
      // T-7: history for a new thread, from the record. Responses API items, in batches.
      const inject = async (items: unknown[]) => { for (let i = 0; i < items.length; i += 100) await srv.request('thread/inject_items', { threadId, items: items.slice(i, i + 100) }, 60_000); };
      let thread: { id: string; path?: string | null };
      if (s.import_pending && s.import_source && !threadId) {
        h.validateImportProfile(s, s.account_id ? h.account(s.account_id) : null);
        const fork = await openThread('thread/fork', { threadId: s.import_source, excludeTurns: true, ...common });
        if (!fork.id || fork.id === s.import_source) throw new Error('Codex did not create a distinct fork.');
        thread = fork;
        threadId = fork.id;
        h.db.tx(() => {
          h.db.run('UPDATE sessions SET sdk_session_id=?, model=COALESCE(model, ?), effort=COALESCE(effort, ?), import_pending=0 WHERE id=?',
            threadId, common.model ?? null, nativeEffort ?? null, sessionId);
          owned(threadId);
        });
        this.records.recordMark(sessionId, { type: 'segment', runtime: 'codex', nid: threadId, model: common.model ?? null });
      } else if (threadId) {
        this.captureRecord(s);
        const resume = () => openThread('thread/resume', { threadId, excludeTurns: true, ...common });
        try {
          thread = await resume();
        } catch (e) {
          const message = (e as Error).message;
          if (s.import_fork === threadId && account && account.id === s.import_account_id
              && message.startsWith(`thread/resume: session ${threadId} is archived.`)) {
            if (aborted) throw e;
            h.validateImportProfile(s, account);
            // Imports own this fork. An ordinary resume may restore it from the
            // archive without changing the original external thread or dispatching twice.
            try {
              const result = await srv.request<{ thread: { id: string } }>('thread/unarchive', { threadId });
              if (result.thread?.id !== threadId) throw new Error('Codex returned a different thread.');
              thread = await resume();
              if (thread.id !== threadId) throw new Error('Codex resumed a different thread.');
            } catch (recovery) {
              archiveRecoveryFailed = true;
              throw new Error(`Could not resume archived Codex fork ${threadId}. `
                + `Unarchive it in its original Codex profile and contact an operator to retry the same Headcount session. `
                + (recovery as Error).message);
            }
          } else {
            // Codex no longer has the thread: carry on in a new one holding the recorded history.
            const lost = threadId, items = this.records.codexItems(sessionId, lost, { strip: true, ancestors: true });
            if (!/not found|no rollout|unknown thread|does not exist|no such/i.test(message) || !items.length) throw e;
            this.opts.log(`${tag} Codex no longer has thread ${lost}; restoring it from the record (${items.length} items)`);
            thread = await start();
            await inject(items);
            publishThread();
            this.records.recordMark(sessionId, { type: 'restore', from_nid: lost, items: items.length });
          }
        }
        if (!s.model && common.model)
          h.db.run('UPDATE sessions SET model=COALESCE(model, ?) WHERE id=?', common.model, sessionId);
      } else {
        thread = await start();
        const seed = h.switchState(s).seed;
        if (seed) {
          const items = seed.mode === 'raw' ? this.records.codexItems(sessionId, seed.from_nid, { strip: true, reasoning: false, ancestors: true }) : this.records.toCodexItems(this.records.history(sessionId, seed.from_nid, { ancestors: true }));
          await inject(items);
          h.db.tx(() => {
            publishThread();
            h.setSwitchState(sessionId, { ...h.switchState(h.session(sessionId)), seed: undefined });
          });
          this.transcript(sessionId, `SEEDED the new thread with ${items.length} item(s) of history (${seed.mode})`);
        } else publishThread();
      }
      if (thread?.path) this.codexPaths.set(threadId, thread.path);
      const extra = cwd === home ? workspace.additionalDirectories : [...workspace.additionalDirectories, home];
      if (aborted) throw new Error('aborted by host');
      // The rollout grows as the turn runs; mark where its uncaptured lines begin so readers can show them before capture.
      const rollout = this.codexPaths.get(threadId);
      if (rollout) try { this.records.beginLive(sessionId, { nid: threadId, file: rollout, turn: s.turns + 1 }); }
      catch (e) { this.opts.log(`${tag} live transcript unavailable: ${(e as Error).message}`); }
      const lands = this.codexRef(sessionId, threadId, prompt);
      turnId = (await srv.request('turn/start', { threadId, input: [{ type: 'text', text: prompt }], effort: nativeEffort ?? null,
        sandboxPolicy: sandbox === 'full' ? { type: 'dangerFullAccess' } : codexWorkspacePolicy(extra, network.on) })).turn.id;
      received?.(lands);
      await done;
    } catch (e) {
      error ??= (e as Error).message;
    } finally {
      stopped = true;
      srv.kill();
      await Promise.race([srv.exited.then(() => { appServerExited = true; }), new Promise(r => setTimeout(r, 5000).unref())]);   // let it release the home directory before anything cleans up
      await Promise.all(pending);   // an acceptance racing completion/abort must be accounted for before returning
      if (threadId) this.captureRecord(h.session(sessionId));   // T-7: the turn's rollout lines into the record
      // Only after the capture: until then the live tail is the only copy readers have of this turn's lines.
      try { this.records.endLive(sessionId); } catch (e) { this.opts.log(`${tag} could not clear the live transcript: ${(e as Error).message}`); }
    }
    if (aborted) { error = 'aborted by host'; limited = undefined; transient = false; }   // a late failed completion must not replace the host stop
    else if (!archiveRecoveryFailed && !turnId && isLimitError(error)) limited = { reason: error!.slice(0, 160), initialUnanswered: true };
    const accepted = steers.filter(x => x.accepted), answered = succeeded && !error;
    void tag;
    return { error, ...(archiveRecoveryFailed ? { retryable: false as const } : {}), ...(answered && appServerExited ? { completedNormally: true as const } : {}), ...((transient || isTransientError(error)) ? { transient: true as const } : {}), spend: codexTurnSpend(usageFirst, usageLatest), cache: codexTurnCache(usageFirst, usageLatest, usageAt),
      unanswered: answered ? [] : accepted.map(x => x.asPrompt), unansweredConvs: answered ? [] : accepted.flatMap(x => x.convs),
      answeredConvs: answered ? accepted.flatMap(x => x.convs) : [], ...(limited ? { limited } : {}) };
  }

  /**
   * A turn on Gemini, through the Antigravity CLI's ACP server (gemini-runtime.ts). agy holds the Google sign-in; the harness
   * tools come from the same session-scoped MCP child Codex uses, whose credentials go only to that child. The ACP session ID is
   * kept bound to this session's sign-in and home. A switch from another sign-in or runtime seeds a fresh ACP session.
   */
  private async runGemini({ s, prompt, home, cwd = home, account, effort, workspace = this.workspace(s) }: Turn): Promise<Outcome> {
    const h = this.h, sessionId = s.id;
    const seed = h.switchState(s).seed;
    const importSource = s.import_pending ? s.import_source : null;
    if (s.import_pending && !importSource) return { error: 'The pending Antigravity import has no source session.', retryable: false };
    const token = h.db.get<{ token: string }>('SELECT token FROM sessions WHERE id=?', sessionId)!.token;
    const { env: accountEnvironment, error: envError } = accountProcessEnv(h, account);
    if (envError) return { error: envError, retryable: false };
    const env = workerEnv(accountEnvironment, home);
    // Plan allocation: the turn joins its sign-in's cluster (the first turn waits for the bounded before-probe). Bookkeeping
    // only: a failure leaves the turn unestimated and never stops it.
    let cluster: number | null = null;
    if (account) try { cluster = await this.quota.begin(account); } catch (e) { this.opts.log(`[S-${sessionId}] quota probe skipped: ${(e as Error).message}`); }
    const joined = cluster != null ? { quotaCluster: cluster } : {};
    let proc: AcpProcess;
    try { proc = (this.backends.gemini ?? spawnAgyAcp)(env, cwd); }
    catch (e) { return { error: (e as Error).message, retryable: false, ...joined }; }
    const ctl = new AbortController();
    let aborted = false;
    this.running.set(sessionId, { abort: () => { aborted = true; ctl.abort(); setTimeout(() => proc.kill(), 1500).unref(); } });
    let result: AcpTurnResult;
    try {
      const bridge = `harness_${createHash('sha256').update(token).digest('hex').slice(0, 12)}`;
      const nativeTools = geminiNativeTools(executionRole(h, s));
      // The bootstrap call needs no schema file. This guidance is sent on both new and resumed ACP sessions.
      const schemaGuide = [
        'Before calling a Headcount tool whose parameters you have not looked up, fetch its exact schema using call_mcp_tool.',
        `Use ${JSON.stringify({ ServerName: bridge, ToolName: TOOL_SCHEMA_LOOKUP, Arguments: { tools: ['ticket_get'] } })}, replacing ticket_get with the tool names you need (up to five).`,
        'Use the returned inputSchema to construct Arguments for that tool on the same server. Use this lookup for Headcount schemas instead of reading Antigravity’s cached schema files or guessing parameters.',
      ].join('\n');
      result = await Promise.race([
        runAcpTurn({ proc, cwd, prompt, resumeId: s.sdk_session_id, importSource, model: s.model, effort: effort ?? null, signal: ctl.signal, nativeTools,
          systemPrompt: `${buildSystemPrompt(h, s, this.opts.sharedWorkdirs, this.opts.codexSandbox, workspace.additionalWorkdirs)}\n\n${schemaGuide}`,
          // A name no other configured server can share (stable per session, so agy's per-server cache does not grow per turn),
          // and the exact tools the bridge serves this staff member (gemini-runtime bridgeCall).
          mcp: { name: bridge, tools: [TOOL_SCHEMA_LOOKUP, ...toolsFor(h, s.staff_id).map(t => t.name)], command: process.execPath, args: ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'cli.ts'), 'mcp'],
            env: Object.entries({ HARNESS_HOME: h.context.home, HARNESS_COMPANY: h.context.id, HARNESS_SESSION: String(sessionId), HARNESS_TOKEN: token }).map(([name, value]) => ({ name, value })) },
          beforeFork: () => h.validateImportProfile(s, s.account_id ? h.account(s.account_id) : null),
          onForkSettings: (nativeModel, nativeEffort) => {
            if (!account || !nativeModel || !h.offers(account, nativeModel))
              throw new Error('The imported Antigravity model does not belong to the selected account. Use the account for its model family.');
            h.db.run('UPDATE sessions SET model=?,effort=? WHERE id=?', nativeModel, nativeEffort, sessionId);
          },
          onSession: (nid, how) => {
            if (how !== 'seeded' && nid !== h.session(sessionId).sdk_session_id) h.db.run('UPDATE sessions SET sdk_session_id=?, import_pending=0 WHERE id=?', nid, sessionId);
            if (how !== 'resume' && how !== 'load') try { this.records.recordMark(sessionId, { type: 'segment', runtime: 'gemini', nid, model: s.model ?? null, account: account?.name ?? null, cwd: home }); } catch { /* bookkeeping */ }
          },
          onTranscript: line => this.transcript(sessionId, line),
          record: (nid, entries) => {
            try { this.records.appendGemini(sessionId, nid, entries); }
            catch (e) { this.opts.log(`[S-${sessionId}] could not update its record: ${(e as Error).message}`); }
          },
          seed: seed && (nid => {
            const hist = this.records.history(sessionId, seed.from_nid, { ancestors: true });
            if (!hist.length) throw new Error('The record no longer holds the history for this Antigravity switch.');
            return {
              prefix: this.records.seedText(hist, { sessionId, why: 'carried over from the previous runtime session' }),
              accepted: () => {
                this.records.appendGemini(sessionId, nid, hist, { seeded: true });
                h.db.tx(() => {
                  h.db.run('UPDATE sessions SET sdk_session_id=? WHERE id=?', nid, sessionId);
                  h.setSwitchState(sessionId, { ...h.switchState(h.session(sessionId)), seed: undefined });
                });
                this.transcript(sessionId, `SEEDED the new Antigravity session with ${hist.length} recorded entries`);
              },
            };
          }),
          restore: (lost, nid) => {
            const hist = this.records.history(sessionId, lost);
            if (!hist.length) return null;
            return {
              prefix: this.records.seedText(hist, { sessionId, why: 'restored from this session\'s record because Antigravity no longer had the session' }),
              accepted: () => {
                try {
                  this.records.appendGemini(sessionId, nid, hist, { seeded: true });
                  this.records.recordMark(sessionId, { type: 'restore', from_nid: lost, items: hist.length });
                } catch (e) { this.opts.log(`[S-${sessionId}] could not record restored history: ${(e as Error).message}`); }
              },
            };
          } }),
        proc.exited.then((): AcpTurnResult => ({ sessionId: null, error: `Antigravity exited unexpectedly: ${proc.stderr().replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').pop()?.slice(0, 300) ?? ''}` })),
      ]);
    } catch (e) {
      // As the caller would report it, but still closing this turn's place in its quota cluster.
      const message = (e as Error).message;
      return { error: message, ...(isTransientError(message) ? { transient: true as const } : {}), ...joined };
    } finally {
      proc.kill();
      await Promise.race([proc.exited, new Promise(r => setTimeout(r, 5000).unref())]);
    }
    if (aborted) return { error: 'aborted by host', ...joined };
    const u = result.usage;
    const spend: Spend = u ? { cost_usd: null, tokens_in: num(u.inputTokens), tokens_out: num(u.outputTokens), cache_read: num(u.cachedReadTokens), cache_write: num(u.cachedWriteTokens) } : NO_SPEND;
    let error = result.error;
    if (!error && result.stopReason !== 'end_turn') error = result.stopReason === 'cancelled' ? 'turn interrupted' : `Antigravity stopped the turn: ${result.stopReason}`;
    if (result.authRequired) return { error: `Account ${account?.name ?? 'default'} is not signed in to Antigravity (run agy in its profile to sign in)`, retryable: false, spend, ...joined };
    const spent = error ? null : quotaReply(result.reply ?? '');
    if (spent) error = spent.reason;
    // A turn that only got the quota message never took its input in, so the input waits for the next turn.
    const limited = spent ? { ...spent, initialUnanswered: !result.usedTools } : error && isLimitError(error) ? { reason: error.slice(0, 160) } : undefined;
    if (!error) this.usageSoon();
    return { error, ...(!error ? { completedNormally: true as const } : {}), ...(isTransientError(error) ? { transient: true as const } : {}), spend, ...(limited ? { limited } : {}), ...joined };
  }

  /** Close a session for good: clean the home directory and retire temporary workers. */
  private finish(s: Session, summary?: string) {
    this.reportedEffortFallback.delete(s.id);
    const home = this.h.db.tx(() => {
      const current = this.h.session(s.id);
      if (current.status !== s.status || (s.status === 'idle' && current.updated_at !== s.updated_at)) return;
      this.h.closeSession(current.id, summary);
      // A retired worker's last session is held so a revival can continue it; the home sweep removes it after the hold.
      return heldForRevival(this.h, this.h.session(current.id)) ? null : current.home_dir;
    });
    if (home) this.removeHome(home);
  }

  /**
   * T-56: idle workers with work in progress and no stated reason. One normal (non-urgent) notice per idle spell asking for a rest note;
   * if a turn passes and still none, the ticket owner (else the agent's managers) hears it once. Anyone T-49 shows as waiting on someone
   * is left alone. Checked at most every `nudgeEveryMs`; the cycle itself lives in Harness.nudgeStep.
   */
  private nudgeDue = 0;
  nudge(force = false) {
    if (!force && Date.now() < this.nudgeDue) return;
    this.nudgeDue = Date.now() + this.opts.nudgeEveryMs;
    const candidates = this.h.nudgeCandidates(this.opts.nudgeIdleMs, AWARENESS_TYPES);   // a cheap pre-filter; nudgeStep re-checks
    if (!candidates.length) return;
    const w = waitInputs(this.h), awarenessTypes = AWARENESS_TYPES;
    // waiting is checked again inside nudgeStep's transaction, against fresh records: anything written meanwhile holds the nudge off
    const waiting = (me: Staff) => waitingOn(me, 'stopped', waitInputs(this.h)).length > 0;
    for (const x of candidates) {
      const me = w.staff.get(x.staff_id);
      if (!me || waitingOn(me, 'stopped', w).length) continue;
      try {
        const step = this.h.nudgeStep(x, { idleMs: this.opts.nudgeIdleMs, awarenessTypes, waiting });
        if (step) this.opts.log(`[S-${x.id}] ${step === 'nudged' ? 'nudged for a rest note' : 'silent after a nudge: owner told'} (T-${x.work_ticket})`);
      } catch (e) { this.opts.log(`[S-${x.id}] nudge failed: ${e}`); }
    }
  }

  /**
   * T-7: compress session records that have gone dormant (nothing written for RECORD_DORMANT_MS), at most once an hour. Never a
   * session mid-turn. The host is the only writer of a live record and this runs in one synchronous step, so nothing appends
   * while a record is being compressed; a session that wakes later writes a new plain part, folded in by a later sweep.
   */
  private compressDue = Date.now() + 5 * 60_000;   // not in the first minutes after a start, while sessions resume
  private compressRecords() {
    if (Date.now() < this.compressDue) return;
    this.compressDue = Date.now() + 60 * 60_000;
    let n = 0, before = 0, after = 0;
    for (const id of this.records.dormantRecords(RECORD_DORMANT_MS)) {
      if (this.running.has(id)) continue;
      try { const r = this.records.compressRecord(id); if (r) { n++; before += r.before; after += r.after; } }
      catch (e) { this.opts.log(`[S-${id}] could not compress its record: ${(e as Error).message}`); }
    }
    if (n) this.opts.log(`[host] compressed ${n} dormant session record(s): ${(before / 1e6).toFixed(1)} MB → ${(after / 1e6).toFixed(1)} MB`);
  }

  /** T-36 #139: end idle temporary workers and reviewers after IDLE_SWEEP_MS without work (D-4: 24h). Checked at most every 10 minutes. */
  private sweepDue = 0;
  private sweep() {
    if (Date.now() < this.sweepDue) return;
    this.sweepDue = Date.now() + 10 * 60_000;
    for (const s of this.h.sweepable(this.opts.idleSweepMs, AWARENESS_TYPES)) {
      if (this.running.has(s.id)) continue;
      const hours = Math.round(this.opts.idleSweepMs / 3_600_000);
      this.finish(s, `${SWEEP_SUMMARY} ${hours}h without work${s.summary ? `. Last summary: ${s.summary}` : ''}`);
      this.transcript(s.id, `SWEPT idle for over ${hours}h`);
      this.opts.log(`[S-${s.id}] ended by the idle sweep (${hours}h without work)`);
    }
  }
}

const LIMIT_NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly', seven_day_opus: 'weekly Opus', seven_day_sonnet: 'weekly Sonnet', seven_day_overage_included: 'weekly', overage: 'extra usage' };

/** Codex reports API failures as a JSON string; pull the readable message out. */
function codexError(raw: string | undefined): string {
  try { return String(JSON.parse(raw ?? '').error?.message ?? raw).slice(0, 400); } catch { return String(raw ?? 'turn failed').slice(0, 400); }
}
