// Session host: runs agent sessions in Claude Code or Codex, gives each one the harness tools bound to
// its identity, confines it to a home directory, and wakes it when notices arrive.
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createSdkMcpServer, query, tool as sdkTool } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, HookInput, HookJSONOutput, SDKRateLimitInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { now } from './db.ts';
import { BROADCAST_TYPE, Harness, HarnessError, RoleAccountUnavailableError, NUDGE_IDLE_MS, SWEEP_SUMMARY } from './harness.ts';
import { waitInputs, waitingOn } from './waiting.ts';
import { clockScan, CLOCK_SCAN_MS } from './clock.ts';
import type { Account, Position, Session, Spend, Staff, SwitchState } from './harness.ts';
import { RECORD_DORMANT_MS, recordsFor } from './records.ts';
import { awarenessNoticeSql, LAZY_TYPES, QUIET_TYPES } from './notices.ts';
export { LAZY_TYPES, QUIET_TYPES } from './notices.ts';
import { CodexServer, accountEnv, refreshAccount, refreshAccounts } from './accounts.ts';
import { callToolContent, toolLog, toolsFor } from './tools.ts';
import type { Ctx } from './tools.ts';
import { prepareSessionHome } from './home-bootstrap.ts';
import { startupDocuments } from './startup-documents.ts';
import { availableRoleWorkdirs, canonicalIfAvailable, sharedWorkerWorkdirs, workerWorkdirsFromEnv, workerWorkspace, codexWorkspacePolicy, containsPath } from './worker-workdirs.ts';
import { codexSandbox, codexSandboxNotice } from './codex-sandbox.ts';
import { HOST_DEFAULTS, observeHostEnvironment } from './settings.ts';
import type { HostObservation, HostValues } from './settings.ts';
import type { CodexSandbox } from './codex-sandbox.ts';
import { hasProviderEntry, hasUnprovenProviderEntry, isProviderHome, installProviderEntry, enterProviderTurn } from './provider-entry.ts';
import type { CoordinatedProviderEntry, EntryResult } from './provider-entry.ts';

const inside = containsPath;
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** Codex workers' shell commands may use the network unless HARNESS_CODEX_NETWORK=off. */
const CODEX_NETWORK = process.env.HARNESS_CODEX_NETWORK !== 'off';

/** PreToolUse: refuse run_in_background (Bash, Agent, ...). A background task can outlive the turn; the host then closes
 *  the input stream and every later tool call fails "Stream closed" (T-23). */
const noBackground = (i: HookInput): HookJSONOutput =>
  i.hook_event_name === 'PreToolUse' && (i.tool_input as { run_in_background?: unknown } | null)?.run_in_background === true
    ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: 'run_in_background is not available in this harness: a background task can outlive your turn, after which your harness tools stop working. Run it in the foreground instead, with a timeout long enough for it to finish.' } }
    : {};

const HOUSE_RULES = `
## How this organisation works

You work inside a coordination harness shared with other agents and with humans. Its tools are named mcp__harness__*.

**Do not rediscover what the organisation already knows.** Exploring a codebase or a problem from scratch is the most expensive thing you can do, and it fills your context with material you mostly will not need. Work in this order:
1. \`search\` the knowledge base and past conversations.
2. \`who_knows\` the topic, and ask that person a short, specific question in a conversation. Someone who already holds the context can answer in a line what would take you an hour to reconstruct. Anyone may ask anyone, across teams and projects; a factual question does not need to go through managers.
3. Only then investigate yourself, and only as deep as the task needs.

The same applies in the other direction. When a colleague asks you something, answer briefly from what you already know, and say plainly if you do not know rather than investigating on their behalf. When your work touches an area someone else is the authority on (another repo, another team's subsystem), ask them how it should be done rather than deciding it for them; coordinate changes that cross that line in a conversation with the people who own both sides. And if you had to work out something reusable the hard way (how a part of the system works, a convention, a pitfall), add it to the relevant knowledge base article before you finish, so it is the last time anyone pays for it.

**This session is your private working context.** Nobody else reads it, and the text you write at the end of a turn goes nowhere. Anything another person needs has to be put into the harness: post it in a conversation or record it on the ticket, its review or the vault. Humans are staff like everyone else and are reached the same way.

**Knowledge lives in the knowledge base, not in you.** You have no private memory between sessions. Before starting work or asking a colleague, \`search\` (it covers articles and past conversations). The KB is shared and editable. Use \`kb_write\` to add knowledge others can reuse (how something works, a convention, a decision) or to improve an existing article; prefer updating the article on the subject over adding a new one, and tag new articles. Work records do not go in the KB: progress, findings and verification evidence go on the ticket (items, \`ticket_note\`, \`result\`), review verdicts and findings in the review record, files and logs in the vault, and handovers through \`handover_give\`. An article titled after a ticket or artifact number is usually a work record. Use \`context_set\` only for your own small working notes and pointers.

**Tickets show where the work is at.** Keep \`now\` to one current line. Record what is in scope, the key risks and the considerations as items, and tick them off as they are addressed. When an assessment turns out wrong or a path is abandoned, strike the item with the reason instead of deleting it, so nobody repeats it. Keep log notes to one line. If someone else revises your ticket, re-read it and adjust, including undoing work that no longer belongs. Revisions come with a reason; when you revise a ticket someone else is working, give yours. File unrelated issues with \`issue_file\`.

**Progress in the activity stream.** Use \`status_update\` when you make meaningful progress or change focus: one short factual line saying what changed or what you are checking next. Do not invent progress, repeat unchanged updates, or include secrets, private conversation text or raw transcripts. These notes are visible activity; keep ticket \`now\` current separately, use \`ticket_note\` for durable findings, and \`rest_note\` when stopping.

**Finishing.** Every item must be done or struck before a ticket can leave your hands. Put the outcome in \`result\`, set status "review", and the owner signs it off.

**Talk through recorded conversations.** Use \`conv_open\` / \`conv_post\`. Pick up an earlier conversation when you are extending it; open a new one for a new subject. Reply when you have something to add; a bare acknowledgement only wakes the other person for nothing. In a chat of more than two people, your message wakes only the people you @mention and the author of the message you are answering (humans see everything). Mention whoever has to act or answer, and nobody just to keep them informed. If you are @mentioned in a conversation you are not in, you may answer there once with \`conv_post\`. The notice gives you the few messages before the mention; answer from those, and page back with \`conv_read\` (before_id) only if you cannot answer without more. You do not join it and are not woken by it again unless mentioned again. Keep a group chat for what several people must settle together; take one person's question to a chat with that person, and do not gather every worker into one standing chat.

**"Landed:" notices are for awareness.** If your role is expert on a subject, you hear in one line when a ticket on it is signed off. That is all you need to know about it: do not open the diff or review the change (reviewers did that). Act only if the line makes a knowledge base article you keep wrong, and then correct the article.

**Push back when a directive does not hold up.** You are expected to use judgment, whoever the instruction comes from, human or agent. If a brief, a ticket revision or a request conflicts with common sense, with how the system is actually built, or with what you have found, do not quietly comply and do not quietly ignore it: open a conversation with the person, link the ticket, state the concern and what you propose instead, and bring in others if it needs wider agreement. Once it is settled, follow the decision and record it.

**When you need a decision, ask for one properly.** If you are stopped on a choice that belongs to your manager or a human, use \`ask_decision\`: a brief of what you are working on (they have not seen your session), why the choice is theirs rather than yours, the facts and trade-offs they need to choose well, the one question, and two to four options with your recommendation first. They see it as a card and you are marked as waiting on them. Do not bury a blocking question in a chat message or in your own notes.

**Choose how to involve someone.** A choice, such as which configuration to use, goes to \`ask_decision\`. A one-off human action, such as plugging in one cable, goes to \`ask_assistance\`. For several rounds of joint work, such as trying cable arrangements and checking results together, open a new purpose-named 1:1 chat with that teammate or human using \`conv_open\`. State the goal, why you need to work together, and the first step. Keep follow-up in that chat.

**Escalate early.** If something goes sideways, is ambiguous in a way that matters, or exceeds your authority, \`escalate\` to your manager or a human and say what you need decided.

**Notices** from the harness arrive as the opening message of a turn, or in the middle of one while you are working. When you have nothing left to do and are waiting on someone, simply end your turn: you will be woken when something happens.

**Say why you stop.** Before ending a turn idle while work you are assigned is still open, record why with \`rest_note\`: waiting (name an agent, review ticket or decision with \`on\`), blocked (what blocks you, and who can resolve it), needs a human (use \`ask_assistance\` first, so they get a card with what to do), done (nothing pending), or other (give a reason). It shows on your waiting card, and without one the host nudges you after a few minutes and then tells your ticket's owner.

**A person typing in your session.** A message headed \`[@handle, typing in this session]\` is that human typing directly into this session; they are reading its transcript. Reply to them in plain text here. Anything others need from it (a decision, a change of scope) still goes on the ticket or into a conversation.

**Workspace.** Your current directory is your home for this session. Write only there and in the work directories explicitly granted by your tickets, your session's role, or the operator's shared worker configuration. The home directory is deleted when the session ends: use \`vault_store\` for anything worth keeping.`;

/** The standing prompt for a session: who you are, your role, your side-context, and the house rules. */
export function buildSystemPrompt(h: Harness, session: Session, sharedWorkdirs = workerWorkdirsFromEnv(), sandbox: CodexSandbox = codexSandbox()): string {
  const me = h.staff(session.staff_id);
  const seats = h.seatsOf(me.id);
  const acting: Position | undefined = session.position_id ? h.position(session.position_id) : seats[0];
  const out: string[] = [`# You are ${me.name} (@${me.handle})`];
  if (acting?.kind === 'worker') out.push('**Tickets are starting points.** A ticket records an issue and may be incomplete or mistaken. Consider the user’s needs and the wider system before choosing an approach. For far-reaching changes, broader design questions, or possible rework in related areas, briefly consult the project maintainer or a human director one-on-one. Otherwise proceed and record your approach on the ticket.');
  if (acting) {
    out.push(`You hold the position **${acting.title}**${acting.kind === 'worker' ? ' as a temporary worker: you exist for the task you were given and leave when it is done' : ''}.`);
    if (acting.description) out.push(acting.description);
    if (acting.role_prompt) out.push(`## Your role\n${acting.role_prompt}`);
  }
  if (me.persona) out.push(`## You, specifically\n${me.persona}`);
  const managers = h.managersOf(me).map(m => `@${m.handle}${m.kind === 'human' ? ' (human)' : ''}`);
  const reports = h.reportsOf(me).map(m => '@' + m.handle);
  out.push(`## Where you sit\nYou report to: ${managers.join(', ') || 'nobody'}.${reports.length ? ` Reporting to you: ${reports.join(', ')}.` : ''}`
    + (seats.length > 1 ? ` You also hold: ${seats.filter(p => p.id !== acting?.id).map(p => p.title).join(', ')}.` : '')
    + ` Use \`org_chart\` and \`staff_list\` to see everyone else.`);
  out.push(HOUSE_RULES);
  if (acting?.kind === 'worker' && session.ticket_id && !h.isReviewer(me.id)) {
    out.push('For authorized GitHub publication, use `git push` for your ticket branch and `gh pr create` for the pull request. Record the PR URL on the ticket.');
  }
  out.push('Announcements need no acknowledgement, reply, or follow-up conversation. If an announcement asks you to act, act only within the scope you are authorized to carry out. Use broadcast_notice for short updates that need no reply.');
  if (session.runtime === 'codex') out.push(`## Shell access\n${codexSandboxNotice(sandbox)}`);
  if (sharedWorkdirs.length) out.push(`## Shared work directories\nThe operator grants all roles in this host these additional write directories: ${JSON.stringify(sharedWorkdirs)}. Existing home and assigned-ticket access remains. These are configured roots, not proof of backend or native-app availability.`);
  const roleWorkdirs = availableRoleWorkdirs(h.sessionRoleWorkdirs(session));
  if (roleWorkdirs.length) out.push(`## Role work directories\nThe operator assigned these additional directories to your session's role: ${JSON.stringify(roleWorkdirs)}. Runtime and tool permissions still apply.`);
  if (acting?.kind === 'worker') out.push(session.ticket_id && h.isReviewer(me.id)
    // T-36 #148: reviewers are routed rounds and related tickets by review_request, so they outlive any one ticket
    ? `**You are a reviewer.** Later rounds and related tickets come back to you through review_request. For a structured packet, read review_get, verify the exact source independently and call review_submit with its numeric round and source_id, one overall verdict, every actionable finding grouped P1/P2/P3 with location and requested change, and the full supporting report. The ticket delivers one result to the requester. Use direct clarification only for missing facts blocking review; no routine progress/verdict chat or item_set for packet rounds. Legacy requests without a packet keep their linked review chat and item_set verdict. Never change a ticket's status or assignee and never edit files. After a verdict or ticket close, end your turn and stay idle; do NOT call session_end. The host ends your session after a day without work. If told to stop, call session_end at once.`
    : session.ticket_id
    ? `**When your work is done**, put the result on the ticket and call \`review_request\` on it: it routes the review to the right reviewer and sets the ticket to "review" with the review check open (if your brief says no review is needed, set the status to "review" yourself instead). No manager needs to choose a reviewer. Every non-review item must be done or struck. For a bounded preparation review while implementation remains open, use \`ticket_create\` for a dedicated task with the same owner, yourself as assignee and \`depends_on\` pointing to the implementation ticket. Define the bounded deliverable and evidence, complete those items, and call \`review_request\` on that task; the implementation ticket stays open. A duplicate pending request returns the existing round/chat; post extra context there. After findings or rework, call again for a new round with the same reviewer. If the assigned reviewer cannot act, ask the owner to resolve it. Then simply end your turn. Do NOT call \`session_end\` at review: an idle session costs nothing, and you will be woken with full context when the reviewer or owner writes to you, so you can answer questions and make fixes. Call \`session_end\` (with a short summary) only once your ticket is done or cancelled; the owner's status notice will wake you for that. If you are told to stop, call \`session_end\` at once.`
    : `**When your task is complete** (the result is delivered where your brief says), call \`session_end\` with a short summary. You have no ticket, so nothing else will wake you to close the session. That closes this session and you are done.`);
  if (acting?.kind === 'worker' && session.ticket_id && !h.isReviewer(me.id)) out.push('For a structured review, include review_request.packet with the exact full commit and branch or retained artifact ID plus SHA-256, PR references and one scope/evidence brief. The ticket returns a grouped numbered checklist and full report through review_get plus one result notice. Use direct clarification only for missing facts blocking review. After corrections, enter rework and resubmit the new packet through review_request; automatic affinity retains the reviewer. Legacy no-packet callers remain supported.');
  for (const p of seats) {
    const notes = h.ctxList('position', p.id);
    if (notes.length) out.push(`## Side-context of the ${p.title} position (shared with its occupants; scope "${p.slug}")\n${notes.map(n => `- ${n.key}: ${n.value}`).join('\n')}`);
  }
  const mine = h.ctxList('staff', me.id);
  if (mine.length) out.push(`## Your personal side-context (scope "me")\n${mine.map(n => `- ${n.key}: ${n.value}`).join('\n')}`);
  if (session.ticket_id) out.push(`## Your ticket\nThis session exists to work T-${session.ticket_id}.`);
  return out.join('\n\n');
}

export type WorkerBackends = { query?: typeof query; codex?: (options: ConstructorParameters<typeof CodexServer>[0]) => CodexServer };
export type HostOptions = {
  codexSandbox?: CodexSandbox;
  sharedWorkdirs?: string[]; backends?: WorkerBackends;
  maxConcurrent?: number; pollMs?: number; debounceMs?: number; usageEveryMs?: number;
  idleSweepMs?: number; nudgeIdleMs?: number; nudgeEveryMs?: number; log?: (line: string) => void;
  onRestart?: () => void; restartAllowed?: () => boolean; landingTick?: () => void; coordinated?: CoordinatedProviderEntry;
};

/** A session that is mid-turn: it can be stopped, and it can be handed a message without waiting for the turn to end. */
type Live = { abort(): void; steer?(text: string, urgent: boolean, asPrompt: string, convs: number[]): Promise<boolean> };
type Turn = { s: Session; me: Staff; prompt: string; home: string; account: Account | null; tag: string; workspaceInstructions?: string };
/** unanswered: steered messages the runtime took but no turn ever answered, in the form they take as a next-turn prompt. */
/** totals: Claude's running totals for the session at the turn's last result. spend: the turn's own figures, when the runtime gives them directly (Codex). */
export type Outcome = { error?: string; totals?: Totals; spend?: Spend; unanswered?: string[]; unansweredConvs?: number[]; answeredConvs?: number[]; retryable?: false; transient?: true; limited?: { until?: string; reason: string }; paused?: boolean; restarting?: boolean };   // paused: the host stopped it for a "Pause now" (T-43)   // limited: the account hit a usage limit   // retryable false: retrying would fail the same way (no usable account)

/** A runtime's running totals for a whole session (T-41). Token fields are absent when the runtime gave none. */
export type Totals = { cost: number; in?: number; out?: number; cache_read?: number; cache_write?: number };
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

/** What a finished turn does to its session. */
export type Decision = { kind: 'requeue' | 'limited' | 'hold' | 'retry' | 'fail' | 'finish' | 'idle'; status: 'queued' | 'failed' | 'done' | 'idle'; prompt: string | null; error: string | null };

/**
 * Decide, without side effects, what a finished turn does to its session (`s` as read after the turn: prompt holds what was queued meanwhile).
 * Order: host abort → requeue; limits → account hold; transient outage → bounded backoff; other resumable error → one retry; else fail;
 * session_end asked → finish; else idle, or queued if something is waiting. There is no turn cap (C-14, T-54): a session runs
 * as long as its work does, and the runtime compacts its context when it grows.
 * Steered messages the turn never answered go ahead of anything queued since (they arrived earlier), unless already there (T-33).
 */
export function afterTurn(out: Outcome, s: Pick<Session, 'prompt' | 'error' | 'sdk_session_id' | 'end_requested'>, attempts = 0): Decision {
  const { error } = out;
  // No de-duplication: nothing writes unanswered steers before this decision (one UPDATE applies it), and the catch re-applies
  // the same Decision, so equal text in s.prompt is a distinct input (e.g. a refused steer with the same notices), not this one.
  const prompt = [...(out.unanswered ?? []), ...(s.prompt ? [s.prompt] : [])].join('\n\n') || null;
  if (error === 'aborted by host')
    return { kind: 'requeue', status: 'queued', error: s.error,
      prompt: out.paused || out.restarting ? [out.paused ? PAUSE_RESUME : RESTART_RESUME, ...(prompt ? [prompt] : [])].join('\n\n') : prompt ?? 'Your last turn was interrupted when the host stopped. Check where things stand, then carry on.' };
  // A usage limit is the account's state, not the session's: the session waits in the queue until the account's reset, then carries on.
  if (out.limited)
    return { kind: 'limited', status: 'queued', error: s.error, prompt: [LIMIT_RESUME, ...(prompt ? [prompt] : [])].join('\n\n') };
  if (error && out.transient && out.retryable !== false && !s.end_requested)
    return { kind: attempts < OUTAGE_BACKOFF.length ? 'hold' : 'fail', status: attempts < OUTAGE_BACKOFF.length ? 'queued' : 'failed', error,
      prompt: [OUTAGE_RESUME, ...(prompt ? [prompt] : [])].join('\n\n') };
  if (error && out.retryable !== false && s.sdk_session_id && !s.error && !s.end_requested)
    // s.error stays set until a turn succeeds, so a second error in a row fails the session
    return { kind: 'retry', status: 'queued', error, prompt: `Your last turn ended with an error in the runtime (${error}). Your session was resumed. Check where your ticket and conversations stand, then carry on.` + (prompt ? `\n\n${prompt}` : '') };
  if (error) return { kind: 'fail', status: 'failed', error, prompt };
  if (s.end_requested) return { kind: 'finish', status: 'done', error: s.error, prompt };
  return { kind: 'idle', status: prompt ? 'queued' : 'idle', error: null, prompt };
}

const AWARENESS_TYPES = [...QUIET_TYPES, ...LAZY_TYPES, BROADCAST_TYPE];

/** The prompt a session resumes on after a "Pause now" stopped it mid-turn (T-43, C-26). */
export const PAUSE_RESUME = 'You were paused mid-turn and have now been resumed. Your last turn was stopped part-way, possibly in the middle of a tool call: check the state of anything you were changing, then carry on.';
export const QUIET_BATCH = 8;
/** T-221: at most this many notices not addressed to a reviving worker go in its first prompt; older ones wait unread in its inbox. */
export const REVIVAL_TAIL = 20;
/** D-4: temporary workers and reviewers idle this long are ended by the host (T-36). */
export const IDLE_SWEEP_MS = 24 * 3_600_000;

export const LIMIT_RESUME = 'Your last turn was cut off when the account reached its usage limit, possibly part-way through. The limit has reset. Check where your ticket and conversations stand, then carry on with what you were doing.';

/** Does this runtime error mean the account is out of usage, rather than something wrong with the session? */
export const isLimitError = (error: string | undefined) => !!error && /hit your .{0,40}limit|usage limit|rate[ _-]?limit|limit reached|out of (extra )?usage|usageLimitExceeded|too many requests|\b429\b/i.test(error);

export const RESTART_RESUME = 'The host restarted while you were mid-turn. Check where your ticket and conversations stand, then carry on.';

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
  private opts: Required<Omit<HostOptions, 'onRestart' | 'coordinated' | 'backends'>> & Pick<HostOptions, 'onRestart' | 'coordinated'>;
  private backends: WorkerBackends;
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
  /** T-221: per agent with no live session, the newest pending notice already found not to start it. Its backlog stays
   *  pending (never acknowledged without a session) and is not re-examined until a newer notice arrives. */
  private parked = new Map<number, number>();
  /** A notice someone aimed at this agent (T-221): a post in a two-person chat it is in, an @mention by a human or
   *  manager (as Harness.post revives retired workers: a plain agent's mention must not start a paid session), a decision
   *  it is asked to make, or the answer to a decision or assistance request it asked. */
  private addressed(staffId: number, n: { type: string; entity_type: string; entity_id: number; body: string; actor_id: number | null }) {
    // Subscribers to the actor or the event type get these notices too: only the decider / asker is addressed.
    if (/^(decision|assistance)\.(requested|answered)$/.test(n.type)) {
      const r = n.entity_type === 'request' ? this.h.db.get<{ asker_id: number; to_id: number }>('SELECT asker_id, to_id FROM requests WHERE id=?', n.entity_id) : undefined;
      return !!r && (n.type.endsWith('.requested') ? r.to_id : r.asker_id) === staffId;
    }
    if (!['message.posted', 'message.mentioned', 'conversation.opened'].includes(n.type) || n.entity_type !== 'conversation') return false;
    const members = this.h.db.all<{ staff_id: number }>('SELECT staff_id FROM conversation_members WHERE conversation_id=?', n.entity_id);
    if (n.type !== 'message.mentioned' && members.length === 2 && members.some(m => m.staff_id === staffId)) return true;
    const author = n.actor_id ? this.h.staff(n.actor_id) : undefined;
    if (!author || !this.h.canManage(author)) return false;
    if (n.type === 'message.mentioned') return true;
    // A post's notice reads `@author in C-n "title": text`: look for the mention in the text only.
    const text = n.type === 'message.posted' ? n.body.slice(n.body.indexOf('": ') + 3) : '';
    return new RegExp(`@${this.h.staff(staffId).handle}(?![a-z0-9_-])`).test(text);
  }
  private get records() { return recordsFor(this.h.context); }
  private claudeQuery = query;   // SDK boundary, replaceable by model-free event-stream fixtures

  private track(p: Promise<unknown>) {
    this.background.add(p);
    void p.finally(() => this.background.delete(p)).catch(() => {});
  }

  private acknowledge(ids: number[]) {
    for (const id of ids) this.h.db.run('UPDATE notices SET delivered_at=?, read_at=?, claimed_session=NULL WHERE id=?', now(), now(), id);
  }

  private marker(clean: boolean) {
    mkdirSync(this.h.context.home, { recursive: true });
    writeFileSync(this.h.context.hostAlivePath, JSON.stringify({ pid: process.pid, at: now(), running: this.running.size, clean, restartable: !!this.opts.onRestart }));
  }

  constructor(h: Harness, opts: HostOptions = {}) {
    if (opts.coordinated && opts.landingTick !== undefined) throw new HarnessError('Coordinated landing adapter is not qualified');
    this.h = h;
    if (opts.coordinated) installProviderEntry(h, opts.coordinated);
    else if (hasProviderEntry(h) || isProviderHome(h)) throw Error('Bound Harness requires its coordinated Host; no legacy fallback');
    this.backends = opts.backends ?? {};
    this.opts = { ...HOST_DEFAULTS, log: line => console.log(line), restartAllowed: () => true, landingTick: () => {}, ...opts,
      sharedWorkdirs: opts.sharedWorkdirs === undefined ? workerWorkdirsFromEnv() : sharedWorkerWorkdirs(opts.sharedWorkdirs),
      codexSandbox: codexSandbox(opts.codexSandbox ?? process.env.HARNESS_CODEX_SANDBOX) };
    this.optionSources = Object.fromEntries(Object.keys(HOST_DEFAULTS).map(k => [k,
      Object.hasOwn(opts, k) ? `HostOptions.${k} constructor argument` : 'Host constructor default (HOST_DEFAULTS)'])) as Record<keyof HostValues, string>;
    // logging is diagnostics: a failing logger must never leave a session half-handled (T-33 review)
    const log = this.opts.log;
    this.opts.log = line => { try { log(line); } catch { /* not fatal */ } };
  }

  get busy() { return this.running.size; }

  /** Read-only resolved options for this exact home; never infer them from a heartbeat. */
  settings(): HostObservation {
    return { home: this.h.context.home,
      values: Object.fromEntries(Object.keys(HOST_DEFAULTS).map(k => [k, this.opts[k as keyof HostValues]])) as HostValues,
      sources: { ...this.optionSources }, environment: observeHostEnvironment(), observed_at: new Date().toISOString(),
      sandbox: this.opts.codexSandbox, sharedWorkdirCount: this.opts.sharedWorkdirs.length, coordinated: !!this.opts.coordinated };
  }

  start() {
    if (this.timer || this.tasks.size) throw new Error('Host already started or still draining');
    if (hasProviderEntry(this.h) && (hasUnprovenProviderEntry(this.h) || this.h.db.get<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM sessions WHERE status='running' OR active_prompt IS NOT NULL)
       + (SELECT COUNT(*) FROM notices WHERE claimed_session IS NOT NULL) n`)!.n))
      throw Error('Coordinated recovery requires trusted reconciliation; original work retained');
    this.stopping = false;
    this.stopTask = undefined;
    let clean = false;
    try { clean = JSON.parse(readFileSync(this.h.context.hostAlivePath, 'utf8')).clean === true; } catch { /* first or unclean start */ }
    this.opts.log(`[host] previous exit: ${clean ? 'clean' : 'unclean or first start'}`);
    this.h.db.tx(() => {
      for (const s of this.h.db.all<Session>(`SELECT * FROM sessions WHERE status='running'`)) {
        const active: { text: string; convs: number[] } | null = s.active_prompt ? JSON.parse(s.active_prompt) : null;
        const prompt = [s.pause_now ? PAUSE_RESUME : RESTART_RESUME, active?.text, s.prompt].filter(Boolean).join('\n\n');
        const convs = [...new Set([...(active?.convs ?? []), ...JSON.parse(s.prompt_convs || '[]')])];
        this.h.db.run(`UPDATE sessions SET status='queued', prompt=?, prompt_convs=?, active_prompt=NULL, pause_now=0, updated_at=? WHERE id=?`, prompt, JSON.stringify(convs), now(), s.id);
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
    // a heartbeat, so the web UI can tell people whether anything is actually running the agents
    if (Date.now() - this.beatAt > 4000) { this.beatAt = Date.now(); try { this.marker(false); } catch { /* not fatal */ } }
    // T-238: finish live handovers whose brief has reached its target, before this tick delivers what they pass on
    try { for (const line of this.h.completeLiveHandovers()) this.opts.log(`[host] ${line}`); }
    catch (e) { this.opts.log(`[host] live handover completion failed: ${(e as Error).message}`); }
    const cutoff = new Date(Date.now() - this.opts.debounceMs).toISOString();
    // T-266 global pause: turns in progress run to the end; nothing new is delivered (no steering, wake-ups or announcements), no queued
    // session starts, and no nudge or idle sweep acts on agents that are idle only because of the hold. "Pause now" stops still apply.
    const hold = this.h.hostHold(), globalHold = !!hold;
    // Two-phase pause: the row stops new decisions at once; it is confirmed (reported in effect) only when no message that passed the
    // check is still on its way to a runtime. Every handoff checks the row synchronously before registering, so none can start after this.
    if (hold && !hold.confirmed_at && !this.handoffs.size && this.h.confirmHostHold()) this.opts.log('[host] global pause in effect');
    // Quiet notices (QUIET_TYPES) never wake anyone on their own: they ride along with the next wake-up, or go as one batch once QUIET_BATCH pile up.
    // Lazy event types and recipient-specific lazyFor records never wake or count towards a quiet batch.
    const sqlList = (ts: string[]) => ts.map(t => `'${t}'`).join(',');
    const quiet = sqlList(QUIET_TYPES), lazy = awarenessNoticeSql(), awareness = awarenessNoticeSql(QUIET_TYPES);
    const pending = globalHold ? [] : this.h.db.all<{ staff_id: number; last: number; newest: string | null; urgent: number; loud: number; batch: number }>(
      `SELECT n.staff_id, MAX(n.id) AS last, MAX(CASE WHEN NOT ${lazy} THEN n.created_at END) AS newest, MAX(n.urgent) AS urgent,
              SUM(NOT ${awareness}) AS loud, SUM(e.type IN (${quiet}) AND NOT ${lazy}) AS batch
         FROM notices n JOIN staff s ON s.id=n.staff_id JOIN events e ON e.id=n.event_id
        WHERE n.delivered_at IS NULL AND n.claimed_session IS NULL AND e.type<>? AND s.kind='agent' AND s.status='active' GROUP BY n.staff_id`, BROADCAST_TYPE);
    for (const p of pending) {
      if (!p.loud && p.batch < QUIET_BATCH) continue;
      if (p.newest && p.newest > cutoff && !p.urgent) continue;   // let actionable bursts settle; lazy arrivals cannot delay them
      const live = this.h.activeSession(p.staff_id);
      if (live?.status === 'queued') continue;                   // about to start: delivered right after
      if (live?.status === 'running') {
        const steer = this.running.get(live.id)?.steer;
        if (!steer) continue;                                    // still starting up
        // T-266: re-checked in the claiming transaction (BEGIN IMMEDIATE serializes with host_pause): a pause committed since the
        // tick's first read takes nothing, so nothing is steered after the pause was acknowledged
        const notices = this.h.db.tx(() => this.h.hostHold() ? undefined : this.h.takeNotices(p.staff_id, live.id));
        if (!notices) continue;
        const ids = notices.map(n => n.id);
        const text = deliveryText(notices, true, live.id);
        if (!text) { this.acknowledge(ids); continue; }
        this.transcript(live.id, `STEER ${text}`);
        const asPrompt = deliveryText(notices, false, live.id), convs = convsOf(notices);
        const delivery = steer(text, !!p.urgent, asPrompt, convs).catch(() => false).then(ok => {
          if (ok) for (const c of convs) this.turnConvs.get(live.id)?.add(c);   // the turn in progress handles them: it is charged to them too
          else this.h.db.tx(() => { this.h.queuePrompt(p.staff_id, asPrompt, { conversations: convs }); this.acknowledge(ids); });     // the turn ended first: it becomes the next turn
        });
        const pending = this.deliveries.get(live.id) ?? new Set<Promise<void>>();
        pending.add(delivery); this.deliveries.set(live.id, pending);
        // Keep failures until runTurn awaits the batch: acknowledging a failed queue handoff would lose input.
        void delivery.catch(e => this.opts.log(`[host] delivery failed: ${e}`));
        continue;
      }
      // T-221: a direct message, an @mention or a decision starts any agent, worker-pool agents and agents whose last
      // session failed included. Other notices (ticket and group traffic) do not revive a worker with no session; they
      // stay pending, unacknowledged, and go out with its next start. Decided before anything is taken.
      const reviving = !live && !this.h.seatsOf(p.staff_id).some(x => x.kind === 'standing');
      if (reviving) {
        if (this.parked.get(p.staff_id) === p.last) continue;
        if (!this.h.peekNotices(p.staff_id).some(n => this.addressed(p.staff_id, n))) { this.parked.set(p.staff_id, p.last); continue; }
        this.parked.delete(p.staff_id);
      }
      // Atomic idle wake-up: notice acknowledgement cannot outlive its queued prompt.
      try {
        this.h.db.tx(() => {
          if (this.h.hostHold()) return;                  // T-266: paused since the tick's first read; nothing is taken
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
          if (text) this.h.queuePrompt(p.staff_id, text + more + this.unreadLine(p.staff_id), { conversations: convsOf(notices) });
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
      this.pausing.add(id);
      this.transcript(id, 'PAUSED: stopping the turn in progress');
      this.opts.log(`[S-${id}] paused: stopping the turn in progress`);
      live.abort();
    }
    const held = new Map<number, boolean>();
    // a paused agent's queued session waits, including a worker's first one (T-43)
    for (const s of globalHold ? [] : this.h.db.all<Session>(`SELECT x.* FROM sessions x JOIN staff st ON st.id=x.staff_id WHERE x.status='queued' AND st.status<>'paused' ORDER BY x.updated_at`)) {
      if (this.running.size >= this.opts.maxConcurrent) break;
      if (this.running.has(s.id)) continue;
      if (s.error) {
        const outage = this.outageState(s.id);
        if (outage.heldAt && Date.now() < Date.parse(outage.heldAt) + outageDelay(s.id, outage.attempts)) continue;
      }
      const a = this.accountOf(s);
      if (a) {
        if (!held.has(a.id)) held.set(a.id, this.isHeld(a));
        if (held.get(a.id)) continue;                            // waits for the account's limit to reset
      }
      void this.runTurn(s.id);
    }
    for (const dir of [...this.leftovers.keys()]) this.removeHome(dir);
    if (!globalHold) this.sweep();
    this.compressRecords();
    if (!globalHold) this.nudge();
    if (Date.now() >= this.clockDue) {
      this.h.db.tx(() => { for (const e of clockScan(this.h)) this.h.emit(e); });
      this.clockDue = Date.now() + CLOCK_SCAN_MS;
    }
    if (Date.now() >= this.usageDue) {
      this.usageDue = Date.now() + this.opts.usageEveryMs;
      this.track(refreshAccounts(this.h).catch(e => this.opts.log(`[host] usage check failed: ${e}`)));
    }
  }

  private routeBroadcasts() {
    const { db } = this.h;
    for (const { staff_id } of db.all<{ staff_id: number }>('SELECT DISTINCT staff_id FROM notices WHERE broadcast_pending=1')) {
      db.tx(() => {
        if (this.h.hostHold()) return;   // T-266: paused since the tick's first read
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
            this.h.queuePrompt(staff_id, text + this.unreadLine(staff_id));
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
   * Delete a finished session's home. On Windows a process that is still exiting can hold the directory for a moment,
   * so a failure is never fatal: the directory is retried on later ticks.
   */
  private leftovers = new Map<string, number>();
  private removeHome(dir: string) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); this.leftovers.delete(dir); }
    catch (e) {
      const tries = (this.leftovers.get(dir) ?? 0) + 1;
      if (tries > 40) { this.leftovers.delete(dir); this.opts.log(`[host] could not remove ${dir}: ${(e as Error).message}. Left in place.`); }
      else this.leftovers.set(dir, tries);
    }
  }

  /** A note of group chats with unread messages the person was not woken for. Rides on a wake-up that is happening anyway. */
  private unreadLine(staffId: number): string {
    const groups = this.h.unreadGroups(staffId);
    return groups.length ? `

[Unread in group chats, not addressed to you: ${groups.map(g => `C-${g.id} "${g.title}" (${g.unread})`).join(', ')}. Read them with conv_read only if they bear on your work.]` : '';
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
    if (!nid) return;
    try {
      const { file } = this.records.captureSession(s, this.profileDir(s), this.codexPaths.get(nid));
      if (file) this.codexPaths.set(nid, file);
    } catch (e) { this.opts.log(`[S-${s.id}] could not update its record: ${(e as Error).message}`); }
  }

  /**
   * Apply a pending model/account change before a turn. Same runtime: the session resumes on the new model with its history as
   * it is (Claude resumes from the record, so another account works too; Codex on another account gets a new thread seeded with
   * the recorded items, minus reasoning that only the old account can read). Other runtime: the visible history is translated
   * into a new native session. Returns a note for the agent, or nothing if there was nothing to apply.
   */
  private async applySwitch(s: Session, home: string, me: Staff): Promise<string | undefined> {
    const h = this.h, st = h.switchState(s), p = st.pending;
    if (!p) return;
    const fromRt = s.runtime ?? 'claude', fromAcct = s.account_id ? h.account(s.account_id) : null;
    const { account: acct, runtime: toRt, model } = h.resolveSessionTarget(s, p);
    const nid = s.sdk_session_id;
    const say = (rt: string, m: string | null, a: Account | null) => `${m ?? 'its default model'} (${rt}${a ? `, account ${a.name}` : ''})`;
    const set = (cols: Record<string, string | number | null>, extra: Partial<SwitchState> = {}) => {
      const keys = Object.keys(cols);
      h.db.run(`UPDATE sessions SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=?`, ...keys.map(k => cols[k]), s.id);
      h.setSwitchState(s.id, { ...st, pending: undefined, backend_default: p.model === undefined ? st.backend_default : undefined, ...extra });
    };
    if (!nid && !st.seed) {   // nothing has run natively yet: just run on the target from the start
      set({ model, account_id: acct?.id ?? null, runtime: toRt });
      return;
    }
    if (nid) this.captureRecord(s);
    const from = say(fromRt, s.model, fromAcct), to = say(toRt, model, acct);
    let note: string, mode: string;
    if (!nid) {   // a seeded Codex thread not started yet: re-aim it
      if (toRt !== 'codex') throw new Error('this session is waiting to start on Codex from a seed; switch it after its first turn there');
      set({ model, account_id: acct?.id ?? null });
      note = `[Your session now runs on ${to}.]`; mode = 'retarget';
    } else if (toRt === fromRt) {
      if (toRt === 'codex' && acct?.id !== s.account_id) set({ model, account_id: acct?.id ?? null, sdk_session_id: null }, { seed: { from_nid: nid, mode: 'raw' } });
      else set({ model, account_id: acct?.id ?? null });
      note = `[Your session was moved from ${from} to ${to}. Your full history came with it.]`; mode = 'resume';
    } else {
      const hist = this.records.history(s.id, nid);
      if (!hist.length) throw new Error(`the record holds no history for ${fromRt} session ${nid}`);
      if (toRt === 'claude') {
        const { nid: fresh, entries } = this.records.toClaudeEntries(hist, { cwd: home, model });
        this.records.appendClaude(s.id, fresh, entries);
        set({ runtime: 'claude', model, account_id: acct?.id ?? null, sdk_session_id: fresh, usage_mark: null });
      } else set({ runtime: 'codex', model, account_id: acct?.id ?? null, sdk_session_id: null, usage_mark: null }, { seed: { from_nid: nid, mode: 'translated' } });
      note = `[Your session was moved from ${from} to ${to}. Your earlier history was carried over as text: past tool calls and results are written out, your earlier reasoning did not carry over, and your tools may be named differently now. Check the state of anything you were in the middle of before carrying on.]`;
      mode = 'translated';
    }
    this.records.recordMark(s.id, { type: 'switch', mode, from: { runtime: fromRt, model: s.model, account: fromAcct?.name ?? null, nid }, to: { runtime: toRt, model, account: acct?.name ?? null }, by: p.by });
    h.emit({ type: 'session.switched', entity: ['session', s.id], actor: p.by, notify: h.managersOf(me).map(m => m.id).filter(id => id !== p.by),
      summary: `S-${s.id} (@${me.handle}) moved from ${from} to ${to}${mode === 'translated' ? ' (history translated)' : ''}` });
    this.transcript(s.id, `SWITCHED ${from} → ${to} (${mode})`);
    return note;
  }

  /** Is this account paused for a usage limit? A pause whose time has passed is lifted here, once. */
  private isHeld(a: Account): boolean {
    if (this.h.accountPause(a)) return true;
    if (a.usage_json && JSON.parse(a.usage_json).paused_until) {
      this.h.pauseAccount(a.id, null);
      this.opts.log(`[host] ${a.name}: limit reset time reached, resuming its sessions`);
      this.usageSoon();
    }
    return false;
  }

  /**
   * The account hit a usage limit: hold everything on it until the reset. The reset time comes from the runtime when it says,
   * else from a fresh usage reading (the latest reset among exhausted windows), else a retry in 15 minutes.
   */
  private pauseFor(a: Account, limited: { until?: string; reason: string }, me: Staff) {
    const h = this.h, already = h.accountPause(a);
    const until = limited.until ?? already?.until ?? new Date(Date.now() + 15 * 60_000).toISOString();
    h.pauseAccount(a.id, until, limited.reason);
    if (!already) {
      this.opts.log(`[host] ${a.name}: usage limit reached (${limited.reason}); holding its sessions until ${until}`);
      h.emit({ type: 'account.limited', entity: ['account', a.id], actor: me.id, urgent: true,
        notify: h.staffList().filter(x => x.kind === 'human' && x.status === 'active').map(x => x.id),
        summary: `The ${a.name} account reached its usage limit (${limited.reason}). Its agents are paused until ${new Date(until).toLocaleString()} and resume by themselves.` });
    }
    if (!limited.until) this.track(refreshAccount(h, a).then(() => {
      const u = h.accountView(h.account(a.id)).usage, out = (u?.windows ?? []).filter(w => (w.used_pct ?? 0) >= 99 && w.resets_at && Date.parse(w.resets_at) > Date.now());
      if (out.length) h.pauseAccount(a.id, out.map(w => w.resets_at!).sort().pop()!, limited.reason);
    }).catch(() => { /* keep the provisional pause */ }));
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
    return { roleWorkdirs, ...workerWorkspace(session.home_dir!, this.opts.sharedWorkdirs, this.h.grantedDirs(session.staff_id), roleWorkdirs) };
  }

  /** Operator diagnostics only: configured paths, not effective-policy attestation. */
  workspaceView(sessionId: number) {
    const s = this.h.session(sessionId);
    return { backend: s.runtime ?? 'claude', ...(s.runtime === 'codex' ? { codexSandbox: this.opts.codexSandbox } : {}), sharedWorkdirs: [...this.opts.sharedWorkdirs],
      ...this.workspace(s),
      status: 'configured' as const };
  }

  private policy(sessionId: number): CanUseTool {
    return async (toolName, input, o) => {
      if (toolName.startsWith('mcp__harness__')) return { behavior: 'allow' };
      const session = this.h.session(sessionId);
      const { cwd, writableDirectories: allowed } = workerWorkspace(session.home_dir!, this.opts.sharedWorkdirs, this.h.grantedDirs(session.staff_id));
      const roleWorkdirs = availableRoleWorkdirs(this.h.sessionRoleWorkdirs(session));
      const ok = (p: string) => {
        if (allowed.some(d => inside(d, p))) return true;
        if (!roleWorkdirs.some(d => inside(d, p))) return false;
        const canonical = canonicalIfAvailable(p);
        return !!canonical && roleWorkdirs.some(d => inside(d, p) && inside(d, canonical));
      };
      const deny = (p: string) => ({ behavior: 'deny' as const,
        message: `${p} is outside your workspace. You may write in your home directory and your assigned-ticket/operator-configured work directories (${[...new Set([...allowed, ...roleWorkdirs])].join(', ')}). If the task needs another location, ask the ticket owner to grant it, or escalate.` });
      if (FILE_WRITE_TOOLS.has(toolName)) {
        const target = String(input.file_path ?? input.notebook_path ?? '');
        return target && ok(resolve(cwd, target)) ? { behavior: 'allow' } : deny(target || '(no path)');
      }
      if (toolName === 'Bash' && o.blockedPath && !ok(o.blockedPath)) return deny(o.blockedPath);
      return { behavior: 'allow' };
    };
  }

  /** Run one turn of a session: deliver its pending prompt and let the agent work until it stops. */
  runTurn(sessionId: number): Promise<void> {
    if (this.stopping || this.running.has(sessionId)) return Promise.resolve();
    if (hasProviderEntry(this.h)) {
      const current = this.h.session(sessionId);
      if (current.status !== 'queued' || current.active_prompt) return Promise.resolve();
    }
    const task = this.doRunTurn(sessionId);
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
    const { snapshot: workspaceInstructions, taskPrompt: renderedTask } = prepareSessionHome(home, repository);
    const prompt = renderedTask ?? taskMessage + startingPoints;
    const dispatch = renderedTask ?? given;
    const firstPromptState = renderedTask === undefined ? s.first_prompt_state ?? 0 : 1;
    const startConvs: number[] = JSON.parse(s.prompt_convs || '[]');   // read before the UPDATE below clears it (s is re-read after)
    h.db.run(`UPDATE sessions SET status='running', active_prompt=?, prompt=NULL, prompt_convs='[]', first_prompt_state=?, pause_now=0, home_dir=?, updated_at=? WHERE id=?`, JSON.stringify({ text: dispatch, convs: startConvs }), firstPromptState, home, now(), s.id);
    return { home, workspaceInstructions, prompt, dispatch, firstPromptState, firstRun, startConvs };
  }

  private async doRunTurn(sessionId: number): Promise<void> {
    const h = this.h;
    let aborted = false;
    const coordinated = hasProviderEntry(h), entryAbort = new AbortController();
    const entryAttempt = Symbol('provider attempt');
    if (coordinated) this.entryAttempts.set(sessionId, entryAttempt);
    this.running.set(sessionId, { abort: () => { aborted = true; entryAbort.abort(); } });
    let s = h.session(sessionId);
    const me: Staff = h.staff(s.staff_id), tag = `[S-${sessionId} @${me.handle}]`;
    let prepared: ReturnType<Host['claimTurn']> | undefined;
    try {
      prepared = h.db.tx(() => {
        s = h.session(sessionId);
        // T-266: the durable boundary for the global pause. host_pause commits in its own BEGIN IMMEDIATE transaction, so a turn is
        // claimed only if no pause committed first; one committed after this is a turn already in progress, which finishes.
        if (s.status === 'queued' && !h.hostHold()) return this.claimTurn(s, me, tag);
      });
    } catch (error) {
      this.running.delete(sessionId);
      this.entryAttempts.delete(sessionId);
      throw error;
    }
    if (!prepared) { this.running.delete(sessionId); this.entryAttempts.delete(sessionId); return; }
    const { home, workspaceInstructions, dispatch, firstPromptState, firstRun, startConvs } = prepared;
    let { prompt } = prepared;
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
      if (note) prompt = `${note}\n\n${prompt}`;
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
    const hasUnreadBroadcast = h.db.get(
      'SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.read_at IS NULL AND e.type=? LIMIT 1',
      me.id, BROADCAST_TYPE);
    const providerPrompt = hasUnreadBroadcast
      ? prompt + '\n\n[There are unread announcements in your Inbox. Use inbox(broadcasts_only=true, mark_read=true) to read them. No acknowledgement or reply is expected.]'
      : prompt;
    this.opts.log(`${tag} turn ${s.turns + 1} (${s.runtime ?? 'claude'}${s.model ? ` ${s.model}` : ''}${account ? `, ${account.name}` : ''})${` ← ${prompt.split('\n')[0].slice(0, 120)}`}`);
    this.transcript(sessionId, `PROMPT ${providerPrompt}`);
    try {
      const workspace = this.workspaceView(sessionId);
      this.opts.log(`${tag} ${workspace.backend} configured write roots: ${JSON.stringify(workspace.writableDirectories)}`);
      this.transcript(sessionId, `CONFIGURED WORKDIRS ${JSON.stringify(workspace)}`);
      if (s.runtime === 'codex') {
        this.opts.log(`${tag} ${codexSandboxNotice(this.opts.codexSandbox)}`);
        this.transcript(sessionId, codexSandboxNotice(this.opts.codexSandbox));
      }
    } catch { this.opts.log(`${tag} configured workdir report unavailable`); } // diagnostics must not strand a running turn

    let out: Outcome;
    let initialCarried = false;
    let invalidExecution: string | undefined;
    try { h.validateSessionExecution(s); } catch (e) { invalidExecution = (e as Error).message; }
    if (invalidExecution) {
      // No provider saw this work. Retain it for recovery and do not automatically retry an incompatible execution tuple.
      out = { error: invalidExecution, retryable: false, unanswered: [prompt], unansweredConvs: startConvs };
      initialCarried = true;
    } else try {
      const turn: Turn = { s, me, prompt: providerPrompt, home, account, tag, workspaceInstructions };
      if (coordinated) {
        // Retain the fully prepared input (including switch/start context), once.
        h.db.run('UPDATE sessions SET active_prompt=? WHERE id=?', JSON.stringify({ text: prompt, convs: startConvs }), sessionId);
        let result: EntryResult<Outcome>;
        if (aborted || !account || !s.runtime || !s.model) result = { kind: 'denied', reason: 'Stopped or unresolved execution tuple' };
        else result = await enterProviderTurn(h, {
          company: h.context.id, companyHome: h.context.home, request: `S-${s.id}:turn-${s.turns + 1}`,
          reason: 'turn', session: s.id, turn: s.turns + 1, account: account.id, runtime: s.runtime,
          model: s.model, home, prompt: providerPrompt, workdirs: this.workspace(s).writableDirectories,
        }, { signal: entryAbort.signal, onLive: live => {
          if (typeof live?.abort !== 'function' || (live.steer !== undefined && typeof live.steer !== 'function'))
            throw Error('Invalid coordinated runtime control');
          if (entryAbort.signal.aborted || this.entryAttempts.get(sessionId) !== entryAttempt) { live.abort(); return; }
          this.running.set(sessionId, { abort: () => { aborted = true; entryAbort.abort(); live.abort(); },
            steer: live.steer ? (...args) => this.entryAttempts.get(sessionId) === entryAttempt && !entryAbort.signal.aborted
              ? live.steer!(...args) : Promise.resolve(false) : undefined });
        } });
        if (result.kind !== 'completed') {
          await Promise.all(this.deliveries.get(sessionId) ?? []);
          h.db.tx(() => {
            if (result.kind === 'denied') {
              const current = h.session(sessionId), queued = current.prompt;
              const convs = [...new Set([...startConvs, ...JSON.parse(current.prompt_convs || '[]') as number[]])];
              h.db.run(`UPDATE sessions SET status='queued', active_prompt=NULL, prompt=?, prompt_convs=?, error=?, updated_at=? WHERE id=?`,
                [prompt, queued].filter(Boolean).join('\n\n'), JSON.stringify(convs), result.reason, now(), sessionId);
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
      } else out = aborted ? { error: 'aborted by host' } : await (s.runtime === 'codex' ? this.runCodex(turn) : this.runClaude(turn));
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
    this.running.delete(sessionId);
    this.entryAttempts.delete(sessionId);
    // Detect a raw usage limit before shutdown replaces the runtime error.
    if (out.error && !out.limited && isLimitError(out.error)) out.limited = { reason: out.error.replace(/^.*?(you'?ve hit|usage limit|rate limit)/i, '$1').slice(0, 160) };
    const interruptedDuringStop = this.stopping && !!out.error;
    if (this.stopping && !h.session(sessionId).end_requested) out = { ...out, error: 'aborted by host', restarting: true };
    if (this.pausing.delete(sessionId) && out.error === 'aborted by host') out.paused = true;
    // T-43 review: a host abort (Pause now, host stop) before the runtime established a resumable session would lose what the
    // turn was given, since the prompt was cleared when it started: carry it into the requeue, as the limit branch below does.
    if (!initialCarried && out.error === 'aborted by host' && dispatch && (interruptedDuringStop || !h.session(sessionId).sdk_session_id)) {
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
        if (!initialCarried && !h.session(sessionId).sdk_session_id) { out.unanswered = [prompt, ...(out.unanswered ?? [])]; out.unansweredConvs = [...startConvs, ...(out.unansweredConvs ?? [])]; initialCarried = true; }
      } catch (e) { this.opts.log(`${tag} could not pause the account: ${(e as Error).message}`); }
    }
    if (firstPromptState === 1 && !initialCarried && out.error && !h.session(sessionId).sdk_session_id) {
      out.unanswered = [prompt, ...(out.unanswered ?? [])];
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
    let cost = 0;
    try {
      const cur = h.session(sessionId);
      let spend = NO_SPEND, mark: Totals | null = cur.usage_mark ? JSON.parse(cur.usage_mark) : null;
      if (cur.runtime === 'codex') spend = out.spend ?? NO_SPEND;
      else ({ spend, mark } = claudeTurnSpend(out.totals, mark, cur.cost_usd));
      cost = spend.cost_usd ?? 0;
      h.db.tx(() => {
        h.db.run('UPDATE sessions SET usage_mark=?, cost_usd=cost_usd+? WHERE id=?', mark ? JSON.stringify(mark) : null, cost, sessionId);
        h.recordTurn(cur, spend, convs);
      });
    } catch (e) { this.opts.log(`${tag} could not record the turn's spend: ${(e as Error).message}`); }
    // What happens to the session is decided once, before anything is written, by afterTurn(). The normal path applies it with
    // its events and logs; if that throws part-way, the catch re-applies the same decision's status/prompt/error (T-33 review).
    let decision: Decision | undefined;
    const decide = (outcome: Outcome, row: Session) => afterTurn(outcome, row, row.error ? this.outageState(sessionId).attempts : 0);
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
    const convsFor = (d: Decision, row: Session) => d.prompt ? [...new Set([...JSON.parse(row.prompt_convs || '[]') as number[], ...carried])] : [];
    const carryToStandingSuccessor = (d: Decision, row: Session, conversations: number[]) => {
      if (d.kind !== 'fail' || !d.prompt || !h.seatsOf(me.id).some(x => x.kind === 'standing')) return;
      try {
        // The same transaction retires the old row and preserves the prepared input on its successor.
        const successor = h.queuePrompt(me.id, d.prompt, { conversations });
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
        h.db.run(`UPDATE sessions SET active_prompt=NULL, status=?, prompt=?, prompt_convs=?, first_prompt_state=?, error=?, pause_now=0, turns=turns+1, updated_at=?, ended_at=CASE WHEN ?='failed' THEN ? ELSE ended_at END WHERE id=?`,
          d.kind === 'finish' ? 'running' : d.status, d.prompt, JSON.stringify(nextConvs), nextFirstPromptState, d.error, now(), d.status, now(), sessionId);   // finish() itself closes the session
        this.h.db.run('UPDATE notices SET delivered_at=?, read_at=?, claimed_session=NULL WHERE claimed_session=?', now(), now(), sessionId);
        carryToStandingSuccessor(d, s, nextConvs);
        recordRetry(d, s);
        return d;
      });
      const publicError = error;
      if (unanswered.length) this.transcript(sessionId, `REQUEUED ${unanswered.length} steered message(s) the turn never answered`);
      const managers = h.managersOf(me).map(m => m.id);
      if (kind === 'requeue' && out.paused) {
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
            h.db.run(`UPDATE sessions SET active_prompt=NULL, status=?, prompt=?, prompt_convs=?, first_prompt_state=?, error=?, ended_at=CASE WHEN ? IN ('failed','done') THEN ? ELSE ended_at END WHERE id=?`,
              d.status, d.prompt, JSON.stringify(nextConvs), nextFirstPromptState, d.error, d.status, now(), sessionId);
            h.db.run('UPDATE notices SET delivered_at=?, read_at=?, claimed_session=NULL WHERE claimed_session=?', now(), now(), sessionId);
            carryToStandingSuccessor(d, cur, nextConvs);
            recordRetry(d, cur);
          });
        }
      } catch { /* nothing more to do */ }
    }
  }

  /** A turn in Claude Code, through the Agent SDK. The harness tools are served in-process. */
  private async runClaude({ s, me, prompt, home, account, tag, workspaceInstructions }: Turn): Promise<Outcome> {
    const h = this.h, sessionId = s.id, ac = new AbortController();
    const ctx: Ctx = { h, staffId: me.id, sessionId, home };
    const server = createSdkMcpServer({
      name: 'harness',
      tools: toolsFor(h, me.id).map(t => sdkTool(t.name, t.description, t.shape, async args => {
        try {
          const content = callToolContent(ctx, t.name, args);   // attachment_view returns an image block (T-22)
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
    const sent = new Map<string, { urgent: boolean; asPrompt?: string; convs?: number[] }>(), replayed = new Set<string>(), answered = new Set<string>();
    const push = (text: string, priority?: 'now' | 'next', asPrompt?: string, convs?: number[], composed = false) => {
      unread++;
      const uuid = randomUUID();
      sent.set(uuid, { urgent: priority === 'now', asPrompt, convs });
      queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid, ...(priority ? { priority } : {}), ...(composed ? { client_composed: true } : {}) } as SDKUserMessage);
      wake?.();
    };
    const close = () => { closed = true; wake?.(); };
    // T-266: a steered message is handed to Claude Code only when the generator yields it, and the SDK has taken it once it asks for
    // the next input (for-await: the loop body, including its write to the CLI, completes first). The hold is checked at the yield; a
    // message withheld because a pause committed after it was queued is never shown to the agent: it stays in `sent` unanswered, so
    // the turn hands it back and afterTurn requeues it as the next turn, which waits for the resume. A message that passed the check
    // is in flight until the SDK takes it; the host does not confirm a pause while any handoff is in flight (see tick), so a pause is
    // never reported in effect while a message can still reach an agent.
    const withheld = new Set<string>();
    let settled = false;   // a successful result arrived while messages were still unread
    const held = () => !!this.h.hostHold();
    const handoffs = this.handoffs, mine = new Set<object>();
    async function* input(): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        while (queue.length) {
          const next = queue.shift()!;
          if (!sent.get(next.uuid!)?.asPrompt) { yield next; continue; }
          if (held()) {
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
    // settingSources stays empty: supply only verified generated bytes as workspace context, without loading settings/hooks/imports.
    push(workspaceInstructions ? `[Verified session-home workspace guidance; runtime and tool policy remain authoritative]\n${workspaceInstructions}\n\n${prompt}` : prompt,
      undefined, undefined, undefined, !!workspaceInstructions);
    this.running.set(sessionId, {
      abort: () => { ac.abort(); close(); },
      steer: async (text, urgent, asPrompt, convs) => { if (closed) return false; push(text, urgent ? 'now' : 'next', asPrompt, convs); return true; },
    });

    const accountEnvironment = accountEnv(account);
    const env = this.h.context.childEnv(accountEnvironment.env), envError = accountEnvironment.error;
    let error = envError, totals: Totals | undefined;
    try {
      if (error) throw new Error(error);
      this.captureRecord(s);   // T-7: import missing native entries before resuming from the record
      const run = (this.backends.query ?? this.claudeQuery)({
        prompt: input(),
        options: {
          cwd: home,
          additionalDirectories: this.workspace(s).additionalDirectories,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: buildSystemPrompt(h, s, this.opts.sharedWorkdirs) },
          mcpServers: { harness: server },
          canUseTool: this.policy(sessionId),
          // A hook, not canUseTool: Claude Code auto-allows read-only commands (e.g. `sleep`) without asking canUseTool.
          hooks: { PreToolUse: [{ hooks: [async (i) => noBackground(i)] }] },
          permissionMode: 'default',
          settingSources: [],                    // isolated: no user/project settings, memory files or extra MCP servers leak in
          model: s.model ?? (h.switchState(s).backend_default ? undefined : process.env.HARNESS_MODEL),
          env,
          resume: s.sdk_session_id ?? undefined,
          // T-7: the harness's record is the transcript's durable copy: every entry is mirrored into it, and a resume is served from it
          sessionStore: this.records.claudeStore(sessionId) as never,
          abortController: ac,
          extraArgs: { 'replay-user-messages': null },
        },
      });
      for await (const m of run) {
        if (m.type === 'system' && m.subtype === 'init') {
          h.db.run('UPDATE sessions SET sdk_session_id=?, model=COALESCE(model, ?) WHERE id=?', m.session_id, m.model ?? null, sessionId);   // record the model actually in use
          if (m.session_id !== s.sdk_session_id) try { this.records.recordMark(sessionId, { type: 'segment', runtime: 'claude', nid: m.session_id, model: m.model ?? s.model }); } catch { /* bookkeeping */ }
        }
        else if (m.type === 'user' && 'isReplay' in m && m.isReplay) { if (typeof m.message.content === 'string') { unread = Math.max(0, unread - 1); replayed.add(m.uuid); } }
        else if (m.type === 'rate_limit_event') {
          if (m.rate_limit_info.status === 'rejected') rejected = m.rate_limit_info;
          if (m.rate_limit_info.status !== 'allowed') this.usageSoon();
        }
        else if (m.type === 'assistant') {
          for (const block of m.message.content as { type: string; text?: string; name?: string; input?: unknown }[]) {
            if (block.type === 'text' && block.text?.trim()) this.transcript(sessionId, `THINKS ${block.text.trim()}`);
            else if (block.type === 'tool_use' && !block.name?.startsWith('mcp__harness__')) this.transcript(sessionId, `USES ${block.name} ${JSON.stringify(block.input).slice(0, 400)}`);
          }
        } else if (m.type === 'result') {
          { const t = claudeTotals(m); if (usable(t)) totals = t; }   // running totals for the session: the latest real reading wins; an all-zero (crash) result never replaces one
          // The installed CLI lists user_message_uuids on every result, error results included (checked on SDK 0.3.341). Without the
          // field, everything echoed counts as consumed. That includes an interrupting urgent message, which is echoed before the
          // interrupted result, so steeredOff below would not match and the turn would be handled as an error (one retry, then failed).
          for (const u of m.user_message_uuids ?? replayed) answered.add(u);
          const failed = m.subtype !== 'success' || m.is_error;
          // An urgent ('now') message interrupts the turn in progress. If it lands before the model has produced anything, Claude Code
          // reports the interrupted turn as error_during_execution "[ede_diagnostic] result_type=user ... stop_reason=null"
          // (terminal_reason aborted_streaming/aborted_tools), then runs the message as a new turn. That is a steer, not a failure (T-33).
          const steeredOff = failed && m.subtype === 'error_during_execution' && !ac.signal.aborted
            && (m.terminal_reason === 'aborted_streaming' || m.terminal_reason === 'aborted_tools')
            && [...sent].some(([u, x]) => x.urgent && !answered.has(u) && !withheld.has(u));
          if (steeredOff) this.transcript(sessionId, `INTERRUPTED by an urgent message; the turn continues on it`);
          else if (failed) { error = m.subtype === 'success' ? String(m.result).slice(0, 500) : `${m.subtype}${'errors' in m && m.errors?.length ? `: ${m.errors.join('; ')}` : ''}`; close(); }
          else if (unread === 0) close();        // otherwise a message arrived too late for this turn and Claude Code starts another on it
          else settled = true;
        }
      }
      if (ac.signal.aborted) error = 'aborted by host';   // whatever the stopped run reported last
    } catch (e) {
      // The CLI may emit a useful API result before throwing a generic nonzero-exit exception.
      error = ac.signal.aborted ? 'aborted by host' : error ?? (e as Error).message;
    } finally {
      close();
      for (const x of mine) handoffs.delete(x);   // the run is over: nothing of it is still on its way
    }
    const lost = [...sent].filter(([u, x]) => x.asPrompt && !answered.has(u)).map(([, x]) => x);
    const unanswered = lost.map(x => x.asPrompt!), unansweredConvs = lost.flatMap(x => x.convs ?? []);
    const answeredConvs = [...sent].filter(([u]) => answered.has(u)).flatMap(([, x]) => x.convs ?? []);
    const limited = error && error !== 'aborted by host' && (rejected || isLimitError(error)) ? {
      until: rejected?.resetsAt ? new Date(rejected.resetsAt < 1e12 ? rejected.resetsAt * 1000 : rejected.resetsAt).toISOString() : undefined,
      reason: rejected?.rateLimitType ? `${LIMIT_NAMES[rejected.rateLimitType] ?? rejected.rateLimitType} limit` : error.replace(/^.*?(you'?ve hit|usage limit|rate limit)/i, '$1').slice(0, 160),
    } : undefined;
    return { error, ...(isTransientError(error) ? { transient: true as const } : {}), totals, unanswered, unansweredConvs, answeredConvs, ...(envError ? { retryable: false as const } : {}), ...(limited ? { limited } : {}) };
  }

  /** A turn in Codex, through its app-server. The harness tools are served by a child process that proves which session it is. */
  private async runCodex({ s, me, prompt, home, account, tag }: Turn): Promise<Outcome> {
    const h = this.h, sessionId = s.id, toml = (v: unknown) => JSON.stringify(v);
    const env = this.h.context.childEnv(accountEnv(account).env);
    const token = h.db.get<{ token: string }>('SELECT token FROM sessions WHERE id=?', sessionId)!.token;
    Object.assign(env, { HARNESS_SESSION: String(sessionId), HARNESS_TOKEN: token });
    // the sandbox cannot write the user's npm cache; give npm one inside the worker's home
    env.npm_config_cache ??= join(home, '.npm-cache');
    const srv = (this.backends.codex ?? (options => new CodexServer(options)))({ env, config: [
      `mcp_servers.harness.command=${toml(process.execPath)}`,
      `mcp_servers.harness.args=${toml(['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'cli.ts'), 'mcp'])}`,
      `mcp_servers.harness.env_vars=${toml(['HARNESS_HOME', 'HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN'])}`,
      'mcp_servers.harness.default_tools_approval_mode="approve"',
      'mcp_servers.harness.startup_timeout_sec=60',
      // the sandbox that confines shell commands to the session's directories; on Windows the variant that needs no administrator setup
      ...(this.opts.codexSandbox === 'confined' && process.platform === 'win32' ? [`windows.sandbox=${toml(process.env.HARNESS_CODEX_WINDOWS_SANDBOX ?? 'unelevated')}`] : []),
      // network for shell commands (package installs, docs, browsers); HARNESS_CODEX_NETWORK=off turns it off
      ...(this.opts.codexSandbox === 'confined' ? [`sandbox_workspace_write.network_access=${CODEX_NETWORK}`] : []),
    ] });
    let error: string | undefined, threadId = s.sdk_session_id ?? '', turnId = '', stopped = false, transient = false, limited: Outcome['limited'];
    let aborted = false, completed = false, succeeded = false;
    // Codex acknowledges acceptance, not an answer to each input. Keep accepted steers until this turn succeeds (T-46).
    // Entries are allocated before the RPC so concurrent replies cannot reorder distinct, even identical, inputs.
    const steers: { asPrompt: string; convs: number[]; accepted: boolean }[] = [], pending = new Set<Promise<boolean>>();
    let usageFirst: Parameters<typeof codexTurnSpend>[0], usageLatest: Parameters<typeof codexTurnSpend>[1];   // token counts this turn reported (T-41)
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
      else if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.total && turnId && p.turnId === turnId) { usageFirst ??= p.tokenUsage; usageLatest = p.tokenUsage; }   // T-41
    };
    void srv.exited.then(() => { if (!error && !stopped) error = `Codex exited unexpectedly: ${srv.stderr.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').pop()?.slice(0, 300) ?? ''}`; ended(); });
    this.running.set(sessionId, {
      abort: () => { aborted = true; stopped = true; error = 'aborted by host'; if (threadId && turnId) void srv.request('turn/interrupt', { threadId, turnId }).catch(() => {}); setTimeout(() => { srv.kill(); ended(); }, 1500); },
      steer: async (text, _urgent, asPrompt, convs) => {
        if (!threadId || !turnId || stopped) return false;
        // T-266: the hold is checked and the request written to Codex's stdin (synchronously, in srv.request) inside one BEGIN IMMEDIATE
        // transaction, so host_pause cannot commit between them: a steer is either written before the pause commits or not at all.
        // Refused, it returns false and the caller requeues the text as the next turn, which waits for the resume.
        let sent: Promise<unknown> | undefined;
        if (!this.h.db.tx(() => { if (this.h.hostHold()) return false; sent = srv.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text }] }, 15_000); return true; }))
          return false;
        const entry = { asPrompt, convs, accepted: false }; steers.push(entry);
        const request = (async () => {
          try { await sent; entry.accepted = true; return true; } catch { return false; }
        })();
        pending.add(request);
        try { return await request; } finally { pending.delete(request); }
      },
    });
    try {
      await srv.init();
      if (aborted) throw new Error('aborted by host');
      const backendDefault = h.switchState(s).backend_default;
      const common = { cwd: home, approvalPolicy: 'never', sandbox: this.opts.codexSandbox === 'full' ? 'danger-full-access' : 'workspace-write', developerInstructions: buildSystemPrompt(h, s, this.opts.sharedWorkdirs, this.opts.codexSandbox), model: s.model ?? (backendDefault ? undefined : process.env.HARNESS_CODEX_MODEL) };
      type ThreadResult = { thread: { id: string; path?: string | null }; model?: string };
      const openThread = async (method: 'thread/start' | 'thread/resume', params: object) => {
        const result = await srv.request<ThreadResult>(method, params);
        // App Server reports its effective model alongside the thread.
        if (backendDefault && !common.model && typeof result.model === 'string' && result.model.trim()) {
          common.model = result.model.trim();
        }
        return result.thread;
      };

      const start = async () => {
        // without a model named, take the account's own default: the profile's configured model may not be one this sign-in can use
        if (!common.model && !backendDefault) common.model = ((await srv.request('model/list', {}).catch(() => ({ data: [] }))).data as { id: string; isDefault?: boolean }[]).find(m => m.isDefault)?.id;
        const t = await openThread('thread/start', common);
        threadId = t.id;
        h.db.run('UPDATE sessions SET sdk_session_id=?, model=COALESCE(model, ?) WHERE id=?', threadId, common.model ?? null, sessionId);
        try { this.records.recordMark(sessionId, { type: 'segment', runtime: 'codex', nid: threadId, model: common.model ?? null }); } catch { /* bookkeeping */ }
        return t;
      };
      // T-7: history for a new thread, from the record. Responses API items, in batches.
      const inject = async (items: unknown[]) => { for (let i = 0; i < items.length; i += 100) await srv.request('thread/inject_items', { threadId, items: items.slice(i, i + 100) }, 60_000); };
      let thread: { path?: string | null };
      if (threadId) {
        this.captureRecord(s);
        try {
          thread = await openThread('thread/resume', { threadId, excludeTurns: true, ...common });
          if (backendDefault && !s.model && common.model) {
            h.db.run('UPDATE sessions SET model=COALESCE(model, ?) WHERE id=?', common.model, sessionId);
          }
        } catch (e) {
          // Codex no longer has the thread: carry on in a new one holding the recorded history
          const lost = threadId, items = this.records.codexItems(sessionId, lost, { strip: true });
          if (!/not found|no rollout|unknown thread|does not exist|no such/i.test((e as Error).message) || !items.length) throw e;
          this.opts.log(`${tag} Codex no longer has thread ${lost}; restoring it from the record (${items.length} items)`);
          thread = await start();
          await inject(items);
          this.records.recordMark(sessionId, { type: 'restore', from_nid: lost, items: items.length });
        }
      } else {
        thread = await start();
        const seed = h.switchState(s).seed;
        if (seed) {
          const items = seed.mode === 'raw' ? this.records.codexItems(sessionId, seed.from_nid, { strip: true, reasoning: false }) : this.records.toCodexItems(this.records.history(sessionId, seed.from_nid));
          await inject(items);
          h.setSwitchState(sessionId, { ...h.switchState(h.session(sessionId)), seed: undefined });
          this.transcript(sessionId, `SEEDED the new thread with ${items.length} item(s) of history (${seed.mode})`);
        }
      }
      if (thread?.path) this.codexPaths.set(threadId, thread.path);
      const extra = this.workspace(s).additionalDirectories;
      if (aborted) throw new Error('aborted by host');
      turnId = (await srv.request('turn/start', { threadId, input: [{ type: 'text', text: prompt }],
        sandboxPolicy: this.opts.codexSandbox === 'full' ? { type: 'dangerFullAccess' } : codexWorkspacePolicy(extra, CODEX_NETWORK) })).turn.id;
      await done;
    } catch (e) {
      error ??= (e as Error).message;
    } finally {
      stopped = true;
      srv.kill();
      await Promise.race([srv.exited, new Promise(r => setTimeout(r, 5000))]);   // let it release the home directory before anything cleans up
      await Promise.all(pending);   // an acceptance racing completion/abort must be accounted for before returning
      if (threadId) this.captureRecord(h.session(sessionId));   // T-7: the turn's rollout lines into the record
    }
    if (aborted) { error = 'aborted by host'; limited = undefined; transient = false; }   // a late failed completion must not replace the host stop
    const accepted = steers.filter(x => x.accepted), answered = succeeded && !error;
    void tag;
    return { error, ...((transient || isTransientError(error)) ? { transient: true as const } : {}), spend: codexTurnSpend(usageFirst, usageLatest),
      unanswered: answered ? [] : accepted.map(x => x.asPrompt), unansweredConvs: answered ? [] : accepted.flatMap(x => x.convs),
      answeredConvs: answered ? accepted.flatMap(x => x.convs) : [], ...(limited ? { limited } : {}) };
  }

  /** Close a session for good: clean the home directory and retire temporary workers. */
  private finish(s: Session, summary?: string) {
    const home = this.h.db.tx(() => {
      const current = this.h.session(s.id);
      if (current.status !== s.status || (s.status === 'idle' && current.updated_at !== s.updated_at)) return;
      this.h.closeSession(current.id, summary);
      return current.keep_home ? undefined : current.home_dir;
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
