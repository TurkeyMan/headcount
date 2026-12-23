import { PeerChats, visibleConversation } from './peer-chat.ts';
import { IMPORT_PROFILE_CHANGED, nativeSessionProfile } from './native-session-profile.ts';
import { commandResults } from './command-results.ts';
// Domain core: org chart and seats, side-context, conversations, knowledge base, tickets/items,
// projects, events and notices, vault. Plain synchronous DB work; tools and CLI are thin wrappers.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { DB, ftsQuery, now } from './db.ts';
import { recordUsage, usageHistory, archivedUsage } from './usage.ts';
import { codexCostEstimate } from './codex-cost.ts';
import type { CostGroup } from './codex-cost.ts';
import { checkPlan, resolvePlan } from './agy-quota.ts';
import type { AccountUsage } from './accounts.ts';
import { activeQuotaHolds, applicableQuotaHold, quotaHoldFields, quotaReply, reconcileQuotaHold, type QuotaHold, type StoredQuotaHolds } from './quota-hold.ts';
import { isAgySignIn, markAgyAliases } from './model-options.ts';
import { addAgyCompanion, agyBucket, agyModelBucket, signInKey, validateAgyUsage } from './agy-accounts.ts';
import { freshReading, knownExhaustion, selectWorker } from './worker-selection.ts';
type Selection = ReturnType<typeof selectWorker> & { explicit?: true };
import { isRunnable, isRuntime, modelFits, noRuntimeReason, PROVIDERS, PROVIDER_LABEL, providerByName } from './providers.ts';
import type { Provider, Runtime } from './providers.ts';
import { packetIdentity, reviewPacketSchema, reviewVerdictSchema, reviewResultText, reviewReportLink, reviewCriteriaSchema,
  snapshotCriteria, roundCriteria, criteriaProblem, criteriaChecklist, type ReviewCriterion, type RoundCriterion } from './reviews.ts';
import type { PinnedHead, ReviewPacket, ReviewRound, ReviewVerdict, ReviewVerdictInput } from './reviews.ts';
import type { ForgeLandingSnapshot, VerifiedMerge } from './forge-merge.ts';
import type { CiOutcome, SignoffCandidate } from './forge-ci.ts';
import { ghPrHead, githubPrUrl } from './pr-heads.ts';
import type { PrHead, PrHeadReader } from './pr-heads.ts';
import { forgePrHeads, PendingHeads } from './forge-artifacts.ts';
import { renderEntry } from './startup-documents.ts';
import type { CodexSandbox } from './codex-sandbox.ts';
import { availableRoleWorkdirs, canonicalIfAvailable, containsPath, isProtectedWorkdir, sharedWorkerWorkdirs } from './worker-workdirs.ts';
import { CODE_REF_FIELDS, normalizeCodeRef, codeRefText } from './code-refs.ts';
import type { CodeRef, CodeRefFields } from './code-refs.ts';
import { checkTicketIssueProject, setTicketIssue, ticketIssue } from './ticket-forge-issues.ts';
import { awarenessNoticeSql, batchedNoticeSql, QUIET_TYPES } from './notices.ts';
import { CodexForkHistoryError, recordsFor } from './records.ts';
import { cancelThreadArchive, queueThreadArchive, recordNativeThread } from './thread-archive.ts';
import { nativeSegments, nativeTranscriptTargets, removeNativeTargets } from './worker-delete.ts';
import { heldForRevival, removeHomeTree, trustedRepoRoots } from './home-cleanup.ts';
import type { CodexForkSplit, NoticeRef, RecordLine } from './records.ts';
import type { NativeTarget } from './worker-delete.ts';
import { mergeWake, idleGapSeconds, estimateWarmth, NO_TURN_CACHE } from './cache-warmth.ts';
import type { WakeCause, TurnCache, Warmth, WarmthRow } from './cache-warmth.ts';

export type Position = {
  id: number; slug: string; title: string; description: string; role_prompt: string; review_criteria: string;
  reports_to: number | null; kind: 'standing' | 'worker'; model: string | null; can_manage: number; account_id: number | null; worker_models: string | null; worker_model_pairs: string | null;
  deleted_at: string | null; project_id: number | null;
  cross_company_send?: number;
  network?: number | null;   // T-8: NULL inherits (on), 0 off, 1 on
  codex_sandbox?: CodexSandbox | null;
  exhaustion_migration?: ExhaustionMigration | null;   // NULL is off
};
/** What a role does with queued work whose account ran out: wait (off), move the session (swap), or start a fresh one (handover). */
export type ExhaustionMigration = 'off' | 'swap' | 'handover';
export const EXHAUSTION_MIGRATIONS: readonly ExhaustionMigration[] = ['off', 'swap', 'handover'];
/** A coordinated provider owns its own execution lifecycle; the host never moves its sessions between accounts. */
export const MIGRATION_NOT_APPLIED = 'Not applied: this company runs turns through a coordinated provider, which keeps its own account handling.';
/** What migrateExhausted did with a queued session on an exhausted account. */
export type MigrationOutcome = { outcome: 'swap' | 'handover'; to: string; session: number } | { outcome: 'wait'; reason: string } | { outcome: 'skip' };
export type WorkerModelPair = { account_id: number; account: string; model: string; effort?: string | null };
type RoleWorkdir = { id: number; path: string };
export type Account = { id: number; name: string; provider: Provider; kind: 'default' | 'config_dir' | 'api_key_env'; value: string; note: string; usage_json: string | null; usage_at: string | null; default_model?: string | null; disabled_at?: string | null; disabled_reason?: string | null; plan?: string | null; plan_usd_month?: number | null; parent_account_id?: number | null };
/** An undelivered notice as the host sees it (peekNotices / takeNotices). */
export type PendingNotice = { id: number; urgent: number; body: string; created_at: string; type: string; entity_type: string; entity_id: number; actor_id: number | null };
export type Request = { id: number; asker_id: number; to_id: number; session_id: number | null; ticket_id: number | null; working_on: string; refs: string; why_yours: string; conversation_id: number | null; situation: string; question: string; options: string; kind: 'decision' | 'assistance'; status: 'open' | 'answered' | 'withdrawn'; answer: string | null; answered_by: number | null; created_at: string; answered_at: string | null };
export { modelFits };
export type Staff = {
  id: number; handle: string; name: string; name_custom: number; kind: 'agent' | 'human';
  manager_id: number | null; status: 'active' | 'paused' | 'retired'; persona: string | null; model: string | null; account_id: number | null;
  effort?: string | null;
  broadcast_wake: number;
  admin_retired_at: string | null;
  deleted_at: string | null;
  start_error: string | null; start_error_at: string | null;
};
export const BROADCAST_TYPE = 'notice.broadcast';
/** T-237: a deleted worker's tombstone is renamed to this prefix plus its id, and shown as "Deleted worker". */
export const DELETED_HANDLE_PREFIX = 'deleted-worker-', DELETED_WORKER_NAME = 'Deleted worker';
export const BROADCAST_DELIVERIES = ['next_turn', 'wake_related_idle', 'wake_all_idle'] as const;
export type WorkdirScope = 'project' | 'worker' | 'session';
const WORKDIR_TABLE = { project: 'projects', worker: 'staff', session: 'sessions' } as const;

export type Session = {
  workdirs_told?: string | null;
  import_source?: string | null;
  import_fork?: string | null;
  import_ancestor?: number;
  import_account_id?: number | null;
  import_pending?: number;
  import_profile?: string | null;
  native_profile?: string | null;
  launch_cwd?: string | null;
  id: number; staff_id: number; position_id: number | null; sdk_session_id: string | null; status: string;
  private_broadcast: number;
  prompt: string | null; home_dir: string | null; ticket_id: number | null; turns: number; cost_usd: number;
  end_requested: number; keep_home: number; home_removed_at?: string | null; summary: string | null; error: string | null; model: string | null; account_id: number | null; runtime: Runtime | null; updated_at: string;
  usage_mark: string | null; prompt_convs: string; prompt_wake?: string; pause_now: number; interrupt_by?: number | null; ended_at: string | null; active_prompt: string | null; switch_json?: string | null;
  effort?: string | null;
  first_prompt_state?: 0 | 1 | 2;
  role_workdir_ids?: string;
  network_told?: string | null;
};
/** T-7: a session's pending model/account change or handover, and its lineage. Stored as sessions.switch_json. */
export type SwitchState = {
  backend_default?: true;                                                             // defer model selection to the pinned account's backend
  explicit?: true;                                                                    // the person's own account|model pair, used as chosen: waits while that account is held or known exhausted
  // applied by the host at the start of the next turn; by is null when the host itself moved the session (auto says why)
  pending?: { model?: string | null; account_id?: number; effort?: string | null; by: number | null; at: string; auto?: { reason: string; from: string } };
  seed?: { from_nid: string; mode: 'raw' | 'translated' };                           // Seed a fresh Codex or Gemini session from this segment
  handover?: { model?: string | null; account_id?: number; effort?: string | null; by: number | null; note?: string; failure?: string; ask?: string }; // a rejected target needs a fresh request; ask is the prompt that requested the brief
  live_handover?: LiveHandover;                                                       // T-238: handing work over to another, live agent
  from_session?: number;                                                              // this session took over from that one
  to_session?: number;                                                                // this session handed over to that one
};
/** T-238: a live handover from this session to another agent's live session. The brief is the handover record; given_at/event_id
 *  mark it sent as a loud notice to the target, and to_session is the target session it was sent to: receipt counts only there.
 *  completed_at marks the transfer. A failure keeps everything with the source. */
export type LiveHandover = { to: number; by: number; at: string; note?: string; brief?: string; given_at?: string; event_id?: number; to_session?: number; failure?: string; completed_at?: string };
/** What one turn spent (T-41). null = the runtime did not report it. tokens_in excludes cache reads and writes. */
export type Spend = { cost_usd: number | null; tokens_in: number | null; tokens_out: number | null; cache_read: number | null; cache_write: number | null };
export type Ticket = {
  id: number; kind: string; project_id: number | null; milestone_id: number | null; parent_id: number | null;
  title: string; label: string | null; brief: string; now: string; status: string; priority: string; created_by: number;
  owner_id: number | null; assignee_id: number | null; origin_ticket_id: number | null; origin_session_id: number | null;
  due_at: string | null; workdirs: string; result: string | null; created_at: string; updated_at: string;
};
type TicketBlocker = { kind: 'explicit'; reason: string }
  | { kind: 'dependency'; ref: string; title: string; status: string };
export type TicketQuery = { status?: string; kind?: string; assignee?: string; owner?: string; project?: string; tags?: string[]; open_only?: boolean; unassigned?: boolean; query?: string; limit?: number };
type TicketPatch = Partial<{
  status: string; title: string; label: string; brief: string; kind: string; priority: string; due_at: string; owner: string; assignee: string;
  now: string; result: string; workdirs: string[]; tags: string[]; add_depends_on: number[]; project: string; milestone: number; issue_url: string;
}>;
type TicketSignoff = { mode: 'author' | 'review' | 'legacy'; reason?: string; heads?: PinnedHead[]; review_event_id?: number };
type PendingForgeSignoff = { id: number; candidate: SignoffCandidate };
type CiTransition = CiOutcome & { candidateId: number };
export type Item = {
  id: number; owner_type: string; owner_id: number; kind: string; text: string; state: string;
  outcome: string | null; sub_ticket_id: number | null; reviewer_id: number | null;
};
type Conversation = { id: number; title: string; agenda: string; kind: string; status: string; created_by: number; summary: string | null; created_at: string; updated_at: string };
type Project = { id: number; slug: string; name: string; description: string; lead_id: number | null; status: string; now: string; health: string; startup_guidance: string };
export type EntityRef = [type: string, id: number];

const MANAGEMENT_ROLE_HOPS = 20;

export class HarnessError extends Error {}
const fail = (msg: string): never => { throw new HarnessError(msg); };
/** An agy sign-in's catalogue as pickers read it: combined model-effort IDs it also offers as base model plus effort are marked. */
const agyCatalogue = <U extends AccountUsage>(a: Account, u: U): U =>
  isAgySignIn(a) && Array.isArray(u.models) ? { ...u, models: markAgyAliases(u.models) } : u;

// ── image attachments (T-22, decided in D-2) ──
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024, IMAGES_PER_MESSAGE = 4;
/** An image to post with a message, already read into memory. */
export type ImageFile = { name: string; bytes: Buffer };
export type Attachment = { id: number; message_id: number; path: string; mime: string; bytes: number; created_by: number; created_at: string };
/** The type of an image by its content, never by its name or a claimed type: png, jpeg, gif, webp only. */
export function sniffImage(b: Buffer): { mime: string; ext: string } | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return { mime: 'image/gif', ext: 'gif' };
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return undefined;
}
/** A marker that reads well in text and cannot break out of its brackets or onto another line. */
const markerName = (name: string, ext: string) => name.replace(/[\[\]\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || `image.${ext}`;
export const MARKER_RE = /\[image A-(\d+): [^\]\n]*\]/g;

export const TICKET_KINDS = ['task', 'epic', 'issue'] as const;
export const TICKET_STATUSES = ['backlog', 'open', 'in_progress', 'blocked', 'review', 'signed_off', 'done', 'cancelled'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const ITEM_KINDS = ['scope', 'risk', 'consideration', 'check'] as const;
const ITEM_HEADINGS: Record<string, string> = { scope: 'Scope', risk: 'Risks', consideration: 'Considerations', check: 'Checklist' };
const LINE = 160, LOG_LINE = 240, KB_MAX = 8000, LABEL_MAX = 24;
/** Side-context memory limits: a body fits a real memory file; the key and summary line make up the index. */
export const CTX_MAX = 32768, CTX_KEY_MAX = 60;
export type ContextOwner = 'staff' | 'position' | 'project';
export type ContextScope = { type: ContextOwner; id: number; scope: string; label: string };
export type MemoryIndexEntry = { key: string; summary: string; chars: number; more: boolean; updated_at: string; updated_by: string };
/** The index line for a memory: its summary, else the body's first non-empty line, collapsed and cut to one line. */
export function memorySummary(summary: string, value: string): string {
  if (summary.trim()) return summary.trim();
  const first = value.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
  return first.length > LINE ? first.slice(0, LINE - 1) + '…' : first;
}
/** A ticket's short label (D-5): 1–2 words shown beside people in the UI. "" clears it. */
const ticketLabel = (s: string): string | null => {
  const t = s.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (t.length > LABEL_MAX || t.split(' ').length > 3) fail(`Ticket label must be 1–2 words (max ${LABEL_MAX} chars), e.g. "back-nav"; got "${t}"`);
  return t;
};
/** What to show for a ticket next to a person: its label, else its title trimmed to a few words. */
export function shortLabel(t: { title: string; label: string | null }): string {
  if (t.label) return t.label;
  const title = t.title.trim();
  return title.length <= LABEL_MAX ? title : title.slice(0, LABEL_MAX).replace(/[\s:,;.-]+\S*$/, '') + '…';
}

const normTag = (t: string) => t.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';
/** Review affinity (T-36): the worker pool fresh reviewers come from, how many open reviews a reviewer may hold before step (c)
 *  passes them over, and how a session ended by the host's idle sweep is summarised. */
export const REVIEW_POOL = 'reviewer', REVIEW_CAPACITY = 3, SWEEP_SUMMARY = 'Ended by the host after';
/** T-247: an open ticket PR more than this many commits behind the default branch earns its author one rebase nudge. */
export const DEFAULT_REBASE_BEHIND_LIMIT = 5;
/** Keep this set small; add categories only when weekly usage and repeated other reasons justify them. */
export const REST_CATEGORIES = {
  waiting: { help: 'waiting on a named agent, review or decision; on is required', on: 'name an agent (@handle), review ticket (T-n) or decision (D-n)' },
  blocked: { help: 'cannot go on; reason and who can resolve it (on=@x) required; sets your ticket to blocked', reason: 'say what blocks you', on: 'name who can resolve it, e.g. on="@riley"' },
  'needs-human': { help: 'a human must do something; use ask_assistance first (on=D-n)', reason: 'say what a human must do' },
  done: { help: 'nothing pending' },
  other: { help: 'anything else; free-text reason required', reason: 'say why you stopped' },
} satisfies Record<string, { help: string; reason?: string; on?: string }> as Record<string, { help: string; reason?: string; on?: string }>;
export type RestCategory = keyof typeof REST_CATEGORIES;
/** Historical rows stay untouched; unknown and retired categories display as other. */
export function restCategory(category: string): string {
  if (category === 'done-for-now') return 'done';
  if (category.startsWith('waiting-on-') && category !== 'waiting-on-limit') return 'waiting';
  return Object.hasOwn(REST_CATEGORIES, category) ? category : 'other';
}
export type RestNote = { id: number; staff_id: number; session_id: number | null; ticket_id: number | null; category: string; reason: string; on_ref: string | null; turns: number; created_at: string };
/** T-56 (C-14): an idle worker with work in progress and no stated reason is nudged after this long. */
export const NUDGE_IDLE_MS = 5 * 60_000;
/** Hard limits on agent chatter (C-8 burned most of a 5-hour window in under an hour). Humans are not bound by them. */
export const MAX_AGENT_CHAT = 5, AGENT_BURST = 12, AGENT_BURST_MINUTES = 10;
export const LIMIT_RESUME = 'Your last turn was cut off when the account reached its usage limit, possibly part-way through. The limit has reset. Check where your ticket and conversations stand, then carry on with what you were doing.';
/** T-7: what an agent is asked for when handing over, and how its successor's first prompt opens. */
export const HANDOVER_ASK = 'Write a brief for your successor and give it with handover_give, then stop. Your successor is you, starting fresh: it knows the harness, the org and your role, but nothing of this session. Cover: where the work stands; decisions made and why; what you tried that failed; the next steps, in order; the files, tickets, chats and articles involved; promises you made to people and anything you are waiting on. Be specific (paths, ids, names); leave out what the ticket and its chats already say plainly. Do not end your session yourself: handover_give does that.';
export const HANDOVER_INTRO = '[Handover] You are taking over from your own previous session (S-0), which handed over to you with the brief below. Its full record can be read with record_read (session S-0) when you need detail the brief leaves out; page it rather than reading it all. Carry on from where it stands.';
/** T-238: what the source of a live handover is asked for. Its successor is another agent, already at work. */
export const LIVE_HANDOVER_ASK = 'Write a brief for the agent taking over your work and give it with handover_give, then stop and end your turn. They are already at work on their own tasks and know the harness and the org, but nothing of this session. Cover: where each of your tickets and reviews stands; decisions made and why; what you tried that failed; the next steps, in order; the files, branches, worktrees, chats and articles involved; promises you made to people and anything you are waiting on. Be specific (paths, ids, names). Your tickets and review checks move to them, and this session closes, once they have received the brief. Until then keep everything as it is and start nothing new.';
/** An agent mentioned from outside a conversation sees this many messages before the mention, within this many characters. */
export const MENTION_CONTEXT = 5, MENTION_CONTEXT_CHARS = 1500;
/** T-314: a centered transcript read (conv_read C-n:m or around_id). By default just the post (C-748: the reader decides how much
 *  context it needs and asks with before/after); at most AROUND_MAX either side. */
export const AROUND_DEFAULT = 0, AROUND_MAX = 100;

const excerpt = (s: string, n = 280) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '');
/** Enforce terseness: one line, bounded length. */
function terse(s: string, max: number, what: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (!t) fail(`${what} cannot be empty`);
  if (t.length > max) fail(`${what} must be one terse line (max ${max} chars, got ${t.length}). Put detail on the ticket, in a conversation or in the vault, and link it.`);
  return t;
}
const closed = (status: string) => status === 'done' || status === 'cancelled';
const unfinishedTicketDependency = `EXISTS (SELECT 1 FROM ticket_deps d JOIN tickets prerequisite ON prerequisite.id=d.depends_on
  WHERE d.ticket_id=t.id AND prerequisite.status NOT IN ('done','cancelled'))`;

export class RoleAccountUnavailableError extends HarnessError {}

export class Harness {
  db: DB;
  readonly peerChats = new PeerChats(this);
  /** Legacy reader for repositories without a forge link. */
  prHeadReader: PrHeadReader = ghPrHead;
  /** PR heads in repositories linked through the company forge account, read by the Host with that account instead. */
  forgeHeadReader: typeof forgePrHeads = forgePrHeads;
  /** Whether this instance applies the CI gate. Stored gate rows are staged policy only: normal Serve and MCP never pass
   *  activation, so they keep the ungated lifecycle until a trusted activation path exists. */
  private peerCompanyHomes: readonly string[] = [];

  // Supplied by the verified company registry during startup, never from a request.
  setPeerCompanyHomes(homes: readonly string[]): void {
    this.peerCompanyHomes = [...homes];
  }

  get peerHomes(): readonly string[] { return this.peerCompanyHomes; }

  private protectedWorkdir(path: string): boolean {
    const homes = [this.context.home, ...this.peerCompanyHomes].map(home => canonicalIfAvailable(home) ?? home);
    return isProtectedWorkdir(path, homes);
  }

  private availableAdditionalWorkdirs(paths: readonly string[]) {
    return availableRoleWorkdirs(paths).filter(path => !this.protectedWorkdir(path));
  }

  importWorkdir(path: string): string {
    let canonical: string;
    try { canonical = sharedWorkerWorkdirs([path])[0]; }
    catch (error) { return fail((error as Error).message); }
    if (this.protectedWorkdir(canonical)) fail('The working folder overlaps a protected company directory or filesystem root.');
    return canonical;
  }

  validateImportProfile(session: Session, account: Account | null): void {
    const resumingEagerFork = !!session.import_fork && session.sdk_session_id === session.import_fork
      && account?.id === session.import_account_id;
    if ((session.import_pending || resumingEagerFork) && (!account || !session.import_profile || nativeSessionProfile(account) !== session.import_profile))
      fail(resumingEagerFork
        ? 'The native account profile changed. Restore the verified profile to resume, or switch this session to another account.'
        : 'The native account profile changed. Restore the verified profile to continue, or end this queued session and reload the list to reimport.');
  }

  importedSessionCwd(session: Session): string | null {
    if (!session.launch_cwd) return null;
    if (!this.availableAdditionalWorkdirs(this.workdirRecord('worker', session.staff_id).configured).includes(session.launch_cwd))
      fail('The imported working folder is unavailable or its personal grant was removed. Restore that folder in Worker Settings before resuming.');
    return session.launch_cwd;
  }

  private workdirRecord(scope: WorkdirScope, ref: string | number) {
    const id = scope === 'project' ? this.project(ref).id : scope === 'session' ? this.sessionRef(ref).id : this.staff(ref).id;
    const table = WORKDIR_TABLE[scope];
    const row = this.db.get<{ additional_workdirs: string; workdirs_version: number }>(
      `SELECT additional_workdirs,workdirs_version FROM ${table} WHERE id=?`, id)!;
    return { id, table, configured: JSON.parse(row.additional_workdirs) as string[], version: row.workdirs_version };
  }

  canManageAdditionalWorkdirs(by: number): boolean {
    const actor = this.staff(by);
    return actor.kind === 'human' && actor.status === 'active' && this.canManage(actor);
  }

  additionalWorkdirs(by: number, scope: WorkdirScope, ref: string | number) {
    if (!this.canManageAdditionalWorkdirs(by)) fail('Only a human manager can manage additional working folders.');
    const { configured, version } = this.workdirRecord(scope, ref);
    return { configured, available: this.availableAdditionalWorkdirs(configured), version };
  }

  saveAdditionalWorkdirs(by: number, scope: WorkdirScope, ref: string | number, input: unknown, version: unknown) {
    if (!this.canManageAdditionalWorkdirs(by)) fail('Only a human manager can manage additional working folders.');
    if (!Array.isArray(input) || input.length > 64) fail('Additional folders must be a list of up to 64 absolute directory paths.');
    return this.db.tx(() => {
      const record = this.workdirRecord(scope, ref);
      if (version !== record.version) fail('The folder list changed. Reload before saving.');
      if (scope === 'worker' && this.staff(record.id).kind !== 'agent') fail('Only workers have additional working folders.');
      if (scope === 'session' && this.session(record.id).status === 'done') fail('This session has ended.');
      const paths = new Set<string>();
      for (const candidate of input as unknown[]) {
        let path: string;
        try {
          // An unavailable saved entry can be kept while other entries are edited.
          path = typeof candidate === 'string' && record.configured.includes(candidate)
            ? candidate : sharedWorkerWorkdirs([candidate])[0];
        } catch (error) { return fail((error as Error).message); }
        if (this.protectedWorkdir(path) || this.protectedWorkdir(canonicalIfAvailable(path) ?? path))
          fail('Additional folders cannot include a filesystem root, a company database folder, or an ancestor of one.');
        paths.add(path);
      }
      const configured = [...paths];
      if (JSON.stringify(configured) === JSON.stringify(record.configured))
        return { configured, available: this.availableAdditionalWorkdirs(configured), version: record.version };
      this.db.run(`UPDATE ${record.table} SET additional_workdirs=?,workdirs_version=workdirs_version+1 WHERE id=?`, JSON.stringify(configured), record.id);
      return { configured, available: this.availableAdditionalWorkdirs(configured), version: record.version + 1 };
    });
  }

  sessionAdditionalWorkdirs(session: Session): string[] {
    const roleProject = (session.position_id ? this.position(session.position_id) : this.seatsOf(session.staff_id)[0])?.project_id;
    const ticket = session.ticket_id ? this.ticket(session.ticket_id) : undefined;
    const projects = new Set([roleProject, ticket?.assignee_id === session.staff_id && ticket.status !== 'done' && ticket.status !== 'cancelled' ? ticket.project_id : null]);
    const paths = this.workdirRecord('worker', session.staff_id).configured;
    if (session.id) paths.push(...this.workdirRecord('session', session.id).configured);
    for (const project of projects) if (project != null) paths.push(...this.workdirRecord('project', project).configured);
    return this.availableAdditionalWorkdirs([...new Set(paths)]);
  }

  // A file path may enter a protected company location through a descendant alias.
  additionalWorkdirContains(roots: readonly string[], path: string): boolean {
    const actual = canonicalIfAvailable(path);
    if (!actual || this.protectedWorkdir(actual)) return false;
    return this.availableAdditionalWorkdirs(roots).some(root => containsPath(root, path) && containsPath(root, actual));
  }

  constructor(db: DB = new DB()) {
    this.db = db;
    this.ensureDefaultAccounts();
    this.backfillAgyCompanions();
  }

  /** Gated: a project explicitly enabled by a manager. Connection health does not matter, so a lost
   *  connection leaves sign-off pending rather than skipping checks. */
  private ticketCiEnabled(ticket: Ticket) {
    return ticket.project_id !== null
      && !!this.db.get('SELECT 1 FROM forge_ci_projects WHERE project_id=? AND enforced=1', ticket.project_id);
  }

  get context() { return this.db.context; }

  // ───────────────────────────── references ─────────────────────────────

  /** "T-12", "C-5", "V-3", "S-2", "kb:slug", "P:slug" → [entity_type, id] */
  resolveRef(ref: string): EntityRef {
    const m = /^([TCVS])-?(\d+)$/i.exec(ref.trim());
    if (m) {
      const type = ({ T: 'ticket', C: 'conversation', V: 'vault', S: 'session' } as Record<string, string>)[m[1].toUpperCase()];
      const id = Number(m[2]);
      if (type === 'ticket') this.ticket(id); else if (type === 'conversation') this.conversation(id);
      return [type, id];
    }
    if (/^kb:/i.test(ref)) return ['kb_article', this.kbArticle(ref.slice(3)).id];
    if (/^(p|project):/i.test(ref)) return ['project', this.project(ref.replace(/^\w+:/, '')).id];
    return fail(`Bad reference "${ref}". Use T-12 (ticket), C-5 (conversation), kb:slug (article), P:slug (project), V-3 (vault).`);
  }

  refString([type, id]: EntityRef): string {
    switch (type) {
      case 'ticket': return `T-${id}`;
      case 'conversation': return `C-${id}`;
      case 'vault': return `V-${id}`;
      case 'session': return `S-${id}`;
      case 'request': return `D-${id}`;
      case 'kb_article': return 'kb:' + (this.db.get<{ slug: string }>('SELECT slug FROM kb_articles WHERE id=?', id)?.slug ?? id);
      case 'project': return 'P:' + (this.db.get<{ slug: string }>('SELECT slug FROM projects WHERE id=?', id)?.slug ?? id);
      default: return `${type}:${id}`;
    }
  }

  private refTitle([type, id]: EntityRef): string {
    const table = ({ ticket: 'tickets', conversation: 'conversations', kb_article: 'kb_articles', vault: 'vault' } as Record<string, string>)[type];
    const title = table ? this.db.get<{ title: string }>(`SELECT title FROM ${table} WHERE id=?`, id)?.title : undefined;
    return `${this.refString([type, id])}${title ? ` "${title}"` : ''}`;
  }

  addLink(from: string, to: string, by: number, note?: string) {
    const f = this.resolveRef(from), t = this.resolveRef(to);
    this.db.run('INSERT OR IGNORE INTO links (from_type,from_id,to_type,to_id,note,created_by,created_at) VALUES (?,?,?,?,?,?,?)', f[0], f[1], t[0], t[1], note ?? null, by, now());
    return `Linked ${this.refString(f)} ↔ ${this.refString(t)}`;
  }

  /** Everything linked to an entity, in either direction. */
  linksOf(type: string, id: number): string[] {
    return this.db.all<any>(
      `SELECT to_type AS t, to_id AS i, note FROM links WHERE from_type=? AND from_id=?
       UNION SELECT from_type, from_id, note FROM links WHERE to_type=? AND to_id=?`, type, id, type, id)
      .map(l => this.refTitle([l.t, l.i]) + (l.note ? ` — ${l.note}` : ''));
  }

  // ───────────────────────────── org ─────────────────────────────

  position(ref: string | number): Position {
    const p = typeof ref === 'number'
      ? this.db.get<Position>('SELECT * FROM positions WHERE id=?', ref)
      : this.db.get<Position>('SELECT * FROM positions WHERE slug=? AND deleted_at IS NULL', ref);
    return p ?? fail(`No such position: ${ref}`);
  }

  positions(): Position[] { return this.db.all<Position>('SELECT * FROM positions WHERE deleted_at IS NULL ORDER BY id'); }

  /** Remove an inactive role and, for a worker pool, retire its confirmed occupants in the same transaction. */
  deletePosition(by: number, slug: string, expectedOccupants: string[], expectedPositionId?: number) {
    return this.db.tx(() => {
      if (!this.canManage(this.staff(by))) fail('Your position does not carry management rights for this. Ask your manager.');
      // The active role, else the latest deleted one so a repeated delete reports already_deleted.
      const position = this.db.get<Position>('SELECT * FROM positions WHERE slug=? ORDER BY deleted_at IS NOT NULL, id DESC LIMIT 1', slug);
      if (!position) return fail(`No such position: ${slug}`);
      if (expectedPositionId !== undefined && expectedPositionId !== position.id)
        fail('This role has been replaced. Reload Roles before deleting it.');
      if (position.deleted_at) return { position: slug, already_deleted: true, retired: [], closed_sessions: [] };

      const at = now();
      const occupants = this.db.all<Staff>(`SELECT DISTINCT st.* FROM staff st JOIN seats s ON s.staff_id=st.id
        WHERE s.position_id=? AND (s.until IS NULL OR s.until>?) ORDER BY st.id`, position.id, at);
      const handles = occupants.map(s => s.handle);
      const expected = expectedOccupants.map(handle => handle.replace(/^@/, '').toLowerCase());
      if (handles.length !== expected.length || handles.some(handle => !expected.includes(handle)))
        fail(`Current occupants of ${slug} differ from the expected list: ${handles.map(handle => '@' + handle).join(', ') || '(none)'}.`);
      if (position.kind !== 'worker' && occupants.length) fail('End all standing role seats before removing the role.');
      const child = this.db.get<{ slug: string }>('SELECT slug FROM positions WHERE reports_to=? AND deleted_at IS NULL', position.id);
      if (child) fail(`Reassign the reporting line of ${child.slug} before removing ${slug}.`);

      const sessions: Session[] = [];
      for (const worker of occupants) {
        if (worker.kind !== 'agent' || worker.id === by ||
            this.seatsOf(worker.id).some(seat => seat.id !== position.id))
          fail(`@${worker.handle} cannot be retired as an exclusive agent occupant of ${slug}.`);
        const ticket = this.db.get<{ id: number }>(`SELECT t.id FROM tickets t WHERE t.status NOT IN ('done','cancelled')
          AND (t.assignee_id=? OR t.owner_id=? OR EXISTS (SELECT 1 FROM items i
            WHERE i.owner_type='ticket' AND i.owner_id=t.id AND i.reviewer_id=? AND i.state='open'))`, worker.id, worker.id, worker.id);
        if (ticket) fail(`Resolve @${worker.handle}'s work on T-${ticket.id} before retirement.`);
        if (this.db.get("SELECT 1 FROM requests WHERE status='open' AND (asker_id=? OR to_id=?)", worker.id, worker.id) ||
            this.db.get('SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL', worker.id) ||
            this.db.get("SELECT 1 FROM projects WHERE lead_id=?", worker.id) ||
            this.db.get("SELECT 1 FROM staff WHERE manager_id=? AND status<>'retired'", worker.id))
          fail(`Resolve @${worker.handle}'s pending work or responsibilities before retirement.`);
        for (const session of this.db.all<Session>("SELECT * FROM sessions WHERE staff_id=? AND status IN ('idle','queued','running')", worker.id)) {
          const change = this.switchState(session);
          if (session.status !== 'idle' || session.prompt !== null || session.active_prompt !== null ||
              session.prompt_convs !== '[]' || session.end_requested || session.pause_now ||
              change.pending || change.handover || (change.live_handover && !change.live_handover.failure && !change.live_handover.completed_at) || change.seed ||
              this.db.get('SELECT 1 FROM notices WHERE claimed_session=? AND delivered_at IS NULL', session.id) ||
              (session.ticket_id && this.db.get("SELECT 1 FROM tickets WHERE id=? AND status NOT IN ('done','cancelled')", session.ticket_id)))
            fail(`S-${session.id} is not quiescent. Resolve its pending work before retiring @${worker.handle}.`);
          sessions.push(session);
        }
      }
      const roleSessions = this.db.all<{ id: number }>("SELECT id FROM sessions WHERE position_id=? AND status IN ('idle','queued','running')", position.id);
      if (roleSessions.some(session => !sessions.some(ending => ending.id === session.id)))
        fail(`End the sessions still using ${slug} before removing it.`);

      for (const session of sessions) this.closeSession(session.id, undefined, by);
      for (const worker of occupants) {
        this.retire(worker.id);
        this.db.run('UPDATE staff SET admin_retired_at=? WHERE id=?', at, worker.id);
        this.emit({ type: 'staff.retired', entity: ['staff', worker.id], actor: by,
          summary: `@${worker.handle} retired during removal of ${slug}.` });
      }
      this.db.run('DELETE FROM position_workdirs WHERE position_id=?', position.id);
      this.db.run(`UPDATE positions SET deleted_at=?, reports_to=NULL, can_manage=0, model=NULL, account_id=NULL,
        worker_models=NULL, worker_model_pairs=NULL WHERE id=?`, at, position.id);
      this.emit({ type: 'position.deleted', entity: ['position', position.id], actor: by, summary: `Removed position ${slug}.` });
      return { position: slug, already_deleted: false, retired: handles.map(handle => '@' + handle),
        closed_sessions: sessions.map(session => `S-${session.id}`) };
    });
  }

  positionWorkdirs(positionId: number | null): RoleWorkdir[] {
    return this.db.all('SELECT id,path FROM position_workdirs WHERE position_id=? ORDER BY sort_order,id', positionId);
  }

  /** Replace the role's ordered list and retain the identities of unchanged grants. */
  savePositionWorkdirs(slug: string, input: unknown, version: unknown): RoleWorkdir[] {
    if (!Array.isArray(input) || input.length > 64) fail('Additional folders must be a list of up to 64 absolute directory paths.');
    return this.db.tx(() => {
      const { id } = this.position(slug);
      const current = this.positionWorkdirs(id);
      if (version !== current.map(grant => grant.id).join(',')) fail('The folder list changed. Reload Roles before saving.');
      const existing = new Map(current.map(grant => [grant.path, grant.id]));
      const folders = new Set<string>();
      for (const path of input as unknown[]) {
        // Keep existing entries editable even if their directory has gone offline.
        if (typeof path === 'string' && existing.has(path)) folders.add(path);
        else {
          try { folders.add(sharedWorkerWorkdirs([path])[0]); }
          catch (error) { fail((error as Error).message); }
        }
      }
      for (const grant of current) if (!folders.has(grant.path)) this.db.run('DELETE FROM position_workdirs WHERE id=?', grant.id);
      [...folders].forEach((path, index) => {
        const grantId = existing.get(path);
        if (grantId === undefined) this.db.run('INSERT INTO position_workdirs (position_id,path,sort_order) VALUES (?,?,?)', id, path, index);
        else this.db.run('UPDATE position_workdirs SET sort_order=? WHERE id=? AND sort_order<>?', index, grantId, index);
      });
      return this.positionWorkdirs(id);
    });
  }

  /**
   * A new role with another role's whole configuration under a new slug and title: reporting line, kind, project, prompt,
   * responsibilities, review criteria, management rights, account/model choices with effort, network, quota handling, expertise and extra
   * folders. Occupants and side-context stay with the source. Shell access and extra folders are grants: each is copied only
   * when the caller may grant it (`may`); otherwise the clone goes without and the result says so.
   */
  clonePosition(by: number, source: string, target: { slug: string; title: string }, may: { shellAccess: boolean; folders: boolean }) {
    return this.db.tx(() => {
      if (!this.canManage(this.staff(by))) fail('Your position does not carry management rights for this. Ask your manager.');
      const from = this.position(source), title = target.title.trim();
      if (!/[a-z0-9]/i.test(target.slug)) fail('The new role needs an ID.');
      if (!title) fail('The new role needs a title.');
      const slug = slugify(target.slug);
      if (this.db.get('SELECT 1 FROM positions WHERE slug=? AND deleted_at IS NULL', slug)) fail(`Position ${slug} already exists.`);
      const project = from.project_id ? this.project(from.project_id) : null;
      if (project?.status === 'complete') fail(`P:${project.slug} is complete, so a new role cannot join it. Move ${from.slug} to an active project or company-wide first.`);
      const shell = may.shellAccess ? from.codex_sandbox ?? null : null, folders = this.positionWorkdirs(from.id);
      this.db.run(`INSERT INTO positions (slug,title,description,role_prompt,review_criteria,reports_to,kind,model,can_manage,account_id,worker_models,worker_model_pairs,network,codex_sandbox,exhaustion_migration,project_id,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, slug, title, from.description, from.role_prompt, from.review_criteria, from.reports_to, from.kind, from.model,
        from.can_manage, from.account_id, from.worker_models, from.worker_model_pairs, from.network ?? null, shell, from.exhaustion_migration ?? null,
        from.project_id, now());
      const clone = this.position(slug);
      this.setTags('position', clone.id, this.tagsOf('position', from.id));
      if (may.folders) folders.forEach((grant, index) =>
        this.db.run('INSERT INTO position_workdirs (position_id,path,sort_order) VALUES (?,?,?)', clone.id, grant.path, index));
      this.emit({ type: 'position.cloned', entity: ['position', clone.id], actor: by, summary: `Created position ${slug} as a copy of ${from.slug}.` });
      return { position: slug, title, cloned_from: from.slug,
        shell_access_reset: !may.shellAccess && from.codex_sandbox != null, folders_not_copied: may.folders ? 0 : folders.length };
    });
  }

  /** Create or update a position. */
  definePosition(p: {
    slug: string; title?: string; description?: string; role_prompt?: string; reports_to?: string;
    kind?: 'standing' | 'worker'; model?: string; can_manage?: boolean; account?: string; expertise?: string[]; worker_models?: string[];
    worker_model_pairs?: Omit<WorkerModelPair, 'account'>[];
    cross_company_send?: boolean;
    network?: boolean | null;   // T-8: null returns the role to the default (on)
    codex_sandbox?: CodexSandbox | null;
  exhaustion_migration?: ExhaustionMigration | null;   // null returns the role to the default (off)
    project?: string;   // T-2: slug of the role's project; "" makes it company-wide; omitted leaves it unchanged
  }): Position {
    return this.db.tx(() => this.savePosition(p));
  }

  private savePosition(p: Parameters<Harness['definePosition']>[0]): Position {
    // A deleted role with this slug is history: defining the slug again creates a new role with a new ID.
    const existing = this.db.get<Position>('SELECT * FROM positions WHERE slug=? AND deleted_at IS NULL', p.slug);
    const accountId = p.account === undefined ? existing?.account_id ?? null : p.account ? this.enabledAccount(p.account).id : null;
    const parent = p.reports_to === undefined ? existing?.reports_to ?? null : p.reports_to ? this.position(p.reports_to).id : null;
    const projectId = p.project === undefined ? existing?.project_id ?? null : p.project ? this.roleProjectChoice(p.project, existing?.project_id ?? null) : null;
    const models = p.worker_models === undefined ? JSON.parse(existing?.worker_models ?? '[]') as string[] : p.worker_models;
    if (!Array.isArray(models) || models.length > 50 || models.some(m => typeof m !== 'string' || !m.trim() || m.length > 200)) fail('worker_models must contain up to 50 nonempty model IDs');
    const workerModels = [...new Set(models.map(m => m.trim()))];
    const previousPairs = p.worker_model_pairs === undefined ? this.workerModelPairs(existing) : this.roleModelChoices(existing).pairs;
    const pairs = p.worker_model_pairs === undefined ? previousPairs : this.validateWorkerModelPairs(p.worker_model_pairs, previousPairs);

    if (workerModels.length && (accountId || (p.model === undefined ? existing?.model : p.model))) fail('Clear the fixed role account and model to use suitable models');
    const storedModels = workerModels.length ? JSON.stringify(workerModels) : null;
    const storedPairs = p.worker_model_pairs === undefined ? existing?.worker_model_pairs ?? null : JSON.stringify(pairs);
    if (p.network !== undefined && p.network !== null && typeof p.network !== 'boolean') fail('network must be true, false or null');
    if (p.cross_company_send !== undefined && typeof p.cross_company_send !== 'boolean') fail('cross_company_send must be true or false');
    const crossCompany = p.cross_company_send === undefined ? existing?.cross_company_send ?? 0 : Number(p.cross_company_send);
    const network = p.network === undefined ? existing?.network ?? null : p.network === null ? null : p.network ? 1 : 0;
    if (p.exhaustion_migration != null && !EXHAUSTION_MIGRATIONS.includes(p.exhaustion_migration)) fail('exhaustion_migration must be off, swap, handover or null');
    if (p.codex_sandbox != null && p.codex_sandbox !== 'confined' && p.codex_sandbox !== 'full') fail('codex_sandbox must be confined, full or null');
    const sandbox = p.codex_sandbox === undefined ? existing?.codex_sandbox ?? null : p.codex_sandbox;
    const migration = p.exhaustion_migration === undefined ? existing?.exhaustion_migration ?? null
      : p.exhaustion_migration === null || p.exhaustion_migration === 'off' ? null : p.exhaustion_migration;
    if (!existing) {
      if (!p.title) fail('A new position needs a title');
      this.db.run(`INSERT INTO positions (slug,title,description,role_prompt,reports_to,kind,model,can_manage,account_id,worker_models,worker_model_pairs,network,codex_sandbox,exhaustion_migration,cross_company_send,project_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        slugify(p.slug), p.title!, p.description ?? '', p.role_prompt ?? '', parent, p.kind ?? 'standing', p.model || null, p.can_manage ? 1 : 0, accountId, storedModels, storedPairs, network, sandbox, migration, crossCompany, projectId, now());
      if (p.expertise) this.setTags('position', this.position(slugify(p.slug)).id, p.expertise);
      return this.position(slugify(p.slug));
    }
    this.db.run('UPDATE positions SET title=?, description=?, role_prompt=?, reports_to=?, kind=?, model=?, can_manage=?, account_id=?, worker_models=?, worker_model_pairs=?, network=?, codex_sandbox=?, exhaustion_migration=?, cross_company_send=?, project_id=? WHERE id=?',
      p.title ?? existing.title, p.description ?? existing.description, p.role_prompt ?? existing.role_prompt, parent, p.kind ?? existing.kind,
      p.model === undefined ? existing.model : p.model || null, p.can_manage === undefined ? existing.can_manage : p.can_manage ? 1 : 0, accountId, storedModels, storedPairs, network, sandbox, migration, crossCompany, projectId, existing.id);
    if (p.expertise) this.setTags('position', existing.id, p.expertise);
    return this.position(existing.id);
  }

  /** A project named for a role (T-2). A complete project may stay bound but cannot be newly chosen; paused is fine. */
  private roleProjectChoice(ref: string, current: number | null): number {
    const project = this.project(ref);
    if (project.status === 'complete' && project.id !== current) fail(`P:${project.slug} is complete; choose an active or paused project, or "" for company-wide`);
    return project.id;
  }

  /**
   * The project a role binds its agent to by default (T-2): the position the session runs under; with no session (CLI),
   * the one project all of the agent's current seats share. Several projects, or none, give null (company-wide).
   * Agents only: a human's tickets never take a project from their seats.
   */
  roleProjectOf(staffId: number, sessionId?: number | null): number | null {
    if (this.staff(staffId).kind !== 'agent') return null;
    const session = sessionId ? this.db.get<{ position_id: number | null; staff_id: number }>('SELECT position_id,staff_id FROM sessions WHERE id=?', sessionId) : undefined;
    if (session && session.staff_id === staffId) return session.position_id ? this.position(session.position_id).project_id ?? null : null;
    const projects = new Set(this.seatsOf(staffId).map(position => position.project_id ?? null));
    return projects.size === 1 ? [...projects][0] : null;
  }

  /** A role's project as the web UI shows it (T-2); null = company-wide. */
  roleProject(position: Position): { slug: string; name: string } | null {
    if (!position.project_id) return null;
    const { slug, name } = this.project(position.project_id);
    return { slug, name };
  }

  workerModelPairs(position?: Position): WorkerModelPair[] {
    return JSON.parse(position?.worker_model_pairs ?? '[]');
  }

  /** Read existing role settings as entries in the same candidate list. */
  roleModelChoices(position?: Position) {
    const pairs = this.workerModelPairs(position);
    const models = JSON.parse(position?.worker_models ?? '[]') as string[];
    if (position?.account_id) {
      const { account_id, model } = position;
      const legacy = { account_id, account: this.account(account_id).name, model: model ?? '' };
      if (!pairs.some(pair => pair.account_id === account_id && pair.model === legacy.model)) pairs.push(legacy);
    } else if (position?.model && !models.includes(position.model)) {
      models.push(position.model);
    }
    return { pairs, models };
  }

  private roleAccountDefault(account: Account) {
    if (account.default_model) return account.default_model;
    const usage = this.accountView(account).usage;
    const models = usage?.models ?? [];
    return models.find(model => model.id === usage?.default_model)?.id
      || models.find(model => model.default)?.id
      || (isAgySignIn(account) ? models.find(model => !model.alias_of)?.id : undefined) || null;
  }

  private validateWorkerModelPairs(input: Omit<WorkerModelPair, 'account'>[], previous: WorkerModelPair[]): WorkerModelPair[] {
    if (!Array.isArray(input) || input.length > Math.max(50, previous.length)) fail('worker_model_pairs must contain up to 50 account/model pairs');
    const pairs: WorkerModelPair[] = [];
    for (const pair of input) {
      if (!Number.isSafeInteger(pair?.account_id) || pair.account_id < 1 ||
          typeof pair.model !== 'string' || pair.model.length > 200) {
        fail('Each worker_model_pairs entry needs an account ID and a nonempty model ID');
      }
      const { account_id, model } = pair;
      if (pairs.some(p => p.account_id === account_id && p.model === model)) continue;
      const saved = previous.find(p => p.account_id === account_id && p.model === model);
      if (saved) {
        // Preserve effort when old callers omit it and keep unlisted pairs editable.
        if (pair.effort != null && pair.effort !== saved.effort) {
          const account = this.account(account_id);
          this.checkEffort(account, model || this.roleAccountDefault(account), pair.effort);
        }
        pairs.push(pair.effort === undefined ? saved : { ...saved, effort: pair.effort });
      } else {
        if (!model.trim()) fail('A new account/model pair needs a model ID');
        const account = this.enabledAccount(account_id);
        if (!this.offers(account, model) || !this.accountView(account).usage?.models?.some(m => m.id === model)) {
          fail(`Model ${model} is not listed for account ${account.name}`);
        }
        this.checkEffort(account, model, pair.effort);
        pairs.push({ account_id, account: account.name, model, ...(pair.effort != null ? { effort: pair.effort } : {}) });
      }
    }
    return pairs;
  }

  // ── accounts and models ──

  account(ref: string | number): Account {
    const l = typeof ref === 'number' ? this.db.get<Account>('SELECT * FROM accounts WHERE id=?', ref) : this.db.get<Account>('SELECT * FROM accounts WHERE name=?', ref);
    if (!l) return fail(`No such account: ${ref}. See account_list.`);
    return this.accountWithPrimary(l);
  }

  accounts(): Account[] { return this.db.all<Account>('SELECT * FROM accounts ORDER BY name').map(a => this.accountWithPrimary(a)); }

  private accountWithPrimary(a: Account): Account {
    if (isAgySignIn(a)) a = validateAgyUsage(a);
    if (!a.parent_account_id) return a;
    const primary = this.db.get<Account>('SELECT * FROM accounts WHERE id=?', a.parent_account_id)!;
    return { ...a, kind: primary.kind, value: primary.value, plan: primary.plan, plan_usd_month: primary.plan_usd_month,
      disabled_at: a.disabled_at ?? primary.disabled_at, disabled_reason: a.disabled_at ? a.disabled_reason : primary.disabled_reason };
  }

  private backfillAgyCompanions() {
    this.db.tx(() => {
      const missing = this.db.all<Account>(`SELECT * FROM accounts a WHERE provider='gemini' AND kind IN ('default','config_dir')
        AND parent_account_id IS NULL AND NOT EXISTS (SELECT 1 FROM accounts child WHERE child.parent_account_id=a.id) ORDER BY id`);
      for (const primary of missing) {
        const base = primary.name + '-3p';
        let name = base, suffix = 2;
        while (this.db.get('SELECT 1 FROM accounts WHERE name=?', name)) name = `${base}-${suffix++}`;
        addAgyCompanion(this.db, primary, name, true);
        if (name !== base) this.emit({ type: 'account.companion_name', entity: ['account', primary.id],
          summary: `Registered ${name} for ${primary.name} because ${base} is already in use.` });
      }
    });
  }

  /**
   * An account named as an explicit choice (a person's, a role's, a session target). A disabled account is refused, never
   * substituted; so is one that cannot run sessions (T-311: Gemini accounts are catalogue and usage only).
   */
  enabledAccount(ref: string | number): Account {
    const a = this.account(ref);
    if (a.disabled_at) fail(`Account ${a.name} is disabled${a.disabled_reason ? ` (${a.disabled_reason})` : ''}. Choose an enabled account, or re-enable it with account_define disabled=false.`);
    const noRuntime = noRuntimeReason(a);
    if (noRuntime) fail(`Account ${a.name} cannot run agent sessions: ${noRuntime}. Choose an account that can run agents.`);
    return a;
  }

  /** Explicit settings that point at an account: they would select it, so disabling waits until they are cleared (T-234, C-741). */
  accountReferences(id: number) {
    const staff = this.db.all<{ handle: string }>(`SELECT handle FROM staff WHERE account_id=? AND status!='retired' ORDER BY handle`, id).map(r => `@${r.handle}`);
    const positions = this.db.all<Position>('SELECT * FROM positions WHERE deleted_at IS NULL ORDER BY slug')
      .filter(p => p.account_id === id || this.workerModelPairs(p).some(pair => pair.account_id === id)).map(p => p.slug);
    const sessions = this.db.all<{ id: number }>(`SELECT id FROM sessions WHERE account_id=? AND status IN ('queued','running','idle') ORDER BY id`, id).map(r => `S-${r.id}`);
    return { staff, positions, sessions };
  }

  /**
   * Disable or re-enable an account (T-234). A disabled account stays in the registry with its sessions, usage and ledger
   * attributed to it; nothing selects it, its usage is no longer probed, and explicit choices of it are refused.
   * Disabling is refused while a person or role still names it; live sessions already on it are reported and left to finish.
   */
  setAccountDisabled(by: number | undefined, ref: string | number, disabled: boolean, reason = ''): { account: Account; live_sessions: string[] } {
    return this.db.tx(() => {
      const resolved = this.account(ref);
      const a = this.db.get<Account>('SELECT * FROM accounts WHERE id=?', resolved.id)!;
      if (!disabled && a.parent_account_id) {
        const primary = this.account(a.parent_account_id);
        if (primary.disabled_at) fail(`Enable ${primary.name} before enabling ${a.name}.`);
      }
      const refs = this.accountReferences(a.id);
      const child = this.db.get<Account>('SELECT * FROM accounts WHERE parent_account_id=? AND disabled_at IS NULL', a.id);
      if (child) {
        const childRefs = this.accountReferences(child.id);
        refs.staff.push(...childRefs.staff);
        refs.positions.push(...childRefs.positions);
        refs.sessions.push(...childRefs.sessions);
      }
      if (disabled === !!a.disabled_at) {
        if (disabled && reason.trim() && reason.trim() !== a.disabled_reason) this.db.run('UPDATE accounts SET disabled_reason=? WHERE id=?', reason.trim(), a.id);
        return { account: this.account(a.id), live_sessions: disabled ? refs.sessions : [] };
      }
      if (disabled && (refs.staff.length || refs.positions.length)) {
        fail(`Account ${a.name} is still named by ${[refs.staff.length ? `staff ${refs.staff.join(', ')}` : '', refs.positions.length ? `positions ${refs.positions.join(', ')}` : ''].filter(Boolean).join(' and ')}. ` +
          'Clear those settings (staff_set account="", position_define account="" or remove its worker_model_pairs) before disabling it.');
      }
      this.db.run('UPDATE accounts SET disabled_at=?, disabled_reason=? WHERE id=?', disabled ? now() : null, disabled ? reason.trim() || null : null, a.id);
      const actor = by ? `@${this.staff(by).handle}` : 'The host';
      this.emit({ type: disabled ? 'account.disabled' : 'account.enabled', entity: ['account', a.id], actor: by,
        summary: disabled ? `${actor} disabled account ${a.name}${reason.trim() ? `: ${reason.trim()}` : ''}. It is kept as history and no longer selected.${refs.sessions.length ? ` Live sessions on it finish as they are: ${refs.sessions.join(', ')}.` : ''}`
          : `${actor} re-enabled account ${a.name}.`,
        payload: { account: a.name, account_id: a.id, reason: reason.trim() || null, live_sessions: refs.sessions } });
      return { account: this.account(a.id), live_sessions: disabled ? refs.sessions : [] };
    });
  }

  /**
   * Create or update an account. `value` is a profile directory (config_dir) or the name of an environment variable (api_key_env),
   * never a secret. A config_dir account with no directory gets one under the data directory, to be signed in to once by a person.
   */
  defineAccount(p: { name: string; kind?: Account['kind']; value?: string; note?: string; provider?: string; default_model?: string; plan?: string; plan_usd_month?: number | null }): Account {
    return this.db.tx(() => this.writeAccount(p));
  }

  private writeAccount(p: Parameters<Harness['defineAccount']>[0]): Account {
    const existing = this.accountForDefinition(p.name), name = existing?.name ?? slugify(p.name);
    if (existing?.parent_account_id && [p.kind, p.value, p.provider, p.plan, p.plan_usd_month].some(v => v !== undefined))
      fail(`Configure the Antigravity sign-in and Google plan on ${this.account(existing.parent_account_id).name}.`);
    const provider = (p.provider ?? existing?.provider ?? 'claude') as Provider;
    if (!PROVIDERS.includes(provider)) fail('provider is "claude", "codex" or "gemini"');
    const kind = p.kind ?? existing?.kind ?? (provider === 'gemini' ? 'api_key_env' : 'default');
    // An account cannot change provider, or move between running agents and listing models only. Staff, roles, sessions and
    // usage history name it by ID, and none of them may silently become non-runnable (or start running), or run on another
    // vendor. Register another.
    // A Gemini API key and an agy sign-in are different credentials and probes, even while both only list models.
    const credentialChange = existing?.provider === 'gemini' && (existing.kind === 'api_key_env') !== (kind === 'api_key_env');
    if (existing && (existing.provider !== provider || isRunnable(existing) !== isRunnable({ provider, kind }) || credentialChange))
      fail(existing.provider !== provider
        ? `Account ${existing.name} is a ${PROVIDER_LABEL[existing.provider] ?? existing.provider} account; register a new account for ${PROVIDER_LABEL[provider]}.`
        : credentialChange && isRunnable(existing) === isRunnable({ provider, kind })
          ? `Account ${existing.name} ${existing.kind === 'api_key_env' ? 'uses a Gemini API key' : 'uses an Antigravity sign-in'}; register a new account to change that.`
          : `Account ${existing.name} ${isRunnable(existing) ? 'runs agents' : 'lists models only'}; register a new account to change that.`);
    let value = (p.value ?? (existing?.kind === kind ? existing.value : '')).trim();
    if (kind === 'default') value = '';
    if (kind === 'config_dir' && !value) value = join(this.context.accountsDir, name);
    if (kind === 'api_key_env') {
      if (provider === 'codex') fail('Codex accounts are a sign-in: use kind "default" or "config_dir". To use an API key, sign that profile in with it using the Codex CLI.');
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) fail(`For api_key_env, give the NAME of an environment variable (e.g. ${provider === 'gemini' ? 'GEMINI_API_KEY_TEAM_B' : 'ANTHROPIC_API_KEY_TEAM_B'}), not the key itself. Keys are never stored in the harness.`);
    }
    const defaultModel = p.default_model === undefined ? existing?.default_model ?? null : p.default_model.trim() || null;
    const agy = isAgySignIn({ provider, kind });
    const bucket = agyBucket(existing ?? {});
    if (defaultModel && (defaultModel.length > 200 || (agy
      ? agyModelBucket(defaultModel, existing ? this.accountView(this.account(existing.id)).usage ?? undefined : undefined) !== bucket
      : !modelFits(provider, defaultModel)))) {
      fail('Default model must belong to the selected runtime');
    }
    if (defaultModel && !isRunnable({ provider, kind })) fail('Gemini API-key accounts have no default model: no agent session runs on them.');
    // A Google plan belongs to an Antigravity sign-in only. It prices clusters that start after it is set (agy-quota.ts).
    let plan: { plan: string | null; usd_month: number | null } = { plan: existing?.plan ?? null, usd_month: existing?.plan_usd_month ?? null };
    if (p.plan !== undefined || p.plan_usd_month !== undefined) {
      if (!isAgySignIn({ provider, kind })) fail('Only Antigravity sign-ins have a Google plan.');
      const checked = checkPlan(p.plan ?? existing?.plan ?? '', p.plan_usd_month === undefined ? existing?.plan_usd_month : p.plan_usd_month);
      plan = typeof checked === 'string' ? fail(checked) : checked;
    }
    if (!existing && agy && this.db.get('SELECT 1 FROM accounts WHERE name=?', name + '-3p'))
      fail(`Account ${name}-3p is already in use. Choose a different Antigravity account name.`);
    if (kind === 'config_dir') mkdirSync(value, { recursive: true });
    if (existing && agy && existing.value !== value)
      this.db.run('UPDATE accounts SET kind=?, value=?, usage_json=NULL, usage_at=NULL WHERE parent_account_id=?', kind, value, existing.id);
    if (existing) this.db.run('UPDATE accounts SET kind=?, value=?, note=?, provider=?, default_model=?, plan=?, plan_usd_month=?, usage_json=CASE WHEN kind=? AND value=? AND provider=? THEN usage_json ELSE NULL END WHERE id=?',
      kind, value, p.note ?? existing.note, provider, defaultModel, plan.plan, plan.usd_month, kind, value, provider, existing.id);
    else {
      this.db.insertAccount(name, provider, kind, value, p.note ?? '', now(), defaultModel);
      if (plan.plan) this.db.run('UPDATE accounts SET plan=?, plan_usd_month=? WHERE name=?', plan.plan, plan.usd_month, name);
      if (agy) addAgyCompanion(this.db, this.account(name), name + '-3p');
    }
    return this.account(name);
  }

  private accountForDefinition(name: string): Account | undefined {
    return this.db.get<Account>('SELECT * FROM accounts WHERE name=?', name.trim().toLowerCase())
      ?? this.db.get<Account>('SELECT * FROM accounts WHERE name=?', slugify(name));
  }

  /** account_define: register/update an account and, when asked, disable or re-enable it, in one transaction. */
  manageAccount(by: number, p: Parameters<Harness['defineAccount']>[0] & { disabled?: boolean; disabled_reason?: string }): { account: Account; live_sessions: string[] } {
    return this.db.tx(() => {
      const { disabled, disabled_reason, ...fields } = p;
      const existing = this.accountForDefinition(p.name);
      const changesFields = Object.entries(fields).some(([k, v]) => k !== 'name' && v !== undefined);
      const account = existing && !changesFields ? this.account(existing.id) : this.defineAccount(fields);
      if (disabled === undefined && disabled_reason === undefined) return { account, live_sessions: [] };
      return this.setAccountDisabled(by, account.id, disabled ?? !!account.disabled_at, disabled_reason ?? '');
    });
  }

  /**
   * The account sessions use when nothing names one: HARNESS_ACCOUNT, else this machine's Claude sign-in. Disabled accounts
   * are skipped (T-234); the host logs at start when HARNESS_ACCOUNT names one (see disabledDefaultAccountWarning).
   */
  defaultAccount(): Account | null {
    const named = process.env.HARNESS_ACCOUNT;
    return (named ? this.db.get<Account>(`SELECT * FROM accounts WHERE name=? AND disabled_at IS NULL AND provider IN ('claude','codex')`, named) : undefined)
      ?? this.db.get<Account>(`SELECT * FROM accounts WHERE provider='claude' AND kind='default' AND disabled_at IS NULL ORDER BY id LIMIT 1`) ?? null;
  }

  /**
   * Why a session that resolves its account at run time (no role selection) cannot start, or null: its own or its role's
   * account is disabled, or the default it would fall back to is disabled with no enabled replacement. Never substitutes.
   */
  runtimeAccountRefusal(s: Staff, position?: Position): string | null {
    const named = s.account_id ? this.account(s.account_id) : position?.account_id ? this.account(position.account_id) : null;
    if (named?.disabled_at) return `account ${named.name} is disabled${named.disabled_reason ? ` (${named.disabled_reason})` : ''}; choose an enabled account for @${s.handle}`;
    if (named && !isRunnable(named)) return `account ${named.name} cannot run agent sessions (${noRuntimeReason(named)}); choose an account that can run agents for @${s.handle}`;
    if (named || this.defaultAccount()) return null;
    const disabledDefault = this.db.get<Account>(`SELECT * FROM accounts WHERE disabled_at IS NOT NULL AND (name=? OR (provider='claude' AND kind='default')) ORDER BY id LIMIT 1`, process.env.HARNESS_ACCOUNT ?? '');
    return disabledDefault ? `the default account ${disabledDefault.name} is disabled and no enabled default account exists; give @${s.handle} an enabled account` : null;
  }

  /** A warning for the host log when HARNESS_ACCOUNT names a disabled account, so the substitute default is never silent. */
  disabledDefaultAccountWarning(): string | null {
    const named = process.env.HARNESS_ACCOUNT;
    const a = named ? this.db.get<Account>('SELECT * FROM accounts WHERE name=?', named) : undefined;
    if (!a || (!a.disabled_at && isRunnable(a))) return null;
    const fallback = this.defaultAccount();
    return `HARNESS_ACCOUNT names account ${a.name}, which ${a.disabled_at ? `is disabled${a.disabled_reason ? ` (${a.disabled_reason})` : ''}` : `cannot run sessions (${noRuntimeReason(a)})`}. ` +
      (fallback ? `Sessions with no account of their own use ${fallback.name} instead.` : 'No enabled default account exists, so sessions with no account of their own cannot start.');
  }

  /** Every installation starts with the machine's own Claude and Codex sign-ins registered. */
  ensureDefaultAccounts() {
    this.db.tx(() => {
      for (const provider of ['claude', 'codex'])
        if (!this.db.get(`SELECT 1 FROM accounts WHERE provider=? AND kind='default'`, provider) && !this.db.get('SELECT 1 FROM accounts WHERE name=?', provider))
          this.db.insertAccount(provider, provider, 'default', '', `This machine's own ${provider === 'claude' ? 'Claude' : 'Codex'} sign-in`, now());
    });
  }

  /** When the Antigravity CLI is installed, its own sign-in is registered like Claude's and Codex's. Never the default account. */
  ensureAgyAccount(): string | null {
    return this.db.tx(() => {
      if (this.db.get(`SELECT 1 FROM accounts WHERE provider='gemini' AND kind='default'`)) return null;
      // An existing account may already use the name (such as a Gemini API key): it is left alone and this one takes the next free name.
      const free = (name: string) => !this.db.get('SELECT 1 FROM accounts WHERE name IN (?,?)', name, name + '-3p');
      let name = ['gemini', 'agy', 'gemini-agy'].find(free), suffix = 2;
      while (!name) { const candidate = `gemini-agy-${suffix++}`; if (free(candidate)) name = candidate; }
      this.defineAccount({ name, provider: 'gemini', kind: 'default', note: "This machine's own Antigravity CLI (agy) sign-in" });
      return name;
    });
  }

  /**
   * Set while a Serve shares this company's sign-ins with other companies. Admission there relies on the latest successful
   * reading, so a failed probe is noted beside it rather than replacing it; it still ages out by its own checked_at.
   */
  keepSuccessfulUsage = false;

  /** Store a usage reading and reconcile each outstanding runtime hold. */
  setAccountUsage(id: number, usage: object, opts: { shared?: boolean } = {}) {
    // T-57: observation, inferred resets, notices and latest reading commit together.
    // A reading shared from another company's probe of the same sign-in is stored only: that company records its history and alerts.
    this.db.tx(() => {
      const account = this.account(id), holds = this.accountHolds(account);
      const { paused_until: _until, paused_reason: _reason, quota_holds: _holds, ...reading } =
        usage as Partial<AccountUsage> & StoredQuotaHolds;
      const previous = this.accountView(account).usage;
      if (holds.length && reading.ok === true && previous?.ok === true && Date.parse(reading.checked_at ?? '') < Date.parse(previous.checked_at)) return;
      const holdFields = quotaHoldFields(holds.map(hold => reconcileQuotaHold(hold, previous ?? undefined, reading))
        .filter(hold => hold !== null));
      if (this.keepSuccessfulUsage && reading.ok !== true && previous?.ok === true) {
        if (!opts.shared) recordUsage(this, account, reading);
        const { paused_until, paused_reason, quota_holds, failed_probe, ...kept } = JSON.parse(account.usage_json!);
        this.db.run('UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?', JSON.stringify({ ...kept, ...holdFields,
          failed_probe: { at: reading.checked_at ?? now(), error: reading.error ?? 'probe failed' } }), now(), id);
        return;
      }
      const baseline = previous?.model_first_seen ?? Object.fromEntries(
        (previous?.ok ? previous.models ?? [] : []).map(model => [model.id, null]));
      const firstSeen = new Map(Object.entries(baseline));
      const seenAt = firstSeen.size ? now() : null;
      if (reading.ok) for (const model of reading.models ?? []) {
        if (model.id && !firstSeen.has(model.id)) firstSeen.set(model.id, seenAt);
      }
      if (!opts.shared) recordUsage(this, account, reading);
      this.db.run('UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?', JSON.stringify({ ...reading, model_first_seen: Object.fromEntries(firstSeen), ...holdFields }), now(), id);
    });
  }

  usageHistory(id: number) { return usageHistory(this, id); }
  archivedUsage() { return archivedUsage(this); }

  /** The active hold that would keep this model waiting. Without a model, any active hold may apply. */
  accountPause(a: Account | null | undefined, model: string | null = null): QuotaHold | null {
    return a ? applicableQuotaHold(a.provider, this.accountHolds(a), model) : null;
  }

  accountHolds(a: Account | null | undefined): QuotaHold[] {
    if (!a?.usage_json) return [];
    return activeQuotaHolds(JSON.parse(a.usage_json) as StoredQuotaHolds);
  }

  /** Hold this account until `until` (null lifts the hold). Quota keys may narrow the hold to specific models. */
  pauseAccount(id: number, until: string | null, reason = '', quota?: QuotaHold['quota']) {
    this.setAccountHolds(id, until ? [{ until, reason, ...(quota ? { quota } : {}) }] : []);
  }

  setAccountHolds(id: number, holds: QuotaHold[]) {
    const a = this.account(id);
    const { paused_until, paused_reason, quota_holds, ...usage } = JSON.parse(a.usage_json ?? '{}');
    this.db.run('UPDATE accounts SET usage_json=? WHERE id=?', JSON.stringify({ ...usage, ...quotaHoldFields(holds) }), id);
  }

  /** An account as shown to people and agents: where it points, how to sign it in, and its last usage reading. */
  accountView(a: Account) {
    const cli = a.provider === 'codex' ? 'codex login' : 'claude', variable = a.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
    const noRuntime = noRuntimeReason(a);
    return {
      id: a.id, name: a.name, provider: a.provider, kind: a.kind, value: a.value, note: a.note, default_model: a.default_model ?? null,
      ...(isAgySignIn(a) ? { quota_bucket: agyBucket(a), parent_account: a.parent_account_id ? this.account(a.parent_account_id).name : null } : {}),
      runnable: !noRuntime, ...(noRuntime ? { no_runtime_reason: noRuntime } : {}),
      disabled: !!a.disabled_at, disabled_at: a.disabled_at ?? null, disabled_reason: a.disabled_reason ?? null,
      sign_in: a.provider === 'gemini' && a.kind !== 'api_key_env'
        // agy keeps its sign-in under the home directory; a profile is a home of its own (accounts.ts agyProfileEnv)
        ? (a.kind === 'config_dir' ? `$env:USERPROFILE='${a.value}'; $env:HOME='${a.value}'; agy login` : 'agy login')
        : a.kind === 'config_dir' ? `$env:${variable}='${a.value}'; ${cli}` : a.kind === 'default' ? cli : `set ${a.value} where the host runs`,
      ...(isAgySignIn(a) ? { plan: resolvePlan(a.plan, a.plan_usd_month) } : {}),
      usage: (() => {
        const u = a.usage_json ? agyCatalogue(a, JSON.parse(a.usage_json) as AccountUsage & Record<string, unknown>) : null;
        // agy reports no tier: the plan set on the account names it, as Claude and Codex readings do.
        const plan = isAgySignIn(a) ? resolvePlan(a.plan, a.plan_usd_month) : null;
        return u && plan ? { ...u, plan: plan.custom ? `Custom plan ($${plan.usd_month.toFixed(2)}/month)` : plan.label } : u;
      })(),
    };
  }

  deleteAccount(name: string) {
    this.db.tx(() => {
      const primary = this.account(name);
      if (primary.parent_account_id) fail(`Remove ${this.account(primary.parent_account_id).name} to remove both Antigravity quota accounts.`);
      const child = this.db.get<Account>('SELECT * FROM accounts WHERE parent_account_id=?', primary.id);
      for (const account of child ? [child, primary] : [primary]) this.archiveAndDeleteAccount(account);
    });
  }

  private archiveAndDeleteAccount(l: Account) {
    // Retain snapshot history without attaching it to a subsequently recreated account.
    this.db.run('UPDATE usage_samples SET account_id=NULL WHERE account_id=?', l.id);
    this.db.run('UPDATE usage_resets SET account_id=NULL WHERE account_id=?', l.id);
    for (const role of this.db.all<Position>('SELECT * FROM positions WHERE account_id=?', l.id)) {
      const { pairs } = this.roleModelChoices(role);
      this.db.run('UPDATE positions SET account_id=NULL, model=NULL, worker_model_pairs=? WHERE id=?', JSON.stringify(pairs), role.id);
    }
    this.db.run('UPDATE staff SET account_id=NULL WHERE account_id=?', l.id);
    this.db.run('DELETE FROM accounts WHERE id=?', l.id);
  }

  /** Per-person overrides of the position's model and account, plus name/persona. Empty string clears an override. */
  setStaff(handle: string, patch: { model?: string; account?: string; effort?: string | null; persona?: string; name?: string; expertise?: string[] }): Staff {
    // T-234: the enabled-account check and the write share one BEGIN IMMEDIATE transaction, serialized with
    // setAccountDisabled, so a concurrent disable either sees this reference and refuses, or wins and this refuses.
    return this.db.tx(() => {
      const s = this.staff(handle);
      const name = patch.name === undefined ? s.name : patch.name.trim();
      if (patch.name !== undefined && (!name || name.length > 120 || /[\u0000-\u001f\u007f-\u009f]/u.test(patch.name)))
        throw new HarnessError('Name must be 1–120 characters with no control characters.');
      if (patch.expertise) this.setTags('staff', s.id, patch.expertise);
      if (patch.model) this.modelProvider(patch.model);   // T-311: refuses a model only Gemini offers
      const model = patch.model === undefined ? s.model : patch.model || null;
      const account_id = patch.account === undefined ? s.account_id : patch.account ? this.enabledAccount(patch.account).id : null;
      const changedPair = model !== s.model || account_id !== s.account_id;
      const effort = patch.effort !== undefined ? patch.effort : changedPair ? null : s.effort ?? null;
      if (effort && (effort !== s.effort || changedPair)) {
        const rt = this.runtimeFor({ ...s, model, account_id });
        this.checkEffort(rt.account ?? this.defaultAccount() ?? null, rt.model, effort, rt.provider);
      }
      this.db.run('UPDATE staff SET model=?, account_id=?, effort=?, persona=?, name=?, name_custom=? WHERE id=?',
        model, account_id, effort,
        patch.persona === undefined ? s.persona : patch.persona || null, name, patch.name === undefined ? s.name_custom : 1, s.id);
      return this.staff(s.id);
    });
  }

  /**
   * The runtime an account's sessions use. Explicit writes refuse non-runnable accounts (enabledAccount) and starts refuse
   * them (runtimeAccountRefusal); this never turns one into a runtime silently, it fails.
   */
  runtimeOf(account: Account | null | undefined): Runtime {
    if (!account) return 'claude';
    const why = noRuntimeReason(account);
    return why ? fail(`Account ${account.name} cannot run agent sessions: ${why}.`) : account.provider as Runtime;
  }

  /**
   * Whether an account offers a model. A Gemini (agy) account is keyed on its exact reported catalogue, which can include
   * other vendors' model IDs; the same ID on another account is a different execution route. Others go by name.
   */
  offers(account: Account, model: string): boolean {
    const u = this.accountView(account).usage;
    if (isAgySignIn(account) && agyModelBucket(model, u ?? undefined) !== agyBucket(account)) return false;
    if (isAgySignIn(account) && !u?.ok) return true;
    return modelFits(account.provider, model, account.provider === 'gemini' && u?.ok ? (u.models ?? []).map(m => m.id) : null);
  }

  /** What a staff member's next session would run with: their own setting, else their position's, else the host default. */
  runtimeFor(s: Staff, position?: Position): { model: string | null; account: Account | null; provider: Runtime } {
    const pos = position ?? this.seatsOf(s.id)[0];
    const accountId = s.account_id ?? pos?.account_id ?? null;
    const account = accountId ? this.account(accountId) : null, provider = this.runtimeOf(account ?? this.defaultAccount());
    // the account decides the runtime; a model inherited from elsewhere that belongs to the other provider is dropped
    const model = [s.model, pos?.model].find(m => m && (account ? this.offers(account, m) : modelFits(provider, m)))
      ?? (account && isAgySignIn(account) ? this.roleAccountDefault(account) : null);
    return { model, account, provider };
  }

  /**
   * What "default" comes to, in words: which account and model a person (or a role, or a fresh worker in a role) would run on
   * and where each comes from. A model nobody set is the account's own default, named when the account has told us what that is.
   */
  explainRuntime(s?: Staff, position?: Position) {
    const pos = position ?? (s ? this.seatsOf(s.id)[0] : undefined);
    const own = s?.account_id ? this.account(s.account_id) : null, fromRole = !own && pos?.account_id ? this.account(pos.account_id) : null;
    const account = own ?? fromRole ?? this.defaultAccount(), provider = this.runtimeOf(account);
    const fitsHere = (m: string) => account ? this.offers(account, m) : modelFits(provider, m);
    const personModel = s?.model && fitsHere(s.model) ? s.model : null, roleModel = !personModel && pos?.model && fitsHere(pos.model) ? pos.model : null;
    const hostModel = provider === 'codex' ? process.env.HARNESS_CODEX_MODEL : provider === 'claude' ? process.env.HARNESS_MODEL : undefined;
    const accountDefault = account && isAgySignIn(account) ? this.roleAccountDefault(account)
      : account?.usage_json ? (JSON.parse(account.usage_json) as { default_model?: string }).default_model : undefined;
    return {
      account: account?.name ?? null, provider,
      account_source: own ? 'set on this person' : fromRole ? `from the ${pos!.title} role` : 'the default account',
      model: personModel ?? roleModel ?? hostModel ?? accountDefault ?? null,
      model_source: personModel ? 'set on this person' : roleModel ? `from the ${pos!.title} role` : hostModel ? 'set for the whole host' : `${account?.name ?? 'the account'}'s own default`,
    };
  }

  /** A provider default can still be named by the account catalogue. Never guess its capabilities. */
  private effortModel(account: Account | null, model: string | null, runtime = account?.provider ?? 'claude', backendDefault = false) {
    const usage = account ? this.accountView(account).usage : null;
    const hostModel = runtime === 'codex' ? process.env.HARNESS_CODEX_MODEL : process.env.HARNESS_MODEL;
    const id = model ?? (backendDefault ? undefined : hostModel) ?? usage?.default_model ?? usage?.models?.find(m => m.default)?.id;
    return { id, entry: usage?.models?.find(m => m.id === id) };
  }

  private effortSupported(account: Account | null, model: string | null, effort: string, runtime = account?.provider ?? 'claude', backendDefault = false) {
    return !!this.effortModel(account, model, runtime, backendDefault).entry?.effort_levels?.includes(effort);
  }

  private checkEffort(account: Account | null, model: string | null, effort: string | null | undefined, runtime = account?.provider ?? 'claude', backendDefault = false) {
    if (effort == null) return;
    if (!this.effortSupported(account, model, effort, runtime, backendDefault)) {
      const { id } = this.effortModel(account, model, runtime, backendDefault);
      fail(`Effort "${effort}" is not reported for ${id ?? 'the current model'}${account ? ' on ' + account.name : ''}.`);
    }
  }

  sessionEffort(s: Session) {
    const person = this.staff(s.staff_id);
    const execution = this.sourceExecution(s);
    const account = execution.account_id ? this.account(execution.account_id) : null;
    const position = s.position_id ? this.position(s.position_id) : this.seatsOf(s.staff_id)[0];
    return this.runtimeEffort(person, position, account, execution, s.effort, this.switchState(s).backend_default);
  }

  /** Effort for the displayed configured model before a session pins its execution settings. */
  previewEffort(person: Staff, preview: ReturnType<Harness['explainRuntime']>) {
    const account = preview.account ? this.account(preview.account) : null;
    return this.runtimeEffort(person, this.seatsOf(person.id)[0], account, { model: preview.model, runtime: preview.provider });
  }

  private runtimeEffort(person: Staff, position: Position | undefined, account: Account | null,
    execution: { model: string | null; runtime: Runtime }, override: string | null = null, backendDefault = false) {
    const { id, entry } = this.effortModel(account, execution.model, execution.runtime, backendDefault);
    const role = this.workerModelPairs(position).find(pair => pair.account_id === account?.id
      && (pair.model || (account && this.roleAccountDefault(account))) === id);
    const requested = override ?? person.effort ?? role?.effort ?? null;
    const levels = entry?.effort_levels ?? [];
    const value = requested && levels.includes(requested) ? requested : null;
    return {
      value, levels, default_effort: entry?.default_effort ?? null, override,
      source: value === null ? 'runtime' : override !== null ? 'session' : person.effort != null ? 'person' : 'role',
      unsupported: value === null ? requested : null,
    };
  }

  setSessionEffort(by: number, ref: string | number, effort: string | null, expected?: { model: string | null; account: string | null }) {
    return this.db.tx(() => {
      const s = this.sessionRef(ref);
      this.mayDirect(by, s);
      if (!['queued', 'running', 'idle'].includes(s.status)) fail(`S-${s.id} is ${s.status}; only a live session can change effort.`);
      if (this.switchState(s).pending) fail(`S-${s.id} already has a pending model swap. Set effort on the new model after the swap applies.`);
      const { runtime, model, account_id } = this.sourceExecution(s);
      const account = account_id ? this.account(account_id) : null;
      if (expected && (expected.model !== s.model || expected.account !== (s.account_id ? account?.name ?? null : null))) {
        fail(`S-${s.id} changed model or account. Refresh its details and retry.`);
      }
      this.checkEffort(account, model, effort, runtime, this.switchState(s).backend_default);
      this.db.run('UPDATE sessions SET effort=? WHERE id=?', effort, s.id);
      return this.sessionEffort(this.session(s.id));
    });
  }

  // ───────────────────────────── decisions asked of someone ─────────────────────────────

  private titleOf(type: string, id: number): string {
    const table = ({ ticket: 'tickets', conversation: 'conversations', kb_article: 'kb_articles', vault: 'vault', project: 'projects' } as Record<string, string>)[type];
    if (!table) return '';
    const row = this.db.get<Record<string, string>>(`SELECT * FROM ${table} WHERE id=?`, id);
    return row?.title ?? row?.name ?? '';
  }

  request(id: number): Request { return this.db.get<Request>('SELECT * FROM requests WHERE id=?', id) ?? fail(`No such request: D-${id}`); }

  /**
   * T-32: the fingerprint of what a request currently asks. Every answer and revision must quote the fingerprint of the card the
   * person read, so a choice made against an older or withdrawn version is refused rather than recorded. No column: it is recomputed
   * from the row, and a card restored to identical content has the identical meaning and fingerprint.
   */
  cardToken(r: Request): string {
    return createHash('sha256').update(JSON.stringify([r.id, r.kind ?? 'decision', r.to_id, r.ticket_id, r.working_on, r.why_yours, r.situation, r.question,
      JSON.parse(r.options), JSON.parse(r.refs || '[]')])).digest('hex').slice(0, 16);
  }

  /** Inside the caller's transaction: the request is still open and the caller read its current version. */
  private checkCard(r: Request, expected: string | undefined, verb: string) {
    if (r.status !== 'open') fail(`D-${r.id} is already ${r.status}.`);
    if (!expected?.trim()) return fail(`Pass expected_card: the card value of the D-${r.id} version you read (decision_get D-${r.id} shows it), so you ${verb} the request as it stands.`);
    if (expected.trim() !== this.cardToken(r)) fail(`D-${r.id} has changed since you read it. Read it again with decision_get D-${r.id} and ${verb} the current version.`);
  }

  /** The decision-bearing text of a request, validated the same way when asked and when revised. */
  private requestContent(kind: 'decision' | 'assistance', p: { working_on: string; why_yours?: string; situation: string; question: string; options?: string[]; refs?: string[] }) {
    const help = kind === 'assistance';
    const workingOn = terse(p.working_on, 300, 'working_on');
    if (workingOn.length < 15) fail('working_on is too thin. In one or two sentences say what you are working on and for whom: the reader has not seen your session.');
    const situation = p.situation.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim(), what = help ? 'Instructions' : 'Context';
    if (!situation) fail(`${what} cannot be empty`);
    if (situation.length > 2500) fail(`${what} ${help ? 'are' : 'is'} too long (max 2500 chars, got ${situation.length}). Put the detail on the ticket, in a conversation or in the vault, and list it under refs.`);
    const refs = (p.refs ?? []).map(r => this.refString(this.resolveRef(r)));
    let options: string[];
    if (help) {
      options = (p.options?.length ? p.options : ['I did it']).map(o => terse(o, 120, 'Outcome'));
      if (options.length > 4) fail('Give at most four outcomes. They can always answer in their own words instead.');
    } else {
      options = (p.options ?? []).map(o => terse(o, 300, 'Option')).filter(Boolean);
      if (options.length < 2 || options.length > 4) fail('Give two to four options. "Something else" is always offered, so do not add it.');
    }
    return { working_on: workingOn, why_yours: help ? '' : terse(p.why_yours ?? '', 300, 'why_yours'), situation, refs,
      question: terse(p.question, LINE, help ? 'summary' : 'Question'), options };
  }

  /**
   * Ask one person for a decision. The reader has none of the asker's context, so it reads top-down: what the asker is
   * working on, the context that led to the question, the one question, and a few options. The answer comes back as a notice.
   */
  askDecision(p: { by: number; to?: string; working_on: string; why_yours: string; refs?: string[]; situation: string; question: string; options: string[]; ticket_id?: number; session_id?: number }) {
    return this.db.tx(() => {
      const me = this.staff(p.by);
      const target = !p.to || p.to === 'manager' ? this.managersOf(me)[0] ?? this.nearestHuman(me) : p.to === 'human' ? this.nearestHuman(me) : this.staff(p.to);
      if (!target || target.id === me.id) return fail('Nobody to ask: no manager or human found. Name someone with `to` (see staff_list).');
      const { working_on: workingOn, why_yours: whyYours, situation: context, refs, question, options } =
        this.requestContent('decision', { working_on: p.working_on, why_yours: p.why_yours, situation: p.situation, question: p.question, options: p.options, refs: p.refs });
      const ticketId = p.ticket_id ?? (p.session_id ? this.session(p.session_id).ticket_id : null) ?? undefined;
      const id = this.db.insert('INSERT INTO requests (asker_id,to_id,session_id,ticket_id,working_on,why_yours,refs,situation,question,options,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        me.id, target.id, p.session_id ?? null, ticketId ?? null, workingOn, whyYours, JSON.stringify(refs), context, question, JSON.stringify(options), now());
      const card = this.cardToken(this.request(id));
      // Every request has its own recorded side-chat: the decider can ask questions there before choosing, and the opening message is the request itself.
      const convId = this.openConversation({
        by: me.id, kind: 'decision', title: `Decision D-${id}: ${excerpt(question, 110)}`, members: [target.handle], tags: ['decision'], urgent: true,
        about: ticketId ? [`T-${ticketId}`] : [],
        message: `I need a decision from you (D-${id}).\n\nWorking on: ${workingOn}\nWhy it is yours: ${whyYours}\n\n${context}\n\nQuestion: ${question}\n${options.map((o, i) => `${'abcd'[i]}) ${o}`).join('\n')}\n\nAsk me anything here first. To decide, use decision_answer with D-${id} and expected_card ${card}.`,
      });
      this.db.run('UPDATE requests SET conversation_id=? WHERE id=?', convId, id);
      this.emit({ type: 'decision.requested', entity: ['request', id], actor: me.id, urgent: true,
        summary: `@${me.handle} needs a decision (D-${id}${ticketId ? `, T-${ticketId}` : ''}). Working on: ${workingOn} Context: ${excerpt(context, 400)} Question: ${question} Options: ${options.map((o, i) => `${'abcd'[i]}) ${o}`).join('  ')}. Answer with decision_answer, expected_card ${card}.` });
      return { request: `D-${id}`, asked: '@' + target.handle, side_chat: `C-${convId}`, note: `The decider may ask you questions in C-${convId} before choosing: answer them there, briefly. The decision itself arrives as a notice. Carry on with anything that does not depend on it, otherwise end your turn and wait.` };
    });
  }

  /**
   * T-56: ask a person to do something only they can (arrange a device, sign in somewhere, approve a purchase). Same records, card,
   * side-chat and answer path as a decision (requests.kind = 'assistance'): `instructions` is what they must do, `outcomes` the buttons
   * they can press (default "I did it"). They may also answer in text, e.g. why they could not. The asker shows as waiting on them.
   */
  askAssistance(p: { by: number; to?: string; working_on: string; instructions: string; summary: string; outcomes?: string[]; refs?: string[]; ticket_id?: number; session_id?: number }) {
    return this.db.tx(() => {
      const me = this.staff(p.by);
      const target = !p.to || p.to === 'human' ? this.nearestHuman(me) : p.to === 'manager' ? this.managersOf(me)[0] ?? this.nearestHuman(me) : this.staff(p.to);
      if (!target || target.id === me.id) return fail('Nobody to ask: no human found. Name someone with `to` (see staff_list).');
      const { working_on: workingOn, situation: steps, refs, question: ask, options: outcomes } =
        this.requestContent('assistance', { working_on: p.working_on, situation: p.instructions, question: p.summary, options: p.outcomes, refs: p.refs });
      const ticketId = p.ticket_id ?? (p.session_id ? this.session(p.session_id).ticket_id : null) ?? undefined;
      const id = this.db.insert(`INSERT INTO requests (kind,asker_id,to_id,session_id,ticket_id,working_on,why_yours,refs,situation,question,options,created_at) VALUES ('assistance',?,?,?,?,?,'',?,?,?,?,?)`,
        me.id, target.id, p.session_id ?? null, ticketId ?? null, workingOn, JSON.stringify(refs), steps, ask, JSON.stringify(outcomes), now());
      const card = this.cardToken(this.request(id));
      const convId = this.openConversation({
        by: me.id, kind: 'decision', title: `Assistance D-${id}: ${excerpt(ask, 110)}`, members: [target.handle], tags: ['assistance'], urgent: true,
        about: ticketId ? [`T-${ticketId}`] : [],
        message: `I need your help with something only you can do (D-${id}).\n\nWorking on: ${workingOn}\n\nWhat I need: ${ask}\n\n${steps}\n\nWhen done, answer with decision_answer D-${id} (expected_card ${card}): ${outcomes.map((o, i) => `${'abcd'[i]}) ${o}`).join('  ')}, or write why you could not. Ask me anything here first.`,
      });
      this.db.run('UPDATE requests SET conversation_id=? WHERE id=?', convId, id);
      this.emit({ type: 'assistance.requested', entity: ['request', id], actor: me.id, urgent: true, notify: [target.id],
        summary: `@${me.handle} needs your help (D-${id}${ticketId ? `, T-${ticketId}` : ''}): ${ask}. ${excerpt(steps, 400)} Outcomes: ${outcomes.map((o, i) => `${'abcd'[i]}) ${o}`).join('  ')}. Answer with decision_answer, expected_card ${card}.` });
      return { request: `D-${id}`, asked: '@' + target.handle, side_chat: `C-${convId}`, note: `They may ask you questions in C-${convId}: answer them there, briefly. Their answer arrives as a notice. Carry on with anything that does not depend on it, otherwise record a rest_note (needs-human, on D-${id}) and end your turn.` };
    });
  }

  answerDecision(p: { by: number; id: number; choice?: string; answer?: string; expected_card?: string }) {
    return this.db.tx(() => {
      const r = this.request(p.id), me = this.staff(p.by);
      if (r.status !== 'open') fail(`D-${r.id} is already ${r.status}.`);
      if (r.to_id !== me.id && !this.canManage(me)) fail(`D-${r.id} was asked of @${this.staff(r.to_id).handle}, not you.`);
      this.checkCard(r, p.expected_card, 'answer');
      const options = JSON.parse(r.options) as string[], i = p.choice ? 'abcd'.indexOf(p.choice.trim().toLowerCase()[0]) : -1;
      if (p.choice && (i < 0 || i >= options.length)) fail(`No option "${p.choice}". Options: ${options.map((o, n) => `${'abcd'[n]}) ${o}`).join('  ')}`);
      const text = [i >= 0 ? `${'abcd'[i]}) ${options[i]}` : '', (p.answer ?? '').trim()].filter(Boolean).join('. ');
      if (!text) fail(r.kind === 'assistance' ? 'Pick an outcome, write what happened (e.g. why you could not), or both.' : 'Pick an option, write an answer, or both.');
      this.db.run(`UPDATE requests SET status='answered', answer=?, answered_by=?, answered_at=? WHERE id=?`, terse(text, 600, 'Answer'), me.id, now(), r.id);
      const help = r.kind === 'assistance';
      if (r.conversation_id) this.concludeConversation(r.conversation_id, me.id, excerpt(`${help ? 'Answered' : 'Decided'}: ${text}`, 300));
      this.emit({ type: help ? 'assistance.answered' : 'decision.answered', entity: ['request', r.id], actor: me.id, urgent: true, notify: [r.asker_id],
        payload: { card: p.expected_card!.trim() }, summary: help ? `@${me.handle} answered your assistance request D-${r.id} ("${excerpt(r.question, 80)}"): ${text}` : `@${me.handle} decided D-${r.id} ("${excerpt(r.question, 80)}"): ${text}` });
      if (r.ticket_id) this.noteTicket(r.ticket_id, me.id, excerpt(`${help ? 'Assistance' : 'Decided'} D-${r.id}: ${text}`, 230));
      return `D-${r.id} answered`;
    });
  }

  withdrawDecision(by: number, id: number) {
    return this.db.tx(() => {
      const r = this.request(id);
      if (r.asker_id !== by) fail('Only the person who asked can withdraw a request.');
      if (r.status !== 'open') return `D-${id} is already ${r.status}`;
      this.db.run(`UPDATE requests SET status='withdrawn', answered_at=? WHERE id=? AND status='open'`, now(), id);
      // The decider hears at once, so nobody spends time on a question that is gone; an open card refuses the old answer.
      this.emit({ type: `${r.kind === 'assistance' ? 'assistance' : 'decision'}.withdrawn`, entity: ['request', id], actor: by, notify: [r.to_id],
        summary: `@${this.staff(by).handle} withdrew D-${id} ("${excerpt(r.question, 80)}"): it no longer needs an answer.` });
      return `D-${id} withdrawn`;
    });
  }

  /**
   * Withdraw every open request a retiring worker asked: nobody is left to act on the answer. Runs inside the retirement
   * transaction after every guard has passed, so a refused retirement leaves them open. Each side-chat is concluded and the
   * decider is told, as for a manual withdrawal; the actor is whoever retired the worker. Returns the request refs.
   */
  private withdrawRequestsOf(asker: Staff, by: number): string[] {
    const reason = `Withdrawn automatically when @${asker.handle} retired.`;
    return this.db.all<Request>("SELECT * FROM requests WHERE status='open' AND asker_id=? ORDER BY id", asker.id).map(r => {
      this.db.run(`UPDATE requests SET status='withdrawn', answered_at=? WHERE id=? AND status='open'`, now(), r.id);
      if (r.conversation_id) this.concludeConversation(r.conversation_id, by, reason);
      // The decider's request notices not yet delivered are stale: the withdrawal notice below replaces them.
      const at = now();
      this.db.run(`UPDATE notices SET delivered_at=?, read_at=COALESCE(read_at,?), broadcast_pending=0 WHERE staff_id=? AND delivered_at IS NULL
        AND claimed_session IS NULL AND event_id IN (SELECT id FROM events WHERE entity_type='request' AND entity_id=?)`, at, at, r.to_id, r.id);
      this.emit({ type: `${r.kind === 'assistance' ? 'assistance' : 'decision'}.withdrawn`, entity: ['request', r.id], actor: by, notify: [r.to_id],
        summary: `D-${r.id} ("${excerpt(r.question, 80)}") no longer needs an answer. ${reason}` });
      return `D-${r.id}`;
    });
  }

  /**
   * T-32: the asker revises an open request in place, usually after a question in its side-chat. The version they read must still
   * be current (expected_card), so two edits cannot silently overwrite each other. The previous version is kept in the
   * decision.revised event and in a side-chat note; the decider is told, and any answer to the older card is refused.
   */
  reviseDecision(p: { by: number; id: number; expected_card?: string; note: string; working_on?: string; why_yours?: string; context?: string; question?: string; options?: string[]; refs?: string[] }) {
    return this.db.tx(() => {
      const r = this.request(p.id), me = this.staff(p.by), help = r.kind === 'assistance';
      if (r.asker_id !== me.id) fail(`Only the person who asked can revise D-${r.id}.`);
      this.checkCard(r, p.expected_card, 'revise');
      const note = terse(p.note ?? '', 300, 'note');
      if (help && p.why_yours !== undefined) fail('An assistance request has no why_yours.');
      const before = this.cardToken(r), oldOptions = JSON.parse(r.options) as string[], oldRefs = JSON.parse(r.refs || '[]') as string[];
      const next = this.requestContent(help ? 'assistance' : 'decision', {
        working_on: p.working_on ?? r.working_on, why_yours: p.why_yours ?? r.why_yours, situation: p.context ?? r.situation,
        question: p.question ?? r.question, options: p.options ?? oldOptions, refs: p.refs ?? oldRefs });
      this.db.run('UPDATE requests SET working_on=?, why_yours=?, refs=?, situation=?, question=?, options=? WHERE id=?',
        next.working_on, next.why_yours, JSON.stringify(next.refs), next.situation, next.question, JSON.stringify(next.options), r.id);
      const card = this.cardToken(this.request(r.id));
      if (card === before) fail(`Nothing changed in D-${r.id}. Give the new context, question, options or refs, or reply in the side-chat that it stands.`);
      const previous = { working_on: r.working_on, why_yours: r.why_yours, context: r.situation, question: r.question, options: oldOptions, refs: oldRefs };
      const lines = (q: string, o: string[]) => [`${help ? 'What I need' : 'Question'}: ${q}`, ...o.map((x, i) => `${'abcd'[i]}) ${x}`)].join('\n');
      const changed = [r.working_on !== next.working_on && 'working on', r.why_yours !== next.why_yours && 'why it is yours', r.situation !== next.situation && (help ? 'instructions' : 'context'),
        JSON.stringify(oldRefs) !== JSON.stringify(next.refs) && 'refs'].filter(Boolean);
      if (r.conversation_id) this.post(r.conversation_id, me.id, [`I revised D-${r.id}: ${note}`, `Now:\n${lines(next.question, next.options)}`,
        `Previous version:\n${lines(r.question, oldOptions)}${changed.length ? `\nAlso changed: ${changed.join(', ')}.` : ''}${r.situation !== next.situation ? `\nPrevious ${help ? 'instructions' : 'context'}: ${r.situation}` : ''}`,
        `Answers to the previous version are refused. To ${help ? 'answer' : 'decide'}, use decision_answer with D-${r.id} and expected_card ${card}.`].join('\n\n'), true, [], r.to_id);
      this.emit({ type: `${help ? 'assistance' : 'decision'}.revised`, entity: ['request', r.id], actor: me.id, urgent: true, notify: [r.to_id],
        payload: { note, previous, card_before: before, card },
        summary: `D-${r.id} revised by @${me.handle}: ${note}. ${help ? 'What I need' : 'Question'}: ${next.question} ${help ? 'Outcomes' : 'Options'}: ${next.options.map((o, i) => `${'abcd'[i]}) ${o}`).join('  ')}. The previous version is in ${r.conversation_id ? `C-${r.conversation_id}` : 'decision_get'}; answer the current one with decision_answer, expected_card ${card}.` });
      return { request: `D-${r.id}`, card, note: `@${this.staff(r.to_id).handle} was told. Answers to the previous version are refused.` };
    });
  }

  /** One request as its asker, the person asked or a manager sees it: the current card with its fingerprint and earlier versions. */
  getDecision(by: number, id: number) {
    const r = this.request(id), me = this.staff(by);
    if (r.asker_id !== me.id && r.to_id !== me.id && !this.canManage(me)) fail(`D-${r.id} is between @${this.staff(r.asker_id).handle} and @${this.staff(r.to_id).handle}.`);
    return this.requestView(r, this.requestRevisions([r.id]).get(r.id));
  }

  /** Earlier versions of requests, from their revision events, oldest first. Read only for requests that may have any. */
  private requestRevisions(ids: number[]) {
    const out = new Map<number, { at: string; by: string; note: string; previous: Record<string, unknown> }[]>();
    if (!ids.length) return out;
    for (const e of this.db.all<{ entity_id: number; actor_id: number | null; payload: string; created_at: string }>(
      `SELECT entity_id, actor_id, payload, created_at FROM events WHERE entity_type='request' AND type IN ('decision.revised','assistance.revised') AND entity_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids)) {
      const d = JSON.parse(e.payload) as { note?: string; previous?: Record<string, unknown> };
      const list = out.get(e.entity_id) ?? []; out.set(e.entity_id, list);
      list.push({ at: e.created_at, by: e.actor_id ? '@' + this.staff(e.actor_id).handle : '', note: d.note ?? '', previous: d.previous ?? {} });
    }
    return out;
  }

  requestView(r: Request, revisions: { at: string; by: string; note: string; previous: Record<string, unknown> }[] = []) {
    const asker = this.staff(r.asker_id), t = r.ticket_id ? this.ticket(r.ticket_id) : null;
    return { id: `D-${r.id}`, kind: r.kind ?? 'decision', from: '@' + asker.handle, from_name: asker.name, from_role: this.seatsOf(asker.id).map(p => p.title).join(', '), from_kind: asker.kind,
      from_does: this.seatsOf(asker.id).map(p => p.description).filter(Boolean).join(' '), from_reports_to: this.managersOf(asker).map(m => '@' + m.handle),
      why_yours: r.why_yours, side_chat: r.conversation_id ? `C-${r.conversation_id}` : null, to: '@' + this.staff(r.to_id).handle,
      ticket: t ? `T-${t.id}` : null, ticket_title: t?.title ?? null, ticket_label: t ? shortLabel(t) : null, ticket_now: t?.now ?? null,
      working_on: r.working_on, context: r.situation,
      refs: (JSON.parse(r.refs || '[]') as string[]).map(ref => { const [type, id] = this.resolveRef(ref); return { ref, title: this.titleOf(type, id) }; }), question: r.question, options: JSON.parse(r.options) as string[], status: r.status, answer: r.answer, asked_at: r.created_at,
      // T-32: quote `card` when answering or revising; anything else means the reader saw an older version
      card: this.cardToken(r), revised_at: revisions.at(-1)?.at ?? null, revisions };
  }

  requests(f: { to?: number; asker?: number; open_only?: boolean } = {}) {
    const rows = this.db.all<Request>(`SELECT * FROM requests WHERE (? IS NULL OR to_id=?) AND (? IS NULL OR asker_id=?) AND (?=0 OR status='open') ORDER BY id DESC LIMIT 50`,
      f.to ?? null, f.to ?? null, f.asker ?? null, f.asker ?? null, f.open_only === false ? 0 : 1);
    const revisions = this.requestRevisions(rows.filter(r => r.status === 'open').map(r => r.id));
    return rows.map(r => this.requestView(r, revisions.get(r.id)));
  }

  staff(ref: string | number): Staff {
    const s = typeof ref === 'number'
      ? this.db.get<Staff>('SELECT * FROM staff WHERE id=?', ref)
      // A deleted worker (T-237) is never resolved by handle: it exists only as the tombstone its id points at.
      : this.db.get<Staff>('SELECT * FROM staff WHERE handle=? AND deleted_at IS NULL', ref.replace(/^@/, '').toLowerCase());
    return s ?? fail(`No such staff member: ${ref}`);
  }

  staffList(includeRetired = false): Staff[] {
    return this.db.all<Staff>(`SELECT * FROM staff WHERE deleted_at IS NULL ${includeRetired ? '' : "AND status<>'retired'"} ORDER BY id`);   // paused staff are still staff (T-43)
  }

  /**
   * account and model (agents only) are one explicit pair, given together or not at all; effort applies to that pair. They are
   * validated like staff_set inside the hire's transaction, so a rejected pair leaves no staff, seat or hire event.
   */
  hire(p: { handle: string; name?: string; kind: 'agent' | 'human'; position?: string; persona?: string; manager?: string; by?: number; account?: string; model?: string; effort?: string | null }): Staff {
    return this.db.tx(() => {
      const handle = p.handle.replace(/^@/, '').toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(handle)) fail('Handle must be lowercase letters, digits, - or _');
      if (handle.startsWith(DELETED_HANDLE_PREFIX)) fail(`Handles starting with ${DELETED_HANDLE_PREFIX} are reserved for deleted workers`);
      if (this.handleTaken(handle)) fail(`Handle @${handle} is taken`);
      const account = p.account?.trim() || undefined, model = p.model?.trim() || undefined, effort = p.effort || undefined;
      if ((account || model || effort) && p.kind !== 'agent') fail('Only an agent can be hired with an account, model or effort.');
      if (!account !== !model) fail('Give both an account and a model, or neither for automatic selection.');
      if (effort && !account) fail('Effort needs an account and model to apply to.');
      if (account && model) {
        const a = this.enabledAccount(account);
        if (!this.offers(a, model)) fail(a.provider === 'gemini' ? `${model} is not a model ${a.name} offers.` : `${model} is not a ${a.provider} model; choose a model ${a.name} offers.`);
      }
      const id = this.db.insert(`INSERT INTO staff (handle,name,kind,manager_id,persona,created_at) VALUES (?,?,?,?,?,?)`,
        handle, p.name ?? handle, p.kind, p.manager ? this.staff(p.manager).id : null, p.persona ?? null, now());
      if (account && model) this.setStaff(handle, { account, model, ...(effort ? { effort } : {}) });
      if (p.position) this.seat(id, p.position);
      this.emit({ type: 'staff.hired', entity: ['staff', id], actor: p.by, summary: `@${handle} joined${p.position ? ` as ${this.position(p.position).title}` : ''}` });
      return this.staff(id);
    });
  }

  /** In use by someone, or once used by a deleted worker (T-237): never reissued, so old @handle text never points at someone new. */
  handleTaken(handle: string): boolean {
    return !!this.db.get('SELECT 1 FROM staff WHERE handle=? UNION ALL SELECT 1 FROM reserved_handles WHERE handle=?', handle, handle);
  }

  retire(staffId: number) {
    this.db.run(`UPDATE staff SET status='retired' WHERE id=?`, staffId);
    // Their managed worktrees are removed by the Host when clean; uncommitted work and unpublished branches stay.
    this.db.run(`INSERT INTO managed_worktree_ops (op,staff_id,session_id,project_id,ticket_id,account_id,repo_id,worktree_id,branch,cleanup,delete_branch,created_at)
      SELECT 'remove',w.staff_id,w.session_id,w.project_id,w.ticket_id,w.account_id,w.repo_id,w.id,w.branch,1,1,? FROM managed_worktrees w
      WHERE w.staff_id=? AND w.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM managed_worktree_ops o
        WHERE o.worktree_id=w.id AND o.op='remove' AND o.state='pending')`, now(), staffId);
    // The Host archives the Codex threads and Claude sessions Headcount created for them, each in its own profile.
    queueThreadArchive(this, staffId);
    // Keep conversations and history: retirement is reversible (T-64).
    this.db.run(`UPDATE seats SET until=? WHERE staff_id=? AND (until IS NULL OR until>?)`, now(), staffId, now());
  }

  /** Put a staff member in a position, optionally until a given time (e.g. a human covering for a day). */
  seat(staffId: number, position: string, opts: { until?: string; note?: string } = {}) {
    return this.db.tx(() => {
      const pos = this.position(position);
      const staff = this.staff(staffId);
      if (staff.admin_retired_at) fail(`@${staff.handle} was administratively retired and cannot take a seat.`);
      if (!this.seatsOf(staffId).some(p => p.id === pos.id))
        this.db.run('INSERT INTO seats (staff_id,position_id,since,until,note) VALUES (?,?,?,?,?)', staffId, pos.id, now(), opts.until ?? null, opts.note ?? null);
      else if (opts.until !== undefined)
        this.db.run('UPDATE seats SET until=? WHERE staff_id=? AND position_id=? AND (until IS NULL OR until>?)', opts.until || null, staffId, pos.id, now());
      return pos;
    });
  }

  unseat(staffId: number, position: string) {
    this.db.run('UPDATE seats SET until=? WHERE staff_id=? AND position_id=? AND (until IS NULL OR until>?)', now(), staffId, this.position(position).id, now());
  }

  seatsOf(staffId: number): Position[] {
    return this.db.all<Position>('SELECT p.* FROM positions p JOIN seats s ON s.position_id=p.id WHERE s.staff_id=? AND (s.until IS NULL OR s.until>?) ORDER BY s.id', staffId, now());
  }

  occupants(positionId: number): Staff[] {
    return this.db.all<Staff>(`SELECT st.* FROM staff st JOIN seats s ON s.staff_id=st.id WHERE s.position_id=? AND (s.until IS NULL OR s.until>?) AND st.status<>'retired' ORDER BY s.id`, positionId, now());
  }

  canManage(s: Staff): boolean { return s.kind === 'human' || this.seatsOf(s.id).some(p => p.can_manage === 1); }

  /** Shell access can grant the host's OS privileges, so it requires an explicit management seat. */
  canManageCodexSandbox(s: Staff): boolean {
    return s.kind === 'human' && this.seatsOf(s.id).some(p => p.can_manage === 1);
  }

  /** Who this person answers to: an explicit manager, else whoever sits in the positions above theirs. */
  managersOf(s: Pick<Staff, 'id' | 'manager_id'>): Staff[] {
    if (s.manager_id) return [this.staff(s.manager_id)];
    return this.managersAbove(s.id, this.seatsOf(s.id));
  }

  /** Occupants of the nearest filled positions above these seats; seats may be historical, as for a retired worker. */
  private managersAbove(staffId: number, seats: Position[]): Staff[] {
    const out = new Map<number, Staff>();
    for (const seat of seats) {
      let pos: Position | undefined = seat;
      for (let hops = 0; pos?.reports_to && hops < MANAGEMENT_ROLE_HOPS; hops++) {   // walk past vacant positions
        const above = this.occupants(pos.reports_to).filter(o => o.id !== staffId);
        if (above.length) { for (const o of above) out.set(o.id, o); break; }
        pos = this.position(pos.reports_to);
      }
    }
    return [...out.values()];
  }

  reportsOf(s: Staff): Staff[] {
    return this.staffList().filter(o => o.id !== s.id && this.managersOf(o).some(m => m.id === s.id));
  }

  nearestHuman(s: Staff): Staff | undefined {
    const seen = new Set<number>([s.id]);
    let frontier = this.managersOf(s);
    while (frontier.length) {
      const human = frontier.find(m => m.kind === 'human');
      if (human) return human;
      const next: Staff[] = [];
      for (const m of frontier) if (!seen.has(m.id)) { seen.add(m.id); next.push(...this.managersOf(m)); }
      frontier = next.filter(m => !seen.has(m.id));
    }
    return this.db.get<Staff>(`SELECT * FROM staff WHERE kind='human' AND status='active' AND id<>? ORDER BY id LIMIT 1`, s.id);
  }

  describeStaff(s: Staff) {
    const sess = this.activeSession(s.id);
    return {
      handle: '@' + s.handle, name: s.name, kind: s.kind, status: s.status,
      positions: this.seatsOf(s.id).map(p => `${p.title} (${p.slug})`),
      ...(s.kind === 'agent' ? (r => ({ model: r.model ?? '(host default)', account: r.account?.name ?? '(host default)' }))(this.runtimeFor(s)) : {}),
      reports_to: this.managersOf(s).map(m => '@' + m.handle),
      expertise: [...new Set([...this.tagsOf('staff', s.id), ...this.seatsOf(s.id).flatMap(p => this.tagsOf('position', p.id))])],
      session: sess ? `S-${sess.id} ${sess.status}` : null,
      working_on: sess?.ticket_id ? `T-${sess.ticket_id}` : null,
    };
  }

  orgChart(): string {
    const positions = this.positions(), lines: string[] = [];
    const walk = (parent: number | null, depth: number) => {
      for (const p of positions.filter(x => x.reports_to === parent)) {
        const who = this.occupants(p.id).map(s => `@${s.handle}${s.kind === 'human' ? ' (human)' : ''}`);
        const models = [...JSON.parse(p.worker_models ?? '[]'), ...this.workerModelPairs(p).map(pair => `${pair.account} - ${pair.model}`)];
        const details = [...(p.kind === 'worker' ? ['worker pool'] : []), ...(models.length ? ['suitable models ' + models.join(', ')] : [])];
        lines.push(`${'  '.repeat(depth)}- ${p.title} @[${p.slug}]${details.length ? ` (${details.join(' · ')})` : ''}: ${who.join(', ') || 'vacant'}`);
        walk(p.id, depth + 1);
      }
    };
    walk(null, 0);
    return lines.join('\n') || '(no positions defined)';
  }

  // ───────────────────────────── tags ─────────────────────────────

  setTags(type: string, id: number, tags: string[]) {
    this.db.run('DELETE FROM taggings WHERE entity_type=? AND entity_id=?', type, id);
    this.addTags(type, id, tags);
  }

  addTags(type: string, id: number, tags: string[]) {
    for (const t of new Set(tags.map(normTag).filter(Boolean))) {
      this.db.run('INSERT OR IGNORE INTO tags (name) VALUES (?)', t);
      this.db.run('INSERT OR IGNORE INTO taggings (tag_id,entity_type,entity_id) SELECT id,?,? FROM tags WHERE name=?', type, id, t);
    }
    if (type === 'conversation') this.syncConvIndex(id);
  }

  tagsOf(type: string, id: number): string[] {
    return this.db.all<{ name: string }>(
      'SELECT name FROM tags JOIN taggings ON tag_id=tags.id WHERE entity_type=? AND entity_id=? ORDER BY name', type, id).map(r => r.name);
  }

  /** SQL fragment selecting entity ids carrying ALL the given tags. */
  private taggedIds(type: string, tags: string[]): string {
    const names = [...new Set(tags.map(normTag))];
    return `(SELECT entity_id FROM taggings JOIN tags ON tag_id=tags.id WHERE entity_type='${type}'
             AND name IN (${names.map(t => `'${t.replace(/'/g, "''")}'`).join(',')}) GROUP BY entity_id HAVING COUNT(*)=${names.length})`;
  }

  /** Tag vocabulary with use counts. scope 'kb' counts only what the knowledge base view lists: live articles and conversations. */
  tagCloud(scope?: 'kb') {
    if (scope === 'kb') return this.db.all(`SELECT name AS tag, COUNT(*) AS uses, group_concat(DISTINCT taggings.entity_type) AS on_types
                        FROM tags JOIN taggings ON tag_id=tags.id LEFT JOIN kb_articles a ON taggings.entity_type='kb_article' AND a.id=taggings.entity_id
                        WHERE taggings.entity_type='conversation' OR (taggings.entity_type='kb_article' AND a.archived=0)
                        GROUP BY name ORDER BY uses DESC, name`);
    return this.db.all(`SELECT name AS tag, COUNT(*) AS uses, group_concat(DISTINCT entity_type) AS on_types
                        FROM tags JOIN taggings ON tag_id=tags.id GROUP BY name ORDER BY uses DESC, name`);
  }

  // ───────────────────────────── events / notices ─────────────────────────────

  /** Record an event and fan it out as notices to explicit recipients and matching subscribers. */
  emit(e: {
    type: string; entity: EntityRef; actor?: number; summary: string; notify?: (number | null | undefined)[];
    urgent?: boolean; tags?: string[]; project_id?: number | null; payload?: Record<string, unknown>; explicitOnly?: boolean; lazyForManagers?: boolean;
    noticeBody?: string; excludeNoticeFor?: number; noticeBodyFor?: Record<number, string>;
    delivery?: 'batched' | 'fyi'; fyiNotify?: number[]; statusTransition?: boolean;
  }): number {
    const [etype, eid] = e.entity;
    const targets: [string, string][] = [[etype, String(eid)], ['event_type', e.type], ['event_type', e.type.split('.')[0] + '.*'], ['event_type', '*']];
    if (e.statusTransition) targets.push(['event_type', 'ticket.status']);
    if (e.actor) targets.push(['staff', String(e.actor)]);
    if (e.project_id) targets.push(['project', String(e.project_id)]);
    for (const t of e.tags ?? []) targets.push(['tag', normTag(t)]);
    const recipients = new Set<number>();
    for (const n of e.notify ?? []) if (n) recipients.add(n);
    if (!e.explicitOnly) {
      const eventProject = e.project_id ?? (etype === 'ticket'
        ? this.db.get<{ project_id: number | null }>('SELECT project_id FROM tickets WHERE id=?', eid)?.project_id : null) ?? null;
      const createdUnassigned = e.type === 'ticket.created' && e.payload?.assignee_id === null;
      for (const [targetType, target] of targets) {
        for (const row of this.db.all<{ staff_id: number }>(`SELECT staff_id FROM subscriptions
          WHERE target_type=? AND target=? AND (project_id IS NULL OR project_id=?)
          AND (unassigned_only=0 OR ?=1)`, targetType, target, eventProject, Number(createdUnassigned))) {
          recipients.add(row.staff_id);
        }
      }
    }
    const fyi = (e.fyiNotify ?? []).filter(id => !recipients.has(id));
    for (const id of fyi) recipients.add(id);
    if (e.actor) recipients.delete(e.actor);
    if (e.excludeNoticeFor !== undefined) recipients.delete(e.excludeNoticeFor);
    // Managers and epic leads need the record of routine delegation activity, without an extra turn.
    const managers = e.lazyForManagers && e.actor ? this.managersOf(this.staff(e.actor)).map(s => s.id) : [];
    const lazyFor = new Set(fyi);
    if (e.lazyForManagers) {
      for (const id of recipients) if (managers.includes(id) || this.canManage(this.staff(id))) lazyFor.add(id);
    }
    const eventId = this.db.insert('INSERT INTO events (type,entity_type,entity_id,actor_id,summary,payload,created_at) VALUES (?,?,?,?,?,?,?)',
      e.type, etype, eid, e.actor ?? null, e.summary, JSON.stringify({ ...e.payload, tags: e.tags ?? [], ...(e.delivery ? { delivery: e.delivery } : {}), ...(lazyFor.size ? { lazyFor: [...lazyFor] } : {}) }), now());
    for (const sid of recipients) {
      if (this.db.get<Staff>('SELECT status FROM staff WHERE id=?', sid)?.status === 'retired') continue;   // a paused agent's notices wait for them (T-43)
      this.db.run('INSERT INTO notices (staff_id,event_id,urgent,body,created_at,broadcast_pending) VALUES (?,?,?,?,?,?)',
        sid, eventId, e.urgent ? 1 : 0, e.noticeBodyFor?.[sid] ?? e.noticeBody ?? e.summary, now(),
        e.type === BROADCAST_TYPE && (e.payload?.delivery === 'wake_related_idle' || e.payload?.delivery === 'wake_all_idle') ? 1 : 0);
    }
    return eventId;
  }

  broadcast(p: { by: number; message: string; recipients: string[]; ticket?: number; delivery?: typeof BROADCAST_DELIVERIES[number] }) {
    const message = p.message.trim();
    if (!message || message.length > 500) fail('Broadcast messages must contain 1–500 characters.');
    return this.db.tx(() => {
      const sender = this.staff(p.by);
      if (sender.status !== 'active') fail('Only active staff can send broadcasts.');
      const related = new Set<number>(p.ticket === undefined ? [] : [this.ticket(p.ticket).id]);
      const audience = new Set<number>();
      for (const selector of new Set(p.recipients.map(ref => ref.trim()))) {
        const position = /^@\[([a-z0-9][a-z0-9_-]*)\]$/i.exec(selector);
        const watchers = /^#?t-(\d+)$/i.exec(selector);
        if (/^@[a-z0-9][a-z0-9_-]*$/i.test(selector)) audience.add(this.staff(selector).id);
        else if (position) {
          for (const staff of this.occupants(this.position(position[1].toLowerCase()).id)) audience.add(staff.id);
        } else if (watchers) {
          const ticketId = this.ticket(parseId(watchers[1])).id;
          related.add(ticketId);
          for (const row of this.db.all<{ staff_id: number }>(
            "SELECT staff_id FROM subscriptions WHERE target_type='ticket' AND target=?", String(ticketId))) audience.add(row.staff_id);
        } else fail(`Invalid recipient "${selector}". Use @handle, #T-123, or @[role-slug].`);
      }
      const recipients = [...audience].filter(id => id !== sender.id && this.staff(id).status !== 'retired');
      if (!recipients.length) fail('No eligible recipients for this broadcast.');
      const relatedTickets = [...related];
      const entityTicket = p.ticket ?? (relatedTickets.length === 1 ? relatedTickets[0] : undefined);
      const references = relatedTickets.map(id => `T-${id}`).join(', ');
      this.emit({
        type: BROADCAST_TYPE, entity: entityTicket !== undefined ? ['ticket', entityTicket] : ['staff', sender.id],
        actor: sender.id, summary: `@${sender.handle} sent a broadcast notice`,
        noticeBody: `@${sender.handle}${references ? ` · ${references}` : ''}: ${message}`,
        notify: recipients, explicitOnly: true, payload: { delivery: p.delivery ?? 'next_turn', related_tickets: relatedTickets },
      });
      return recipients.length;
    });
  }

  setBroadcastWake(staffId: number, enabled: boolean) {
    const recipient = this.staff(staffId);
    if (recipient.kind !== 'agent' || recipient.status === 'retired') fail('Only agents can opt in to broadcast wakes.');
    this.db.run('UPDATE staff SET broadcast_wake=? WHERE id=?', enabled ? 1 : 0, staffId);
    return enabled;
  }

  subscribe(staffId: number, targetType: string, target: string, project?: string, unassignedOnly = false): string {
    if (unassignedOnly && (targetType !== 'event_type' || target !== 'ticket.created'))
      fail('The unassigned_only filter requires an exact ticket.created event_type subscription.');
    if (project !== undefined && targetType !== 'event_type') fail('A project filter is only available for event_type subscriptions.');
    const projectId = project === undefined ? null : this.project(project).id;
    let key: string;
    switch (targetType) {
      case 'ticket': case 'conversation': case 'kb_article': case 'project': {
        const prefix = ({ ticket: 'T-', conversation: 'C-', kb_article: 'kb:', project: 'P:' } as Record<string, string>)[targetType];
        const [type, id] = this.resolveRef(/^[A-Za-z]+[:-]/.test(target) ? target : prefix + target);
        if (type !== targetType) fail(`${target} is not a ${targetType}`);
        key = String(id); break;
      }
      case 'staff': key = String(this.staff(target).id); break;
      case 'tag': key = normTag(target); break;
      case 'event_type': key = target; break;
      default: return fail(`Unknown subscription target type: ${targetType}`);
    }
    this.db.run('INSERT OR IGNORE INTO subscriptions (staff_id,target_type,target,created_at,project_id,unassigned_only) VALUES (?,?,?,?,?,?)',
      staffId, targetType, key, now(), projectId, Number(unassignedOnly));
    const scope = projectId === null ? '' : ' in ' + this.refString(['project', projectId]);
    return `Subscribed to ${targetType} ${target}${scope}${unassignedOnly ? ' (unassigned only)' : ''}`;
  }

  unsubscribe(staffId: number, subscriptionId: number) {
    this.db.run('DELETE FROM subscriptions WHERE id=? AND staff_id=?', subscriptionId, staffId);
  }

  subscriptions(staffId: number) {
    return this.db.all<{ id: number; target_type: string; target: string; project_id: number | null; unassigned_only: number }>(
      'SELECT id, target_type, target, project_id, unassigned_only FROM subscriptions WHERE staff_id=? ORDER BY id', staffId)
      .map(s => ({ id: s.id, target_type: s.target_type,
        ...(s.project_id === null ? {} : { project: this.refString(['project', s.project_id]) }),
        ...(s.unassigned_only ? { unassigned_only: true } : {}),
        target: ['ticket', 'conversation', 'kb_article', 'project'].includes(s.target_type) ? this.refString([s.target_type, Number(s.target)])
          : s.target_type === 'staff' ? '@' + this.staff(Number(s.target)).handle
          : s.target_type === 'forge_repo' ? this.db.get<{ name: string }>('SELECT name FROM forge_account_repositories WHERE repo_id=? LIMIT 1', s.target)?.name ?? s.target
          : s.target }));
  }

  inbox(staffId: number, opts: { include_read?: boolean; broadcasts_only?: boolean; collaborations_only?: boolean; limit?: number } = {}) {
    return this.db.all<{ id: number; urgent: number; body: string; created_at: string; read: number; type: string; conversation_origin: number | null; peer: number | null }>(
      `SELECT n.id, n.urgent, n.body, n.created_at, n.read_at IS NOT NULL AS read, e.type,
       CASE WHEN e.type='collaboration.requested' AND e.entity_type='conversation' THEN e.entity_id END AS conversation_origin,
       pc.conversation_id AS peer
       FROM notices n JOIN events e ON e.id=n.event_id
       LEFT JOIN peer_chats pc ON e.entity_type='conversation' AND pc.conversation_id=e.entity_id
       WHERE n.staff_id=? ${opts.include_read ? '' : 'AND n.read_at IS NULL'}
       ${opts.broadcasts_only ? 'AND e.type=?' : ''}
       ${opts.collaborations_only ? "AND e.type='collaboration.requested'" : ''} ORDER BY n.id DESC LIMIT ?`,
      staffId, ...(opts.broadcasts_only ? [BROADCAST_TYPE] : []), opts.limit ?? 50)
      .map(({ conversation_origin, peer, ...row }) => ({ ...row,
        ...(peer ? { cross_company: true, origin: { type: 'conversation' as const, id: peer } } : {}),
        ...(Number.isSafeInteger(conversation_origin) && conversation_origin! > 0 ? { origin: { type: 'conversation' as const, id: conversation_origin! } } : {}) }));
  }

  markRead(staffId: number, ids?: number[]) {
    if (!ids) this.db.run('UPDATE notices SET read_at=? WHERE staff_id=? AND read_at IS NULL', now(), staffId);
    else for (const id of ids) this.db.run('UPDATE notices SET read_at=? WHERE id=? AND staff_id=?', now(), id, staffId);
  }

  markCollaborationRead(staffId: number, fromId: number, throughId: number) {
    if (!Number.isSafeInteger(fromId) || fromId <= 0 || !Number.isSafeInteger(throughId) || throughId < fromId)
      fail('collaborations_only requires positive integer from_id and through_id, with from_id <= through_id.');
    this.db.run(`UPDATE notices SET read_at=? WHERE staff_id=? AND id BETWEEN ? AND ? AND read_at IS NULL
      AND event_id IN (SELECT id FROM events WHERE type='collaboration.requested')`, now(), staffId, fromId, throughId);
  }

  /** Host side: a staff member's undelivered, unclaimed notices (broadcasts excluded), without marking anything. */
  peekNotices(staffId: number, piggyback = false): PendingNotice[] {
    const delivery = piggyback ? `AND (${batchedNoticeSql()} OR ${awarenessNoticeSql(QUIET_TYPES)})` : '';
    return this.db.all<PendingNotice>(`SELECT n.id, n.urgent, n.body, n.created_at, e.type, e.entity_type, e.entity_id, e.actor_id FROM notices n JOIN events e ON e.id=n.event_id
      WHERE n.staff_id=? AND n.delivered_at IS NULL AND n.claimed_session IS NULL AND e.type<>? ${delivery} ORDER BY n.urgent DESC, n.id`, staffId, BROADCAST_TYPE);
  }

  /** Host side: collect a staff member's undelivered notices and mark them delivered and read. */
  takeNotices(staffId: number, claimSession?: number, piggyback = false): PendingNotice[] {
    return this.db.tx(() => {
      const pending = 'n.staff_id=? AND n.delivered_at IS NULL AND n.claimed_session IS NULL';
      const delivery = piggyback ? `AND (${batchedNoticeSql()} OR ${awarenessNoticeSql(QUIET_TYPES)})` : '';
      const ordinary = `EXISTS (SELECT 1 FROM events e WHERE e.id=n.event_id AND e.type<>? ${delivery})`;
      const rows = this.peekNotices(staffId, piggyback);
      if (claimSession != null)
        this.db.run(`UPDATE notices AS n SET claimed_session=? WHERE ${pending} AND ${ordinary}`, claimSession, staffId, BROADCAST_TYPE);
      else this.db.run(`UPDATE notices AS n SET delivered_at=?, read_at=? WHERE ${pending} AND ${ordinary}`, now(), now(), staffId, BROADCAST_TYPE);
      return rows;
    });
  }

  /** Host side: these notices' text now waits in `sessionId`'s queued prompt. They stay waiting until a runtime takes it in. */
  carryNotices(ids: number[], sessionId: number) {
    for (const id of ids) this.db.run('UPDATE notices SET carried_session=? WHERE id=? AND received_at IS NULL', sessionId, id);
  }

  /** Host side: move what one session's prompt carried, and has not been received, to the session that now holds that prompt. */
  moveCarriedNotices(from: number, to: number) {
    if (from !== to) this.db.run('UPDATE notices SET carried_session=? WHERE carried_session=? AND received_at IS NULL', to, from);
  }

  /** Host side: a runtime accepted these notices' text. `ref` says where it lands in the session record; the first acceptance stands. */
  receiveNotices(ids: number[], sessionId: number, ref: NoticeRef | null) {
    const at = now(), json = ref ? JSON.stringify(ref) : null;
    for (const id of ids)
      this.db.run('UPDATE notices SET received_at=?, received_session=?, received_ref=? WHERE id=? AND received_at IS NULL', at, sessionId, json, id);
  }

  /**
   * May `viewerId` see this notice's text? Checked per notice, apart from record access: the viewer must be the addressee, a human or
   * the addressee's manager, and may read the notice's subject by the rule its own read applies.
   */
  mayReadNotice(viewerId: number, n: { staff_id: number; entity_type: string; entity_id: number }): boolean {
    const viewer = this.staff(viewerId), addressee = this.staff(n.staff_id);
    if (viewer.id !== addressee.id && viewer.kind !== 'human' && !this.managersOf(addressee).some(m => m.id === viewer.id)) return false;
    switch (n.entity_type) {
      case 'request': {   // getDecision: the asker, the one asked, or anyone who can manage
        const r = this.db.get<{ asker_id: number; to_id: number }>('SELECT asker_id, to_id FROM requests WHERE id=?', n.entity_id);
        return !!r && (r.asker_id === viewer.id || r.to_id === viewer.id || this.canManage(viewer));
      }
      case 'session': {   // typed input and session events: whoever may read that session's record
        const s = this.db.get<Session>('SELECT * FROM sessions WHERE id=?', n.entity_id);
        return !!s && this.mayReadRecord(viewer.id, s);
      }
      case 'conversation': {
        const peer = this.peerChats.link(n.entity_id);
        return !peer || peer.local_staff === viewerId;
      }
      default: return true;
    }
  }

  /**
   * The notices of one session, as its viewer may see them: those a runtime received in it and, on the agent's current session,
   * those still waiting for it. Typed input shows only on the session it was typed into. Broadcasts never ride a prompt and
   * are left out. Newest `limit` visible ones, oldest first. `entry`/`live_key` locate a received notice in the record.
   */
  sessionNotices(viewerId: number, sessionId: number, opts: { limit?: number; state?: 'waiting' | 'received'; since?: string } = {}) {
    const s = this.session(sessionId), limit = Harness.pageCount(opts.limit, 'limit', 50, 200);
    if (opts.state !== undefined && opts.state !== 'waiting' && opts.state !== 'received') fail('state must be waiting or received.');
    const current = this.activeSession(s.staff_id)?.id === s.id;
    const waiting = `n.received_at IS NULL AND (n.claimed_session=? OR n.carried_session=? OR (n.delivered_at IS NULL AND n.claimed_session IS NULL))`;
    // Only the agent's current session has anything waiting: an ended one lists only what it received.
    const [which, args] = opts.state === 'waiting' ? (current ? [waiting, [s.id, s.id]] : ['0', []])
      : opts.state === 'received' || !current ? ['n.received_session=?', [s.id]] : [`(n.received_session=? OR ${waiting})`, [s.id, s.id, s.id]];
    type Row = { id: number; staff_id: number; urgent: number; body: string; created_at: string; received_at: string | null; received_ref: string | null;
      type: string; entity_type: string; entity_id: number; actor_id: number | null };
    const visible: Row[] = [];
    // Scan newest first in pages until `limit` visible rows and one more are found: omitted rows are not counted.
    for (let before = Number.MAX_SAFE_INTEGER; visible.length <= limit;) {
      const page = this.db.all<Row>(`SELECT n.id, n.staff_id, n.urgent, n.body, n.created_at, n.received_at, n.received_ref, e.type, e.entity_type, e.entity_id, e.actor_id
        FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND e.type<>? AND n.id<? AND ${which}
          AND (e.type<>'session.input' OR e.entity_id=?) ORDER BY n.id DESC LIMIT 200`, s.staff_id, BROADCAST_TYPE, before, ...args, s.id);
      for (const r of page) if (this.mayReadNotice(viewerId, r) && visible.push(r) > limit) break;
      if (page.length < 200) break;
      before = page[page.length - 1].id;
    }
    const more = visible.length > limit, rows = visible.slice(0, limit).reverse();
    const landings = recordsFor(this.context).noticeLandings(s.id, s.status === 'running',
      rows.flatMap(r => r.received_ref ? [{ id: r.id, ref: JSON.parse(r.received_ref) as NoticeRef }] : []));
    const notices = rows.map(r => {
      const typed = r.type === 'session.input';
      const place = landings.get(r.id);
      return { id: r.id, at: r.created_at, urgent: !!r.urgent, kind: typed ? 'typed' as const : 'notice' as const,
        from: r.actor_id ? '@' + this.staff(r.actor_id).handle : null, text: r.body,
        state: r.received_at ? 'received' as const : 'waiting' as const, received_at: r.received_at,
        entry: place?.entry ?? null, live_key: place?.live_key ?? null, ...(place?.compacted ? { compacted: true as const } : {}) };
    });
    // Over exactly what this viewer is shown, so a change in visibility or delivery changes it too.
    const version = createHash('sha256').update(JSON.stringify([s.id, more, notices])).digest('base64url').slice(0, 22);
    if (opts.since === version) return { session: s.id, unchanged: true as const, version };
    return { session: s.id, version, more, notices };
  }

  recentEvents(limit = 30, type?: string) {
    return this.db.all(`SELECT id, type, summary, created_at FROM events
      WHERE (entity_type<>'conversation' OR entity_id NOT IN (SELECT conversation_id FROM peer_chats))
      ${type ? 'AND type LIKE ?' : ''} ORDER BY id DESC LIMIT ${Math.min(Number(limit) || 30, 200)}`,
      ...(type ? [type.replace(/\*/g, '%')] : []));
  }

  // ───────────────────────────── side-context ─────────────────────────────

  /**
   * Resolve a memory scope: "me" (the caller's personal memories), "@handle" (someone's personal memories), "P:<slug>"
   * (a project's memories) or a position slug (memories shared by that role's occupants). Anyone in the company reads
   * role and project memories. Personal memories are read by their owner and by humans or the owner's managers.
   */
  ctxScope(by: Staff, scope: string, write = false): ContextScope {
    const raw = scope.trim() || 'me';
    if (raw === 'me' || raw === '@' + by.handle) return { type: 'staff', id: by.id, scope: 'me', label: 'Personal' };
    if (raw.startsWith('@')) {
      const who = this.staff(raw.slice(1));
      if (by.kind !== 'human' && !this.managersOf(who).some(m => m.id === by.id))
        fail(`Personal memories of @${who.handle} are private to them and their managers.`);
      return { type: 'staff', id: who.id, scope: '@' + who.handle, label: `@${who.handle}` };
    }
    if (/^(p|project):/i.test(raw)) {
      const project = this.project(raw);
      if (write && !this.canManage(by) && project.lead_id !== by.id && !this.inProject(by.id, project.id))
        fail(`You do not work on P:${project.slug}, so you cannot edit its memories.`);
      return { type: 'project', id: project.id, scope: 'P:' + project.slug, label: project.name };
    }
    const pos = this.position(raw);
    if (write && !this.seatsOf(by.id).some(p => p.id === pos.id) && !this.canManage(by)) fail(`You are not seated in ${pos.slug}, so you cannot edit its context.`);
    return { type: 'position', id: pos.id, scope: pos.slug, label: pos.title };
  }

  /** Seated in one of the project's roles, or assigned one of its open tickets. */
  private inProject(staffId: number, projectId: number): boolean {
    return this.seatsOf(staffId).some(p => p.project_id === projectId)
      || !!this.db.get(`SELECT 1 FROM tickets WHERE assignee_id=? AND project_id=? AND status NOT IN ('done','cancelled')`, staffId, projectId);
  }

  /**
   * Save a memory. An omitted summary keeps the stored one, so callers that only send key and value keep working;
   * "" clears it, and the index then shows the body's first line.
   */
  ctxSet(by: Staff, scope: string, key: string, value: string, summary?: string) {
    if (value.length > CTX_MAX) fail(`Memory bodies are capped at ${CTX_MAX} characters. Split the memory, or put long work material on the ticket or in the vault (reusable knowledge in the knowledge base) and keep a pointer here.`);
    if (!value.trim()) fail('A memory needs a body.');
    const { type, id } = this.ctxScope(by, scope, true);
    const contextKey = terse(key, CTX_KEY_MAX, 'Context key');
    const line = summary === undefined ? undefined : summary.replace(/\s+/g, ' ').trim();
    if (line && line.length > LINE) fail(`A memory summary is one line for the index (max ${LINE} chars, got ${line.length}).`);
    this.db.tx(() => {
      const previous = this.db.get<{ value: string; summary: string }>('SELECT value, summary FROM context WHERE owner_type=? AND owner_id=? AND key=?', type, id, contextKey);
      const nextSummary = line ?? previous?.summary ?? '';
      this.db.run(`INSERT INTO context (owner_type,owner_id,key,value,summary,updated_by,updated_at) VALUES (?,?,?,?,?,?,?)
                 ON CONFLICT (owner_type,owner_id,key) DO UPDATE SET value=excluded.value, summary=excluded.summary, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
        type, id, contextKey, value, nextSummary, by.id, now());
      const changed = previous?.value !== value || previous?.summary !== nextSummary;
      if (type === 'position' && changed) this.notifyRoleContext(by, id, previous ? 'updated' : 'added');
      if (type === 'project' && changed) this.noteProjectContext(by, id, contextKey, previous ? 'updated' : 'added');
    });
  }

  ctxDelete(by: Staff, scope: string, key: string) {
    const { type, id } = this.ctxScope(by, scope, true);
    this.db.tx(() => {
      const { changes } = this.db.run('DELETE FROM context WHERE owner_type=? AND owner_id=? AND key=?', type, id, key);
      if (type === 'position' && changes) this.notifyRoleContext(by, id, 'removed');
      if (type === 'project' && changes) this.noteProjectContext(by, id, key, 'removed');
    });
  }

  /** One memory in full, for on-demand reads. */
  ctxGet(by: Staff, scope: string, key: string) {
    const s = this.ctxScope(by, scope);
    const row = this.db.get<{ key: string; value: string; summary: string; updated_at: string; updated_by: string }>(
      `SELECT c.key, c.value, c.summary, c.updated_at, '@'||st.handle AS updated_by FROM context c JOIN staff st ON st.id=c.updated_by
       WHERE c.owner_type=? AND c.owner_id=? AND c.key=?`, s.type, s.id, key);
    if (!row) {
      const keys = this.ctxList(s.type, s.id).map(r => r.key);
      return fail(`No memory "${key}" in ${s.scope}.${keys.length ? ` Keys: ${keys.slice(0, 20).join(', ')}${keys.length > 20 ? ', …' : ''}` : ' It has none.'}`);
    }
    return { scope: s.scope, ...row };
  }

  /** The full index of one scope, every entry. */
  ctxScopeIndex(by: Staff, scope: string) {
    const s = this.ctxScope(by, scope);
    return { scope: s.scope, label: s.label, entries: this.ctxIndex(s.type, s.id) };
  }

  private noteProjectContext(by: Staff, projectId: number, key: string, action: 'added' | 'updated' | 'removed') {
    const { slug } = this.project(projectId);
    this.emit({ type: 'project.context_changed', entity: ['project', projectId], actor: by.id, project_id: projectId,
      summary: `@${by.handle} ${action} project memory "${key}" in P:${slug}.`, explicitOnly: true });
  }

  private notifyRoleContext(by: Staff, positionId: number, action: 'added' | 'updated' | 'removed') {
    const { slug } = this.position(positionId);
    this.emit({
      type: 'position.context_changed', entity: ['position', positionId], actor: by.id,
      summary: `@${by.handle} ${action} shared side-context for [${slug}]. Read whoami for the current notes.`,
      notify: this.occupants(positionId).map(({ id }) => id), explicitOnly: true,
    });
  }

  ctxList(ownerType: ContextOwner, ownerId: number) {
    return this.db.all<{ key: string; value: string; summary: string; updated_at: string; updated_by: string }>(
      `SELECT c.key, c.value, c.summary, c.updated_at, '@'||s.handle AS updated_by FROM context c JOIN staff s ON s.id=c.updated_by
       WHERE c.owner_type=? AND c.owner_id=? ORDER BY c.key`, ownerType, ownerId);
  }

  /** Index rows of one scope: key and one-line summary, without bodies. */
  ctxIndex(ownerType: ContextOwner, ownerId: number): MemoryIndexEntry[] {
    return this.ctxList(ownerType, ownerId).map(({ key, value, summary, updated_at, updated_by }) => {
      const line = memorySummary(summary, value);
      return { key, summary: line, chars: value.length, more: value.trim() !== line, updated_at, updated_by };
    });
  }

  /**
   * The memory scopes a staff member works in: personal, each seated role, and the projects of the session's ticket (while
   * it is open and assigned to them) and the session's role. Without a known session role, the projects of all seated roles. A company-wide role adds no
   * project of its own; other projects' memories stay readable on demand. Bodies are left out: this is what sessions and
   * whoami show up front.
   */
  memoryIndex(staffId: number, opts: { ticketId?: number | null; positionId?: number | null } = {}) {
    const seats = this.seatsOf(staffId);
    const projectIds: number[] = [];
    // The ticket's project counts only while the ticket is open and still this person's.
    const ticket = opts.ticketId ? this.ticket(opts.ticketId) : undefined;
    const ticketProject = ticket && ticket.assignee_id === staffId && !closed(ticket.status) ? ticket.project_id : null;
    const sessionRole = opts.positionId ? seats.find(p => p.id === opts.positionId) : undefined;
    for (const id of [ticketProject, ...(sessionRole ? [sessionRole.project_id] : seats.map(p => p.project_id))])
      if (id && !projectIds.includes(id)) projectIds.push(id);
    return {
      personal: this.ctxIndex('staff', staffId),
      roles: seats.map(p => ({ slug: p.slug, title: p.title, entries: this.ctxIndex('position', p.id) })),
      projects: projectIds.map(id => this.project(id)).map(p => ({ slug: p.slug, name: p.name, entries: this.ctxIndex('project', p.id) })),
    };
  }

  // ───────────────────────────── conversations ─────────────────────────────

  conversation(id: number, reader?: number): Conversation {
    return this.db.get<Conversation>(`SELECT c.* FROM conversations c WHERE c.id=? AND ${visibleConversation}`, id, reader ?? null) ?? fail(`No such conversation: C-${id}`);
  }

  /**
   * Who a new message notifies, besides anyone it @mentions. In a chat of two everyone; in a group chat (more than two members) an
   * agent's message reaches the humans (reading costs nothing) and the author of the message it follows, not every agent in the room:
   * each wake of a long agent session re-reads its whole context, so one busy 20-member chat waking everyone was most of the spend.
   * A human's message still reaches the whole room. The others see it as unread the next time they are woken (unreadGroups).
   */
  messageAudience(convId: number, authorId: number, messageId: number): number[] {
    const members = this.members(convId);
    if (members.length <= 2 || this.staff(authorId).kind === 'human') return members.filter(m => m.status !== 'retired').map(m => m.id);
    const prev = this.db.get<{ author_id: number }>('SELECT author_id FROM messages WHERE conversation_id=? AND id<? ORDER BY id DESC LIMIT 1', convId, messageId);
    // the author being answered is woken only if a member: a guest who answered a mention is not drawn back in
    const answered = prev && prev.author_id !== authorId && members.some(m => m.id === prev.author_id && m.status !== 'retired') ? [prev.author_id] : [];
    return [...members.filter(m => m.kind === 'human').map(m => m.id), ...answered];
  }

  /** Group chats with messages this person has not read and was not woken for: a line in their next wake-up, so nothing goes unseen. */
  unreadGroups(staffId: number): { id: number; title: string; unread: number }[] {
    return this.db.all<{ id: number; title: string; unread: number }>(
      `SELECT c.id, c.title, (SELECT COUNT(*) FROM messages x WHERE x.conversation_id=c.id AND x.id>m.last_read_id AND x.author_id<>?) AS unread
         FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id AND m.staff_id=?
        WHERE (SELECT COUNT(*) FROM conversation_members y WHERE y.conversation_id=c.id) > 2 AND c.status<>'concluded'`, staffId, staffId).filter(r => r.unread > 0);
  }

  /**
   * What an agent mentioned from outside a conversation receives: the mention and the few messages before it, trimmed, not the whole
   * history. It can page back from where this window starts if it decides it needs more.
   */
  private mentionBrief(convId: number, title: string, authorId: number, messageId: number, body: string): string {
    const before = this.db.all<{ id: number; handle: string; body: string }>(
      `SELECT x.id, s.handle, x.body FROM messages x JOIN staff s ON s.id=x.author_id WHERE x.conversation_id=? AND x.id<? ORDER BY x.id DESC LIMIT ?`,
      convId, messageId, MENTION_CONTEXT).reverse();
    let budget = MENTION_CONTEXT_CHARS;
    const lines: string[] = [];
    for (const m of [...before].reverse()) {                 // keep the messages nearest the mention when the budget runs out
      const line = `  @${m.handle}: ${excerpt(m.body, 300)}`;
      if (line.length > budget) break;
      budget -= line.length; lines.unshift(line);
    }
    const from = before[before.length - lines.length]?.id ?? messageId;
    const older = this.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE conversation_id=? AND id<?', convId, from)!.n;
    return [
      // T-314: the post itself is C-n:m, so the reader can choose its own window around it.
      `@${this.staff(authorId).handle} mentioned you in C-${convId}:${messageId} "${title}", a conversation you are not in.`,
      ...(lines.length ? [`The ${lines.length} message${lines.length > 1 ? 's' : ''} before it:`, ...lines] : []),
      `→ @${this.staff(authorId).handle}: ${excerpt(body, 700)}`,
      `You may answer once with conv_post in C-${convId}; you do not join it.` + (older ? ` ${older} earlier message${older > 1 ? 's are' : ' is'} not shown: only if you cannot answer without them, read more around the post with conv_read C-${convId}:${messageId} and before (at most ${AROUND_MAX}), or page back with conv_read C-${convId} before_id ${from} and a limit.` : ''),
    ].join('\n');
  }

  isMember(convId: number, staffId: number): boolean {
    return !!this.db.get('SELECT 1 FROM conversation_members WHERE conversation_id=? AND staff_id=?', convId, staffId);
  }

  /** Mentions of this person in a conversation, newest first (message ids). */
  private mentionIds(convId: number, s: Staff): number[] {
    const re = new RegExp(`@${s.handle}(?![a-z0-9_-])`);   // handles are [a-z0-9_-]: nothing to escape
    return this.db.all<{ id: number; body: string }>(`SELECT id, body FROM messages WHERE conversation_id=? AND author_id<>? AND body LIKE ? ORDER BY id DESC`, convId, s.id, `%@${s.handle}%`)
      .filter(m => re.test(m.body)).map(m => m.id);
  }
  /** Has this person been mentioned here since they last posted? Each mention allows a non-member one answer. */
  private mentionedSince(convId: number, s: Staff): boolean {
    const own = this.db.get<{ id: number }>('SELECT MAX(id) AS id FROM messages WHERE conversation_id=? AND author_id=?', convId, s.id)?.id ?? 0;
    const latest = this.mentionIds(convId, s)[0];
    return latest !== undefined && latest > own;
  }
  private everMentioned(convId: number, s: Staff): boolean { return this.mentionIds(convId, s).length > 0; }

  members(convId: number): Staff[] {
    return this.db.all<Staff>('SELECT s.* FROM staff s JOIN conversation_members m ON m.staff_id=s.id WHERE m.conversation_id=? ORDER BY m.joined_at', convId);
  }

  private joinConv(convId: number, staffId: number) {
    this.db.run('INSERT OR IGNORE INTO conversation_members (conversation_id,staff_id,joined_at) VALUES (?,?,?)', convId, staffId, now());
  }

  private syncConvIndex(convId: number) {
    const c = this.db.get<Conversation>('SELECT * FROM conversations WHERE id=?', convId);
    if (!c) return;
    this.db.run('DELETE FROM conv_fts WHERE rowid=?', convId);
    this.db.run('INSERT INTO conv_fts (rowid,title,agenda,summary,tags) VALUES (?,?,?,?,?)', convId, c.title, c.agenda, c.summary ?? '', this.tagsOf('conversation', convId).join(' '));
  }

  createChat(by: number, title: string, agenda: string, kind: string, members: number[], tags: string[] = []) {
    const id = this.db.insert('INSERT INTO conversations (title,agenda,kind,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      title, agenda, kind, by, now(), now());
    for (const member of members) this.joinConv(id, member);
    this.setTags('conversation', id, tags);
    return id;
  }

  openConversation(p: {
    by: number; title?: string; agenda?: string; kind?: 'chat' | 'escalation' | 'decision'; members: string[];
    message?: string; tags?: string[]; about?: string[]; urgent?: boolean; images?: ImageFile[]; collaboration_id?: string; sessionId?: number;
  }): number {
    if (p.members.some(handle => handle.includes(':'))) return this.peerChats.open(p);
    if (p.images?.length) this.checkImages(p.images);   // refuse before anything is created
    return this.db.tx(() => {
      const others = [...new Set(p.members.map(h => this.staff(h).id))].filter(id => id !== p.by);
      if (!others.length) fail('A conversation needs at least one other member');
      if (this.staff(p.by).kind === 'agent' && others.length + 1 > MAX_AGENT_CHAT)
        fail(`An agent can open a chat of at most ${MAX_AGENT_CHAT} people. Talk to the one or two people who must act; tell the rest on the ticket, or ask a human to set up a larger group.`);
      const kind = p.kind ?? 'chat';
      let collaboration: { key: string; intent: string; recipient: number } | undefined;
      if (p.collaboration_id !== undefined) {
        const key = p.collaboration_id;
        const initiator = this.staff(p.by), recipient = this.staff(others[0]);
        if (typeof key !== 'string' || !key.trim() || key.length > 128) fail('collaboration_id must be nonblank and at most 128 characters.');
        if (initiator.kind !== 'agent' || initiator.status !== 'active' || others.length !== 1 || recipient.kind !== 'human' || recipient.status !== 'active')
          fail('A collaboration opening requires an active agent and exactly one active human.');
        if (kind !== 'chat' || !p.title?.trim() || !p.message?.trim()) fail('A collaboration opening needs a purpose title and opening message in a 1:1 chat.');
        const intent = createHash('sha256').update(JSON.stringify([recipient.id, p.title!.trim(), p.agenda ?? '', p.message,
          p.tags ?? [], p.about ?? [], p.images?.map(img => [img.name, createHash('sha256').update(img.bytes).digest('hex')]) ?? [], p.urgent ?? false])).digest('hex');
        // BEGIN IMMEDIATE already holds the write lock: retries on other connections cannot pass this lookup together.
        // Persistence deliberately lasts only as long as this event row (including across host restarts).
        const prior = this.db.get<{ entity_id: number; intent_hash: string }>(`SELECT entity_id, json_extract(payload,'$.intent_hash') AS intent_hash
          FROM events WHERE type='collaboration.requested' AND actor_id=? AND json_extract(payload,'$.collaboration_id')=? LIMIT 1`, p.by, key);
        if (prior) {
          if (prior.intent_hash !== intent) fail('collaboration_id already used with different intent.');
          return this.conversation(prior.entity_id).id;
        }
        collaboration = { key, intent, recipient: recipient.id };
      }
      // untitled chats are named after the people in them
      const title = p.title?.trim() || (others.length === 1 ? `@${this.staff(p.by).handle} ↔ @${this.staff(others[0]).handle}` : [p.by, ...others].map(id => '@' + this.staff(id).handle).join(', '));
      const id = this.createChat(p.by, title, p.agenda ?? '', kind, [p.by, ...others], p.tags);
      for (const ref of p.about ?? []) this.addLink(`C-${id}`, ref, p.by);
      if (collaboration) this.emit({ type: 'collaboration.requested', entity: ['conversation', id], actor: p.by,
        notify: [collaboration.recipient], urgent: p.urgent, tags: p.tags,
        payload: { collaboration_id: collaboration.key, intent_hash: collaboration.intent },
        summary: `@${this.staff(p.by).handle} requests collaboration in C-${id} "${title}": ${excerpt(p.message!, 700)}` });
      if (p.message || p.images?.length) this.post(id, p.by, p.message ?? '', p.urgent, p.images, collaboration?.recipient);
      else this.emit({ type: 'conversation.opened', entity: ['conversation', id], actor: p.by, notify: others, tags: p.tags, urgent: p.urgent,
        summary: `@${this.staff(p.by).handle} opened ${kind} C-${id} "${title}" with you${p.agenda ? ` — agenda: ${excerpt(p.agenda, 300)}` : ''}` });
      return id;
    });
  }

  /** Validate images for one message: count, size, and type by content. Returns each one's type. */
  checkImages(images: ImageFile[]) {
    if (images.length > IMAGES_PER_MESSAGE) fail(`At most ${IMAGES_PER_MESSAGE} images per message (got ${images.length}).`);
    return images.map(img => {
      if (img.bytes.length > IMAGE_MAX_BYTES) fail(`${img.name || 'An image'} is ${(img.bytes.length / 1048576).toFixed(1)} MB; the limit is 5 MB per image.`);
      if (!img.bytes.length) fail(`${img.name || 'An image'} is empty.`);
      return sniffImage(img.bytes) ?? fail(`${img.name || 'An image'} is not a PNG, JPEG, GIF or WebP image.`);
    });
  }

  post(convId: number, authorId: number, body: string, urgent = false, images: ImageFile[] = [], excludeNoticeFor?: number, sessionId?: number): number {
    const link = this.peerChats.link(convId, authorId);
    if (link) {
      if (images.length) fail('Peer chats support text only.');
      return this.peerChats.post(link, authorId, body, urgent, sessionId);
    }
    // Files are not part of the transaction, so their moves are ordered around it: each image is written to a temporary name first,
    // then renamed to its final name inside the transaction, right after its row is inserted and before COMMIT (T-22 review).
    // If any rename or anything else fails, the transaction rolls back and every file of this post (temp or already renamed) is
    // deleted. A crash before COMMIT leaves orphan files with no row (harmless: a reused id's rename overwrites them). It never
    // leaves a committed row without its file. Inside openConversation's outer transaction, a failure after post() returns would
    // leave orphan final files the same way.
    // An agent cannot drop into a conversation it is not in: posting used to make the poster a member silently, and one review chat
    // grew to 20 members that way, every one of them notified of every message. Humans may still join anything by posting.
    // An agent mentioned in a conversation it is not in may answer: one post per mention, as a guest who does not join (mentionedSince).
    const author = this.staff(authorId);
    if (author.kind === 'agent' && !this.isMember(convId, authorId) && !this.mentionedSince(convId, author)) {
      const answered = this.everMentioned(convId, author);
      // signal for branching (T-40 design): an outsider that wanted to say more than its one answer
      if (answered) this.emit({ type: 'mention.refused', entity: ['conversation', convId], actor: authorId,
        summary: `@${author.handle} tried to post again in C-${convId} after answering its mention: ${excerpt(body, 200)}` });
      throw new HarnessError(`You are not in C-${convId}${answered ? ', and you have already answered the mention there' : ''}. To reach someone, open a chat with just the people you need (conv_open), or ask a member to invite you if you genuinely belong in this one.`);
    }
    this.checkChatBurst(convId, author);
    const types = this.checkImages(images);
    const dir = this.context.attachmentsDir;
    const staged: { tmp: string; final: string; placed: boolean }[] = [];
    try {
      if (images.length) mkdirSync(dir, { recursive: true });
      return this.postRows(convId, authorId, body, urgent, images.map((img, i) => {
        const tmp = join(dir, `.${randomBytes(8).toString('hex')}.tmp`);
        const s = { tmp, final: '', placed: false }; staged.push(s);
        writeFileSync(tmp, img.bytes);
        return { ...types[i], name: img.name, bytes: img.bytes.length,
          place: (rel: string) => { s.final = join(this.context.home, rel); renameSync(s.tmp, s.final); s.placed = true; } };
      }), excludeNoticeFor);
    } catch (e) {
      for (const s of staged) if (s.placed) rmSync(s.final, { force: true });   // the rows were rolled back: their files go too
      throw e;
    } finally {
      for (const s of staged) if (!s.placed) rmSync(s.tmp, { force: true });
    }
  }

  checkChatBurst(convId: number, author: Staff) {
    // Circuit breaker: agents answering each other wake each other every time. Past AGENT_BURST agent messages in a conversation within
    // AGENT_BURST_MINUTES with no human message among them, agents are refused there until a human posts or the window passes.
    if (author.kind === 'agent') {
      const since = new Date(Date.now() - AGENT_BURST_MINUTES * 60_000).toISOString();
      const lastHuman = this.db.get<{ id: number | null }>(`SELECT MAX(x.id) AS id FROM messages x LEFT JOIN staff s ON s.id=x.author_id WHERE x.conversation_id=? AND COALESCE(s.kind,x.remote_kind)='human'`, convId)?.id ?? 0;
      const burst = this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM messages x LEFT JOIN staff s ON s.id=x.author_id WHERE x.conversation_id=? AND COALESCE(s.kind,x.remote_kind)='agent' AND x.created_at>? AND x.id>?`, convId, since, lastHuman)!.n;
      if (burst >= AGENT_BURST)
        throw new HarnessError(`C-${convId} has had ${burst} agent messages in ${AGENT_BURST_MINUTES} minutes with no human in between, so agents are paused there. Put the outcome or the open question on the ticket, or ask a human (ask_decision) if you are stuck. Do not move the discussion to another chat.`);
    }
  }

  indexMessage(convId: number, id: number, authorId: number | null, body: string) {
    this.db.run('INSERT INTO messages_fts (rowid, body) VALUES (?,?)', id, body);
    this.db.run(`UPDATE conversations SET updated_at=?, status='open' WHERE id=?`, now(), convId);   // posting reopens a concluded conversation
    if (authorId !== null) this.db.run('UPDATE conversation_members SET last_read_id=? WHERE conversation_id=? AND staff_id=?', id, convId, authorId);
  }

  private postRows(convId: number, authorId: number, body: string, urgent: boolean,
    images: { mime: string; ext: string; name: string; bytes: number; place: (rel: string) => void }[], excludeNoticeFor?: number): number {
    return this.db.tx(() => {
      const c = this.conversation(convId);
      if (this.staff(authorId).kind === 'human') this.joinConv(convId, authorId);   // a human joins by posting; an agent guest answering a mention does not
      const id = this.db.insert('INSERT INTO messages (conversation_id,author_id,body,created_at) VALUES (?,?,?,?)', convId, authorId, body, now());
      if (images.length) {
        // the body carries one marker per image, so every text path (notices, search, conv_read, transcripts) shows it
        const markers = images.map(img => {
          const aid = this.db.insert('INSERT INTO attachments (message_id,path,mime,bytes,created_by,created_at) VALUES (?,?,?,?,?,?)', id, '', img.mime, img.bytes, authorId, now());
          const rel = `attachments/A-${aid}.${img.ext}`;
          this.db.run('UPDATE attachments SET path=? WHERE id=?', rel, aid);
          img.place(rel);   // the file moves to its final name inside the transaction, before COMMIT
          return `[image A-${aid}: ${markerName(img.name, img.ext)}]`;
        });
        body = [body.trimEnd(), ...markers].filter(Boolean).join('\n');
        this.db.run('UPDATE messages SET body=? WHERE id=?', body, id);
      }
      this.indexMessage(convId, id, authorId, body);
      const mentioned = [...new Set([...body.matchAll(/@([a-z0-9][a-z0-9_-]*)/g)].map(m => this.db.get<{ id: number }>('SELECT id FROM staff WHERE handle=? AND deleted_at IS NULL', m[1])?.id))]
        .filter((x): x is number => !!x && x !== authorId);
      const members = this.members(convId), dm = c.kind === 'chat' && members.length === 2;
      const author = this.staff(authorId);
      for (const sid of new Set([...(dm ? members.map(m => m.id) : []), ...((author.kind === 'human' || this.canManage(author)) ? mentioned : [])])) {
        if (sid !== authorId) this.reviveWorker(this.staff(sid), `a message in C-${convId}:${id}`, undefined, [convId], true, `C-${convId}:${id}`);
      }
      // members (and humans, who join by posting) hear the message as usual; an agent mentioned from outside gets it with its own context window
      const guests = mentioned.filter(x => !this.isMember(convId, x) && this.staff(x).kind === 'agent');
      // T-32: a question in an open request's side-chat may change what is being asked, so its asker hears it with what to do next.
      const req = c.kind === 'decision' && excludeNoticeFor === undefined
        ? this.db.get<Request>(`SELECT * FROM requests WHERE conversation_id=? AND status='open' AND asker_id<>?`, convId, authorId) : undefined;
      this.emit({
        type: 'message.posted', entity: ['conversation', convId], actor: authorId, urgent, tags: this.tagsOf('conversation', convId), excludeNoticeFor: req ? req.asker_id : excludeNoticeFor,
        notify: [...this.messageAudience(convId, authorId, id), ...mentioned.filter(x => !guests.includes(x))],
        summary: `@${this.staff(authorId).handle} in C-${convId}:${id} "${c.title}": ${excerpt(body, 700)}`,
      });
      if (req) this.emit({ type: `${req.kind === 'assistance' ? 'assistance' : 'decision'}.discussed`, entity: ['request', req.id], actor: authorId, urgent: true, notify: [req.asker_id], explicitOnly: true,
        summary: `@${author.handle} in C-${convId} about your D-${req.id}: ${excerpt(body, 700)}\nIf this changes what you are asking, revise the card with decision_revise (D-${req.id}, expected_card ${this.cardToken(req)}, a note saying what changed); otherwise reply in C-${convId} that it stands.` });
      if (guests.length) this.emit({ type: 'message.mentioned', entity: ['conversation', convId], actor: authorId, urgent, notify: guests,
        summary: this.mentionBrief(convId, c.title, authorId, id, body) });
      return id;
    });
  }

  invite(convId: number, by: number, handles: string[]) {
    const c = this.conversation(convId);
    const added = handles.map(h => this.staff(h)).filter(s => !this.db.get('SELECT 1 FROM conversation_members WHERE conversation_id=? AND staff_id=?', convId, s.id));
    if (this.staff(by).kind === 'agent' && this.members(convId).length + added.length > MAX_AGENT_CHAT)
      fail(`C-${convId} would have more than ${MAX_AGENT_CHAT} members. An agent cannot grow a chat past that; open a chat with just the people who must act, or ask a human.`);
    for (const s of added) this.joinConv(convId, s.id);
    if (added.length) this.emit({ type: 'conversation.invited', entity: ['conversation', convId], actor: by, notify: added.map(s => s.id),
      summary: `@${this.staff(by).handle} invited you to C-${convId} "${c.title}". Catch up with conv_read C-${convId} and a limit of as many recent messages as you need.` });
    return added.map(s => '@' + s.handle);
  }

  /** Edit a conversation's title, agenda or tags so it stays discoverable. */
  editConversation(convId: number, patch: { title?: string; agenda?: string; tags?: string[] }) {
    const c = this.conversation(convId);
    this.db.run('UPDATE conversations SET title=?, agenda=? WHERE id=?', patch.title ?? c.title, patch.agenda ?? c.agenda, convId);
    if (patch.tags) this.setTags('conversation', convId, patch.tags);
    this.syncConvIndex(convId);
  }

  /** T-314: a bounded transcript count (window side). Rejects anything but an integer in [0, max]; never reaches SQLite unchecked. */
  static pageCount(value: unknown, name: string, fallback: number, max: number): number {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) return fail(`${name} must be a whole number from 0 to ${max}.`);
    return value;
  }

  readConversation(convId: number, readerId: number, opts: { after_id?: number; before_id?: number; limit?: number; around_id?: number; before?: number; after?: number; trackRead?: boolean } = {}) {
    if (opts.around_id !== undefined) return this.readConversationAround(convId, readerId, opts.around_id, opts);
    if (opts.before !== undefined || opts.after !== undefined) fail('before and after counts need around_id (a message ID).');
    // T-313: every page bound is checked here, so no caller can hand SQLite a negative (unbounded) LIMIT. limit 0 is a metadata-only read.
    const limit = Harness.pageCount(opts.limit, 'limit', 40, 200);
    for (const [name, v] of [['before_id', opts.before_id], ['after_id', opts.after_id]] as const)
      if (v !== undefined && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)) fail(`${name} must be a message ID (a positive whole number).`);
    const c = this.conversation(convId, readerId);
    // signal for branching (T-40 design): an outsider mentioned here found its context window too short
    const reader = this.staff(readerId);
    if (opts.trackRead !== false && reader.kind === 'agent' && !this.isMember(convId, readerId) && this.everMentioned(convId, reader))
      this.emit({ type: 'mention.paged', entity: ['conversation', convId], actor: readerId,
        summary: `@${reader.handle}, mentioned in C-${convId} from outside, read further back${opts.before_id ? ` (before ${opts.before_id})` : ''}` });
    let msgs = this.db.all<{ id: number; author: string; at: string; body: string }>(
      `SELECT m.id, COALESCE(m.remote_author,'@'||s.handle) AS author, m.created_at AS at, m.body FROM messages m LEFT JOIN staff s ON s.id=m.author_id
       WHERE m.conversation_id=? AND m.id>? AND m.id<? ORDER BY m.id ${opts.after_id ? 'ASC' : 'DESC'} LIMIT ?`,
      convId, opts.after_id ?? 0, opts.before_id ?? Number.MAX_SAFE_INTEGER, limit);
    if (!opts.after_id) msgs = msgs.reverse();
    if (opts.trackRead !== false && msgs.length) this.db.run('UPDATE conversation_members SET last_read_id=MAX(last_read_id,?) WHERE conversation_id=? AND staff_id=?', msgs[msgs.length - 1].id, convId, readerId);
    return { ...this.conversationHeader(c), messages: msgs };
  }

  private conversationHeader(c: { id: number; title: string; kind: string; status: string; agenda: string | null; summary: string | null }) {
    return {
      id: `C-${c.id}`, title: c.title, kind: c.kind, status: c.status, agenda: c.agenda || null, summary: c.summary,
      tags: this.tagsOf('conversation', c.id), ...this.peerChats.metadata(c.id), about: this.linksOf('conversation', c.id),
      total_messages: this.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE conversation_id=?', c.id)!.n,
    };
  }

  /** T-314: the target message plus at most `before` older and `after` newer messages of the same conversation, oldest first.
   *  The target must belong to convId (in this company's database); otherwise nothing of the transcript is returned. */
  private readConversationAround(convId: number, readerId: number, aroundId: number,
      opts: { after_id?: number; before_id?: number; limit?: number; before?: number; after?: number; trackRead?: boolean }) {
    if (opts.after_id !== undefined || opts.before_id !== undefined || opts.limit !== undefined)
      fail('around_id reads a window by itself; use before and after counts instead of before_id, after_id or limit.');
    if (!Number.isSafeInteger(aroundId) || aroundId < 1) fail('around_id must be a message ID (a positive whole number).');
    const before = Harness.pageCount(opts.before, 'before', AROUND_DEFAULT, AROUND_MAX), after = Harness.pageCount(opts.after, 'after', AROUND_DEFAULT, AROUND_MAX);
    const c = this.conversation(convId, readerId);
    if (!this.db.get('SELECT 1 FROM messages WHERE id=? AND conversation_id=?', aroundId, convId))
      fail(`Message ${aroundId} is not in C-${convId}. Check the conversation and message ID (conv_read returns "id"; search returns "message_id").`);
    const reader = this.staff(readerId);
    if (opts.trackRead !== false && reader.kind === 'agent' && !this.isMember(convId, readerId) && this.everMentioned(convId, reader))
      this.emit({ type: 'mention.paged', entity: ['conversation', convId], actor: readerId,
        summary: `@${reader.handle}, mentioned in C-${convId} from outside, read around message ${aroundId}` });
    type Row = { id: number; author: string; at: string; body: string };
    const select = `SELECT m.id, COALESCE(m.remote_author,'@'||s.handle) AS author, m.created_at AS at, m.body FROM messages m LEFT JOIN staff s ON s.id=m.author_id WHERE m.conversation_id=? AND `;
    // One extra row each side tells whether more exists, without counting the whole transcript.
    const older = this.db.all<Row>(select + 'm.id<? ORDER BY m.id DESC LIMIT ?', convId, aroundId, before + 1);
    const rest = this.db.all<Row>(select + 'm.id>=? ORDER BY m.id ASC LIMIT ?', convId, aroundId, after + 2);
    const more_before = older.length > before, more_after = rest.length > after + 1;
    const msgs = [...older.slice(0, before).reverse(), ...rest.slice(0, after + 1)];
    // A jump to one post can skip unread history before the window, so a centered read never moves last_read_id (C-871).
    return { ...this.conversationHeader(c), messages: msgs, window: { around_id: aroundId, before, after, more_before, more_after } };
  }

  listConversations(opts: { reader?: number; member?: number; kind?: string; status?: string; tags?: string[]; limit?: number }) {
    const where = [visibleConversation], params: (string | number | null)[] = [opts.reader ?? opts.member ?? null];
    if (opts.member) { where.push('EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)'); params.push(opts.member); }
    if (opts.kind) { where.push('c.kind=?'); params.push(opts.kind); }
    if (opts.status) { where.push('c.status=?'); params.push(opts.status); }
    if (opts.tags?.length) where.push(`c.id IN ${this.taggedIds('conversation', opts.tags)}`);
    return this.db.all<any>(
      `SELECT c.id, c.title, c.kind, c.status, c.updated_at, c.summary, (SELECT COUNT(*) FROM messages WHERE conversation_id=c.id) AS messages
       FROM conversations c WHERE ${where.join(' AND ')} ORDER BY c.updated_at DESC LIMIT ?`, ...params, opts.limit ?? 30)
      .map(r => ({ ...r, id: `C-${r.id}`, tags: this.tagsOf('conversation', r.id), ...this.peerChats.metadata(r.id) }));
  }

  /** Bounded UI index; current reads, not a snapshot across concurrent activity. */
  conversationPage(opts: { member?: number; mode?: string; query?: string; status?: string; cursor?: string; limit?: number } = {}) {
    const mode = opts.mode ?? 'mine', query = (opts.query ?? '').trim();
    if (!['mine', 'discover'].includes(mode)) fail('Invalid conversation mode');
    if (mode === 'mine' && !opts.member) fail('Mine requires a bound caller');
    if (query.length > 200) fail('Conversation search is limited to 200 characters');
    if (opts.status && !['open', 'concluded'].includes(opts.status)) fail('Invalid conversation status');
    const limit = opts.limit ?? 40;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('Page size must be 1–100');
    const q = ftsQuery(query);
    if (mode === 'discover' && !q) return { rows: [], nextCursor: null, hasMore: false, searchRequired: true };
    const where = [visibleConversation], params: (string | number | null)[] = [opts.member ?? null];
    if (mode === 'mine') {
      where.push('EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)');
      params.push(opts.member!);
    }
    if (opts.status) { where.push('c.status=?'); params.push(opts.status); }
    if (q) {
      where.push(`(c.id IN (SELECT rowid FROM conv_fts WHERE conv_fts MATCH ?)
        OR c.id IN (SELECT m.conversation_id FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid WHERE messages_fts MATCH ?)
        OR c.id IN (SELECT cm.conversation_id FROM conversation_members cm JOIN staff s ON s.id=cm.staff_id WHERE instr(lower(s.handle),?)>0 OR instr(lower(s.name),?)>0)
        OR 'c-'||c.id=?)`);
      params.push(q, q, query.toLowerCase().replace(/^@/, ''), query.toLowerCase().replace(/^@/, ''), query.toLowerCase());
    }
    // Bind cursors to their query so accidental reuse never silently loses results.
    const scope = JSON.stringify([mode, mode === 'mine' ? opts.member : null, query, opts.status ?? '']);
    if (opts.cursor) {
      if (opts.cursor.length > 2000) fail('Invalid conversation cursor');
      let cursor: any;
      try { cursor = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString('utf8')); } catch { fail('Invalid conversation cursor'); }
      if (!cursor || cursor.scope !== scope || typeof cursor.at !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(cursor.at) || !Number.isSafeInteger(cursor.id) || cursor.id < 1) fail('Invalid conversation cursor');
      where.push('(c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))');
      params.push(cursor.at, cursor.at, cursor.id);
    }
    const found = this.db.all<any>(`SELECT c.id,c.title,c.kind,c.status,c.updated_at,c.summary,
      (SELECT COUNT(*) FROM messages WHERE conversation_id=c.id) AS messages
      FROM conversations c WHERE ${where.join(' AND ')} ORDER BY c.updated_at DESC,c.id DESC LIMIT ?`, ...params, limit + 1);
    const hasMore = found.length > limit, page = found.slice(0, limit), last = page.at(-1);
    return {
      rows: page.map(r => ({ ...r, id: `C-${r.id}`, tags: this.tagsOf('conversation', r.id), ...this.peerChats.metadata(r.id) })),
      hasMore, searchRequired: false,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({ scope, at: last.updated_at, id: last.id })).toString('base64url') : null,
    };
  }

  concludeConversation(convId: number, by: number, summary: string) {
    const c = this.conversation(convId);
    this.db.run(`UPDATE conversations SET status='concluded', summary=?, updated_at=? WHERE id=?`, summary, now(), convId);
    this.syncConvIndex(convId);
    this.emit({ type: 'conversation.concluded', entity: ['conversation', convId], actor: by, notify: this.members(convId).map(m => m.id),
      tags: this.tagsOf('conversation', convId), summary: `C-${convId} "${c.title}" concluded by @${this.staff(by).handle}. Outcome: ${excerpt(summary, 500)}` });
  }

  // ───────────────────────────── knowledge base ─────────────────────────────

  kbArticle(slug: string) {
    return this.db.get<{ id: number; slug: string; title: string; body: string; version: number; created_by: number; updated_by: number; archived: number; created_at: string; updated_at: string }>(
      'SELECT * FROM kb_articles WHERE slug=?', slug.replace(/^kb:/i, '')) ?? fail(`No such knowledge base article: ${slug}`);
  }

  kbWrite(p: { by: number; slug?: string; title?: string; body?: string; tags?: string[]; note?: string; about?: string[] }) {
    return this.db.tx(() => {
      if (p.body && p.body.length > KB_MAX) fail(`Articles are short by design (max ${KB_MAX} chars, got ${p.body.length}). Split it into focused articles that reference each other.`);
      const wanted = p.slug?.replace(/^kb:/i, '');
      const existing = wanted ? this.db.get<{ id: number }>('SELECT id FROM kb_articles WHERE slug=?', wanted) : undefined;
      let id: number, slug: string, version: number;
      if (existing) {
        const a = this.kbArticle(wanted!);
        id = a.id; slug = a.slug; version = a.version + 1;
        this.db.run('UPDATE kb_articles SET title=?, body=?, version=?, updated_by=?, updated_at=?, archived=0 WHERE id=?', p.title ?? a.title, p.body ?? a.body, version, p.by, now(), id);
        if (p.tags) this.setTags('kb_article', id, p.tags);
      } else {
        if (!p.title || !p.body) fail('A new article needs both title and body');
        const base = slugify(wanted ?? p.title!);
        slug = base;
        for (let n = 2; this.db.get('SELECT 1 FROM kb_articles WHERE slug=?', slug); n++) slug = `${base}-${n}`;
        version = 1;
        id = this.db.insert('INSERT INTO kb_articles (slug,title,body,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', slug, p.title!, p.body!, p.by, p.by, now(), now());
        this.setTags('kb_article', id, p.tags ?? []);
      }
      const a = this.kbArticle(slug), tags = this.tagsOf('kb_article', id);
      this.db.run('INSERT INTO kb_revisions (article_id,version,title,body,author_id,note,created_at) VALUES (?,?,?,?,?,?,?)', id, version, a.title, a.body, p.by, p.note ?? null, now());
      this.db.run('DELETE FROM kb_fts WHERE rowid=?', id);
      this.db.run('INSERT INTO kb_fts (rowid,title,body,tags) VALUES (?,?,?,?)', id, a.title, a.body, tags.join(' '));
      for (const ref of p.about ?? []) this.addLink(`kb:${slug}`, ref, p.by);
      this.emit({ type: version === 1 ? 'kb.created' : 'kb.updated', entity: ['kb_article', id], actor: p.by, tags,
        summary: `KB kb:${slug} "${a.title}" ${version === 1 ? 'created' : `updated to v${version}`} by @${this.staff(p.by).handle} [${tags.join(', ')}]${p.note ? ` — ${excerpt(p.note, 200)}` : ''}` });
      return { slug: `kb:${slug}`, version, tags };
    });
  }

  kbRead(slug: string, version?: number) {
    const a = this.kbArticle(slug);
    const rev = version ? this.db.get<{ title: string; body: string }>('SELECT title, body FROM kb_revisions WHERE article_id=? AND version=?', a.id, version) ?? fail(`kb:${a.slug} has no version ${version}`) : a;
    return {
      slug: `kb:${a.slug}`, title: rev.title, version: version ?? a.version, latest_version: a.version, tags: this.tagsOf('kb_article', a.id),
      updated_at: a.updated_at, updated_by: '@' + this.staff(a.updated_by).handle, archived: !!a.archived, related: this.linksOf('kb_article', a.id), body: rev.body,
    };
  }

  startupArticle(slug: string): { slug: string; version: number; body: string } | undefined {
    const article = this.db.get<{ version: number; body: string }>(
      'SELECT version,body FROM kb_articles WHERE slug=? AND archived=0', slug.slice(3));
    if (article) return { slug, ...article };
  }

  startupGuidance() {
    return this.db.get<{ company_name: string; company_text: string }>(
      'SELECT company_name,company_text FROM startup_guidance WHERE singleton=1');
  }

  /** The ordered review criteria for the company, projects and roles. */
  reviewCriteria(): {
    company: ReviewCriterion[];
    projects: { slug: string; name: string; criteria: ReviewCriterion[] }[];
    roles: { slug: string; title: string; criteria: ReviewCriterion[] }[];
  } {
    const company = this.db.get<{ review_criteria: string }>('SELECT review_criteria FROM startup_guidance WHERE singleton=1');
    return {
      company: JSON.parse(company?.review_criteria ?? '[]'),
      projects: this.db.all<{ slug: string; name: string; review_criteria: string }>(`SELECT slug,name,review_criteria FROM projects ORDER BY slug`)
        .map(p => ({ slug: p.slug, name: p.name, criteria: JSON.parse(p.review_criteria) })),
      roles: this.db.all<Pick<Position, 'slug' | 'title' | 'review_criteria'>>(
        'SELECT slug,title,review_criteria FROM positions WHERE deleted_at IS NULL ORDER BY slug')
        .map(p => ({ slug: p.slug, title: p.title, criteria: JSON.parse(p.review_criteria) })),
    };
  }

  /** Prefer the role recorded for this assignee's work on the ticket. Seat order does not resolve multiple roles. */
  private reviewRoleFor(t: Ticket): Position | undefined {
    if (!t.assignee_id) return;
    const session = this.db.get<{ position_id: number }>(`
      SELECT position_id FROM sessions WHERE staff_id=? AND ticket_id=? AND position_id IS NOT NULL
      ORDER BY id DESC LIMIT 1`, t.assignee_id, t.id);
    if (session) return this.position(session.position_id);
    const seats = this.seatsOf(t.assignee_id);
    if (seats.length === 1) return seats[0];
  }

  /** Criteria for the next review round and the author preview. */
  private roundCriteriaFor(t: Ticket): RoundCriterion[] {
    const company = this.db.get<{ review_criteria: string }>('SELECT review_criteria FROM startup_guidance WHERE singleton=1');
    const project = t.project_id ? this.db.get<{ slug: string; review_criteria: string }>('SELECT slug,review_criteria FROM projects WHERE id=?', t.project_id) : undefined;
    const role = this.reviewRoleFor(t);
    return snapshotCriteria(JSON.parse(company?.review_criteria ?? '[]'),
      project && { slug: project.slug, criteria: JSON.parse(project.review_criteria) },
      role && { slug: role.slug, criteria: JSON.parse(role.review_criteria) });
  }

  setStartupGuidance(by: number, settings: {
    company?: { name: string; text: string };
    projects?: { slug: string; text: string }[];
    roles?: { slug: string; text: string }[];
    review_criteria?: {
      company?: ReviewCriterion[];
      projects?: { slug: string; criteria: ReviewCriterion[] }[];
      roles?: { slug: string; criteria: ReviewCriterion[] }[];
    };
  }) {
    if (!this.canManage(this.staff(by))) fail('Only a manager can configure startup guidance');
    this.db.tx(() => {
      for (const { slug, text } of settings.projects ?? []) {
        this.db.run('UPDATE projects SET startup_guidance=?,updated_at=? WHERE id=?', text, now(), this.project(slug).id);
      }
      for (const { slug, text } of settings.roles ?? []) {
        this.db.run('UPDATE positions SET role_prompt=? WHERE id=?', text, this.position(slug).id);
      }
      if (settings.company) this.db.run(`INSERT INTO startup_guidance (singleton,company_name,company_text) VALUES (1,?,?)
        ON CONFLICT (singleton) DO UPDATE SET company_name=excluded.company_name, company_text=excluded.company_text`,
        settings.company.name, settings.company.text);
      const criteria = settings.review_criteria;
      for (const { slug, criteria: list } of criteria?.projects ?? [])
        this.db.run('UPDATE projects SET review_criteria=?,updated_at=? WHERE id=?', JSON.stringify(reviewCriteriaSchema.parse(list)), now(), this.project(slug).id);
      for (const { slug, criteria: list } of criteria?.roles ?? [])
        this.db.run('UPDATE positions SET review_criteria=? WHERE id=?', JSON.stringify(reviewCriteriaSchema.parse(list)), this.position(slug).id);
      if (criteria?.company) {
        if (!this.startupGuidance()) fail('Save the company startup guidance record (company name) before its review criteria.');
        this.db.run('UPDATE startup_guidance SET review_criteria=? WHERE singleton=1', JSON.stringify(reviewCriteriaSchema.parse(criteria.company)));
      }
      this.emit({ type: 'startup.guidance_updated', entity: ['staff', by], actor: by,
        summary: `@${this.staff(by).handle} updated startup guidance.`, explicitOnly: true });
    });
  }

  kbHistory(slug: string) {
    return this.db.all(`SELECT r.version, '@'||s.handle AS author, r.note, r.created_at FROM kb_revisions r JOIN staff s ON s.id=r.author_id WHERE article_id=? ORDER BY version DESC`, this.kbArticle(slug).id);
  }

  kbArchive(slug: string, by: number) {
    const a = this.kbArticle(slug);
    this.db.run('UPDATE kb_articles SET archived=1, updated_at=? WHERE id=?', now(), a.id);
    this.emit({ type: 'kb.archived', entity: ['kb_article', a.id], actor: by, tags: this.tagsOf('kb_article', a.id), summary: `KB kb:${a.slug} archived by @${this.staff(by).handle}` });
  }

  /** One search over the knowledge base and conversation history, by text and/or shared tags. */
  search(opts: { reader?: number; query?: string; tags?: string[]; in?: ('kb' | 'conversations')[]; limit?: number }) {
    const limit = opts.limit ?? 8, q = opts.query ? ftsQuery(opts.query) : '', tags = opts.tags?.length ? opts.tags : undefined;
    const scope = opts.in?.length ? opts.in : ['kb', 'conversations'];
    const out: { articles?: unknown[]; conversations?: unknown[]; messages?: unknown[] } = {};
    if (scope.includes('kb')) {
      const tagFilter = tags ? `AND a.id IN ${this.taggedIds('kb_article', tags)}` : '';
      const rows = q
        ? this.db.all<any>(`SELECT a.id, a.slug, a.title, a.updated_at, snippet(kb_fts, 1, '«', '»', '…', 30) AS snippet FROM kb_fts JOIN kb_articles a ON a.id=kb_fts.rowid
             WHERE kb_fts MATCH ? AND a.archived=0 ${tagFilter} ORDER BY bm25(kb_fts, 8.0, 1.0, 4.0) LIMIT ?`, q, limit)
        : this.db.all<any>(`SELECT a.id, a.slug, a.title, a.updated_at, substr(a.body,1,160) AS snippet FROM kb_articles a WHERE a.archived=0 ${tagFilter} ORDER BY a.updated_at DESC LIMIT ?`, limit);
      out.articles = rows.map(r => ({ ref: `kb:${r.slug}`, title: r.title, tags: this.tagsOf('kb_article', r.id), updated_at: day(r.updated_at), snippet: r.snippet }));
    }
    if (scope.includes('conversations')) {
      const tagFilter = tags ? `AND c.id IN ${this.taggedIds('conversation', tags)}` : '';
      const convs = q
        ? this.db.all<any>(`SELECT c.* FROM conv_fts JOIN conversations c ON c.id=conv_fts.rowid WHERE conv_fts MATCH ? AND ${visibleConversation} ${tagFilter} ORDER BY rank LIMIT ?`, q, opts.reader ?? null, limit)
        : this.db.all<any>(`SELECT c.* FROM conversations c WHERE ${visibleConversation} ${tagFilter} ORDER BY c.updated_at DESC LIMIT ?`, opts.reader ?? null, limit);
      out.conversations = convs.map(c => ({ ref: `C-${c.id}`, title: c.title, kind: c.kind, status: c.status, tags: this.tagsOf('conversation', c.id),
        ...this.peerChats.metadata(c.id), updated_at: day(c.updated_at), agenda: c.agenda || undefined, summary: c.summary ?? undefined }));
      if (q) out.messages = this.db.all(
        `SELECT 'C-'||c.id AS ref, c.title, m.id AS message_id, COALESCE(m.remote_author,'@'||s.handle) AS author, substr(m.created_at,1,10) AS at, snippet(messages_fts, 0, '«', '»', '…', 24) AS snippet
         FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid JOIN conversations c ON c.id=m.conversation_id LEFT JOIN staff s ON s.id=m.author_id
         WHERE messages_fts MATCH ? AND ${visibleConversation} ${tagFilter} ORDER BY rank LIMIT ?`, q, opts.reader ?? null, limit);
    }
    return out;
  }

  // ───────────────────────────── who knows what ─────────────────────────────

  /**
   * Who already holds context on a topic, and what is already written down about it. Evidence, strongest first:
   * declared expertise (on the person or their position), KB authorship, project leadership, tickets worked, discussions joined.
   */
  whoKnows(topic: string, askerId?: number, limit = 5) {
    const q = ftsQuery(topic), words = [...new Set((topic.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []))];
    const score = new Map<number, { n: number; why: string[] }>();
    const add = (id: number | null | undefined, weight: number, why: string) => {
      if (!id || id === askerId) return;
      const e = score.get(id) ?? { n: 0, why: [] };
      e.n += weight; if (!e.why.includes(why)) e.why.push(why);
      score.set(id, e);
    };
    for (const w of words) {
      for (const r of this.db.all<{ entity_type: string; entity_id: number }>(
        `SELECT entity_type, entity_id FROM taggings JOIN tags ON tag_id=tags.id WHERE name=? AND entity_type IN ('staff','position')`, normTag(w))) {
        if (r.entity_type === 'staff') add(r.entity_id, 6, `lists "${w}" as expertise`);
        else for (const o of this.occupants(r.entity_id)) add(o.id, 5, `${this.position(r.entity_id).title} covers "${w}"`);
      }
      for (const p of this.db.all<Project>(`SELECT * FROM projects WHERE slug LIKE ? OR name LIKE ?`, `%${w}%`, `%${w}%`)) add(p.lead_id, 4, `leads P:${p.slug}`);
    }
    const articles = q ? this.db.all<{ id: number; slug: string; title: string }>(
      `SELECT a.id, a.slug, a.title FROM kb_fts JOIN kb_articles a ON a.id=kb_fts.rowid WHERE kb_fts MATCH ? AND a.archived=0 ORDER BY bm25(kb_fts, 8.0, 1.0, 4.0) LIMIT 6`, q) : [];
    for (const a of articles)
      for (const r of this.db.all<{ author_id: number }>('SELECT DISTINCT author_id FROM kb_revisions WHERE article_id=?', a.id)) add(r.author_id, 3, `wrote kb:${a.slug}`);
    const like = words.filter(w => w.length >= 4);
    const tickets = like.length ? this.db.all<Ticket>(
      `SELECT * FROM tickets WHERE ${like.map(() => '(title LIKE ? OR brief LIKE ?)').join(' OR ')} ORDER BY updated_at DESC LIMIT 12`, ...like.flatMap(w => [`%${w}%`, `%${w}%`])) : [];
    for (const t of tickets) { add(t.assignee_id, 2, `worked T-${t.id} "${excerpt(t.title, 50)}"`); add(t.owner_id, 1, `owns T-${t.id}`); }
    if (q) for (const c of this.db.all<{ id: number }>(`SELECT rowid AS id FROM conv_fts WHERE conv_fts MATCH ? AND rowid NOT IN (SELECT conversation_id FROM peer_chats) ORDER BY rank LIMIT 6`, q))
      for (const m of this.members(c.id)) add(m.id, 1, `took part in C-${c.id}`);
    const people = [...score.entries()].map(([id, e]) => ({ s: this.staff(id), ...e })).filter(x => x.s.status !== 'retired')
      .sort((a, b) => b.n - a.n).slice(0, limit)
      .map(x => ({ who: '@' + x.s.handle, kind: x.s.kind, positions: this.seatsOf(x.s.id).map(p => p.title), because: x.why.slice(0, 4), ...(x.s.status === 'paused' ? { paused: true } : {}) }));
    return {
      already_written: articles.slice(0, 4).map(a => `kb:${a.slug} "${a.title}"`),
      past_work: tickets.filter(t => closed(t.status)).slice(0, 4).map(t => `T-${t.id} "${excerpt(t.title, 60)}" (${t.status})`),
      people,
    };
  }

  expertiseOf(type: 'staff' | 'position', id: number) { return this.tagsOf(type, id); }

  // ───────────────────────────── projects ─────────────────────────────

  project(ref: string | number): Project {
    const p = typeof ref === 'number' ? this.db.get<Project>('SELECT * FROM projects WHERE id=?', ref)
      : this.db.get<Project>('SELECT * FROM projects WHERE slug=?', ref.replace(/^(p|project):/i, ''));
    return p ?? fail(`No such project: ${ref}`);
  }

  /** Create or update a project. `now` and `health` are the at-a-glance status a project manager maintains. */
  defineProject(p: { by: number; slug: string; name?: string; description?: string; lead?: string; now?: string; health?: string; status?: string }): Project {
    const slug = slugify(p.slug.replace(/^(p|project):/i, ''));
    const existing = this.db.get<Project>('SELECT * FROM projects WHERE slug=?', slug);
    if (!existing) {
      if (!p.name) fail('A new project needs a name');
      this.db.run('INSERT INTO projects (slug,name,description,lead_id,now,health,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        slug, p.name!, p.description ?? '', p.lead ? this.staff(p.lead).id : p.by, p.now ? terse(p.now, LINE, 'now') : '', p.health ?? 'green', now(), now());
      return this.project(slug);
    }
    this.db.run('UPDATE projects SET name=?, description=?, lead_id=?, now=?, health=?, status=?, updated_at=? WHERE id=?',
      p.name ?? existing.name, p.description ?? existing.description, p.lead ? this.staff(p.lead).id : existing.lead_id,
      p.now !== undefined ? terse(p.now, LINE, 'now') : existing.now, p.health ?? existing.health, p.status ?? existing.status, now(), existing.id);
    if ((p.health && p.health !== existing.health) || (p.now !== undefined && p.now !== existing.now))
      this.emit({ type: 'project.status', entity: ['project', existing.id], actor: p.by, project_id: existing.id, notify: [existing.lead_id], urgent: p.health === 'red',
        summary: `P:${slug} is ${p.health ?? existing.health}: ${p.now ?? existing.now}` });
    return this.project(slug);
  }

  setMilestone(p: { by: number; project: string; id?: number; title?: string; due_at?: string; status?: string }) {
    const proj = this.project(p.project);
    if (!p.id) {
      const id = this.db.insert('INSERT INTO milestones (project_id,title,due_at,created_at) VALUES (?,?,?,?)', proj.id, terse(p.title ?? '', LINE, 'Milestone title'), p.due_at ?? null, now());
      return `M-${id} added to P:${proj.slug}`;
    }
    const m = this.db.get<any>('SELECT * FROM milestones WHERE id=? AND project_id=?', p.id, proj.id) ?? fail(`P:${proj.slug} has no milestone M-${p.id}`);
    this.db.run('UPDATE milestones SET title=?, due_at=?, status=? WHERE id=?', p.title ?? m.title, p.due_at === undefined ? m.due_at : p.due_at || null, p.status ?? m.status, p.id);
    this.emit({ type: 'project.milestone', entity: ['project', proj.id], actor: p.by, project_id: proj.id, notify: [proj.lead_id],
      summary: `P:${proj.slug} milestone M-${p.id} "${p.title ?? m.title}": ${p.status ?? m.status}${p.due_at ? `, due ${p.due_at}` : ''}` });
    return `M-${p.id} updated`;
  }

  /** At-a-glance project view: status line, milestones with progress, scope/risk items, open tickets by due date. */
  renderProject(ref: string): string {
    const p = this.project(ref), out: string[] = [];
    out.push(`P:${p.slug} ${p.name} — ${p.health}${p.status !== 'active' ? ` · ${p.status}` : ''} · lead ${this.handleOf(p.lead_id) ?? 'none'}`);
    if (p.now) out.push(`Now: ${p.now}`);
    if (p.description) out.push(excerpt(p.description, 400));
    const milestones = this.db.all<any>('SELECT * FROM milestones WHERE project_id=? ORDER BY due_at IS NULL, due_at, id', p.id);
    if (milestones.length) out.push('Milestones');
    for (const m of milestones) {
      const c = this.db.get<{ total: number; done: number }>(`SELECT COUNT(*) total, COALESCE(SUM(status='done'),0) done FROM tickets WHERE milestone_id=? AND status<>'cancelled'`, m.id)!;
      out.push(`  ${m.status === 'done' ? '[x]' : m.status === 'dropped' ? '[~]' : '[ ]'} M-${m.id} ${m.title}${m.due_at ? ` · due ${day(m.due_at)}` : ''} · ${c.done}/${c.total} tickets done`);
    }
    out.push(...this.renderItems('project', p.id));
    const counts = this.db.all<{ status: string; n: number }>('SELECT status, COUNT(*) n FROM tickets WHERE project_id=? GROUP BY status', p.id);
    out.push(`Tickets: ${counts.map(c => `${c.n} ${c.status}`).join(', ') || 'none'}`);
    for (const t of this.listTickets({ project: p.slug, open_only: true, limit: 60 })) out.push('  ' + t);
    const links = this.linksOf('project', p.id);
    if (links.length) out.push('Linked: ' + links.join('; '));
    return out.join('\n');
  }

  listProjects() {
    return this.db.all<Project>(`SELECT * FROM projects ORDER BY status<>'active', id`).map(p => `P:${p.slug} ${p.name} — ${p.health} · ${p.status} · lead ${this.handleOf(p.lead_id) ?? 'none'}${p.now ? ` · ${p.now}` : ''}`);
  }

  // ───────────────────────────── ticket templates ─────────────────────────────

  defineTemplate(p: { slug: string; name?: string; kind?: string; brief?: string; tags?: string[]; items?: { kind: string; text: string }[] }) {
    const slug = slugify(p.slug), existing = this.db.get<any>('SELECT * FROM ticket_templates WHERE slug=?', slug);
    const items = p.items?.map(i => ({ kind: i.kind, text: terse(i.text, LINE, 'Template item') }));
    if (!existing) this.db.run('INSERT INTO ticket_templates (slug,name,kind,brief,tags,items,created_at) VALUES (?,?,?,?,?,?,?)',
      slug, p.name ?? slug, p.kind ?? 'task', p.brief ?? '', JSON.stringify(p.tags ?? []), JSON.stringify(items ?? []), now());
    else this.db.run('UPDATE ticket_templates SET name=?, kind=?, brief=?, tags=?, items=? WHERE id=?', p.name ?? existing.name, p.kind ?? existing.kind,
      p.brief ?? existing.brief, p.tags ? JSON.stringify(p.tags) : existing.tags, items ? JSON.stringify(items) : existing.items, existing.id);
    return slug;
  }

  templates() {
    return this.db.all<any>('SELECT * FROM ticket_templates ORDER BY slug').map(t => ({ slug: t.slug, name: t.name, kind: t.kind, brief: t.brief, tags: JSON.parse(t.tags), items: JSON.parse(t.items) }));
  }

  // ───────────────────────────── tickets ─────────────────────────────

  ticket(id: number): Ticket { return this.db.get<Ticket>('SELECT * FROM tickets WHERE id=?', id) ?? fail(`No such ticket: T-${id}`); }

  /** Who hears a ticket's loud changes: owner, assignee, creator, and its reviewers (T-36 #147: so a reviewer learns of rework and of close). */
  private watchers(t: Ticket) { return [t.owner_id, t.assignee_id, t.created_by, ...this.reviewersOf(t.id)]; }
  /** The reviewers on a ticket's review checks (items with reviewer_id, not struck). */
  reviewersOf(ticketId: number): number[] {
    return this.db.all<{ r: number }>(`SELECT DISTINCT reviewer_id r FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id IS NOT NULL AND state<>'struck'`, ticketId).map(x => x.r);
  }
  private handleOf(id: number | null) { return id ? '@' + this.staff(id).handle : null; }

  private checkTicketRecipient(staff: Staff, field: 'owner' | 'assignee') {
    if (staff.admin_retired_at || (staff.status === 'retired' && this.lastWorkerPosition(staff.id)?.deleted_at))
      fail(`@${staff.handle} cannot take new work after retirement. Choose another ticket ${field}.`);
  }

  logTicket(id: number, by: number, kind: 'note' | 'change', body: string) {
    this.db.run('INSERT INTO ticket_log (ticket_id,author_id,kind,body,created_at) VALUES (?,?,?,?,?)', id, by, kind, excerpt(body, LOG_LINE), now());
    this.db.run('UPDATE tickets SET updated_at=? WHERE id=?', now(), id);
  }

  createTicket(p: {
    by: number; title: string; label?: string; kind?: string; brief?: string; template?: string; owner?: string; assignee?: string; project?: string;
    milestone?: number; parent?: number; priority?: string; due_at?: string; tags?: string[]; workdirs?: string[]; depends_on?: number[];
    items?: { kind: string; text: string }[]; origin_ticket?: number; origin_session?: number; session?: number; issue_url?: string;
  }): number {
    return this.db.tx(() => {
      const tpl = p.template ? this.db.get<any>('SELECT * FROM ticket_templates WHERE slug=?', p.template) ?? fail(`No such ticket template: ${p.template}. See template_list.`) : undefined;
      const kind = p.kind ?? tpl?.kind ?? 'task';
      const parent = p.parent ? this.ticket(p.parent) : undefined;
      // T-2: with no project named or inherited, a ticket lands in its filer's role project
      const projectId = p.project ? this.project(p.project).id : parent?.project_id ?? (p.origin_ticket ? this.ticket(p.origin_ticket).project_id : null)
        ?? this.roleProjectOf(p.by, p.session ?? p.origin_session);
      // issues land in the backlog unowned, waiting for triage; everything else is owned by its creator unless told otherwise
      const owner = p.owner ? this.staff(p.owner) : kind === 'issue' ? null : this.staff(p.by);
      const assignee = p.assignee ? this.staff(p.assignee) : null;
      if (owner) this.checkTicketRecipient(owner, 'owner');
      if (assignee) this.checkTicketRecipient(assignee, 'assignee');
      const id = this.db.insert(
        `INSERT INTO tickets (kind,project_id,milestone_id,parent_id,template_id,title,label,brief,status,priority,created_by,owner_id,assignee_id,
                              origin_ticket_id,origin_session_id,due_at,workdirs,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        kind, projectId, p.milestone ?? parent?.milestone_id ?? null, p.parent ?? null, tpl?.id ?? null, terse(p.title, LINE, 'Ticket title'), ticketLabel(p.label ?? ''), p.brief ?? tpl?.brief ?? '',
        kind === 'issue' && !assignee ? 'backlog' : 'open', p.priority ?? 'normal', p.by, owner?.id ?? null, assignee?.id ?? null,
        p.origin_ticket ?? null, p.origin_session ?? null, p.due_at ?? null, JSON.stringify(p.workdirs ?? (parent ? JSON.parse(parent.workdirs) : [])), now(), now());
      if (p.issue_url) setTicketIssue(this, id, p.by, p.session ?? p.origin_session, p.issue_url);
      for (const d of p.depends_on ?? []) this.db.run('INSERT OR IGNORE INTO ticket_deps VALUES (?,?)', id, this.ticket(d).id);
      const tags = [...(tpl ? JSON.parse(tpl.tags) as string[] : []), ...(p.tags ?? [])];
      if (tags.length) this.setTags('ticket', id, tags);
      for (const it of [...(tpl ? JSON.parse(tpl.items) as { kind: string; text: string }[] : []), ...(p.items ?? [])])
        this.db.run('INSERT INTO items (owner_type,owner_id,kind,text,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', 'ticket', id, it.kind, terse(it.text, LINE, 'Item'), p.by, now(), now());
      const t = this.ticket(id);
      if (assignee) this.reviveWorker(assignee, `assignment to T-${id}`, id);
      // a sub-ticket shows up on its parent as a scope item whose state follows it
      if (parent && !this.db.get(`SELECT 1 FROM items WHERE owner_type='ticket' AND owner_id=? AND sub_ticket_id=?`, parent.id, id))
        this.db.run(`INSERT INTO items (owner_type,owner_id,kind,text,sub_ticket_id,created_by,created_at,updated_at) VALUES ('ticket',?,?,?,?,?,?,?)`, parent.id, 'scope', t.title, id, p.by, now(), now());
      const origin = p.origin_ticket ? this.ticket(p.origin_ticket) : undefined;
      const lead = projectId ? this.project(projectId).lead_id : null;
      const summary = `${kind === 'issue' ? 'Issue' : kind === 'epic' ? 'Epic' : 'Ticket'} T-${id} "${t.title}" filed by @${this.staff(p.by).handle}`
        + (t.assignee_id ? `, assigned to ${this.handleOf(t.assignee_id)}` : '') + (origin ? ` (found while working T-${origin.id})` : '') + (parent ? ` (under T-${parent.id})` : '');
      this.emit({ type: 'ticket.created', entity: ['ticket', id], actor: p.by, tags, project_id: projectId,
        payload: { assignee_id: t.assignee_id },
        lazyForManagers: kind === 'issue' && !t.assignee_id && !t.owner_id && this.staff(p.by).kind === 'agent', urgent: kind === 'issue' && p.priority === 'urgent',
        delivery: 'batched', notify: [t.assignee_id, ...(kind === 'issue' ? [origin?.owner_id, lead] : [])],
        noticeBodyFor: this.assignmentCriteriaNotice(null, t, summary), summary });
      return id;
    });
  }

  canEditCodeRefs(ticketId: number, by: number): boolean {
    const t = this.ticket(ticketId), actor = this.staff(by);
    return by === t.assignee_id || by === t.owner_id || this.canManage(actor);
  }

  codeRefs(ticketId: number): CodeRef[] {
    this.ticket(ticketId);
    return this.db.all<CodeRef>('SELECT * FROM ticket_code_refs WHERE ticket_id=? ORDER BY id', ticketId);
  }

  /** Identity comes from the bound caller; version checks protect stale editors. */
  saveCodeRef(ticketId: number, by: number, fields: Partial<CodeRefFields>, refId?: number, version?: number): CodeRef {
    return this.db.tx(() => {
      if (!this.canEditCodeRefs(ticketId, by)) fail('Only the ticket assignee, owner or a manager may edit code references.');
      const previous = refId === undefined ? undefined : this.codeRefs(ticketId).find(r => r.id === refId) ?? fail('No such code reference on this ticket.');
      if (previous && previous.version !== version) fail('Code reference changed; reopen the editor before saving.');
      let values: CodeRefFields;
      try { values = normalizeCodeRef({ ...previous, ...fields }); } catch (e) { fail((e as Error).message); }
      const at = now();
      const id = previous ? previous.id : this.db.insert(`INSERT INTO ticket_code_refs
        (ticket_id,repo_url,local_path,branch,base_ref,pr_url,title,added_by,added_at,updated_by,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        ticketId, ...CODE_REF_FIELDS.map(k => values[k]), by, at, by, at);
      if (previous) this.db.run(`UPDATE ticket_code_refs SET repo_url=?,local_path=?,branch=?,base_ref=?,pr_url=?,title=?,version=version+1,updated_by=?,updated_at=? WHERE id=?`,
        ...CODE_REF_FIELDS.map(k => values[k]), by, at, id);
      const row = this.codeRefs(ticketId).find(r => r.id === id)!;
      this.codeRefChanged(ticketId, by, previous ? 'updated' : 'added', row);
      return row;
    });
  }

  removeCodeRef(ticketId: number, by: number, refId: number, version: number): string {
    return this.db.tx(() => {
      if (!this.canEditCodeRefs(ticketId, by)) fail('Only the ticket assignee, owner or a manager may edit code references.');
      const row = this.codeRefs(ticketId).find(r => r.id === refId) ?? fail('No such code reference on this ticket.');
      if (row.version !== version) fail('Code reference changed; reopen the editor before removing.');
      this.db.run('DELETE FROM ticket_code_refs WHERE id=? AND ticket_id=?', refId, ticketId);
      this.codeRefChanged(ticketId, by, 'removed', row);
      return 'Code reference removed';
    });
  }

  private codeRefChanged(ticketId: number, by: number, action: string, row: CodeRef) {
    const t = this.ticket(ticketId);
    this.db.run('UPDATE tickets SET updated_at=? WHERE id=?', now(), ticketId);
    this.logTicket(ticketId, by, 'change', `Code reference ${row.id} v${row.version} ${action}`);
    this.emit({ type: 'ticket.code_ref', entity: ['ticket', ticketId], actor: by, notify: [this.ticket(ticketId).assignee_id],
      project_id: t.project_id, tags: this.tagsOf('ticket', ticketId), payload: { action, reference: row },
      summary: `T-${ticketId} — @${this.staff(by).handle} ${action} code reference ${row.id} (declared pointer)` });
  }

  renderCodeRefs(ticketId: number): string {
    const rows = this.codeRefs(ticketId);
    return rows.length ? 'Code references (declared pointers; not merge evidence):\n' + rows.map(r => '  ' + codeRefText(r)).join('\n') : '';
  }

  updateTicket(id: number, by: number, patch: TicketPatch, signoff?: TicketSignoff, session?: number): string {
    return this.applyTicketUpdate(id, by, patch, signoff, undefined, undefined, session);
  }

  private applyTicketUpdate(id: number, by: number | null, patch: TicketPatch, signoff?: TicketSignoff,
    forge?: { signoffEventId: number; merges: VerifiedMerge[] }, ci?: CiTransition, session?: number): string {
    return this.db.tx(() => {
      const before = this.ticket(id), changes: string[] = [];
      // Who leads an epic carries the right to spawn workers for its sub-tickets (T-47), so only a manager may change it.
      const leadChange = (patch.kind !== undefined && patch.kind !== before.kind && (patch.kind === 'epic' || before.kind === 'epic'))
        || (before.kind === 'epic' && ((patch.owner && this.staff(patch.owner).id !== before.owner_id)
          || (patch.assignee !== undefined && ((patch.assignee ? this.staff(patch.assignee).id : null) !== before.assignee_id))));
      if (leadChange && (by === null || !this.canManage(this.staff(by)))) fail(`Only a manager can change an epic's owner, assignee or kind: its lead may spawn workers for its sub-tickets. Ask ${this.handleOf(before.owner_id) ?? 'your manager'}.`);
      const set = (col: string, v: string | number | null) => this.db.run(`UPDATE tickets SET ${col}=?, updated_at=? WHERE id=?`, v, now(), id);
      let type = 'ticket.progress', loud = false, urgent = false;   // quiet progress reaches explicit subscribers only; loud changes also notify owner/assignee/creator
      if (patch.now !== undefined && patch.now !== before.now) { set('now', patch.now ? terse(patch.now, LINE, 'now') : ''); changes.push(`now: ${patch.now}`); }
      if (patch.title && patch.title !== before.title) { set('title', terse(patch.title, LINE, 'Ticket title')); changes.push('retitled'); }
      if (patch.label !== undefined) { const l = ticketLabel(patch.label); if (l !== before.label) { set('label', l); changes.push(l ? `label: ${l}` : 'label cleared'); } }
      if (patch.brief !== undefined && patch.brief !== before.brief) { set('brief', patch.brief); changes.push('brief revised'); loud = true; type = 'ticket.updated'; }
      if (patch.kind && patch.kind !== before.kind) { set('kind', patch.kind); changes.push(`${before.kind} → ${patch.kind}`); loud = true; type = 'ticket.updated'; }
      if (patch.priority && patch.priority !== before.priority) { set('priority', patch.priority); changes.push(`priority → ${patch.priority}`); loud = true; type = 'ticket.updated'; }
      if (patch.due_at !== undefined && patch.due_at !== before.due_at) { set('due_at', patch.due_at || null); changes.push(`due ${patch.due_at || 'cleared'}`); loud = true; type = 'ticket.updated'; }
      if (patch.project) {
        const pr = this.project(patch.project);
        if (pr.id !== before.project_id) {
          if (patch.issue_url === undefined) checkTicketIssueProject(this, id, pr.id);
          set('project_id', pr.id);
          changes.push(`project → P:${pr.slug}`);
        }
      }
      if (patch.issue_url !== undefined) {
        if (by === null || !this.canEditCodeRefs(id, by)) return fail('Only the ticket assignee, owner or a manager may edit its GitHub issue link.');
        const linkChange = setTicketIssue(this, id, by, session, patch.issue_url);
        if (linkChange) { changes.push(linkChange); loud = true; type = 'ticket.updated'; }
      }
      if (patch.milestone !== undefined) { set('milestone_id', patch.milestone || null); changes.push(patch.milestone ? `milestone → M-${patch.milestone}` : 'milestone cleared'); }
      if (patch.workdirs) { set('workdirs', JSON.stringify(patch.workdirs)); changes.push('workdirs updated'); }
      if (patch.tags) { this.setTags('ticket', id, patch.tags); changes.push(`tags: ${patch.tags.join(', ')}`); }
      for (const d of patch.add_depends_on ?? []) { this.db.run('INSERT OR IGNORE INTO ticket_deps VALUES (?,?)', id, this.ticket(d).id); changes.push(`depends on T-${d}`); }
      if (patch.result !== undefined && patch.result !== before.result) {
        set('result', patch.result); changes.push(`result: ${excerpt(patch.result, 200)}`); loud = true; type = 'ticket.updated';
        // When each PR URL entered the result, so a later merge of it is told apart from one that preceded the link.
        const urls = [...new Set((patch.result.match(/https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\/pull\/[1-9]\d*/g) ?? []).map(url => url.toLowerCase()))];
        this.db.run(`DELETE FROM ticket_result_prs WHERE ticket_id=? AND pr_url NOT IN (${urls.map(() => '?').join(',')})`, id, ...urls);
        for (const url of urls) this.db.run('INSERT OR IGNORE INTO ticket_result_prs (ticket_id,pr_url,linked_at) VALUES (?,?,?)', id, url, now());
      }
      if (patch.owner) {
        const owner = this.staff(patch.owner);
        if (owner.id !== before.owner_id) {
          this.checkTicketRecipient(owner, 'owner');
          set('owner_id', owner.id);
          changes.push(`owner → @${owner.handle}`);
          loud = true;
          type = 'ticket.assigned';
        }
      }
      if (patch.assignee !== undefined) {
        const assignee = patch.assignee ? this.staff(patch.assignee) : null;
        if ((assignee?.id ?? null) !== before.assignee_id) {
          if (assignee) {
            this.checkTicketRecipient(assignee, 'assignee');
            this.reviveWorker(assignee, `assignment to T-${id}`, id);
          }
          set('assignee_id', assignee?.id ?? null);
          changes.push(assignee ? `assigned to @${assignee.handle}` : 'unassigned');
          loud = true;
          type = 'ticket.assigned';
        }
      }
      // A signed-off ticket stays signed off: a late status from the assignee (who cannot know it was closed) is dropped, the rest of the update applies.
      let dropped = '';
      if (patch.status && patch.status !== before.status && closed(before.status) && by !== before.owner_id && (by === null || !this.canManage(this.staff(by)))) {
        dropped = `status unchanged: T-${id} is already signed off; ask the owner to reopen it`;
        patch = { ...patch, status: undefined };
      }
      if (patch.status && patch.status !== before.status) {
        if (patch.status === 'signed_off' && !signoff) fail('Use ticket_sign_off or submit an approving review.');
        if (patch.status === 'review' || patch.status === 'signed_off' || patch.status === 'done') {
          // completion is proven against the checklist: nothing may still be open. A review check (reviewer_id set, T-36) is the one
          // item a ticket may carry into "review", since the reviewer ticks it there; it still blocks "done".
          const open = this.itemsOf('ticket', id).filter(i => i.state === 'open' && !(patch.status === 'review' && i.reviewer_id));
          if (open.length) fail(`T-${id} cannot move to ${patch.status} with open items: ${open.map(i => `#${i.id} ${i.text}`).join('; ')}. Mark each done (with its outcome) or strike it (with the reason).`);
        }
        if (patch.status === 'done' && !forge) {
          if (by === null || (by !== before.owner_id && !this.canManage(this.staff(by))))
            fail('Only the owner or a manager records completion. Use review_request or ticket_sign_off to hand off your work.');
        }
        set('status', patch.status);
        this.db.run('UPDATE ticket_forge_issues SET synced_status=NULL, due_at=0 WHERE ticket_id=?', id);
        if (patch.status !== 'review' && patch.status !== 'signed_off' && !closed(patch.status) && ci?.state !== 'fail') {
          this.db.run('UPDATE review_rounds SET superseded_at=? WHERE ticket_id=? AND superseded_at IS NULL', now(), id);
          for (const r of this.db.all<{ item_id: number }>('SELECT DISTINCT item_id FROM review_rounds WHERE ticket_id=?', id)) {
            this.db.run(`UPDATE items SET state='open', outcome=NULL, updated_by=?, updated_at=? WHERE id=? AND state<>'struck'`, by, now(), r.item_id);
            this.clearReviewApproval(r.item_id);
          }
        }
        this.db.run('UPDATE tickets SET closed_at=? WHERE id=?', closed(patch.status) ? now() : null, id);
        // the assignee starting work needs no action from anyone: quiet (subscribers only)
        const quietStart = patch.status === 'in_progress' && (before.status === 'open' || before.status === 'backlog') && by === before.assignee_id;
        changes.push(`${before.status} → ${patch.status}`);
        if (!quietStart) loud = true;
        type = patch.status === 'signed_off' ? 'ticket.signed_off' : patch.status === 'done' ? 'ticket.landed' : 'ticket.status';
        urgent = patch.status === 'blocked' && this.ticket(id).priority === 'urgent';
        // items elsewhere that were farmed out to this ticket follow its state
        const outcome = this.ticket(id).result;
        if (patch.status === 'done') this.db.run(`UPDATE items SET state='done', outcome=COALESCE(?,outcome), updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state='open'`, outcome ? excerpt(outcome, LINE) : null, by, now(), id);
        else if (patch.status === 'cancelled') this.db.run(`UPDATE items SET state='struck', outcome=COALESCE(?, 'sub-ticket cancelled'), updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state='open'`, outcome ? excerpt(outcome, LINE) : null, by, now(), id);
        else this.db.run(`UPDATE items SET state='open', updated_by=?, updated_at=? WHERE sub_ticket_id=? AND state<>'open'`, by, now(), id);
      }
      if (!changes.length) return dropped || 'No changes';
      const body = changes.join('; ');
      if (by !== null && changes.some(c => !c.startsWith('now:'))) this.logTicket(id, by, 'change', changes.filter(c => !c.startsWith('now:')).join('; '));
      const after = this.ticket(id), parent = after.parent_id ? this.ticket(after.parent_id) : undefined;
      const transitioned = before.status !== after.status;
      const landed = type === 'ticket.landed', signedOff = type === 'ticket.signed_off';
      const changedAssignment = before.assignee_id !== after.assignee_id;
      const exception = transitioned && ['blocked', 'cancelled'].includes(after.status);
      const ownRoutine = by === before.assignee_id && Object.entries(patch).every(([key, value]) => value === undefined || ['status', 'now', 'result'].includes(key))
        && (!transitioned || after.status === 'in_progress');
      const substantive = !ownRoutine && (loud || changes.some(change => !change.startsWith('now:')));
      const summary = landed
        ? `Landed: T-${id} "${after.title}" — ${excerpt(after.result ?? '(no result recorded)', 240)}`
        : signedOff
          ? `Signed off: T-${id} "${after.title}"${signoff?.reason ? ' — ' + signoff.reason : ''}`
          : ci?.state === 'fail'
            ? `CI failed for T-${id} "${after.title}". Address the failing checks and resubmit: ${ci.checks.filter(check => check.state === 'failure').map(check => check.url).join(', ')}`
            : `T-${id} "${after.title}" — ${this.handleOf(by)}: ${body}`;
      const assigneeBody = transitioned && after.status === 'cancelled'
        ? Object.fromEntries([before.assignee_id, after.assignee_id].filter(id => id !== null).map(id => [id,
          `${summary}. Stop work on this ticket. Record what you completed and retain anything others may need. Clean up your ticket workspace safely, then move to other assigned work or call session_end if nothing remains.`]))
        : this.assignmentCriteriaNotice(before.assignee_id, after, summary);
      this.emit({ type, entity: ['ticket', id], actor: by ?? undefined, urgent, tags: this.tagsOf('ticket', id), project_id: after.project_id,
        statusTransition: transitioned, delivery: substantive ? 'batched' : 'fyi',
        payload: transitioned ? { from: before.status, to: after.status, ...(signedOff ? { signoff } : {}), ...(forge ? { forge } : {}), ...(ci ? { ci } : {}) } : undefined,
        noticeBodyFor: assigneeBody,
        notify: [
          substantive ? after.assignee_id : null, changedAssignment ? before.assignee_id : null,
          exception || signedOff || landed ? after.owner_id : null,
          transitioned ? parent?.assignee_id : null, exception ? parent?.owner_id : null,
        ],
        fyiNotify: landed ? [...this.landingExperts(after, by), ...this.reviewersOf(id)] : undefined, summary });
      if (!closed(before.status) && closed(after.status)) {
        const dependents = this.db.all<Ticket>(`SELECT t.* FROM ticket_deps d JOIN tickets t ON t.id=d.ticket_id
          WHERE d.depends_on=? AND t.status NOT IN ('done','cancelled','blocked') ORDER BY t.id`, id);
        for (const dependent of dependents) this.notifyTicketUnblocked(dependent, after);
      } else if (before.status === 'blocked' && after.status !== 'blocked') {
        this.notifyTicketUnblocked(after);
      }
      return dropped ? `${body}; ${dropped}` : body;
    });
  }

  /** Called only for the explicit blocker clearing or an open prerequisite closing, inside the status transaction. */
  private notifyTicketUnblocked(t: Ticket, prerequisite?: Ticket) {
    if (closed(t.status) || this.ticketBlocking(t).blocked) return;
    const reason = prerequisite ? `T-${prerequisite.id} ${prerequisite.status === 'done' ? 'completed' : 'was cancelled'}` : 'the explicit blocker cleared';
    this.emit({ type: 'ticket.unblocked', entity: ['ticket', t.id], notify: [t.assignee_id],
      project_id: t.project_id, tags: this.tagsOf('ticket', t.id), delivery: 'batched', urgent: t.priority === 'urgent',
      summary: `T-${t.id} "${t.title}" is unblocked because ${reason}.`,
      payload: prerequisite ? { prerequisite_id: prerequisite.id, prerequisite_status: prerequisite.status } : undefined });
  }

  /** Author sign-off is an attestation about the deliverable, never a review verdict. */
  signOffTicket(by: number, ticketId: number, reason: string, prs: string[] = [], session?: number) {
    const why = terse(reason, LINE, 'Reason independent review is unnecessary');
    const eligible = () => {
      const t = this.ticket(ticketId);
      if (t.assignee_id !== by || this.staff(by).status !== 'active') fail('Only the active assignee can sign off without independent review.');
      if (t.status !== 'in_progress') fail('Author sign-off requires an in-progress ticket. Move back to in_progress before signing off changed work.');
      const latest = this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1', ticketId);
      if (latest && (!latest.superseded_at || (latest.result_json && JSON.parse(latest.result_json).verdict === 'changes_requested')))
        fail('An active review or unresolved review findings require a review verdict.');
      // Checked before reading PR heads or recording a CI candidate: the gate never signs off a ticket with open items.
      const open = this.itemsOf('ticket', ticketId).filter(item => item.state === 'open');
      if (open.length) {
        const reviews = open.filter(item => item.reviewer_id), others = open.filter(item => !item.reviewer_id);
        fail([`Sign-off refused: T-${ticketId} has open items ${open.map(item => '#' + item.id).join(', ')}. Nothing was recorded.`,
          others.length ? `Mark ${others.map(item => '#' + item.id).join(', ')} done with its outcome, or strike it with the reason.` : '',
          reviews.length ? `${reviews.map(item => '#' + item.id).join(', ')} is a review check reopened when an earlier round was superseded. `
            + 'Call review_request for a fresh round, or, if author sign-off is explicitly approved, ask the ticket owner or a manager to strike it with a reason.' : '',
        ].filter(Boolean).join(' '));
      }
      const recorded = [...this.codeRefs(ticketId).map(r => r.pr_url).filter((url): url is string => !!url),
        ...(t.result?.match(/https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\/pull\/[1-9]\d*/g) ?? [])];
      return [...new Set([...prs, ...recorded])].sort();
    };
    const links = eligible();
    return this.withPrHeads(links, 'sign-off', by, ticketId, session, heads => {
      if (JSON.stringify(eligible()) !== JSON.stringify(links)) fail('The ticket PR links changed while being read. Retry sign-off.');
      return this.offerTicketSignoff(ticketId, by, { mode: 'author', reason: why, heads: heads.length ? heads : undefined });
    });
  }

  private ciSignoffBinding(ticket: Ticket) {
    return JSON.stringify([ticket.assignee_id, ticket.project_id, ticket.result, this.codeRefs(ticket.id).map(ref => [ref.id, ref.version])]);
  }

  private offerTicketSignoff(ticketId: number, by: number, signoff: TicketSignoff) {
    const ticket = this.ticket(ticketId);
    const hasPr = !!signoff.heads?.length || this.codeRefs(ticketId).some(ref => ref.pr_url)
      || !!ticket.result?.match(/https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\/pull\/[1-9]\d*/);
    if (!this.ticketCiEnabled(ticket) || !hasPr) return this.updateTicket(ticketId, by, { status: 'signed_off' }, signoff);
    const binding = this.ciSignoffBinding(ticket);
    const previous = this.latestForgeSignoff(ticketId);
    if (previous?.candidate.binding === binding && previous.candidate.by === by
      && JSON.stringify(previous.candidate.signoff.heads) === JSON.stringify(signoff.heads)) {
      const failed = this.recordedCiFailure(ticketId, previous.id);
      if (failed && !this.ciSignoffStatusChanged(ticketId, previous.id, true)) {
        this.recordPendingForgeSignoff(ticketId, { by, signoff, binding, retryAfter: failed });
        return 'Resubmitted. Waiting for a newer CI attempt.';
      }
      if (!this.ciSignoffStatusChanged(ticketId, previous.id)) return 'Sign-off is already waiting for required CI.';
    }
    this.recordPendingForgeSignoff(ticketId, { by, signoff, binding });
    return 'Sign-off recorded. Waiting for required CI on the exact pull request heads.';
  }

  private recordPendingForgeSignoff(ticketId: number, candidate: SignoffCandidate) {
    this.emit({ type: 'ticket.ci_pending', entity: ['ticket', ticketId], actor: candidate.by, explicitOnly: true,
      summary: 'Waiting for required CI.', payload: { candidate } });
  }

  private latestForgeSignoff(ticketId: number) {
    const row = this.db.get<{ id: number; payload: string }>(`SELECT id,payload FROM events WHERE entity_type='ticket'
      AND entity_id=? AND type='ticket.ci_pending' ORDER BY id DESC LIMIT 1`, ticketId);
    return row && { id: row.id, candidate: JSON.parse(row.payload).candidate as SignoffCandidate };
  }

  private recordedCiFailure(ticketId: number, candidateId: number) {
    const row = this.db.get<{ checks: string }>(`SELECT json_extract(payload, '$.ci.checks') checks FROM events
      WHERE entity_type='ticket' AND entity_id=? AND type='ticket.status'
      AND json_extract(payload, '$.ci.candidateId')=? AND json_extract(payload, '$.ci.state')='fail'`, ticketId, candidateId);
    return row && (JSON.parse(row.checks) as CiOutcome['checks']).filter(check => check.state === 'failure');
  }

  private ciSignoffStatusChanged(ticketId: number, candidateId: number, afterFailure = false) {
    const latest = this.db.get<{ type: string; failedCandidate: number | null }>(`SELECT type, json_extract(payload, '$.ci.candidateId') failedCandidate
      FROM events WHERE entity_type='ticket' AND entity_id=? AND id>? AND type IN ('ticket.status','ticket.signed_off','ticket.landed')
        AND json_extract(payload, '$.to') IS NOT NULL ORDER BY id DESC LIMIT 1`, ticketId, candidateId);
    return afterFailure ? latest?.type !== 'ticket.status' || latest.failedCandidate !== candidateId : !!latest;
  }

  private resolveCiSignoff(ticketId: number, pending: PendingForgeSignoff, gated: boolean, carry = false): SignoffCandidate | undefined {
    const { candidate } = pending;
    const ticket = this.ticket(ticketId), signoff = candidate.signoff;
    if ((gated && !this.ticketCiEnabled(ticket)) || this.ciSignoffBinding(ticket) !== candidate.binding
      || this.itemsOf('ticket', ticketId).some(item => item.state === 'open')) return;
    const declared = [...this.codeRefs(ticketId).map(ref => ref.pr_url).filter(Boolean),
      ...(ticket.result?.match(/https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\/pull\/[1-9]\d*/g) ?? [])];
    if (declared.some(pr => !signoff.heads?.some(head => head.pr === pr))) return;
    const round = this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1', ticketId);
    const actor = this.staff(candidate.by);
    if (signoff.mode === 'author') {
      if (actor.status === 'active' && ticket.assignee_id === actor.id
        && (!round || (!!round.superseded_at && (!round.result_json || JSON.parse(round.result_json).verdict !== 'changes_requested')))) return candidate;
      return;
    }
    if (signoff.mode !== 'review' || !round || round.superseded_at || round.result_event_id !== signoff.review_event_id
      || !round.result_json || JSON.parse(round.result_json).verdict !== 'pass') return;
    const latest = this.db.get<{ id: number }>(`SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket'
      AND entity_id=? ORDER BY id DESC LIMIT 1`, ticketId);
    const item = this.db.get<Item>('SELECT * FROM items WHERE id=?', round.item_id);
    // The immutable PASS was submitted by an active reviewer. Finalizing it does not assign them new work.
    if (latest?.id !== round.request_event_id || item?.state !== 'done' || item.reviewer_id !== round.reviewer_id
      || actor.id !== round.reviewer_id || actor.id === ticket.owner_id || actor.id === ticket.assignee_id
      || actor.deleted_at || (actor.status !== 'active' && actor.status !== 'retired')) return;
    const heads = this.roundHeads(round);
    if (JSON.stringify(heads.current_heads) === JSON.stringify(signoff.heads)) return candidate;
    if (carry && heads.heads && heads.current_heads && signoff.heads?.length
      && this.ciRebaseChainMatches(round, pending, heads.heads, heads.rebases)) {
      return { ...candidate, signoff: { ...signoff, heads: heads.current_heads } };
    }
  }

  private ciRebaseChainMatches(round: ReviewRound, pending: PendingForgeSignoff, pinned: PinnedHead[],
    rebases: NonNullable<ReturnType<Harness['roundHeads']>['rebases']>): boolean {
    const current = new Map(pinned.map(head => [head.pr, head.head]));
    if (current.size !== pinned.length || !round.result_event_id || pending.id <= round.result_event_id) return false;
    const matches = () => JSON.stringify([...current].map(([pr, head]) => ({ pr, head }))) === JSON.stringify(pending.candidate.signoff.heads);
    let checked = false;
    for (const { event, moved } of rebases) {
      if (event > pending.id && !checked) {
        if (!matches()) return false;
        checked = true;
      }
      if (event <= round.result_event_id || !Array.isArray(moved) || !moved.length
        || new Set(moved.map(move => move.pr)).size !== moved.length) return false;
      for (const { pr, from, to } of moved) {
        if (!current.has(pr) || current.get(pr) !== from || from === to || !/^[a-f0-9]{40}$/i.test(to)) return false;
        current.set(pr, to);
      }
    }
    return checked;
  }

  pendingForgeSignoff(ticketId: number, gated = true): PendingForgeSignoff | undefined {
    const pending = this.latestForgeSignoff(ticketId);
    return pending && this.waitingForgeSignoff(ticketId, pending) && this.resolveCiSignoff(ticketId, pending, gated) ? pending : undefined;
  }

  private waitingForgeSignoff(ticketId: number, pending: PendingForgeSignoff) {
    const status = this.ticket(ticketId).status;
    return (status === 'in_progress' || (status === 'review' && pending.candidate.signoff.mode === 'review'))
      && !this.ciSignoffStatusChanged(ticketId, pending.id);
  }

  /** Renew a waiting candidate transactionally, including candidates stranded by an earlier Serve build. */
  private refreshPendingForgeSignoff(ticketId: number): boolean {
    return this.db.tx(() => {
      const pending = this.latestForgeSignoff(ticketId);
      if (!pending || !this.waitingForgeSignoff(ticketId, pending)) return false;
      const candidate = this.resolveCiSignoff(ticketId, pending, true, true);
      if (!candidate) return false;
      if (candidate !== pending.candidate) this.recordPendingForgeSignoff(ticketId, candidate);
      return true;
    });
  }

  /** Tickets waiting on CI, oldest candidate first, for the host poller. */
  pendingForgeSignoffTickets(): number[] {
    return this.db.all<{ id: number }>(`SELECT t.id FROM tickets t JOIN forge_ci_projects g ON g.project_id=t.project_id
      WHERE g.enforced=1 AND t.status IN ('in_progress','review') AND EXISTS (SELECT 1 FROM events e WHERE e.entity_type='ticket' AND e.entity_id=t.id
        AND e.type='ticket.ci_pending') ORDER BY t.id`).map(row => row.id).filter(id => this.refreshPendingForgeSignoff(id));
  }

  /** Signed-off tickets the merge poller may complete. Independent of the CI gate. */
  forgeLandingTickets(): number[] {
    return this.db.all<{ id: number }>(`SELECT id FROM tickets WHERE status='signed_off' ORDER BY id`).map(row => row.id);
  }

  /** An explicit gate disable resumes the ungated lifecycle: candidates still valid on their own evidence sign off now. */
  releaseCiCandidates(projectId: number) {
    const released: number[] = [];
    for (const { id } of this.db.all<{ id: number }>(`SELECT id FROM tickets WHERE project_id=? AND status IN ('in_progress','review')`, projectId)) {
      const pending = this.pendingForgeSignoff(id, false);
      if (!pending) continue;
      this.applyTicketUpdate(id, pending.candidate.by, { status: 'signed_off' }, pending.candidate.signoff);
      released.push(id);
    }
    return released;
  }

  /** A failed candidate requires an explicit retry on its recorded heads or their valid carried heads. */
  resubmitForgeSignoff(ticketId: number, by: number): boolean | PendingHeads {
    const retry = () => {
      const pending = this.latestForgeSignoff(ticketId), ticket = this.ticket(ticketId);
      if (!pending || ticket.status !== 'in_progress' || ticket.assignee_id !== by || this.staff(by).status !== 'active'
        || this.ciSignoffStatusChanged(ticketId, pending.id, true) || !this.recordedCiFailure(ticketId, pending.id)) return;
      const candidate = this.resolveCiSignoff(ticketId, pending, true, true);
      if (candidate) return { id: pending.id, candidate };
    };
    const pending = retry(), heads = pending?.candidate.signoff.heads;
    if (!pending || !heads?.length) return false;
    return this.withPrHeads(heads.map(head => head.pr), 'sign-off', by, ticketId, undefined, liveHeads => {
      if (JSON.stringify(liveHeads) !== JSON.stringify(heads)) return false;
      const current = retry();
      if (current?.id !== pending.id || JSON.stringify(current.candidate.signoff.heads) !== JSON.stringify(heads)) return false;
      this.recordPendingForgeSignoff(ticketId, { ...current.candidate, retryAfter: this.recordedCiFailure(ticketId, current.id) });
      return true;
    });
  }

  applyForgeCi(ticketId: number, pending: PendingForgeSignoff, outcome: CiOutcome, policyIsCurrent: () => boolean): boolean {
    return this.db.tx(() => {
      const current = this.pendingForgeSignoff(ticketId);
      if (!current || current.id !== pending.id || !policyIsCurrent()) return false;
      const ci = { ...outcome, candidateId: pending.id };
      if (ci.state === 'pass') {
        this.applyTicketUpdate(ticketId, current.candidate.by, { status: 'signed_off' }, current.candidate.signoff, undefined, ci);
      } else if (this.ticket(ticketId).status === 'in_progress') {
        // Author sign-off waited in In progress, so handback needs its own event here.
        this.emit({ type: 'ticket.status', entity: ['ticket', ticketId], notify: [this.ticket(ticketId).assignee_id], delivery: 'batched',
          summary: `CI failed for T-${ticketId}. Address the failing checks and resubmit: ${ci.checks.filter(check => check.state === 'failure').map(check => check.url).join(', ')}`,
          payload: { from: 'in_progress', to: 'in_progress', ci } });
      } else {
        this.applyTicketUpdate(ticketId, null, { status: 'in_progress' }, undefined, undefined, ci);
      }
      return true;
    });
  }

  ticketSignOff(ticketId: number) {
    const t = this.ticket(ticketId);
    if (t.status !== 'signed_off' && t.status !== 'done') return null;
    if (t.status === 'done') {
      const landed = this.db.get<{ previous: string }>(`SELECT json_extract(payload, '$.from') previous FROM events
        WHERE entity_type='ticket' AND entity_id=? AND type='ticket.landed' ORDER BY id DESC LIMIT 1`, ticketId);
      if (landed?.previous !== 'signed_off') return null;
    }
    const event = this.db.get<{ id: number; actor_id: number; created_at: string; payload: string }>(`SELECT id, actor_id, created_at, payload FROM events
      WHERE entity_type='ticket' AND entity_id=? AND type='ticket.signed_off' ORDER BY id DESC LIMIT 1`, ticketId);
    if (!event) return null;
    const evidence: { mode: string; reason?: string; heads?: PinnedHead[]; review_event_id?: number } = JSON.parse(event.payload).signoff;
    const round = evidence.review_event_id && this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE result_event_id=?', evidence.review_event_id);
    const heads = round ? this.roundHeads(round).current_heads : evidence.heads;
    return { eventId: event.id, mode: evidence.mode, reason: evidence.reason, heads, by: this.handleOf(event.actor_id), at: event.created_at };
  }

  forgeLandingSnapshot(id: number): ForgeLandingSnapshot | undefined {
    const ticket = this.ticket(id);
    if (ticket.status !== 'signed_off') return;
    const signoff = this.ticketSignOff(id);
    if (!signoff?.heads?.length) return;
    const refs = this.codeRefs(id);
    const declared = [...refs.map(ref => ref.pr_url).filter(Boolean),
      ...(ticket.result?.match(/https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\/pull\/[1-9]\d*/g) ?? [])];
    if (declared.some(pr => !signoff.heads!.some(head => head.pr === pr))) return;
    return { company: this.context.id, ticket: id, eventId: signoff.eventId, heads: signoff.heads,
      refs: refs.map(ref => [ref.id, ref.version]), project: ticket.project_id, result: ticket.result };
  }

  /** Internal only. The poller supplies evidence and a synchronous check of the live connection mapping. */
  completeFromForge(snapshot: ForgeLandingSnapshot, merges: VerifiedMerge[], connectionIsCurrent: () => boolean): boolean {
    return this.db.tx(() => {
      if (snapshot.company !== this.context.id || !connectionIsCurrent()
        || JSON.stringify(this.forgeLandingSnapshot(snapshot.ticket)) !== JSON.stringify(snapshot)
        || this.itemsOf('ticket', snapshot.ticket).some(item => item.state === 'open')) return false;
      if (merges.length !== snapshot.heads.length || snapshot.heads.some(head => !merges.some(merge =>
        merge.key.company === snapshot.company && merge.pr === head.pr && merge.head === head.head))) return false;
      this.applyTicketUpdate(snapshot.ticket, null, { status: 'done' }, undefined, { signoffEventId: snapshot.eventId, merges });
      return true;
    });
  }

  /** Implicit expertise recipients receive landings as FYI. An explicit watch can opt them into regular delivery. */
  private landingExperts(t: Ticket, by: number | null) {
    const tags = this.tagsOf('ticket', t.id);
    if (!tags.length) return [];
    const marks = tags.map(() => '?').join(','), at = now();
    return this.db.all<{ id: number }>(
      `SELECT DISTINCT s.id FROM staff s JOIN seats st ON st.staff_id=s.id AND (st.until IS NULL OR st.until>?) JOIN positions p ON p.id=st.position_id AND p.kind='standing'
        WHERE s.status<>'retired' AND s.kind='agent' AND (
          EXISTS (SELECT 1 FROM taggings x JOIN tags g ON g.id=x.tag_id WHERE x.entity_type='position' AND x.entity_id=p.id AND g.name IN (${marks}))
          OR EXISTS (SELECT 1 FROM taggings x JOIN tags g ON g.id=x.tag_id WHERE x.entity_type='staff' AND x.entity_id=s.id AND g.name IN (${marks})))`,
      at, ...tags, ...tags).map(r => r.id).filter(x => x !== by && x !== t.owner_id && x !== t.assignee_id);

  }

  /** Self-attributed activity, independent of ticket state and ticket logs. */
  statusUpdate(p: { by: number; session_id?: number; ticket_id?: number; text: string }) {
    return this.db.tx(() => {
      const me = this.staff(p.by);
      if (me.kind !== 'agent' || me.status === 'retired') fail('Progress updates require an active agent identity.');
      const session = p.session_id !== undefined ? this.session(p.session_id) : this.activeSession(me.id);
      if (session && (session.staff_id !== me.id || this.activeSession(me.id)?.id !== session.id))
        fail('Progress updates require your current active session.');
      // Normalize whitespace, but reject controls and bidi formatting that could impersonate another row.
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(p.text))
        fail('Progress text must not contain control characters.');
      const text = terse(p.text, LOG_LINE, 'Progress text');
      const authorized = (t: Ticket) => t.assignee_id === me.id && !['done', 'cancelled'].includes(t.status);
      let ticket: Ticket | undefined;
      if (p.ticket_id !== undefined) {
        ticket = this.ticket(p.ticket_id);
        if (!authorized(ticket)) fail('Progress ticket must be open and assigned to you.');
      } else if (session?.ticket_id) {
        const current = this.ticket(session.ticket_id);
        if (authorized(current)) ticket = current;
      }
      const payload = { text, session: session?.id ?? null, ticket: ticket?.id ?? null };
      const previous = this.db.get<{ id: number; payload: string; created_at: string }>(
        "SELECT id,payload,created_at FROM events WHERE type='worker.progress' AND actor_id=? ORDER BY id DESC LIMIT 1", me.id);
      if (previous && Date.now() - Date.parse(previous.created_at) < 60_000) {
        const old = JSON.parse(previous.payload);
        if (old.text === text && old.session === payload.session && old.ticket === payload.ticket)
          return { event: previous.id, recorded: false };
      }
      const event = this.emit({ type: 'worker.progress', entity: ticket ? ['ticket', ticket.id] : ['staff', me.id], actor: me.id,
        project_id: ticket?.project_id, tags: ticket ? this.tagsOf('ticket', ticket.id) : [], payload,
        summary: `@${me.handle}${ticket ? ` (T-${ticket.id})` : ''}: ${text}` });
      return { event, recorded: true };
    });
  }

  /** Append one terse line to a ticket's log. */
  noteTicket(id: number, by: number, text: string) {
    const t = this.ticket(id);
    this.logTicket(id, by, 'note', terse(text, LOG_LINE, 'Log note'));
    this.emit({ type: 'ticket.progress', entity: ['ticket', id], actor: by, tags: this.tagsOf('ticket', id), project_id: t.project_id, delivery: 'fyi', summary: `T-${id} "${t.title}" — @${this.staff(by).handle} noted: ${text}` });
  }

  // ───────────────────────────── items (scope / risks / considerations / checklist) ─────────────────────────────

  private itemOwner(on: string): EntityRef {
    const ref = this.resolveRef(on);
    return ref[0] === 'ticket' || ref[0] === 'project' ? ref : fail('Items belong to a ticket (T-12) or a project (P:slug)');
  }

  addItem(p: { on: string; by: number; kind: string; text: string; sub_ticket?: number; reason?: string }): number {
    return this.db.tx(() => {
      const [type, ownerId] = this.itemOwner(p.on);
      if (p.sub_ticket) this.ticket(p.sub_ticket);
      const id = this.db.insert('INSERT INTO items (owner_type,owner_id,kind,text,sub_ticket_id,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        type, ownerId, p.kind, terse(p.text, LINE, 'Item'), p.sub_ticket ?? null, p.by, now(), now());
      this.itemEvent([type, ownerId], p.by, `+ ${p.kind} #${id}: ${p.text}`, false, p.reason);
      return id;
    });
  }

  /** done = addressed; struck = the assessment was wrong or the path was abandoned (outcome says why); open = reopened. */
  setItem(itemId: number, by: number, patch: { state?: 'open' | 'done' | 'struck'; outcome?: string; text?: string; reason?: string }) {
    return this.db.tx(() => {
      const it = this.db.get<Item>('SELECT * FROM items WHERE id=?', itemId) ?? fail(`No such item: #${itemId}`);
      const ticketOwner = it.owner_type === 'ticket' && this.ticket(it.owner_id).owner_id === by;
      if (this.db.get('SELECT 1 FROM review_rounds WHERE item_id=? LIMIT 1', itemId)
        && !(patch.state === 'struck' && (ticketOwner || this.canManage(this.staff(by))) && patch.reason))
        fail('Use review_submit for a structured review verdict. An owner/manager may strike its check with a reason to reroute; use ticket_update for rework.');
      const outcome = patch.outcome ? terse(patch.outcome, LINE, 'Outcome') : it.outcome;
      if (patch.state === 'struck' && !patch.outcome) fail('Striking an item needs an outcome: one line saying why it turned out wrong or was abandoned, so nobody repeats it.');
      if (it.sub_ticket_id && patch.state && patch.state !== it.state) fail(`Item #${itemId} follows T-${it.sub_ticket_id}; change that ticket's status instead.`);
      if (patch.state === 'done' && it.kind === 'check' && !patch.outcome) fail('Checking off a checklist item needs an outcome: one line of proof (what you ran, saw or verified).');
      const text = patch.text ? terse(patch.text, LINE, 'Item') : it.text, state = patch.state ?? it.state;
      this.db.run('UPDATE items SET text=?, state=?, outcome=?, updated_by=?, updated_at=?, landing_approval_id=NULL WHERE id=?', text, state, outcome, by, now(), itemId);
      this.clearReviewApproval(itemId);
      const mark = state === 'done' ? '✓' : state === 'struck' ? '✗' : '○';
      const newlyStruck = state === 'struck' && it.state !== 'struck';
      let added = '';
      // Work may already carry traces of a struck item. Once a ticket is under way, striking adds a
      // completion check so its removal from the deliverable is proven before sign-off.
      if (newlyStruck && it.owner_type === 'ticket' && it.kind !== 'check' && ['in_progress', 'blocked', 'review'].includes(this.ticket(it.owner_id).status)) {
        const checkId = this.db.insert(`INSERT INTO items (owner_type,owner_id,kind,text,created_by,created_at,updated_at) VALUES ('ticket',?,'check',?,?,?,?)`,
          it.owner_id, excerpt(`Nothing of struck #${itemId} remains in the deliverable: ${text}`, LINE - 1), by, now(), now());
        added = ` (added check #${checkId} to prove its removal)`;
      }
      // A reviewer setting its own review check gives its verdict: the outcome is the reason (T-36).
      const verdict = by === it.reviewer_id ? outcome ?? 'review verdict' : undefined;
      this.itemEvent([it.owner_type, it.owner_id], by, `${mark} ${it.kind} #${itemId}: ${text}${outcome ? ` — ${outcome}` : ''}${added}`, newlyStruck, patch.reason ?? verdict ?? (newlyStruck ? outcome ?? undefined : undefined));
      if (it.owner_type === 'ticket' && it.reviewer_id === by && state === 'done' && this.ticket(it.owner_id).status === 'review'
        && !this.itemsOf('ticket', it.owner_id).some(i => i.state === 'open')) {
        this.updateTicket(it.owner_id, by, { status: 'signed_off' }, { mode: 'legacy', reason: outcome ?? undefined });
      }
      return `${mark} #${itemId} ${state}${added}`;
    });
  }

  private itemEvent(owner: EntityRef, by: number, line: string, struck = false, reason?: string) {
    if (owner[0] === 'ticket') {
      const t = this.ticket(owner[1]);
      // Changing the items of a ticket someone else is working redirects their work: it must say why.
      if (t.assignee_id && by !== t.assignee_id) {
        if (!reason) fail(`T-${t.id} is being worked by ${this.handleOf(t.assignee_id)}. Give a short reason for this change so they understand it (and can push back if it does not hold up).`);
        const why = terse(reason ?? '', LINE, 'Reason');
        if (!line.includes(why)) line += ` (why: ${why})`;
      }
      this.logTicket(t.id, by, 'change', line);
      // The assignee ticking through their own items is quiet progress. A review edit by anyone else
      // changes the assignee's brief under them, so it is delivered to them (and the other watchers).
      const revised = by !== t.assignee_id;
      this.emit({ type: revised ? 'ticket.revised' : struck ? 'ticket.misdirection' : 'ticket.progress', entity: owner, actor: by, tags: this.tagsOf('ticket', t.id), project_id: t.project_id,
        delivery: revised || struck ? 'batched' : 'fyi',
        notify: revised ? [t.assignee_id] : struck ? [t.owner_id] : [],
        summary: `T-${t.id} "${t.title}" — @${this.staff(by).handle}${revised ? ' revised the ticket' : ''}: ${line}${revised && t.assignee_id ? ' — re-read it with ticket_get and adjust your work. If the change does not make sense to you, say so in a conversation with them before acting on it.' : ''}` });
    } else {
      const p = this.project(owner[1]);
      this.db.run('UPDATE projects SET updated_at=? WHERE id=?', now(), p.id);
      this.emit({ type: 'project.progress', entity: owner, actor: by, project_id: p.id, notify: struck || by !== p.lead_id ? [p.lead_id] : [], summary: `P:${p.slug} — @${this.staff(by).handle}: ${line}` });
    }
  }

  itemsOf(type: string, id: number): Item[] { return this.db.all<Item>('SELECT * FROM items WHERE owner_type=? AND owner_id=? ORDER BY id', type, id); }

  private renderItems(type: string, id: number): string[] {
    const items = this.itemsOf(type, id), out: string[] = [];
    for (const kind of ITEM_KINDS) {
      const group = items.filter(i => i.kind === kind);
      if (!group.length) continue;
      out.push(`${ITEM_HEADINGS[kind]} (${group.filter(i => i.state === 'done').length}/${group.filter(i => i.state !== 'struck').length})`);
      for (const i of group) {
        const sub = i.sub_ticket_id ? this.ticket(i.sub_ticket_id) : undefined;
        const farmed = sub ? ` → T-${sub.id} (${sub.status}${sub.assignee_id ? `, ${this.handleOf(sub.assignee_id)}` : ''})` : '';
        const tail = i.outcome ? ` — ${i.outcome}` : '';
        out.push(i.state === 'struck' ? `  [~] #${i.id} ~~${i.text}~~${farmed}${tail}` : `  [${i.state === 'done' ? 'x' : ' '}] #${i.id} ${i.text}${farmed}${tail}`);
      }
    }
    return out;
  }

  /** T-315: the criteria the next review round will snapshot, derived from current settings on every read (never stored as
   *  items, so a policy edit or project change shows at once). The author self-checks them; verdicts stay with each round. */
  renderReviewCriteria(t: Ticket, last?: ReviewRound): string[] {
    if (t.status === 'done' || t.status === 'cancelled') return [];
    const criteria = this.roundCriteriaFor(t);
    if (!criteria.length) return [];
    const out = [`Review criteria (${criteria.length}; every review round checks each by id. Self-check them and note evidence or gaps in the result before review_request)`,
      ...criteria.map(c => `  - ${c.id} (${c.scope}): ${c.text.replace(/\r?\n/g, '\n    ')}`)];
    const key = (list: RoundCriterion[]) => JSON.stringify(list.map(c => [c.id, c.text]));
    if (last?.criteria_json && key(roundCriteria(last)) !== key(criteria))
      out.push(`  (Changed since round ${last.round}, which keeps its own snapshot; the next round uses this list.)`);
    return out;
  }

  /** T-315: a new assignee's notice carries the current criteria. A session that has not started on this ticket (a spawn or
   *  revival) is skipped: the host puts them in its first prompt instead. */
  private assignmentCriteriaNotice(previous: number | null, after: Ticket, summary: string): Record<number, string> | undefined {
    if (!after.assignee_id || after.assignee_id === previous) return;
    if (this.db.get(`SELECT 1 FROM sessions WHERE staff_id=? AND ticket_id=? AND token IS NULL AND status IN ('queued','running','idle')`,
      after.assignee_id, after.id)) return;
    const criteria = this.renderReviewCriteria(after);
    if (criteria.length) return { [after.assignee_id]: `${summary}\n${criteria.join('\n')}` };
  }

  ticketDependencies(id: number): Ticket[] {
    return this.db.all<Ticket>('SELECT t.* FROM ticket_deps d JOIN tickets t ON t.id=d.depends_on WHERE d.ticket_id=? ORDER BY t.id', id);
  }

  ticketBlocking(t: Ticket, dependencies?: Ticket[]): { blocked: boolean; blockers: TicketBlocker[] } {
    const blockers: TicketBlocker[] = [];
    if (closed(t.status)) return { blocked: false, blockers };
    if (t.status === 'blocked') blockers.push({ kind: 'explicit', reason: t.now || 'Explicitly marked blocked' });
    for (const d of dependencies ?? this.ticketDependencies(t.id)) {
      if (!closed(d.status)) blockers.push({ kind: 'dependency', ref: `T-${d.id}`, title: d.title, status: d.status });
    }
    return { blocked: blockers.length > 0, blockers };
  }

  /** One-line ticket summary. */
  ticketLine(t: Ticket): string {
    const blocked = t.status !== 'blocked' && this.ticketBlocking(t).blocked;
    const bits = [t.status, blocked ? 'blocked by dependencies' : '', t.priority !== 'normal' ? t.priority : '', this.handleOf(t.assignee_id) ?? 'unassigned', t.due_at ? `due ${day(t.due_at)}` : ''].filter(Boolean);
    return `T-${t.id} [${t.kind}] ${t.title}${t.label ? ` (${t.label})` : ''} — ${bits.join(' · ')}${t.now ? ` — now: ${t.now}` : ''}`;
  }

  /** The at-a-glance view of a ticket: header, where it's at, structured items, links, recent log. */
  renderTicket(id: number, opts: { log?: number; brief?: boolean } = {}): string {
    const t = this.ticket(id), out: string[] = [];
    const tags = this.tagsOf('ticket', id);
    out.push(`T-${t.id} [${t.kind}] ${t.title}`);
    out.push([`${t.status} · ${t.priority}`, t.label ? `label "${t.label}"` : 'no label', `assignee ${this.handleOf(t.assignee_id) ?? 'none'}`, `owner ${this.handleOf(t.owner_id) ?? 'none'}`,
      t.project_id ? `P:${this.project(t.project_id).slug}${t.milestone_id ? ` M-${t.milestone_id}` : ''}` : '', t.parent_id ? `under T-${t.parent_id}` : '',
      t.due_at ? `due ${day(t.due_at)}` : '', tags.length ? `#${tags.join(' #')}` : ''].filter(Boolean).join(' · '));
    out.push(`Now: ${t.now || '(not set)'}`);
    if (t.origin_ticket_id) out.push(`Found while working T-${t.origin_ticket_id}`);
    if (opts.brief !== false && t.brief) out.push('Brief:', ...t.brief.split('\n').map(l => '  ' + l));
    out.push(...this.renderItems('ticket', id));
    const review = this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1', id);
    out.push(...this.renderReviewCriteria(t, review));
    const deps = this.ticketDependencies(id), { blockers } = this.ticketBlocking(t, deps);
    if (blockers.length) out.push('Blocked by:', ...blockers.map(b => b.kind === 'explicit'
      ? `  Explicit blocker — ${b.reason}` : `  ${b.ref} "${b.title}" (${b.status})`));
    if (deps.length) out.push('Depends on: ' + deps.map(d => `T-${d.id} (${d.status})`).join(', '));
    const workdirs = JSON.parse(t.workdirs) as string[];
    if (workdirs.length) out.push('Workdirs: ' + workdirs.join(', '));
    const links = this.linksOf('ticket', id);
    const signoff = this.ticketSignOff(id);
    if (signoff) {
      out.push(`Signed off: ${signoff.by} · ${signoff.at} · ${signoff.mode === 'author' ? 'independent review skipped' : 'independent approval'}${signoff.reason ? ' — ' + signoff.reason : ''}`);
      if (signoff.heads?.length) out.push(...signoff.heads.map(h => `  ${h.pr} @ ${h.head}`));
    }
    if (review) out.push(`Review: round ${review.round}${this.getReview(id, review.round).superseded ? ' (superseded)' : ''}, @${this.staff(review.reviewer_id).handle}, source ${review.source_id}; review_get(ticket=T-${id}, round=${review.round})`,
      review.result_json ? reviewResultText(id, review.round, JSON.parse(review.result_json), roundCriteria(review)) : 'Review verdict pending.');
    if (links.length) out.push('Linked: ' + links.join('; '));
    if (t.result) out.push(`Result: ${t.result}`);
    const evidence = commandResults(this, id);
    if (evidence.length) out.push('Command results (read with command_result_view):', ...evidence.map(r =>
      `  R-${r.id}: ${r.command} · exit ${r.exit_code} · ${this.handleOf(r.staff_id)}${r.session_id ? ` S-${r.session_id}` : ''}${r.item_id ? ` · proves #${r.item_id}` : ''} · V-${r.vault_id}${r.original_bytes > r.retained_bytes ? ' (head/tail retained)' : ''}`));
    const issue = ticketIssue(this, id);
    if (issue) out.push('GitHub issue: ' + issue.issue_url);
    const codeRefs = this.renderCodeRefs(id);
    if (codeRefs) out.push(codeRefs);
    const n = opts.log ?? 8, total = this.db.get<{ n: number }>('SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?', id)!.n;
    if (n && total) {
      out.push(`Log (${Math.min(n, total)} of ${total})`);
      for (const l of this.db.all<any>(`SELECT s.handle, l.created_at, l.body FROM ticket_log l JOIN staff s ON s.id=l.author_id WHERE ticket_id=? ORDER BY l.id DESC LIMIT ?`, id, n).reverse())
        out.push(`  ${l.created_at.slice(5, 16).replace('T', ' ')} @${l.handle}: ${l.body}`);
    }
    return out.join('\n');
  }

  listTickets(opts: TicketQuery): string[] { return this.findTickets(opts).map(t => this.ticketLine(t)); }

  /** The tickets ticket_list shows, as records (the web UI draws them as rows, T-38). */
  findTickets(opts: TicketQuery): Ticket[] {
    const where = ['1=1'], params: (string | number)[] = [];
    if (opts.status) { where.push('status=?'); params.push(opts.status); }
    if (opts.kind) { where.push('kind=?'); params.push(opts.kind); }
    if (opts.open_only) where.push(`status NOT IN ('done','cancelled')`);
    if (opts.unassigned) where.push('assignee_id IS NULL');
    if (opts.assignee) { where.push('assignee_id=?'); params.push(this.staff(opts.assignee).id); }
    if (opts.owner) { where.push('owner_id=?'); params.push(this.staff(opts.owner).id); }
    if (opts.project) { where.push('project_id=?'); params.push(this.project(opts.project).id); }
    if (opts.query) { where.push('(title LIKE ? OR brief LIKE ?)'); params.push(`%${opts.query}%`, `%${opts.query}%`); }
    if (opts.tags?.length) where.push(`id IN ${this.taggedIds('ticket', opts.tags)}`);
    return this.db.all<Ticket>(
      `SELECT * FROM tickets WHERE ${where.join(' AND ')}
       ORDER BY due_at IS NULL, due_at, CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, id LIMIT ?`,
      ...params, opts.limit ?? 50);
  }

  // ───────────────────────────── sessions & workers ─────────────────────────────

  session(id: number): Session { return this.db.get<Session>('SELECT * FROM sessions WHERE id=?', id) ?? fail(`No such session: S-${id}`); }

  activeSession(staffId: number): Session | undefined {
    return this.db.get<Session>(`SELECT * FROM sessions WHERE staff_id=? AND status IN ('queued','running','idle') ORDER BY id DESC LIMIT 1`, staffId);
  }

  /** A human types into an agent's live session. Recorded as an event; delivered by the host as the person speaking, not as a notice. */
  sessionInput(by: number, sessionId: number, text: string): string {
    return this.db.tx(() => {
      const me = this.staff(by);
      if (me.kind !== 'human') fail('Only humans can type into a session. Talk to the agent in a conversation instead.');
      const s = this.session(sessionId), agent = this.staff(s.staff_id);
      // live = the agent's current running, idle or queued session; a finished one is refused rather than revived
      if (this.activeSession(agent.id)?.id !== s.id)
        fail(`S-${s.id} is ${s.status}, not live, so nothing would read this. Message @${agent.handle} in a conversation instead.`);
      const body = `[@${me.handle}, typing in this session]\n${text.trim()}`;
      this.emit({ type: 'session.input', entity: ['session', s.id], actor: by, urgent: true, notify: [agent.id], summary: body, payload: { text } });
      return agent.status === 'paused' ? `Queued for S-${s.id}: @${agent.handle} is paused, so it is delivered when they are resumed.` : `Sent to S-${s.id} (@${agent.handle}).`;
    });
  }

  /**
   * Pause or resume an agent (T-43, design in C-26). Paused = frozen: the host starts no session for them and delivers no notices,
   * which keep piling up unread; their session and its runtime session id are kept. A soft pause lets a turn in progress finish;
   * `now` also asks the host to stop it at once, and the session is requeued (not failed) to carry on when resumed.
   * Allowed for humans and for the agent's own managers. Their managers get a quiet (non-waking) notice.
   */
  setPaused(by: number, handle: string, paused: boolean, opts: { now?: boolean } = {}): string {
    return this.db.tx(() => {
      const me = this.staff(by), who = this.staff(handle);
      if (who.kind !== 'agent') fail(`@${who.handle} is a human; only agents can be paused.`);
      if (who.status === 'retired') fail(`@${who.handle} has left; there is nothing to pause.`);
      const managers = this.managersOf(who);
      if (me.kind !== 'human' && !managers.some(m => m.id === me.id)) fail(`Only a human or @${who.handle}'s manager can pause or resume them.`);
      if (who.id === me.id) fail('You cannot pause yourself. Use session_end, or ask your manager.');
      const live = this.activeSession(who.id);
      if (paused) {
        const already = who.status === 'paused';
        if (!already) this.db.run(`UPDATE staff SET status='paused' WHERE id=?`, who.id);
        const stopNow = !!opts.now && live?.status === 'running';
        if (stopNow) this.db.run('UPDATE sessions SET pause_now=1 WHERE id=?', live.id);
        if (already && !stopNow) return `@${who.handle} is already paused.`;
        if (!already) this.emit({ type: 'staff.paused', entity: ['staff', who.id], actor: by, notify: managers.map(m => m.id),
          summary: `@${me.handle} paused @${who.handle}${live ? ` (S-${live.id})` : ''}. Nothing of theirs runs until they are resumed; notices to them wait.` });
        return `Paused @${who.handle}. ` + (stopNow ? `S-${live!.id} is being stopped now and will carry on from there when resumed.`
          : live?.status === 'running' ? `S-${live.id} finishes the turn in progress, then waits.` : 'No session of theirs will start until they are resumed.');
      }
      if (who.status !== 'paused') return `@${who.handle} is not paused.`;
      this.db.run(`UPDATE staff SET status='active' WHERE id=?`, who.id);
      if (live) this.db.run('UPDATE sessions SET pause_now=0 WHERE id=?', live.id);   // a stop asked for but not yet carried out is dropped
      this.emit({ type: 'staff.resumed', entity: ['staff', who.id], actor: by, notify: managers.map(m => m.id),
        summary: `@${me.handle} resumed @${who.handle}${live ? ` (S-${live.id})` : ''}.` });
      return `Resumed @${who.handle}.` + (live ? ` S-${live.id} carries on${live.status === 'queued' ? ' with what was waiting for it' : ''}.` : '');
    });
  }

  /** T-266: the global pause, if on. confirmed_at is null while it is still "pausing" (see setHostPaused). */
  hostHold(): { paused_at: string; paused_by: string; confirmed_at: string | null } | undefined {
    return this.db.get<{ paused_at: string; paused_by: string; confirmed_at: string | null }>(
      'SELECT h.paused_at, s.handle AS paused_by, h.confirmed_at FROM host_hold h JOIN staff s ON s.id=h.paused_by WHERE h.singleton=1');
  }

  /** T-266: the host confirms a pending pause once no message is mid-handoff to a runtime. True if this call confirmed it. */
  confirmHostHold(): boolean {
    return this.db.run('UPDATE host_hold SET confirmed_at=? WHERE singleton=1 AND confirmed_at IS NULL', now()).changes > 0;
  }

  /**
   * T-266 global pause, for humans and managers. While held the host lets turns in progress finish but delivers nothing new: no notices
   * (so no steering and no wake-ups), no announcements, no queued session starts, no idle nudges or sweeps. Everything waits and goes
   * out on resume. Per-agent pause (staff.status) is untouched, so resuming restores each agent's own state. Survives host restarts.
   * Two-phase: the row stops every new delivery decision at once, but a message the host had already decided to hand to a runtime
   * may still be on its way. So the pause is "pausing" until the running host confirms no handoff is in flight (Host.tick); only then
   * is it reported as in effect. Only the host itself confirms (it alone knows what is in flight); nothing here infers that from a
   * heartbeat. With no host running, it stays "pausing" and the next host confirms it on its first tick, before it can hand anything over.
   */
  setHostPaused(by: number, paused: boolean): string {
    return this.db.tx(() => {
      const me = this.staff(by);
      if (!this.canManage(me)) fail('Only a human or a manager can pause or resume all agents.');
      const hold = this.hostHold();
      const running = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE status='running'`)!.n;
      if (paused) {
        if (hold) return hold.confirmed_at ? `All agents are already paused (by @${hold.paused_by} at ${hold.paused_at}).`
          : `All agents are already pausing (by @${hold.paused_by}); the host confirms once no message is mid-handoff.`;
        this.db.run('INSERT INTO host_hold (singleton, paused_at, paused_by, confirmed_at) VALUES (1, ?, ?, NULL)', now(), me.id);
        this.emit({ type: 'host.paused', entity: ['staff', me.id], actor: by, summary: `@${me.handle} paused all agents. Turns in progress finish; nothing new is delivered until resumed.` });
        const finish = running ? `${running} turn${running === 1 ? '' : 's'} in progress will finish; nothing new is delivered or started until resumed.` : 'Nothing new is delivered or started until resumed.';
        return `Pausing all agents. ${finish} The running host confirms it within a few seconds, once no message is mid-handoff (or on its first tick if it is not running now); the banner then shows it in effect.`;
      }
      if (!hold) return 'Agents are not globally paused.';
      this.db.run('DELETE FROM host_hold WHERE singleton=1');
      this.emit({ type: 'host.resumed', entity: ['staff', me.id], actor: by, summary: `@${me.handle} resumed all agents.` });
      return 'Resumed all agents. Waiting notices and queued sessions go out now; agents paused individually stay paused.';
    });
  }

  /**
   * Administrative retirement of one worker from the team menu (T-236, contract C-743 #6391; same semantics as position_delete, C-670).
   * Sticky: admin_retired_at blocks every revival path (mentions, 1:1 posts, reassignment, review affinity) and new seats.
   * Serialized in one transaction with queueing and seat changes. Refused, before any write, while the worker is working, has a queued
   * prompt or a claimed or actionable notice, or still holds open work, so nothing addressed to them is silently dropped. A quiescent
   * idle session is closed with its home kept. Their subscriptions are removed and leftover awareness-only notices are marked delivered.
   * Staff id, handle, seats, sessions, tickets and conversation membership are kept as history.
   */
  retireWorker(by: number, handle: string): { retired: string; closed_session: string | null; already_retired?: boolean } {
    return this.db.tx(() => {
      const me = this.staff(by), who = this.staff(handle);
      if (who.kind !== 'agent') fail(`@${who.handle} is a human; only agents can be retired here.`);
      if (who.id === me.id) fail('You cannot retire yourself. Use session_end, or ask your manager.');
      if (me.kind !== 'human' && !this.managersOf(who).some(m => m.id === me.id)) fail(`Only a human or @${who.handle}'s manager can retire them.`);
      if (who.admin_retired_at) {
        queueThreadArchive(this, who.id);   // retiring again retries archives that failed
        return { retired: '@' + who.handle, closed_session: null, already_retired: true };
      }
      return this.retireChecked(me, who, 'retire');
    });
  }

  /**
   * Restore a retired temporary worker to its last pool from the team menu: the explicit undo of either retirement. Same staff,
   * handle and history; no turn is dispatched. A session still eligible for warm revival reopens idle; otherwise the next message
   * or assignment starts one. What retirement removed stays removed (subscriptions, withdrawn requests). Retirement stays in
   * force unless every check passes. Retirement closes seats, so the pool and pool-based management come from the former seat.
   */
  restoreWorker(by: number, handle: string): { restored: string; position: string; continued_session: string | null } {
    return this.db.tx(() => {
      const me = this.staff(by), ref = handle.replace(/^@/, '').toLowerCase();
      if (this.db.get('SELECT 1 FROM reserved_handles WHERE handle=?', ref)) fail(`@${ref} was deleted and cannot be restored.`);
      const who = this.staff(ref);
      if (who.kind !== 'agent') fail(`@${who.handle} is a human; only agents can be restored.`);
      if (who.status !== 'retired') fail(`@${who.handle} is not retired.`);
      const role = this.lastWorkerPosition(who.id);
      const managers = who.manager_id ? [this.staff(who.manager_id)] : role ? this.managersAbove(who.id, [role]) : [];
      if (me.kind !== 'human' && !managers.some(m => m.id === me.id)) fail(`Only a human or @${who.handle}'s manager can restore them.`);
      if (!role) fail(`@${who.handle} never held a worker pool seat, so there is no pool to restore them to.`);
      if (role!.deleted_at) fail(`@${who.handle}'s pool ${role!.slug} was deleted, so they cannot be restored.`);
      const handover = this.db.get<{ to: number | null }>(`SELECT json_extract(switch_json,'$.live_handover.to') "to" FROM sessions
        WHERE staff_id=? AND json_extract(switch_json,'$.live_handover.completed_at') IS NOT NULL ORDER BY id DESC LIMIT 1`, who.id);
      if (handover) fail(`@${who.handle} handed their work over${handover.to ? ` to @${this.staff(handover.to).handle}` : ''} and cannot be restored.`);

      this.db.run('UPDATE staff SET admin_retired_at=NULL WHERE id=?', who.id);
      const warm = this.reviveWorker(this.staff(who.id), `restore by @${me.handle}`, undefined, [], false, undefined, by);
      if (this.staff(who.id).status !== 'active') fail(`@${who.handle} could not be restored.`);
      return { restored: '@' + who.handle, position: role!.slug, continued_session: warm ? `S-${warm.id}` : null };
    });
  }

  /**
   * The body of retireWorker after its authorization: every guard, then the retirement. Must run inside a transaction.
   * T-275: Delete calls this too, so deleting a worker who is not yet retired is one step with the same guards; act names
   * the action in each refusal.
   */
  private retireChecked(me: Staff, who: Staff, act: 'retire' | 'delete'): { retired: string; closed_session: string | null; withdrawn?: string[] } {
    const by = me.id, Act = act === 'retire' ? 'Retire' : 'Delete', ing = act === 'retire' ? 'retiring' : 'deleting';
    const standing = this.seatsOf(who.id).find(p => p.kind !== 'worker');
    if (standing) fail(`@${who.handle} holds the standing role ${standing.slug}. End that seat first; ${Act} is for temporary workers.`);

    const ticket = this.db.get<{ id: number; how: string }>(`SELECT t.id, CASE WHEN t.assignee_id=? THEN 'assigned to' WHEN t.owner_id=? THEN 'the owner of'
        ELSE 'the reviewer on' END how FROM tickets t WHERE t.status NOT IN ('done','cancelled')
        AND (t.assignee_id=? OR t.owner_id=? OR EXISTS (SELECT 1 FROM items i
          WHERE i.owner_type='ticket' AND i.owner_id=t.id AND i.reviewer_id=? AND i.state='open')) ORDER BY t.id`,
      who.id, who.id, who.id, who.id, who.id);
    if (ticket) fail(`@${who.handle} is ${ticket.how} open ticket T-${ticket.id}. Reassign it or close it before ${ing} them.`);
    // Requests they asked are withdrawn below once every guard passes; one waiting on their answer still needs a decider.
    const request = this.db.get<{ id: number }>("SELECT id FROM requests WHERE status='open' AND to_id=? ORDER BY id", who.id);
    if (request) fail(`@${who.handle} has open request D-${request.id} waiting on their answer. Answer or withdraw it before ${ing} them.`);
    const project = this.db.get<{ slug: string }>('SELECT slug FROM projects WHERE lead_id=?', who.id);
    if (project) fail(`@${who.handle} leads project P:${project.slug}. Give it a new lead before ${ing} them.`);
    // The full management graph (explicit manager_id, else occupants of the positions above): retiring them would orphan the report.
    const report = this.reportsOf(who)[0];
    if (report) fail(`@${report.handle} reports to @${who.handle}. Give them another manager${report.manager_id ? '' : ' or reporting line'} before ${ing} @${who.handle}.`);

    const sessions = this.db.all<Session>("SELECT * FROM sessions WHERE staff_id=? AND status IN ('idle','queued','running')", who.id);
    for (const session of sessions) {
      if (session.status === 'running') fail(`@${who.handle} is working in S-${session.id}. Wait for the turn to finish, or pause them, then ${act}.`);
      const change = this.switchState(session);
      if (session.status !== 'idle' || session.prompt !== null || session.active_prompt !== null || session.prompt_convs !== '[]' ||
          session.end_requested || session.pause_now || change.pending || change.handover || (change.live_handover && !change.live_handover.failure && !change.live_handover.completed_at) || change.seed)
        fail(`S-${session.id} has a queued turn for @${who.handle}. Let it run, then ${act} them.`);
    }
    if (this.db.get('SELECT 1 FROM notices WHERE staff_id=? AND delivered_at IS NULL AND claimed_session IS NOT NULL', who.id))
      fail(`A delivery to @${who.handle} is in progress. Try again once it has been delivered.`);
    // Anything that would wake them is input someone expects them to act on: let it be delivered (or handled) first.
    if (this.db.get(`SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.delivered_at IS NULL
        AND e.type<>? AND NOT ${awarenessNoticeSql(QUIET_TYPES)}`, who.id, BROADCAST_TYPE))
      fail(who.status === 'paused' ? `@${who.handle} is paused with notices waiting for them. Resume them so the notices are delivered, then ${act}.`
        : `@${who.handle} has notices waiting to be delivered. Try again once they have been delivered.`);

    const at = now();
    const withdrawn = this.withdrawRequestsOf(who, by);
    for (const session of sessions) this.closeSession(session.id, undefined, by);
    this.retire(who.id);
    this.db.run('UPDATE staff SET admin_retired_at=? WHERE id=?', at, who.id);
    // T-221 never silently acknowledges: undelivered awareness notices would otherwise wait forever for someone who cannot return.
    this.db.run('UPDATE notices SET delivered_at=?, read_at=COALESCE(read_at,?), broadcast_pending=0 WHERE staff_id=? AND delivered_at IS NULL', at, at, who.id);
    this.db.run('DELETE FROM subscriptions WHERE staff_id=?', who.id);
    this.emit({ type: 'staff.retired', entity: ['staff', who.id], actor: by, notify: this.managersOf(who).map(m => m.id),
      payload: withdrawn.length ? { withdrawn } : undefined,
      summary: `@${me.handle} retired @${who.handle}${sessions.length ? ` and closed S-${sessions[0].id}` : ''}${withdrawn.length ? `, withdrawing ${withdrawn.join(', ')}` : ''}. They will not be revived automatically.` });
    return { retired: '@' + who.handle, closed_session: sessions.length ? `S-${sessions[0].id}` : null, ...(withdrawn.length ? { withdrawn } : {}) };
  }

  /**
   * Delete a worker and their records (T-237, Manu's D-118; contract C-743 #6451 and C-754). A full purge:
   * - Removed: their sessions with transcripts (harness record, host log, runtime-native files), homes, seats, notices,
   *   subscriptions, personal side-context, rest notes, expertise, and session.input events (text typed into their session).
   * - Kept and re-attributed: everything others rely on (messages, tickets, items, reviews, landings, ledger cost, command
   *   results, decisions, KB revisions, events) stays on the worker's own staff id, which becomes their tombstone: renamed
   *   to @deleted-worker-<id>, shown as "Deleted worker", stripped of name, persona and settings. One tombstone per worker
   *   keeps distinct actors distinct (a closed landing never reads as self-reviewed). Their session-linked rows move to one
   *   stub session of the tombstone, so cost rollups and foreign keys stay intact.
   * - The old handle is reserved for good. Stored text that mentions it (message bodies, summaries, titles) is not rewritten.
   * Only a human may delete, and only an agent. T-275: one step. A worker not yet retired from the menu is retired first, in the
   * same transaction and with every guard of staff_retire (working, queued turn, delivery in flight, open work, reports, standing
   * role); a refusal from either step writes nothing. No typed confirmation.
   * Refused, before any write, while they hold open work, a pending landing or review round, or any live session.
   * One serialized transaction; files are removed after it commits, and anything that could not be removed is reported.
   */
  deleteWorker(by: number, handle: string) {
    const records = recordsFor(this.context);
    const plan = this.db.tx(() => {
      const me = this.staff(by), who = this.staff(handle);
      if (me.kind !== 'human') fail('Only a human can delete a worker.');
      if (who.kind !== 'agent') fail(`@${who.handle} is a human; only agents can be deleted.`);
      if (who.id === me.id) fail('You cannot delete yourself.');
      const retiredNow = !who.admin_retired_at || who.status !== 'retired';
      if (retiredNow) this.retireChecked(me, who, 'delete');

      const blocked = (sql: string, ...args: (string | number)[]) => this.db.get<{ ref: string }>(sql, ...args)?.ref;
      const id = who.id;
      const why =
        blocked('SELECT 1 ref FROM company WHERE owner_id=?', id) ? `@${who.handle} owns the company record.`
        : (x => x && `@${who.handle} leads project ${x}. Give it a new lead first.`)(blocked("SELECT 'P:'||slug ref FROM projects WHERE lead_id=?", id))
        || (x => x && `${x} reports to @${who.handle}. Give them another manager first.`)(blocked("SELECT '@'||handle ref FROM staff WHERE manager_id=? AND status<>'retired' AND deleted_at IS NULL", id))
        || (x => x && `@${who.handle} still holds a seat in ${x}.`)(blocked('SELECT p.slug ref FROM seats s JOIN positions p ON p.id=s.position_id WHERE s.staff_id=? AND (s.until IS NULL OR s.until>?)', id, now()))
        || (x => x && `@${who.handle} is on open ticket ${x}. Reassign it or close it first.`)(blocked(`SELECT 'T-'||t.id ref FROM tickets t WHERE t.status NOT IN ('done','cancelled')
            AND (t.assignee_id=? OR t.owner_id=? OR EXISTS (SELECT 1 FROM items i WHERE i.owner_type='ticket' AND i.owner_id=t.id AND i.reviewer_id=? AND i.state='open')) ORDER BY t.id`, id, id, id))
        || (x => x && `@${who.handle} has open request ${x}. Answer or withdraw it first.`)(blocked("SELECT 'D-'||id ref FROM requests WHERE status='open' AND (asker_id=? OR to_id=?) ORDER BY id", id, id))
        || (x => x && `@${who.handle} is on landing ${x}, which has not finished. Wait for it to land or be withdrawn.`)(blocked(`SELECT '#'||id ref FROM landings
            WHERE (requester_id=? OR reviewer_id=?) AND state IN ('queued','checking','publishing','restart_pending','restart_failed','blocked') ORDER BY id`, id, id))
        || (x => x && `@${who.handle} is on review round ${x}, which is still pending.`)(blocked(`SELECT 'T-'||ticket_id||' round '||round ref FROM review_rounds
            WHERE (requester_id=? OR reviewer_id=?) AND submitted_at IS NULL AND superseded_at IS NULL ORDER BY ticket_id`, id, id))
        || (x => x && `${x} of @${who.handle} has not finished. Wait for it to end, then delete.`)(blocked("SELECT 'S-'||id ref FROM sessions WHERE staff_id=? AND status NOT IN ('done','failed') ORDER BY id", id));
      if (why) fail(why);

      const sessions = this.db.all<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id', id);
      const ids = sessions.map(s => s.id), list = `(${ids.join(',') || 'NULL'})`;   // integer ids from the table: safe to inline
      const at = now();
      // Native transcripts: resolved exactly now (accounts may change later), removed after commit. A runtime id still used by a
      // session that survives (someone else's) is never touched.
      // Every segment counts, not only the current one: earlier thread ids, runtime and account switches (from the record's provenance).
      const native: NativeTarget[] = [];
      for (const s of sessions) {
        const current = s.account_id ? this.db.get<Account>('SELECT * FROM accounts WHERE id=?', s.account_id) : undefined;
        let lines: RecordLine[] | null = null;
        try { lines = records.readRecord(s.id); } catch (e) {
          native.push({ session: s.id, runtime: s.runtime ?? 'claude', files: [], dirs: [], unresolved: `S-${s.id}: its record could not be read (${(e as Error).message}); native transcripts beyond its current one are unknown` });
        }
        const hasRecord = existsSync(records.recordPath(s.id)) || existsSync(records.compressedPath(s.id));
        if (!hasRecord && s.sdk_session_id) native.push({ session: s.id, runtime: s.runtime ?? 'claude', files: [], dirs: [],
          unresolved: `S-${s.id}: has no record, so only its current native transcript is known; earlier segments, if any, were not found` });
        const { segments: segs, unproven } = nativeSegments(lines ?? [], { runtime: s.runtime, nid: s.sdk_session_id, account: current?.name ?? null });
        for (const u of unproven) native.push({ session: s.id, runtime: u.runtime, files: [], dirs: [],
          unresolved: `S-${s.id}: native session ${u.nid} (${u.runtime}) appears in the record without a marker saying which account it ran under; left alone` });
        for (const seg of segs) {
          if (this.db.get(`SELECT 1 FROM sessions WHERE sdk_session_id=? AND id NOT IN ${list}`, seg.nid)) {
            native.push({ session: s.id, runtime: seg.runtime, files: [], dirs: [], unresolved: `S-${s.id}: native session ${seg.nid} is also used by a session that is kept; left alone` });
            continue;
          }
          const a = seg.account === null ? undefined : this.db.get<Account>('SELECT * FROM accounts WHERE name=?', seg.account);
          if (seg.account !== null && !a) {
            native.push({ session: s.id, runtime: seg.runtime, files: [], dirs: [], unresolved: `S-${s.id}: native session ${seg.nid} ran under account "${seg.account}", which no longer exists; its transcript location is unknown` });
            continue;
          }
          native.push(nativeTranscriptTargets({ id: s.id, runtime: seg.runtime, sdk_session_id: seg.nid, home_dir: s.home_dir }, a?.kind === 'config_dir' ? a.value : undefined));
        }
      }

      // One stub session holds what other records link to: cost (ledger), command results, decisions, vault items, origins.
      let stub: number | null = null;
      const linked = ids.length && ['ledger', 'command_results', 'requests', 'vault'].some(t => this.db.get(`SELECT 1 FROM ${t} WHERE session_id IN ${list}`))
        || ids.length && !!this.db.get(`SELECT 1 FROM tickets WHERE origin_session_id IN ${list}`)
        || ids.length && !!this.db.get(`SELECT 1 FROM events WHERE entity_type='session' AND entity_id IN ${list} AND type<>'session.input'`);
      if (linked) {
        const totals = this.db.get<{ turns: number; cost: number; first: string }>(`SELECT COALESCE(SUM(turns),0) turns, COALESCE(SUM(cost_usd),0) cost, MIN(created_at) first FROM sessions WHERE id IN ${list}`)!;
        stub = this.db.insertSession(`INSERT INTO sessions (staff_id,status,turns,cost_usd,summary,created_at,updated_at,ended_at) VALUES (?,?,?,?,?,?,?,?)`,
          id, 'done', totals.turns, totals.cost, `Sessions of a deleted worker (${ids.length}); their transcripts were deleted.`, totals.first ?? at, at, at);
        for (const t of ['ledger', 'command_results', 'requests', 'vault']) this.db.run(`UPDATE ${t} SET session_id=? WHERE session_id IN ${list}`, stub);
        this.db.run(`UPDATE tickets SET origin_session_id=? WHERE origin_session_id IN ${list}`, stub);
        // Their session events stay as history on the stub, minus what could quote a prompt (summaries of failures and handovers, payloads).
        this.db.run(`UPDATE events SET entity_id=?, summary='A deleted worker''s session: '||type, payload='{}' WHERE entity_type='session' AND entity_id IN ${list} AND type<>'session.input'`, stub);
      }
      // What a person typed into their session is transcript content: gone, with its notices.
      const typed = this.db.all<{ id: number }>(`SELECT id FROM events WHERE entity_type='session' AND entity_id IN ${list} AND type='session.input'`).map(e => e.id);
      if (typed.length) { this.db.run(`DELETE FROM notices WHERE event_id IN (${typed.join(',')})`); this.db.run(`DELETE FROM events WHERE id IN (${typed.join(',')})`); }

      const count = (sql: string, ...args: (string | number)[]) => this.db.run(sql, ...args).changes;
      const removed = {
        sessions: ids.length,
        notices: count(`DELETE FROM notices WHERE staff_id=? OR claimed_session IN ${list}`, id),
        subscriptions: count('DELETE FROM subscriptions WHERE staff_id=?', id),
        context: count("DELETE FROM context WHERE owner_type='staff' AND owner_id=?", id),
        rest_notes: count(`DELETE FROM rest_notes WHERE staff_id=? OR session_id IN ${list}`, id),
        seats: count('DELETE FROM seats WHERE staff_id=?', id),
        native_threads: count('DELETE FROM native_threads WHERE staff_id=?', id),
        expertise: count("DELETE FROM taggings WHERE entity_type='staff' AND entity_id=?", id),
      };
      // Retired workers who reported to them fall back to their position's line rather than to a tombstone.
      this.db.run("UPDATE staff SET manager_id=NULL WHERE manager_id=? AND id<>?", id, id);
      this.db.run(`DELETE FROM sessions WHERE id IN ${list}`);
      const tombstone = DELETED_HANDLE_PREFIX + id;
      this.db.run('INSERT INTO reserved_handles (handle,staff_id,reserved_at) VALUES (?,?,?)', who.handle, id, at);
      this.db.run(`UPDATE staff SET handle=?, name=?, name_custom=1, persona=NULL, model=NULL, account_id=NULL, manager_id=NULL, broadcast_wake=0, start_error=NULL, start_error_at=NULL, deleted_at=? WHERE id=?`,
        tombstone, DELETED_WORKER_NAME, at, id);
      // Quiet audit: who did it and how much went, no content (C-754 #6501).
      this.emit({ type: 'staff.deleted', entity: ['staff', id], actor: by,
        summary: `@${me.handle} ${retiredNow ? 'retired and deleted' : 'deleted the records of retired'} worker @${who.handle} (now @${tombstone}): ${ids.length} session${ids.length === 1 ? '' : 's'} and their transcripts.`,
        payload: { ...removed, stub_session: stub } });
      return { id, handle: who.handle, tombstone, stub, sessions, native, removed, retiredNow };
    });

    // After commit: files cannot roll back, so a failure here is reported, never undone. Homes only inside the homes folder.
    let files = 0; const failed: string[] = [], unresolved: string[] = [];
    const attempt = (what: string, fn: () => boolean | void) => { try { if (fn() !== false) files++; } catch (e) { failed.push(`${what}: ${(e as Error).message}`); } };
    for (const s of plan.sessions) {
      records.forgetRecord(s.id);
      for (const f of [records.recordPath(s.id), records.compressedPath(s.id), records.livePath(s.id), join(this.context.logsDir, `S-${s.id}.log`)])
        if (existsSync(f)) attempt(f, () => rmSync(f, { force: true }));
      const home = s.home_dir;
      if (home) attempt(home, () => {
        if (!existsSync(home) && !lstatSync(home, { throwIfNoEntry: false })) return false;
        // A prune that fails stays recorded and the host sweep retries it; it is reported here too.
        const removal = removeHomeTree(this, home, this.context.homesDir, trustedRepoRoots(this));
        failed.push(...removal.pruneFailed.map(f => `git worktree prune ${f} (retried by the host)`));
      });
    }
    for (const t of plan.native) {
      if (t.unresolved) unresolved.push(t.unresolved);
      const r = removeNativeTargets(t); files += r.removed; failed.push(...r.failed);
    }
    // What is left on disk is retained where an operator can find it (paths only, no content), not just shown once.
    if (failed.length || unresolved.length)
      this.emit({ type: 'staff.delete_incomplete', entity: ['staff', plan.id], actor: by,
        summary: `Deleting the records of @${plan.handle} left ${failed.length} file${failed.length === 1 ? '' : 's'} in place and ${unresolved.length} native transcript${unresolved.length === 1 ? '' : 's'} unresolved. Remove them by hand after checking each path; deleting again is not possible.`,
        payload: { files_failed: failed, native_unresolved: unresolved } });
    return { deleted: '@' + plan.handle, ...(plan.retiredNow ? { retired_first: true } : {}), now_shown_as: DELETED_WORKER_NAME, tombstone: '@' + plan.tombstone, sessions_deleted: plan.sessions.length,
      stub_session: plan.stub ? `S-${plan.stub}` : null, removed: plan.removed, files_removed: files,
      ...(failed.length ? { files_failed: failed } : {}), ...(unresolved.length ? { native_unresolved: unresolved } : {}),
      ...(failed.length || unresolved.length ? { recovery: 'The records are deleted; deleting again is not possible. Check each listed path and remove it by hand if it belongs to this worker (a link: remove the link itself, never its target). The list is kept in the staff.delete_incomplete event.' } : {}) };
  }

  /** Queue a prompt for an agent: continues their live session if there is one, else starts a new one. */
  /** conversations: those whose notices are in this prompt, so the turn that answers it is charged to them (T-41). */
  /** wake (T-281): why, merged into the pending prompt's causes and recorded on the ledger row of the turn that answers it. */
  queuePrompt(staffId: number, prompt: string, opts: { ticket_id?: number; position?: string; conversations?: number[]; effort?: string | null; wake?: WakeCause[] } = {}): number {
    return this.db.tx(() => {
      const s = this.staff(staffId);
      if (s.kind !== 'agent') fail(`@${s.handle} is a human; message them in a conversation instead.`);
      if (s.status === 'retired') fail(`@${s.handle} is retired and cannot queue a session.`);
      const live = this.activeSession(staffId);
      const wake: WakeCause[] = opts.wake?.length ? opts.wake : ['other'];
      if (live) {
        // a running session keeps running: the prompt waits on it and is delivered as its next turn
        const convs = [...new Set([...JSON.parse(live.prompt_convs || '[]') as number[], ...(opts.conversations ?? [])])];
        this.db.run(`UPDATE sessions SET status=CASE WHEN status='running' THEN 'running' ELSE 'queued' END, prompt=?, prompt_convs=?, prompt_wake=?, updated_at=? WHERE id=?`,
          live.prompt ? `${live.prompt}\n\n${prompt}` : prompt, JSON.stringify(convs), mergeWake(live.prompt ? live.prompt_wake : null, wake), now(), live.id);
        return live.id;
      }
      const pos = opts.position ? this.position(opts.position) : this.seatsOf(staffId)[0];
      const selection = this.selectForNewSession(s, pos);
      const id = this.insertQueuedSession(s, pos, prompt, opts);
      if (selection?.choice) {
        const c = selection.choice;
        this.db.run('UPDATE sessions SET account_id=?, model=?, runtime=? WHERE id=?', c.account.id, c.model, this.runtimeOf(c.account), id);
        if (c.model === null || selection.explicit)
          this.setSwitchState(id, { ...(c.model === null ? { backend_default: true as const } : {}), ...(selection.explicit ? { explicit: true as const } : {}) });
        this.emitSelected(id, staffId, selection);
      }
      if (opts.effort != null) {
        const queued = this.session(id), execution = this.sourceExecution(queued);
        const account = execution.account_id ? this.account(execution.account_id) : null;
        this.checkEffort(account, execution.model, opts.effort, execution.runtime, this.switchState(queued).backend_default);
        this.db.run('UPDATE sessions SET effort=? WHERE id=?', opts.effort, id);
      }
      return id;
    });
  }

  private insertQueuedSession(s: Staff, pos: Position | undefined, prompt: string,
    opts: { conversations?: number[]; wake?: WakeCause[]; ticket_id?: number } = {}): number {
    const id = this.db.insertSession(`INSERT INTO sessions (staff_id,position_id,status,prompt,prompt_convs,prompt_wake,ticket_id,role_workdir_ids,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      s.id, pos?.id ?? null, 'queued', prompt, JSON.stringify([...new Set(opts.conversations ?? [])]), mergeWake(['start'], opts.wake ?? []), opts.ticket_id ?? null,
      this.snapshotRoleWorkdirs(pos?.id ?? null), now(), now());
    // A queued session supersedes any earlier start failure.
    if (s.start_error !== null) this.db.run('UPDATE staff SET start_error=NULL, start_error_at=NULL WHERE id=?', s.id);
    return id;
  }

  private emitSelected(id: number, staffId: number, selection: Selection) {
    const c = selection.choice!;
    this.emit({ type: 'session.selected', entity: ['session', id], actor: staffId,
      summary: `S-${id}: ${selection.explicit ? 'uses' : 'selected'} ${c.model ?? 'the provider default'} on ${c.account.name}. ${selection.reason}`,
      payload: { account: c.account.name, account_id: c.account.id, model: c.model, runtime: this.runtimeOf(c.account), ...(selection.explicit ? { explicit: true } : {}),
        reason: selection.reason, quota: c.quota, used_pct: c.used_pct, resets_at: c.resets_at,
        pace: c.pace, score: c.score, weekly: c.weekly,
        checked_at: c.checked_at, compatibility: c.compatibility, excluded: selection.excluded, considered: selection.considered } });
  }

  /**
   * The account/model a new session of this person would get: their own account|model pair as chosen, else role selection for
   * a seated person, nothing (resolved at run time) for a seatless one. Throws RoleAccountUnavailableError when nothing eligible
   * remains or the pair cannot run.
   */
  private selectForNewSession(s: Staff, pos: Position | undefined, excludeAccount?: number): Selection | undefined {
      let selection: Selection | undefined;
      // T-234: a disabled account is never selected; an explicit setting naming one fails visibly instead of being remapped.
      const refusal = this.runtimeAccountRefusal(s, pos);
      if (refusal && (!pos || s.account_id)) throw new RoleAccountUnavailableError(`cannot start @${s.handle}${pos ? ` in ${pos.slug}` : ''}: ${refusal}`);
      if (pos && s.account_id && s.model) return this.explicitSelection(s, pos, this.account(s.account_id), s.model);
      if (pos) {
        const { pairs, models } = this.roleModelChoices(pos);
        const accounts = this.accounts().filter(account => (!s.account_id || account.id === s.account_id) && account.id !== excludeAccount);
        const defaultPair = (account: Account) => ({ account_id: account.id, model: this.roleAccountDefault(account) });
        const explicitPairs = pairs.flatMap<{ account_id: number; model: string | null }>(pair => {
          if (pair.model) return [pair];
          const account = accounts.find(account => account.id === pair.account_id);
          return account ? [defaultPair(account)] : [];
        });
        const roleChoices = pairs.length || models.length
          ? [...explicitPairs, ...models]
          : accounts.map(defaultPair);
        // T-222: the agent's own model/account setting is always used. Role choices are only the defaults
        // for an agent with no setting of its own; they never restrict an explicit one.
        // When the role also lists the agent's model, its listed accounts for that model are preferred.
        const onAccount = (entry: string | { account_id: number }) => !s.account_id || typeof entry === 'string' || entry.account_id === s.account_id;
        const modelOf = (entry: string | { model: string | null }) => typeof entry === 'string' ? entry : entry.model;
        const listed = s.model ? roleChoices.filter(entry => modelOf(entry) === s.model && onAccount(entry)) : [];
        const matching = s.model
          ? listed.length ? listed : accounts.map(account => ({ account_id: account.id, model: s.model }))
          : s.account_id && !roleChoices.some(onAccount)
            ? accounts.map(defaultPair)
            : roleChoices;
        const active = new Map<number, number>();
        for (const live of this.db.all<Session>(`SELECT * FROM sessions WHERE status IN ('queued','running','idle')`)) {
          const person = this.staff(live.staff_id);
          const account = live.account_id ?? this.runtimeFor(person, live.position_id ? this.position(live.position_id) : undefined).account?.id ?? this.defaultAccount()?.id;
          if (account) active.set(account, (active.get(account) ?? 0) + 1);
        }
        selection = selectWorker(matching, accounts, active, Date.now(), true);
        if (!selection.choice) {
          const exclusions = selection.excluded.map(x => `${x.account}/${x.model ?? 'provider default'}: ${x.reason}`).join('; ');
          const detail = exclusions || (s.account_id || s.model
            ? 'the requested account or model has no eligible match in this role'
            : pairs.length || models.length ? 'no accounts for the configured models' : 'no account reports an available default model');
          throw new RoleAccountUnavailableError(`${selection.reason} for ${pos.slug}: ${detail}`);
        }
      }
      return selection;
  }

  /**
   * A seated person's own account|model pair is one explicit choice: used exactly as chosen, outside the role's list and without
   * quota ranking. A held or exhausted account is not a reason to refuse it; the host waits on that account (Host.tick). Only what
   * proves the pair cannot run refuses it: a model of another provider, or a reading no older than WORKER_USAGE_MAX_AGE_MS that
   * shows the account signed out or a successful model list without the model. Missing or stale readings never refuse.
   */
  private explicitSelection(s: Staff, pos: Position, account: Account, model: string): Selection {
    const cannot = (why: string) => new RoleAccountUnavailableError(`cannot start @${s.handle} in ${pos.slug} on ${model} with ${account.name}: ${why}`);
    const noRuntime = noRuntimeReason(account);
    if (noRuntime) throw cannot(noRuntime);
    if (!this.offers(account, model)) throw cannot(account.provider === 'gemini' ? `${model} is not a model this account offers` : `${model} is not a ${account.provider} model; choose a model this account offers`);
    // Only a current reading (successful or not) proves the pair cannot run; an old one may predate a sign-in or a new model.
    const u = freshReading(account) ?? {};
    if (u.ok === false && u.error === 'Not signed in') throw cannot(`account ${account.name} is not signed in; sign it in or choose another account`);
    if (u.ok === true && Array.isArray(u.models) && u.models.length && !u.models.some((m: any) => m?.id === model))
      throw cannot(`${account.name}'s current model list does not include ${model}; choose a model it offers`);
    const reason = `Account and model chosen for @${s.handle}; used as chosen, without automatic selection. A held or exhausted account makes it wait`;
    let last: any = {};
    try { last = JSON.parse(account.usage_json ?? 'null') ?? {}; } catch { /* unread usage proves nothing */ }
    const checked = Date.parse(last.checked_at);
    return { explicit: true, reason, excluded: [], considered: [],
      choice: { account, model, order: 0, compatibility: last.ok === true && Array.isArray(last.models) && last.models.some((m: any) => m?.id === model) ? 'reported' : 'unknown',
        quota: 'unknown', note: 'explicit choice', used_pct: null, resets_at: null, checked_at: Number.isFinite(checked) ? new Date(checked).toISOString() : null,
        active: 0, pace: null, score: null, weekly: [] } };
  }

  /** T-222: record why the host could not start an agent, for the agent page. Cleared by queuePrompt's next new session. */
  recordStartFailure(staffId: number, reason: string) {
    this.db.run('UPDATE staff SET start_error=?, start_error_at=? WHERE id=? AND start_error IS NOT ?', reason, now(), staffId, reason);
  }

  private snapshotRoleWorkdirs(positionId: number | null): string {
    return JSON.stringify(this.positionWorkdirs(positionId).map(grant => grant.id));
  }

  // Only the original grants still present on the role apply. Removing and then
  // re-adding the same path creates a new grant for future sessions.
  sessionRoleWorkdirs(session: Session): string[] {
    if (!session.position_id || !session.role_workdir_ids || session.role_workdir_ids === '[]') return [];
    const original = new Set<number>(JSON.parse(session.role_workdir_ids));
    return this.positionWorkdirs(session.position_id).filter(grant => original.has(grant.id)).map(grant => grant.path);
  }

  // ───────────────────────────── switching and handover (T-7) ─────────────────────────────

  switchState(s: Pick<Session, 'switch_json'>): SwitchState { try { return s.switch_json ? JSON.parse(s.switch_json) : {}; } catch { return {}; } }
  setSwitchState(sessionId: number, st: SwitchState) {
    const keep = Object.fromEntries(Object.entries(st).filter(([, v]) => v !== undefined));
    this.db.run('UPDATE sessions SET switch_json=? WHERE id=?', Object.keys(keep).length ? JSON.stringify(keep) : null, sessionId);
  }

  /** A session named by S-n, or an agent's live session by handle. */
  sessionRef(ref: string | number): Session {
    const r = String(ref).trim();
    if (/^@?[a-z][\w-]*$/i.test(r) && !/^S-\d+$/i.test(r)) {
      const live = this.activeSession(this.staff(r.replace(/^@/, '')).id);
      return live ?? fail(`@${r.replace(/^@/, '')} has no live session.`);
    }
    return this.session(parseId(r));
  }

  /** Who may change how a session runs: a human, the agent's own managers, or the agent itself. */
  private mayDirect(by: number, s: Session) {
    const me = this.staff(by), who = this.staff(s.staff_id);
    if (me.kind === 'human' || me.id === who.id || this.managersOf(who).some(m => m.id === me.id)) return;
    fail(`Only a human, @${who.handle} or their manager can change how S-${s.id} runs.`);
  }

  /** The target of a switch or handover: an account (by name) and a model ("default" = the account's own default). */
  private target(model?: string, account?: string): { model?: string | null; account_id?: number; provider?: Runtime; described: string } {
    const acct = account ? this.account(account) : undefined;
    if (acct && !isRunnable(acct)) fail(`Account ${acct.name} cannot run agent sessions: ${noRuntimeReason(acct)}.`);
    const m = model === undefined ? undefined : model === '' || model === 'default' ? null : model;
    // Catalogued IDs need not follow a naming convention. Unknown IDs are not evidence of a provider.
    // With an account named, its own catalogue decides (Antigravity serves claude-* IDs too); otherwise the catalogues across accounts.
    const known = m ? (acct?.provider === 'gemini' ? (this.offers(acct, m) ? 'gemini' : fail(`${m} is not a model ${acct.name} offers.`)) : this.modelProvider(m, !!acct)) : undefined;
    if (acct && known && acct.provider !== known) fail(`${m} is not a ${acct.provider} model.`);
    if (m && !acct && !known) fail(`The provider for ${m} is unknown; name an account explicitly.`);
    const provider = (acct?.provider ?? known) as Runtime | undefined;
    return { ...(m !== undefined ? { model: m } : {}), ...(acct ? { account_id: acct.id } : {}), provider,
      described: [m === null ? 'the account default model' : m, acct ? `on ${acct.name}` : ''].filter(Boolean).join(' ') || 'the same model' };
  }

  /**
   * The provider a model ID belongs to, from the account catalogues first, else its name; undefined when unknown or ambiguous.
   * A model only catalogue-only accounts list is still evidence: it is refused, never read as Codex's by name. A model several
   * providers' accounts run (a Claude ID served through Antigravity) is ambiguous: name the account.
   */
  private modelProvider(model: string, withoutGemini = false): Runtime | undefined {
    const listing = this.accounts().filter(a => !(withoutGemini && a.provider === 'gemini') && this.accountView(a).usage?.models?.some(x => x.id === model));
    const runnable = [...new Set(listing.filter(a => isRunnable(a)).map(a => a.provider as Runtime))];
    if (runnable.length) return runnable.length === 1 ? runnable[0] : undefined;
    if (listing.length) fail(`${model} is listed only by ${listing.map(a => a.name).join(', ')}, which cannot run agent sessions: ${noRuntimeReason(listing[0])}.`);
    const named = providerByName(model);
    return named && isRuntime(named) ? named : undefined;
  }

  /** Fixed settings of a source that ran, or the effective defaults of one still awaiting its first turn. */
  private sourceExecution(s: Session) {
    if (s.runtime) return { runtime: s.runtime, model: s.model, account_id: s.account_id };
    const rt = this.runtimeFor(this.staff(s.staff_id), s.position_id ? this.position(s.position_id) : undefined);
    return { runtime: rt.provider, model: rt.model, account_id: (rt.account ?? this.defaultAccount())?.id ?? null };
  }

  quotaModel(runtime: Runtime | null, model: string | null, backendDefault?: boolean): string | null {
    return model ?? (runtime === 'claude' && !backendDefault ? process.env.HARNESS_MODEL ?? null : null);
  }

  /** The account and model the next turn would use, including the target of a pending switch. */
  dispatchTarget(s: Session): { account: Account | null; model: string | null } {
    const st = this.switchState(s), pending = st.pending;
    if (pending) {
      try {
        const target = this.resolveSessionTarget(s, pending);
        const backendDefault = pending.model === null || (pending.model === undefined && target.account?.id === s.account_id && st.backend_default);
        return { account: target.account, model: this.quotaModel(target.runtime, target.model, backendDefault) };
      }
      catch { /* applySwitch reports an invalid target when the turn starts */ }
    }
    const source = this.sourceExecution(s);
    return { account: source.account_id ? this.account(source.account_id) : this.defaultAccount() ?? null,
      model: this.quotaModel(source.runtime, source.model, st.backend_default) };
  }

  /** Resolve and validate a stored target against the execution settings in force now, before lifecycle writes. */
  resolveSessionTarget(s: Session, target: { model?: string | null; account_id?: number }) {
    const source = this.sourceExecution(s), explicit = target.account_id ? this.account(target.account_id) : null;
    const requested = this.target(target.model === null ? 'default' : target.model, explicit?.name);
    if (target.model && !explicit && requested.provider && requested.provider !== source.runtime)
      fail(`${target.model} is not a ${source.runtime} model. To move S-${s.id} to ${requested.provider}, name a ${requested.provider} account too.`);
    // T-234 (C-741): naming a disabled account is refused. A session pinned to one may still switch model in place (the
    // session itself finishes on its sign-in); a handover successor is reselected instead of inheriting it (handOver).
    if (explicit) this.enabledAccount(explicit.id);
    const account = explicit ?? (source.account_id ? this.account(source.account_id) : this.defaultAccount()) ?? null;
    const runtime = account ? this.runtimeOf(account) : source.runtime;
    let model = target.model !== undefined ? target.model : runtime === source.runtime ? source.model : null;
    if (account && isAgySignIn(account) && (model == null || (target.model === undefined && !this.offers(account, model))))
      model = this.roleAccountDefault(account);
    const resolved = this.target(model === null ? 'default' : model, account?.name);
    if (resolved.provider && resolved.provider !== runtime) fail(`${model} is not a ${runtime} model.`);
    return { runtime, model, account };
  }

  /** A final provider boundary check never substitutes a different execution tuple. Unknown models need an explicit account. */
  validateSessionExecution(s: Session) {
    const account = s.account_id ? this.account(s.account_id) : this.defaultAccount();
    const runtime = s.runtime ?? this.sourceExecution(s).runtime;
    if (account && account.provider !== runtime) fail(`S-${s.id} uses ${runtime}, but account ${account.name} belongs to ${account.provider}.`);
    if (account?.parent_account_id && !s.model && !s.import_pending) fail(`Choose a model for ${account.name} or refresh its catalogue before starting.`);
    const target = this.target(s.model === null ? 'default' : s.model, account?.name);
    if (target.provider && target.provider !== runtime) fail(`${s.model} is not a ${runtime} model.`);
  }

  /** A Gemini session created before ACP recording may have no history to carry outside its sign-in. */
  swapRefusal(s: Session, target: { runtime: Runtime; account: Account | null }): string | null {
    // A running turn can still populate the record before the switch applies. The host checks again then.
    if (s.runtime !== 'gemini' || !s.sdk_session_id || s.status === 'running' || this.keepsAgySession(s, target)) return null;
    return recordsFor(this.context).history(s.id, s.sdk_session_id).length ? null
      : 'this Gemini session has no recorded history to carry over; use session_handover to continue from a brief';
  }

  keepsAgySession(s: Session, target: { runtime: Runtime; account: Account | null }): boolean {
    return s.runtime === 'gemini' && target.runtime === 'gemini' && !!s.account_id && !!target.account
      && signInKey(this.account(s.account_id)) === signInKey(target.account);
  }

  /** Queue a model/account change for the next turn, keeping the Headcount session. */
  requestSwitch(by: number, ref: string | number, opts: { model?: string; account?: string; effort?: string | null }): string {
    const s = this.sessionRef(ref);
    this.mayDirect(by, s);
    if (!['queued', 'running', 'idle'].includes(s.status)) fail(`S-${s.id} is ${s.status}; only a live session can switch.`);
    if (opts.model === undefined && !opts.account) fail('Name a model, an account, or both.');
    const t = this.target(opts.model, opts.account);
    const target = this.resolveSessionTarget(s, t);
    const refused = this.swapRefusal(s, target);
    if (refused) fail(refused);
    this.checkEffort(target.account, target.model, opts.effort, target.runtime, t.model === null);
    const st = this.switchState(s);
    // Asking for exactly what the session runs now, while a swap waits, means "stay as you are": drop the swap instead of
    // queuing a second one that changes nothing.
    const source = this.sourceExecution(s);
    this.dropHandover(s, st, by);   // the newer request replaces a handover still waiting for its brief
    if (st.pending && target.runtime === source.runtime && (target.account?.id ?? null) === (source.account_id ?? null)
      && target.model === source.model && (opts.effort ?? null) === (s.effort ?? null))
      return `S-${s.id} already runs on ${t.described}. ${this.dropPendingSwitch(by, this.session(s.id))}`;
    st.pending = { model: t.model, account_id: t.account_id, effort: opts.effort ?? null, by, at: now() };
    this.setSwitchState(s.id, st);
    const who = this.staff(s.staff_id), me = this.staff(by);
    this.emit({ type: 'session.switch_requested', entity: ['session', s.id], actor: by, notify: this.managersOf(who).map(m => m.id).filter(id => id !== by),
      summary: `@${me.handle} asked S-${s.id} (@${who.handle}) to switch to ${t.described}` });
    const context = s.sdk_session_id && this.keepsAgySession(s, target) ? 'It resumes the same Antigravity session with its conversation context.'
      : target.runtime === 'gemini' ? 'Earlier history is carried into the first prompt. Older exchanges may need to be read from the record.'
      : 'Its history goes with it. The first turn on the new model may need to read that history uncached.';
    return `S-${s.id} switches to ${t.described} when its next turn starts${s.status === 'running' ? ' (the turn in progress finishes first)' : ''}. ${context}`;
  }

  /**
   * Withdraw a model/account swap that is queued but not yet applied, or a handover still waiting for its brief, so the session's
   * next turn runs as it does now. The same people who may ask for one may cancel it. One already applied is past cancelling.
   */
  cancelSwitch(by: number, ref: string | number): string {
    return this.db.tx(() => {
      const s = this.sessionRef(ref);
      this.mayDirect(by, s);
      if (!['queued', 'running', 'idle'].includes(s.status)) fail(`S-${s.id} is ${s.status}; only a live session has a swap to cancel.`);
      const st = this.switchState(s);
      if (!st.pending && !st.handover) fail(`S-${s.id} has no pending model swap or handover to cancel.`);
      const handover = this.dropHandover(s, st, by);
      return [handover, st.pending ? this.dropPendingSwitch(by, this.session(s.id)) : ''].filter(Boolean).join(' ');
    });
  }

  /**
   * Stop the turn a session is running now. The host aborts the runtime at its next tick and the session lands idle: the turn
   * is not retried and the agent is not paused, so its runtime session carries on from there with the next message. Anything
   * queued for the session meanwhile is kept and waits for that message. The same people who may switch a session may stop it.
   */
  interruptTurn(by: number, ref: string | number, expectedTurns?: number): string {
    return this.db.tx(() => {
      const s = this.sessionRef(ref);
      this.mayDirect(by, s);
      if (s.status !== 'running') fail(`S-${s.id} is ${s.status}; only a running turn can be stopped.`);
      if (s.end_requested) fail('The session is already ending.');
      if (expectedTurns !== undefined && expectedTurns !== s.turns) fail('That turn has already ended.');
      if (s.interrupt_by) return `S-${s.id}'s turn is already being stopped.`;
      this.db.run('UPDATE sessions SET interrupt_by=? WHERE id=?', by, s.id);
      const who = this.staff(s.staff_id), me = this.staff(by);
      this.emit({ type: 'session.interrupt_requested', entity: ['session', s.id], actor: by, notify: this.managersOf(who).map(m => m.id).filter(id => id !== by),
        summary: `@${me.handle} asked to stop S-${s.id}'s (@${who.handle}) turn in progress` });
      return `Stopping S-${s.id}'s turn. The session goes idle and carries on from there with the next message.`;
    });
  }

  /** Withdraw a handover still waiting for its brief, with the prompt that asked for it. Updates st in place and in the database. */
  private dropHandover(s: Session, st: SwitchState, by: number): string {
    const ho = st.handover;
    if (!ho) return '';
    delete st.handover;
    this.setSwitchState(s.id, st);
    const who = this.staff(s.staff_id), me = this.staff(by);
    const asked = this.withdrawAsk(s.id, ho.ask);
    // The agent may be writing the brief now.
    if (!asked && s.status === 'running' && who.id !== by)
      this.queuePrompt(who.id, `[Handover cancelled by @${me.handle}] Do not call handover_give. Carry on with your work in this session.`, { wake: ['handover'] });
    this.emit({ type: 'session.handover_cancelled', entity: ['session', s.id], actor: by, notify: this.managersOf(who).map(m => m.id).filter(id => id !== by),
      summary: `@${me.handle} cancelled S-${s.id}'s (@${who.handle}) handover` });
    return `Cancelled S-${s.id}'s handover; it carries on in this session.`;
  }

  /** Take a brief request back out of a session's waiting input. True if it was still there. */
  private withdrawAsk(sessionId: number, ask?: string): boolean {
    const s = this.session(sessionId);
    if (!ask || !s.prompt?.includes(ask)) return false;
    const rest = s.prompt.replace(ask, '').replace(/\n{3,}/g, '\n\n').trim() || null;
    // Queued for nothing but the request, it goes back to idle.
    this.db.run('UPDATE sessions SET prompt=?, status=? WHERE id=?', rest, !rest && s.status === 'queued' && s.sdk_session_id ? 'idle' : s.status, sessionId);
    return true;
  }

  private dropPendingSwitch(by: number, s: Session): string {
    const st = this.switchState(s), p = st.pending!;
    this.setSwitchState(s.id, { ...st, pending: undefined });
    const who = this.staff(s.staff_id), me = this.staff(by);
    const to = [p.model === null ? 'the account default model' : p.model ?? (p.account_id ? 'the same model' : ''),
      p.account_id ? `on ${this.account(p.account_id).name}` : ''].filter(Boolean).join(' ');
    this.emit({ type: 'session.switch_cancelled', entity: ['session', s.id], actor: by, notify: this.managersOf(who).map(m => m.id).filter(id => id !== by),
      summary: `@${me.handle} cancelled S-${s.id}'s (@${who.handle}) pending swap to ${to}` });
    const again = p.auto ? ' Its role moved it off an exhausted account; while that account stays out, the role may queue a move again.' : '';
    return `Cancelled S-${s.id}'s pending swap to ${to}; its next turn runs on the model and account it uses now.${again}`;
  }

  /**
   * Ask a session to hand over to a fresh one (cheap: the new session starts from a brief, not the whole history). The agent is
   * asked to write the brief and give it with handover_give; the new session starts on the target model with that brief and can
   * read the old session's record for detail. An agent whose account has no quota left cannot write one, so the host does: at
   * once here, or in migrateExhausted if the account runs out before the brief is given.
   */
  requestHandover(by: number, ref: string | number, opts: { model?: string; account?: string; effort?: string | null; note?: string }): string {
    return this.db.tx(() => {
      const s = this.sessionRef(ref);
      this.mayDirect(by, s);
      if (!['queued', 'running', 'idle'].includes(s.status)) fail(`S-${s.id} is ${s.status}; only a live session can hand over.`);
      const t = this.target(opts.model, opts.account), me = this.staff(by), who = this.staff(s.staff_id);
      const target = this.resolveSessionTarget(s, t);
      this.checkEffort(target.account, target.model, opts.effort, target.runtime, t.model === null);
      const st = this.switchState(s);
      this.withdrawAsk(s.id, st.handover?.ask);
      const ask = `[Handover requested by @${me.handle}] Hand your work over to a fresh session of yourself on ${t.described}. ${opts.note ? `Note: ${opts.note}\n` : ''}${HANDOVER_ASK}`;
      st.handover = { model: t.model, account_id: t.account_id, effort: opts.effort ?? null, by, note: opts.note, ...(who.id !== by ? { ask } : {}) };
      this.setSwitchState(s.id, st);
      const source = this.sourceExecution(s), from = source.account_id ? this.account(source.account_id) : null;
      const sourceModel = this.quotaModel(source.runtime, source.model, st.backend_default);
      const hold = this.accountPause(from, sourceModel), known = from && !hold ? knownExhaustion(from, sourceModel) : null;
      if (from && (hold || known) && s.status !== 'running' && target.account?.id !== from.id) {
        const to = this.exhaustedHandover(this.session(s.id), from, hold ?? { reason: `${known!.key} used up`, until: known!.resets_at ?? undefined });
        return `S-${s.id}'s account ${from.name} is out of quota, so @${who.handle} cannot write a brief. Handed over to S-${to.session} on ${to.to} with a host-written one.`;
      }
      if (who.id !== by) this.queuePrompt(who.id, ask, { wake: ['handover'] });
      this.emit({ type: 'session.handover_requested', entity: ['session', s.id], actor: by, notify: this.managersOf(who).map(m => m.id).filter(id => id !== by),
        summary: `@${me.handle} asked @${who.handle} (S-${s.id}) to hand over to ${t.described}` });
      return who.id === by ? `Write your brief and call handover_give. ${HANDOVER_ASK}` : `Asked @${who.handle} to hand over S-${s.id} to ${t.described}. A new session starts when they give their brief.`;
    });
  }

  /**
   * Queued work whose account ran out follows its role's exhaustion setting. The host calls this at dispatch, only for a queued
   * session it is not running, so a turn is never cut. The work waits on its account when the role is off, when the person set
   * their own account, when the account and model are pinned, or when someone already asked for a switch or handover. Otherwise
   * the role's normal selection runs without the exhausted account, and with nothing eligible the work waits. swap queues a
   * switch that applySwitch makes at the next turn start. handover starts a fresh session of the same agent from a host-written
   * brief and closes this one in the same transaction, so the two can never both run. A handover someone asked for goes ahead
   * the same way, whatever the role's setting.
   */
  migrateExhausted(sessionId: number, exhausted: { account_id: number; reason: string; until?: string }): MigrationOutcome {
    return this.db.tx((): MigrationOutcome => {
      const s = this.session(sessionId);
      if (s.status !== 'queued' || s.end_requested || s.account_id !== exhausted.account_id) return { outcome: 'skip' };
      const asked = this.switchState(s).handover;
      if (asked && !asked.failure && asked.account_id && asked.account_id !== exhausted.account_id) {
        const { to, session } = this.exhaustedHandover(s, this.account(exhausted.account_id), exhausted);
        return { outcome: 'handover', to, session };
      }
      const pos = s.position_id ? this.position(s.position_id) : this.seatsOf(s.staff_id)[0];
      const mode = pos?.exhaustion_migration;
      if (!pos || (mode !== 'swap' && mode !== 'handover')) return { outcome: 'skip' };
      const me = this.staff(s.staff_id), st = this.switchState(s);
      if (st.pending || st.handover || st.live_handover || st.to_session) return { outcome: 'skip' };
      if (st.explicit) return { outcome: 'wait', reason: 'its account and model are pinned' };
      if (me.account_id) return { outcome: 'wait', reason: 'the agent\'s own account setting is kept' };
      const from = this.account(exhausted.account_id);
      let selection: Selection | undefined;
      try { selection = this.selectForNewSession(me, pos, from.id); }
      catch (e) { if (e instanceof RoleAccountUnavailableError) return { outcome: 'wait', reason: e.message }; throw e; }
      const c = selection?.choice;
      if (!selection || !c) return { outcome: 'wait', reason: `no eligible alternative (${selection?.excluded.map(x => `${x.account}${x.model ? ` ${x.model}` : ''}: ${x.reason}`).join('; ') || 'the role lists none'})` };
      const target = { model: c.model, account_id: c.account.id }, to = `${c.model ?? 'its default model'} on ${c.account.name}`;
      try { this.resolveSessionTarget(s, target); }
      catch (e) { if (e instanceof HarnessError) return { outcome: 'wait', reason: `${to} was refused: ${e.message}` }; throw e; }
      let next = s.id;
      const swapRefused = mode === 'swap' ? this.swapRefusal(s, this.resolveSessionTarget(s, target)) : null;
      if (swapRefused) return { outcome: 'wait', reason: `${to} cannot take this session in place: ${swapRefused}` };
      if (mode === 'swap') {
        this.setSwitchState(s.id, { ...st, pending: { ...target, effort: null, by: null, at: now(), auto: { reason: exhausted.reason, from: from.name } } });
      } else {
        this.setSwitchState(s.id, { ...st, handover: { ...target, effort: null, by: null } });
        next = this.handOver(s.id, this.exhaustionBrief(s, from, exhausted, to), true).to;
      }
      this.emitSelected(next, me.id, selection);
      this.emit({ type: 'session.migrated', entity: ['session', s.id], notify: this.managersOf(me).map(m => m.id),
        summary: `@${me.handle}'s account ${from.name} ran out (${exhausted.reason}). ${mode === 'swap' ? `S-${s.id} moves to ${to} at its next turn, keeping its history.` : `S-${s.id} handed over to S-${next} on ${to} with a host-written brief.`}`,
        payload: { mode, from_account: from.name, to_account: c.account.name, model: c.model, from_session: s.id, to_session: next, reason: exhausted.reason, until: exhausted.until ?? null } });
      return { outcome: mode, to, session: next };
    });
  }

  /** Carry out a requested handover whose session cannot write its brief, because its account has no quota left. */
  private exhaustedHandover(s: Session, from: Account, exhausted: { reason: string; until?: string }): { to: string; session: number } {
    return this.db.tx(() => {
      const ho = this.switchState(s).handover!;
      this.withdrawAsk(s.id, ho.ask);
      const { described } = this.target(ho.model === null ? 'default' : ho.model, ho.account_id ? this.account(ho.account_id).name : undefined);
      const brief = this.exhaustionBrief(s, from, exhausted, described, ho.by);
      return { to: described, session: this.handOver(s.id, brief, true).to };
    });
  }

  /** The last things said in a session, oldest first, for a successor whose brief the host writes. */
  private lastMessages(s: Session, count = 10, length = 1500): string {
    if (!s.sdk_session_id) return '';
    const said = recordsFor(this.context).history(s.id, s.sdk_session_id).flatMap(t => t.kind === 'text' && t.text.trim()
      && !(t.role === 'assistant' && quotaReply(t.text)) && !t.text.includes(HANDOVER_ASK) ? [t] : []).slice(-count);
    if (!said.length) return '';
    return `The last ${said.length} messages of that session, oldest first (tool calls left out). Input at the end with no reply after it was probably never acted on.\n\n`
      + said.map(t => `${t.role === 'user' ? '[to you]' : '[you]'} ${t.text.trim().length > length ? `${t.text.trim().slice(0, length)} [… cut]` : t.text.trim()}`).join('\n\n');
  }

  /** The brief for a handover the old session cannot write itself, since its account has no quota left. Facts only. */
  private exhaustionBrief(s: Session, from: Account, exhausted: { reason: string; until?: string }, to: string, by?: number | null): string {
    const t = s.ticket_id ? this.ticket(s.ticket_id) : null;
    return [
      `[Host-written brief. Your previous session S-${s.id} could not write its own: its account ${from.name} ran out of quota (${exhausted.reason})${exhausted.until ? `, until ${exhausted.until}` : ''}. ${by ? `@${this.staff(by).handle} asked for this handover` : 'Your role moves waiting work to another account when that happens'}, so you continue on ${to}.]`,
      t ? `Ticket: T-${t.id} "${t.title}" (${t.status})${t.now ? `. Now: ${t.now}` : ''}` : 'No ticket was attached to that session.',
      s.summary ? `Its last summary: ${s.summary}` : '',
      by && this.switchState(s).handover?.note ? `Their note: ${this.switchState(s).handover!.note}` : '',
      this.lastMessages(s),
      `Before acting, check the state of anything that session was in the middle of. Its full transcript is in S-${s.id}'s record: read the end of it with record_read if the above is not enough. Anything that was waiting for it follows.`,
    ].filter(Boolean).join('\n\n');
  }

  /**
   * The agent gives its handover brief: a new session of the same agent starts on the target with that brief (and anything
   * still waiting for the old one); the old session closes when its turn ends. The home directory carries over. Without a
   * requested handover this is a fresh start on the same model: a way to shed a long context.
   */
  handOver(sessionId: number, brief: string, hostWritten = false): { from: number; to: number; target?: string } {
    const result = this.db.tx((): { from: number; to: number; target?: string } | { error: string } => {
      const s = this.session(sessionId), me = this.staff(s.staff_id), st = this.switchState(s);
      if (st.to_session) fail(`S-${s.id} already handed over to S-${st.to_session}.`);
      if (st.live_handover) return this.giveLiveHandover(s, st, brief);
      // The successor runs elsewhere: the account's limit is not its concern.
      if (hostWritten && s.prompt) s.prompt = s.prompt.replace(LIMIT_RESUME, '').trim() || null;
      if (brief.trim().length < 80) fail('The brief is too short to work from. Cover where things stand, decisions and why, next steps, and the files and chats involved.');
      const ho = st.handover;
      let execution = this.sourceExecution(s), reselected: Selection | undefined;
      const rejected = (reason: string) => `Handover target rejected: ${reason} Request a fresh compatible target with session_handover before trying again; S-${s.id} stays active.`;
      if (ho?.failure) return { error: rejected(ho.failure) };
      try {
        this.resolveSessionTarget(s, ho ?? {});
        // T-234 (C-741): the successor is a new session. It never inherits a disabled account; with no account named it
        // gets the normal filtered selection (person, then role, then default), and fails only if nothing enabled remains.
        const inherited = !ho?.account_id && execution.account_id ? this.account(execution.account_id) : null;
        if (inherited?.disabled_at) {
          const pos = s.position_id ? this.position(s.position_id) : this.seatsOf(me.id)[0];
          reselected = this.selectForNewSession(me, pos);
          const c = reselected?.choice;
          const rt = c ? null : this.runtimeFor(me, pos), account = c?.account ?? rt!.account ?? this.defaultAccount();
          if (!account) throw new RoleAccountUnavailableError(`no enabled account for @${me.handle}`);
          execution = { runtime: this.runtimeOf(account), model: c ? c.model : rt!.model, account_id: account.id };
          const wanted = ho?.model ? this.target(ho.model, account.name) : undefined;   // a requested model must suit the new account
          if (wanted?.provider && wanted.provider !== account.provider) fail(`${ho!.model} is not a ${account.provider} model.`);
        }
      }
      catch (e) {
        const reason = (e as Error).message;
        if (!ho) throw e;
        // Commit the marker and notification together; retries cannot silently fall back or duplicate the failure.
        this.setSwitchState(s.id, { ...st, handover: { ...ho, failure: reason } });
        this.emit({ type: 'session.handover_failed', entity: ['session', s.id], urgent: true,
          notify: [...new Set([ho.by, ...this.managersOf(me).map(m => m.id)])],
          summary: `S-${s.id} (@${me.handle}) could not hand over: ${reason} Request a fresh compatible target; the source and waiting work remain.` });
        return { error: rejected(reason) };
      }
      const next: SwitchState = { from_session: s.id, backend_default: reselected ? (execution.model === null ? true : undefined) : st.backend_default,
        explicit: reselected ? reselected.explicit : st.explicit, ...(ho && (ho.model !== undefined || ho.account_id) ? { pending: { ...(ho.model !== undefined ? { model: ho.model } : {}), ...(ho.account_id ? { account_id: ho.account_id } : {}), effort: ho.effort ?? null, by: ho.by, at: now() } } : {}) };
      const prompt = this.startupGuidance() ? renderEntry('handover', {
        'task.previousSession': `S-${s.id}`, 'task.brief': brief.trim(),
        'task.waitinginput': s.prompt ? `\n\n## Pending input\n\n${s.prompt}` : '',
      }) : `${HANDOVER_INTRO.replaceAll('S-0', `S-${s.id}`)}\n\n${brief.trim()}${s.prompt ? `\n\n[Waiting for you when the handover happened]\n${s.prompt}` : ''}`;
      // A fresh native session inherits the source's fixed execution settings, not today's staff/role defaults.
      // An already prepared first prompt still waiting in the source queue travels as literal text.
      const carriedFirstPrompt = s.status !== 'running' && s.first_prompt_state === 1 && !!s.prompt;
      const to = this.db.insertSession(`INSERT INTO sessions (staff_id,position_id,status,prompt,prompt_convs,prompt_wake,ticket_id,home_dir,switch_json,runtime,model,account_id,effort,first_prompt_state,role_workdir_ids,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        s.staff_id, s.position_id, 'queued', prompt, s.prompt_convs || '[]', mergeWake(['start', 'handover'], s.prompt ? s.prompt_wake : null), s.ticket_id, s.home_dir, JSON.stringify(next), execution.runtime, execution.model, execution.account_id, ho ? ho.effort ?? null : reselected ? null : s.effort ?? null, carriedFirstPrompt ? 1 : 0,
        this.snapshotRoleWorkdirs(s.position_id), now(), now());
      // Only this same-worker replacement inherits the session list. The live
      // transfer between workers follows its target session's own settings.
      this.db.run(`UPDATE sessions SET additional_workdirs=(SELECT additional_workdirs FROM sessions WHERE id=?) WHERE id=?`, s.id, to);
      if (reselected?.choice) this.emitSelected(to, me.id, reselected);
      this.db.run(`UPDATE sessions SET end_requested=1, prompt=NULL, prompt_convs='[]', prompt_wake='[]', summary=?, updated_at=? WHERE id=?`, `Handed over to S-${to}.`, now(), s.id);
      // a session that is not mid-turn has no turn end to close it: close it now
      if (s.status !== 'running') this.db.run(`UPDATE sessions SET status='done', ended_at=? WHERE id=?`, now(), s.id);
      this.setSwitchState(s.id, { ...st, handover: undefined, pending: undefined, to_session: to });
      // A handover the host made (by null: the account ran out) is the host's in the audit, not the agent's.
      const byHost = hostWritten || ho?.by === null;
      this.emit({ type: 'session.handover', entity: ['session', s.id], actor: byHost ? undefined : me.id, notify: this.managersOf(me).map(m => m.id),
        summary: `${byHost ? `The host handed @${me.handle}'s` : `@${me.handle} handed`} S-${s.id} over to S-${to}${s.ticket_id ? ` (T-${s.ticket_id})` : ''}`,
        payload: { by: byHost ? 'host' : 'agent', from_session: s.id, to_session: to } });
      return { from: s.id, to };
    });
    if ('error' in result) return fail(result.error);
    return result;
  }

  // ───────────────────────────── live handover (T-238, contract C-743 #6391, C-757) ─────────────────────────────

  /** The source's open tickets (assigned or owned) and open review checks on open tickets: what a live handover moves. */
  private handoverWork(sourceId: number) {
    const tickets = this.db.all<Ticket>(`SELECT * FROM tickets WHERE status NOT IN ('done','cancelled') AND (assignee_id=? OR owner_id=?) ORDER BY id`, sourceId, sourceId);
    const reviews = this.db.all<Item>(`SELECT i.* FROM items i JOIN tickets t ON t.id=i.owner_id WHERE i.owner_type='ticket' AND i.reviewer_id=? AND i.state='open'
      AND t.status NOT IN ('done','cancelled') ORDER BY i.id`, sourceId);
    return { tickets, reviews };
  }

  /**
   * Why `target` cannot take over `source`'s work now, or undefined. Checked when the handover is asked for, when the brief is given
   * and again inside the transfer. needLive: the target must have a live session to receive the brief (not required once received).
   */
  private liveHandoverBlocker(source: Staff, target: Staff, needLive: boolean): string | undefined {
    if (target.id === source.id) return 'An agent cannot hand over to itself.';
    if (target.kind !== 'agent') return `@${target.handle} is a human; hand work to a human by reassigning the tickets.`;
    if (target.admin_retired_at || target.status === 'retired') return `@${target.handle} is retired.`;
    if (target.status === 'paused') return `@${target.handle} is paused. Resume them first, or pick someone else.`;
    const live = this.activeSession(target.id);
    if (needLive && !live) return `@${target.handle} has no live session. Pick an agent who is at work now.`;
    if (needLive && live!.end_requested) return `@${target.handle}'s session S-${live!.id} is ending. Pick an agent who is at work now.`;
    const theirs = live ? this.switchState(live).live_handover : undefined;
    if (theirs && !theirs.failure) return `@${target.handle} is handing over their own work. Pick someone else.`;
    const standing = this.seatsOf(source.id).find(p => p.kind !== 'worker');
    if (standing) return `@${source.handle} holds the standing role ${standing.slug}; hand that over through its seat, not here.`;
    const request = this.db.get<{ id: number }>("SELECT id FROM requests WHERE status='open' AND (asker_id=? OR to_id=?) ORDER BY id", source.id, source.id);
    if (request) return `@${source.handle} has open request D-${request.id}. Answer or withdraw it first.`;
    const project = this.db.get<{ slug: string }>('SELECT slug FROM projects WHERE lead_id=?', source.id);
    if (project) return `@${source.handle} leads project P:${project.slug}. Give it a new lead first.`;
    // As staff_retire (T-236): the full management graph, explicit manager_id or the positions above.
    const report = this.reportsOf(source)[0];
    if (report) return `@${report.handle} reports to @${source.handle}. Give them another manager${report.manager_id ? '' : ' or reporting line'} first.`;
    const { tickets, reviews } = this.handoverWork(source.id);
    // T-36 independence both ways: the target must not end up reviewing work it is given, nor be handed work it reviews.
    for (const t of tickets)
      if (this.db.get(`SELECT 1 FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id=? AND state<>'struck'`, t.id, target.id))
        return `@${target.handle} reviews T-${t.id}, so it cannot also take it over. Pick someone else or reroute that review first.`;
    for (const item of reviews) {
      const t = this.ticket(item.owner_id);
      const round = this.db.get<{ requester_id: number }>('SELECT requester_id FROM review_rounds WHERE item_id=? ORDER BY round DESC LIMIT 1', item.id);
      // After the move, tickets the source owned or was assigned belong to the target too.
      const after = { ...t, assignee_id: t.assignee_id === source.id ? target.id : t.assignee_id, owner_id: t.owner_id === source.id ? target.id : t.owner_id };
      const reason = this.reviewIneligible(target, after, round?.requester_id ?? item.reviewer_id!, true);
      if (reason) return `@${target.handle} cannot take over the review of T-${t.id}: ${reason}.`;
    }
    return undefined;
  }

  /**
   * Ask an agent to hand its work over to another, live agent (T-238). The source is asked to write a brief and give it with
   * handover_give; that sends it to the target as a loud notice. Once the target has received it, the source's tickets and review
   * checks move to the target and the source is retired administratively (completeLiveHandovers). For humans and the source's managers.
   */
  requestLiveHandover(by: number, sourceHandle: string, targetHandle: string, note?: string): string {
    return this.db.tx(() => {
      const me = this.staff(by), source = this.staff(sourceHandle.replace(/^@/, '')), target = this.staff(targetHandle.replace(/^@/, ''));
      if (source.kind !== 'agent') fail(`@${source.handle} is a human; only agents hand over here.`);
      if (me.kind !== 'human' && !this.managersOf(source).some(m => m.id === me.id)) fail(`Only a human or @${source.handle}'s manager can hand their work over.`);
      if (source.status !== 'active') fail(`@${source.handle} is ${source.status}; only an active agent can hand over.`);
      const s = this.activeSession(source.id) ?? fail(`@${source.handle} has no live session to hand over from.`);
      const st = this.switchState(s);
      if (st.handover || st.pending || st.seed) fail(`S-${s.id} already has a model change or handover waiting. Let it finish first.`);
      if (st.live_handover && !st.live_handover.failure)
        fail(`@${source.handle} is already handing over to @${this.staff(st.live_handover.to).handle}.`);
      const blocker = this.liveHandoverBlocker(source, target, true);
      if (blocker) fail(blocker);
      const text = note?.trim() ? note.trim().slice(0, 2000) : undefined;
      this.setSwitchState(s.id, { ...st, live_handover: { to: target.id, by, at: now(), ...(text ? { note: text } : {}) } });
      this.queuePrompt(source.id, `[Handover requested by @${me.handle}] Hand all your work over to @${target.handle} (${target.name}). ${text ? `Note: ${text}\n` : ''}${LIVE_HANDOVER_ASK}`, { wake: ['handover'] });
      this.emit({ type: 'session.live_handover_requested', entity: ['session', s.id], actor: by, notify: this.managersOf(source).map(m => m.id).filter(id => id !== by),
        summary: `@${me.handle} asked @${source.handle} (S-${s.id}) to hand their work over to @${target.handle}` });
      return `Asked @${source.handle} to write a brief for @${target.handle}. Their tickets and review checks move, and S-${s.id} closes, once @${target.handle} has received it.`;
    });
  }

  /** Mark a live handover failed: the source keeps everything; the requester and managers (and the target, if it has the brief) are told. */
  private failLiveHandover(s: Session, st: SwitchState, reason: string) {
    const lh = st.live_handover!, source = this.staff(s.staff_id), target = this.staff(lh.to);
    this.setSwitchState(s.id, { ...st, live_handover: { ...lh, failure: reason } });
    this.emit({ type: 'session.live_handover_failed', entity: ['session', s.id], urgent: true, explicitOnly: true,
      notify: [...new Set([lh.by, ...this.managersOf(source).map(m => m.id), ...(lh.given_at ? [target.id, source.id] : [])])],
      summary: `@${source.handle} (S-${s.id}) could not hand over to @${target.handle}: ${reason} @${source.handle} keeps all their work${lh.given_at ? `; @${target.handle}, disregard that handover brief` : ''}.` });
  }

  /** handover_give on a session asked for a live handover: send the brief to the target as a loud notice. The source stays live. */
  private giveLiveHandover(s: Session, st: SwitchState, brief: string): { from: number; to: number; target: string } | { error: string } {
    const lh = st.live_handover!, source = this.staff(s.staff_id), target = this.staff(lh.to);
    if (lh.failure) return { error: `The handover to @${target.handle} failed: ${lh.failure} Keep working; ask whoever requested it to choose again.` };
    if (lh.given_at) fail(`Your brief already went to @${target.handle}. Stop here; the handover completes once they have received it.`);
    if (brief.trim().length < 80) fail('The brief is too short to work from. Cover where things stand, decisions and why, next steps, and the files and chats involved.');
    const blocker = this.liveHandoverBlocker(source, target, true);
    if (blocker) { this.failLiveHandover(s, st, blocker); return { error: `Handover rejected: ${blocker} You keep your work; carry on.` }; }
    const { tickets, reviews } = this.handoverWork(source.id), requester = this.staff(lh.by);
    const work = [...tickets.map(t => `T-${t.id}${t.assignee_id === source.id ? '' : ' (as owner)'}`), ...reviews.map(i => `review check #${i.id} on T-${i.owner_id}`)];
    const body = `[Handover to you from @${source.handle}, requested by @${requester.handle}] @${source.handle} is handing their work over to you. `
      + `Once this reaches you, ${work.length ? `these move to you: ${work.join(', ')}` : 'their session closes (they hold no open tickets or reviews)'}, and @${source.handle} is retired. `
      + `Fit it in alongside your current work. Ticket workdirs are granted from your next turn. To page their record, use record_read (session S-${s.id}).`
      + `${lh.note ? `\nNote from @${requester.handle}: ${lh.note}` : ''}\n\n## Brief from @${source.handle}\n\n${brief.trim()}`;
    const event = this.emit({ type: 'session.live_handover', entity: ['session', s.id], actor: source.id, explicitOnly: true, notify: [target.id],
      summary: `@${source.handle} (S-${s.id}) gave @${target.handle} a handover brief`, noticeBody: body, payload: { from_session: s.id, to: target.id } });
    if (!this.db.get('SELECT 1 FROM notices WHERE event_id=? AND staff_id=?', event, target.id)) {
      this.failLiveHandover(s, st, `the brief could not be addressed to @${target.handle}.`);
      return { error: `Handover rejected: the brief could not be addressed to @${target.handle}. You keep your work; carry on.` };
    }
    // T-238 r1: receipt is bound to the session that is live now; a later session of the target never authorises the transfer.
    const receiving = this.activeSession(target.id)!.id;
    this.setSwitchState(s.id, { ...st, live_handover: { ...lh, brief: brief.trim(), given_at: now(), event_id: event, to_session: receiving } });
    return { from: s.id, to: receiving, target: '@' + target.handle };
  }

  /**
   * Host side, every tick: finish each live handover whose brief the target has received (T-238). Received means the notice is
   * delivered, or claimed by the target's live session: a claimed steer that fails is requeued as that session's next prompt in the
   * same tx (T-33/T-46), so it cannot be lost. If the target's session ends or the target is retired first, the handover fails and
   * the source keeps everything. A source mid-turn, or with a claimed delivery of its own, is left for a later tick.
   */
  completeLiveHandovers(): string[] {
    const done: string[] = [];
    for (const { id } of this.db.all<{ id: number }>(`SELECT id FROM sessions WHERE status IN ('idle','queued','running')
        AND json_extract(switch_json,'$.live_handover.event_id') IS NOT NULL AND json_extract(switch_json,'$.live_handover.failure') IS NULL
        AND json_extract(switch_json,'$.live_handover.completed_at') IS NULL ORDER BY id`)) {
      const r = this.db.tx(() => this.completeLiveHandover(id));
      if (r) done.push(r);
    }
    return done;
  }

  private completeLiveHandover(sessionId: number): string | undefined {
    const s = this.session(sessionId), st = this.switchState(s), lh = st.live_handover;
    if (!lh?.event_id || lh.failure || lh.completed_at || !['idle', 'queued', 'running'].includes(s.status)) return;
    const source = this.staff(s.staff_id), target = this.staff(lh.to);
    const notice = this.db.get<{ delivered_at: string | null; claimed_session: number | null }>('SELECT delivered_at, claimed_session FROM notices WHERE event_id=? AND staff_id=?', lh.event_id, target.id);
    if (!notice) { this.failLiveHandover(s, st, 'the brief notice to the target is gone.'); return; }
    if (target.status === 'retired' || target.admin_retired_at) { this.failLiveHandover(s, st, `@${target.handle} was retired before taking over.`); return; }
    // Receipt counts only in the receiving session recorded when the brief was given. If that session has ended or is ending, or the
    // target has any later session (a replacement could have taken the delivery), the handover fails: the source keeps everything.
    const receiving = lh.to_session ? this.db.get<Session>('SELECT * FROM sessions WHERE id=? AND staff_id=?', lh.to_session, target.id) : undefined;
    if (!receiving || !['idle', 'queued', 'running'].includes(receiving.status) || receiving.end_requested
        || this.db.get('SELECT 1 FROM sessions WHERE staff_id=? AND id>?', target.id, receiving.id)) {
      this.failLiveHandover(s, st, `@${target.handle}'s receiving session ${lh.to_session ? `S-${lh.to_session} ` : ''}ended before the handover completed.`);
      return;
    }
    if (!notice.delivered_at && notice.claimed_session !== receiving.id) return;   // not received yet (a paused target waits here)
    if (s.status === 'running' || this.db.get('SELECT 1 FROM notices WHERE staff_id=? AND claimed_session IS NOT NULL AND delivered_at IS NULL', source.id)) return;
    const blocker = this.liveHandoverBlocker(source, target, false);
    if (blocker) { this.failLiveHandover(s, st, blocker); return; }

    const at = now(), { tickets, reviews } = this.handoverWork(source.id);
    for (const t of tickets) {
      const moved = [t.assignee_id === source.id ? 'assignee' : '', t.owner_id === source.id ? 'owner' : ''].filter(Boolean).join(' and ');
      // C-757: the owner moves only where the source owns it. Workdirs follow the assignee at the target's next dispatch (T-18).
      this.db.run('UPDATE tickets SET assignee_id=CASE WHEN assignee_id=? THEN ? ELSE assignee_id END, owner_id=CASE WHEN owner_id=? THEN ? ELSE owner_id END WHERE id=?',
        source.id, target.id, source.id, target.id, t.id);
      this.logTicket(t.id, lh.by, 'change', `${moved}: @${source.handle} → @${target.handle} (live handover from S-${s.id})`);
    }
    for (const item of reviews) {
      this.db.run('UPDATE items SET reviewer_id=?, text=?, updated_by=?, updated_at=? WHERE id=?', target.id,
        item.text.replace(new RegExp(`@${source.handle}(?![a-z0-9_-])`, 'g'), '@' + target.handle), lh.by, at, item.id);
      // Only the open round is rerouted. Submitted or superseded rounds stay as review evidence.
      this.db.run('UPDATE review_rounds SET reviewer_id=? WHERE item_id=? AND reviewer_id=? AND result_json IS NULL AND superseded_at IS NULL', target.id, item.id, source.id);
      this.logTicket(item.owner_id, lh.by, 'change', `review check #${item.id}: @${source.handle} → @${target.handle} (live handover from S-${s.id})`);
    }
    // C-757: pass on only what the target could read itself. Undelivered notices, and those delivered since the brief that still wait in the
    // source's queue, go to the target for moved tickets and for conversations the target is in. Typed session input stays (T-17).
    const movedTickets = new Set([...tickets.map(t => t.id), ...reviews.map(i => i.owner_id)]);
    const leftover = new Set<number>();
    const notices = this.db.all<{ event_id: number; urgent: number; body: string; created_at: string; type: string; entity_type: string; entity_id: number }>(
      `SELECT n.event_id, n.urgent, n.body, n.created_at, e.type, e.entity_type, e.entity_id FROM notices n JOIN events e ON e.id=n.event_id
        WHERE n.staff_id=? AND e.type<>? AND (n.delivered_at IS NULL OR (?=1 AND n.delivered_at>=?)) AND NOT ${awarenessNoticeSql(QUIET_TYPES)} ORDER BY n.id`,
      source.id, BROADCAST_TYPE, s.prompt ? 1 : 0, lh.given_at ?? at);
    for (const n of notices) {
      const readable = n.type !== 'session.input' && (n.entity_type === 'ticket' && movedTickets.has(n.entity_id)
        || n.entity_type === 'conversation' && !!this.db.get('SELECT 1 FROM conversation_members WHERE conversation_id=? AND staff_id=?', n.entity_id, target.id));
      if (readable) {
        if (!this.db.get('SELECT 1 FROM notices WHERE event_id=? AND staff_id=?', n.event_id, target.id))
          this.db.run('INSERT INTO notices (staff_id,event_id,urgent,body,created_at,broadcast_pending) VALUES (?,?,?,?,?,0)', target.id, n.event_id, n.urgent, n.body, n.created_at);
      } else if (n.entity_type === 'conversation') leftover.add(n.entity_id);
    }
    this.db.run('UPDATE notices SET delivered_at=?, read_at=COALESCE(read_at,?), broadcast_pending=0 WHERE staff_id=? AND delivered_at IS NULL', at, at, source.id);

    this.db.run(`UPDATE sessions SET prompt=NULL, prompt_convs='[]', prompt_wake='[]', updated_at=? WHERE id=?`, at, s.id);
    this.setSwitchState(s.id, { ...st, live_handover: { ...lh, completed_at: at } });
    this.closeSession(s.id, `Handed over to @${target.handle} (S-${receiving.id}).`, lh.by);
    this.retire(source.id);
    this.db.run('UPDATE staff SET admin_retired_at=? WHERE id=?', at, source.id);
    this.db.run('DELETE FROM subscriptions WHERE staff_id=?', source.id);
    const list = [...tickets.map(t => `T-${t.id}`), ...reviews.map(i => `review #${i.id} (T-${i.owner_id})`)];
    const summary = `@${source.handle} handed over to @${target.handle}: ${list.length ? list.join(', ') : 'no open tickets or reviews'}. S-${s.id} closed and @${source.handle} retired.`;
    this.emit({ type: 'session.live_handover_completed', entity: ['session', s.id], actor: lh.by, explicitOnly: true,
      notify: [...new Set([target.id, lh.by, ...this.managersOf(source).map(m => m.id), ...this.managersOf(target).map(m => m.id)])],
      summary, noticeBody: summary + (leftover.size ? ` Unread for @${source.handle} in ${[...leftover].map(c => `C-${c}`).join(', ')}; ask the owner to add you if you need them.` : '')
        + (tickets.some(t => t.assignee_id === source.id) ? ' Workdirs of the moved tickets are granted from your next turn.' : '') });
    return summary;
  }

  /** Owners whose sessions the caller can generally read, apart from individual live handovers. */
  managedRecordOwners(caller: Staff): number[] {
    const owners = this.db.all<{ id: number }>('SELECT id FROM staff WHERE manager_id=?', caller.id).map(row => row.id);
    if (caller.status === 'retired') return owners;
    const roles = this.seatsOf(caller.id).map(role => role.id);
    if (!roles.length) return owners;
    // Only descendants of a role the caller occupies can report to them by role.
    // Resolve those candidates with the same rule as an individual record read,
    // including occupied intermediate roles, multiple seats and vacant roles.
    const possible = this.db.all<Pick<Staff, 'id' | 'manager_id'>>(`
      WITH RECURSIVE below(id, depth) AS (
        SELECT value, 0 FROM json_each(?)
        UNION
        SELECT p.id, b.depth + 1 FROM below b JOIN positions p ON p.reports_to=b.id WHERE b.depth < ?
      )
      SELECT DISTINCT st.id, st.manager_id FROM below b
      JOIN seats s ON s.position_id=b.id JOIN staff st ON st.id=s.staff_id
      WHERE b.depth > 0 AND (s.until IS NULL OR s.until>?) AND st.manager_id IS NULL AND st.id<>?
    `, JSON.stringify(roles), MANAGEMENT_ROLE_HOPS, now(), caller.id);
    for (const staff of possible) if (this.managersOf(staff).some(manager => manager.id === caller.id)) owners.push(staff.id);
    return owners;
  }

  /** Humans, the agent and its managers can read a session's record. Receiving an announcement changes nothing (T-223). */
  mayReadRecord(by: number, s: Pick<Session, 'staff_id' | 'switch_json'>): boolean {
    const me = this.staff(by), who = this.staff(s.staff_id);
    if (me.kind === 'human' || me.id === who.id || this.managersOf(who).some(m => m.id === me.id)) return true;
    // T-238: the agent a live handover brief was given to may page the source's record for detail the brief leaves out.
    const lh = this.switchState(s).live_handover;
    return !!lh?.given_at && !lh.failure && lh.to === me.id;
  }

  // ───────────────────────────── spend (T-41) ─────────────────────────────

  /** Host side: one ledger row for a finished turn. The session's ticket at this moment is the one charged. */
  /** T-281: `turn` adds the cache telemetry: when it started, why, and what its model calls said about the cache. */
  recordTurn(s: Session, spend: Spend, conversations: number[], turn?: { started_at: string; wake: WakeCause[]; cache?: TurnCache }): number {
    const c = turn?.cache ?? NO_TURN_CACHE;
    const previous = turn ? this.db.get<{ at: string }>('SELECT at FROM ledger WHERE session_id=? ORDER BY id DESC LIMIT 1', s.id) : undefined;
    return this.db.insert(`INSERT INTO ledger (session_id,staff_id,ticket_id,conversation_ids,runtime,model,account_id,cost_usd,tokens_in,tokens_out,cache_read,cache_write,at,
        started_at,idle_gap_s,wake,cache_write_5m,cache_write_1h,first_cache_read,first_cache_write,context_tokens,last_call_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, s.id, s.staff_id, s.ticket_id, JSON.stringify([...new Set(conversations)]), s.runtime ?? 'claude', s.model, s.account_id,
      spend.cost_usd, spend.tokens_in, spend.tokens_out, spend.cache_read, spend.cache_write, now(),
      turn?.started_at ?? null, turn ? idleGapSeconds(previous?.at, turn.started_at) : null, turn ? mergeWake(turn.wake) : null,
      c.cache_write_5m, c.cache_write_1h, c.first_cache_read, c.first_cache_write, c.context_tokens, c.last_call_at);
  }

  /**
   * T-281: an estimate of whether a session's prompt cache is still warm, from its ledger (no provider can be asked). Claude:
   * last model call + the TTL its cache writes used; Codex: "likely warm" briefly after a turn that read cache. null = no turns yet.
   */
  cacheWarmth(sessionId: number, nowMs = Date.now()): Warmth | null {
    const s = this.session(sessionId);
    const rows = this.db.all<WarmthRow>(`SELECT runtime, at, started_at, last_call_at, tokens_in, tokens_out, cache_read, cache_write, cache_write_5m, cache_write_1h, context_tokens
      FROM ledger WHERE session_id=? ORDER BY id DESC LIMIT 20`, sessionId);
    const account = s.account_id ? this.db.get<{ kind: string }>('SELECT kind FROM accounts WHERE id=?', s.account_id) : undefined;
    return estimateWarmth(rows, account?.kind ?? null, nowMs);
  }

  /**
   * Spend charged to a session, ticket or conversation: the sum of its turns. A conversation gets an even share of each turn that
   * handled its notices (a turn woken by three chats charges each a third), so its figure is an estimate. Sums cover only the turns
   * that reported a figure; `unpriced` and `uncounted` say how many turns reported no cost or no tokens (Codex reports no cost).
   */
  spendOf(kind: 'session' | 'ticket' | 'conversation', id: number) {
    const cols = (w: string) => `COUNT(*) AS turns, SUM(cost_usd*${w}) AS cost_usd, SUM(tokens_in*${w}) AS tokens_in, SUM(tokens_out*${w}) AS tokens_out,
      SUM(cache_read*${w}) AS cache_read, SUM(cache_write*${w}) AS cache_write, SUM(cost_usd IS NULL) AS unpriced, SUM(tokens_out IS NULL) AS uncounted`;
    const r = kind === 'conversation'
      ? this.db.get<any>(`SELECT ${cols('1.0/json_array_length(l.conversation_ids)')} FROM ledger l, json_each(l.conversation_ids) j WHERE j.value=?`, id)
      : this.db.get<any>(`SELECT ${cols('1')} FROM ledger WHERE ${kind === 'session' ? 'session_id' : 'ticket_id'}=?`, id);
    const n = (v: number | null) => v == null ? null : Math.round(v);
    // Group before repricing: model changes within a session retain their own exact rates.
    // Conversation allocation uses the same weight as reported spend, before rounding.
    const from = kind === 'conversation' ? 'ledger l, json_each(l.conversation_ids) j' : 'ledger l';
    const where = kind === 'conversation' ? 'j.value=?' : `l.${kind === 'session' ? 'session_id' : 'ticket_id'}=?`;
    const weight = kind === 'conversation' ? '1.0/json_array_length(l.conversation_ids)' : '1.0';
    const groups = this.db.all<CostGroup>(`SELECT model, COUNT(*) turns, ${weight} weight,
      SUM(tokens_in) tokens_in, SUM(tokens_out) tokens_out, SUM(cache_read) cache_read, SUM(cache_write) cache_write
      FROM ${from} WHERE ${where} AND l.runtime='codex' AND l.cost_usd IS NULL
      GROUP BY model, ${weight}, tokens_in IS NULL, tokens_out IS NULL, cache_read IS NULL`, id);
    return { turns: r.turns as number, cost_usd: r.cost_usd == null ? null : Math.round(r.cost_usd * 10000) / 10000,
      api_estimate: { ...codexCostEstimate(groups), scope: `${kind}-${id}` },
      tokens_in: n(r.tokens_in), tokens_out: n(r.tokens_out), cache_read: n(r.cache_read), cache_write: n(r.cache_write),
      unpriced: (r.unpriced ?? 0) as number, uncounted: (r.uncounted ?? 0) as number, estimate: kind === 'conversation' };
  }

  /** The open epic that `ticketId` sits under and that `staffId` owns or is assigned, if any (T-47). Only links a manager made count:
   *  the epic was created by a manager (its owner/assignee/kind are manager-only after that, see updateTicket), and the ticket
   *  is under it by parent_id (set only when the ticket is created) or by an item a manager created. */
  epicLedBy(ticketId: number, staffId: number): Ticket | undefined {
    const byManager = (id: number | null) => !!id && this.canManage(this.staff(id));
    const epics = this.db.all<Ticket>(
      `SELECT e.* FROM tickets e WHERE e.kind='epic' AND e.status NOT IN ('done','cancelled') AND (e.owner_id=? OR e.assignee_id=?)`, staffId, staffId);
    const parentId = this.ticket(ticketId).parent_id;
    return epics.find(e => byManager(e.created_by) && (e.id === parentId
      || this.db.all<{ created_by: number }>(`SELECT created_by FROM items WHERE owner_type='ticket' AND owner_id=? AND sub_ticket_id=?`, e.id, ticketId)
        .some(i => byManager(i.created_by))));
  }

  /** A free handle and display name for a new worker in a pool: named for its ticket (@coder-t20, then @coder-t20-2), else numbered. Existing staff are never renamed. */
  private workerName(pos: Position, ticketId?: number): { handle: string; name: string } {
    const taken = (h: string) => this.handleTaken(h);
    if (ticketId) {
      const title = shortLabel(this.ticket(ticketId)), base = `${pos.slug}-t${ticketId}`;
      let k = 1;
      while (taken(k === 1 ? base : `${base}-${k}`)) k++;
      return { handle: k === 1 ? base : `${base}-${k}`, name: `${pos.title} · T-${ticketId} ${title}${k > 1 ? ` (#${k})` : ''}` };
    }
    let n = this.db.get<{ n: number }>('SELECT COUNT(*) n FROM seats WHERE position_id=?', pos.id)!.n + 1;
    while (taken(`${pos.slug}-${n}`)) n++;
    return { handle: `${pos.slug}-${n}`, name: `${pos.title} #${n}` };
  }

  /** Publish the worker, native record and queued orientation together. Legacy and Gemini imports can still defer the fork. */
  importWorker(p: { by: number; position: string; name: string; handle: string; account: string; model: string | null;
    effort: string | null; source: string; profile: string; cwd: string | null;
    fork?: { id: string; path?: string; profileDir?: string; model?: string; effort?: string; split?: CodexForkSplit } }) {
    if (!this.canManageAdditionalWorkdirs(p.by)) fail('Only a human manager can import an external session.');
    const records = recordsFor(this.context);
    const fork = p.fork;
    const marked = new Map<number, string>();
    const mark = (id: number, nid: string) => {
      if (existsSync(records.recordPath(id)) || existsSync(records.compressedPath(id)))
        fail(`A record already exists for S-${id}.`);
      records.beginImport(id, nid);
      marked.set(id, nid);
    };
    let committed = false;
    try {
      const result = this.db.tx(() => {
        const manager = this.staff(p.by), pos = this.position(p.position), account = this.enabledAccount(p.account);
        // Pool workers report to whoever brought them in; someone in a standing role reports to the roles above it.
        const pool = pos.kind === 'worker';
        if (nativeSessionProfile(account) !== p.profile) fail(IMPORT_PROFILE_CHANGED);
        if (!isRunnable(account) || account.kind === 'api_key_env') fail('Choose a runnable account with a session profile.');
        if (p.cwd && this.importWorkdir(p.cwd) !== p.cwd)
          fail('The working folder changed. Reload the list before importing.');
        if (this.db.get(`SELECT id FROM sessions WHERE (import_provider=? AND (import_fork=? OR
            (import_source=? AND (import_pending=0 OR status<>'done')))) OR (runtime=? AND sdk_session_id=?)`,
          account.provider, p.source, p.source, account.provider, p.source))
          fail('This session is already owned by Headcount.');
        const worker = this.hire({ handle: p.handle, name: p.name, kind: 'agent', position: pos.slug, manager: pool ? manager.handle : undefined, by: p.by });
        const reportsTo = this.managersOf(worker).map(m => '@' + m.handle).join(' and ');
        this.setStaff(worker.handle, { account: account.name, model: p.model ?? '' });
        if (p.cwd) this.saveAdditionalWorkdirs(p.by, 'worker', worker.id, [p.cwd], 0);
        const runtime = this.runtimeOf(account);
        const model = p.model ?? fork?.model ?? null;
        // Saved effort is history, not a request. Keep it only while the model still offers it; otherwise inherit the default.
        const effort = [p.effort, fork?.effort].find(level => level && this.effortSupported(account, model, level, runtime, model === null)) ?? null;
        const split = runtime === 'codex' ? fork?.split : undefined;
        const ancestors: { id: number; nid: string }[] = [];
        let visible = false;
        for (const prefix of split?.ancestors ?? []) {
          const when = prefix.timestamp ?? now();
          // A historical copy has no resumable native session and does not claim ownership of the source thread.
          const id = this.db.insertSession(`INSERT INTO sessions
            (staff_id,position_id,status,runtime,account_id,import_ancestor,created_at,updated_at,ended_at)
            VALUES (?,?,'done','codex',?,1,?,?,?)`, worker.id, pos.id, account.id, when, when, when);
          mark(id, prefix.nid);
          visible = records.writeCodexImport(id, prefix.nid, prefix, visible);
          ancestors.push({ id, nid: prefix.nid });
        }
        // The active fork is the newest session and its already chosen account affects dispatch.
        const sid = this.insertQueuedSession(worker, pos, 'Prepare the imported session.');
        const home = join(this.context.homesDir, `S-${sid}-${worker.handle}`);
        const prompt = [
          `You were imported into Headcount as @${worker.handle}, ${pool ? `in the ${pos.title} pool` : `as ${pos.title}`}${reportsTo ? `, reporting to ${reportsTo}` : ''}.`,
          'Headcount MCP tools are active. Your plain-text replies do not go directly to the user. Use Headcount conversations for messages.',
          `Your Headcount home is ${home}.`,
          p.cwd ? `Your original working directory is ${p.cwd}. You can stay there if your state needs it. If a move would help, discuss moving the working set into your Headcount home or a worktree first.`
            : 'This session will work from its Headcount home.',
          'Keep your prior context. Confirm readiness with rest_note and wait for instructions.',
        ].join(' ');
        if (fork) {
          mark(sid, fork.id);
          if (split) {
            if (split.selected) visible = records.writeCodexImport(sid, fork.id, split.selected, visible, true);
            visible = records.writeCodexImport(sid, fork.id, split.fork, visible);
            if (ancestors.length) records.recordMark(sid, { type: 'codex_import_ancestors', nid: fork.id, sessions: ancestors });
          } else {
            const added = runtime === 'claude'
              ? records.importClaude(sid, fork.id, fork.profileDir, p.cwd, p.source)
              : records.captureSession({ id: sid, runtime, sdk_session_id: fork.id, home_dir: p.cwd }, fork.profileDir, fork.path).added;
            visible = added > 0 && records.history(sid, fork.id).length > 0;
          }
          if (!visible)
            fail(`The native fork was created but its conversation history could not be read.`);
          records.recordMark(sid, { type: 'segment', runtime, nid: fork.id, model, account: account.name, cwd: p.cwd });
          if (runtime === 'codex' || runtime === 'claude') recordNativeThread(this, { runtime, thread: fork.id, session: sid, staff: worker.id, account, profile: p.profile });
        }
        this.db.run(`UPDATE sessions SET account_id=?,runtime=?,model=?,effort=?,import_source=?,import_provider=?,import_profile=?,
          import_pending=?,sdk_session_id=?,import_fork=?,import_account_id=?,launch_cwd=?,prompt=? WHERE id=?`,
          account.id, runtime, model, effort, p.source, runtime, p.profile, fork ? 0 : 1,
          fork?.id ?? null, fork?.id ?? null, fork ? account.id : null, p.cwd, prompt, sid);
        this.setSwitchState(sid, { explicit: true, ...(model === null ? { backend_default: true as const } : {}) });
        return { worker: '@' + worker.handle, session: `S-${sid}` };
      });
      committed = true;
      return result;
    } catch (error) {
      if (error instanceof CodexForkHistoryError) fail(error.message);
      throw error;
    } finally {
      if (marked.size) {
        try { this.db.tx(() => { for (const [sid, nid] of marked) records.finishImport(sid, nid, committed); }); }
        catch { /* The marker allows a later writer to recover cleanup. */ }
      }
    }
  }

  /** Create a temporary worker in a worker-pool position, hand it a ticket and/or brief, and queue its session. */
  spawnWorker(p: { by: number; position: string; ticket_id?: number; brief?: string; model?: string; account?: string; effort?: string | null }) {
    return this.db.tx(() => {
      const boss = this.staff(p.by), pos = this.position(p.position);
      // Managers may spawn for anything; an epic lead (owner or assignee of an epic) only for that epic's sub-tickets (T-47).
      // The worker reports to its spawner either way, so failure notices go to the lead.
      if (!this.canManage(boss)) {
        const epic = p.ticket_id ? this.epicLedBy(p.ticket_id, boss.id) : undefined;
        if (!epic) fail(p.ticket_id
          ? `You may spawn workers only for sub-tickets of an epic you own or are assigned; T-${p.ticket_id} is not one. Ask your manager.`
          : 'Your position is not allowed to spawn workers. Ask your manager.');
        // A worker on an epic would become its lead and could spawn in turn: who leads an epic is a manager's call (see updateTicket).
        if (this.ticket(p.ticket_id!).kind === 'epic') fail(`T-${p.ticket_id} is itself an epic. A manager appoints its lead; you may spawn workers for its tasks once it has one, or ask your manager.`);
        // A ticket farmed out by item_add has no parent_id; set it so the sub-ticket's status notices (review) reach the epic's owner and assignee.
        if (!this.ticket(p.ticket_id!).parent_id) {
          this.db.run('UPDATE tickets SET parent_id=? WHERE id=?', epic!.id, p.ticket_id!);
          this.logTicket(p.ticket_id!, p.by, 'change', `under T-${epic!.id} (farmed out from it)`);
        }
      }
      if (pos.kind !== 'worker') fail(`${pos.slug} is a standing position, not a worker pool. Worker pools: ${this.positions().filter(x => x.kind === 'worker').map(x => x.slug).join(', ') || '(none defined)'}`);
      const { handle, name } = this.workerName(pos, p.ticket_id);
      const worker = this.hire({ handle, name, kind: 'agent', position: pos.slug, manager: boss.handle, by: p.by });
      if (p.model || p.account) this.setStaff(worker.handle, { model: p.model, account: p.account });
      let prompt = p.brief ?? '';
      if (p.ticket_id) {
        prompt = this.startupGuidance() ? renderEntry('assignment', {
          'task.ticket': `T-${p.ticket_id}`, 'task.additionalbrief': prompt ? `\n\n${prompt}` : '',
        }) : `You have been assigned ticket T-${p.ticket_id}. Read it with ticket_get and assess the underlying issue before choosing an approach.\n\n${prompt}`.trim();
      } else if (prompt && this.startupGuidance()) {
        prompt = renderEntry('brief', { 'task.brief': prompt });
      }
      if (!prompt) fail('Give the worker a ticket_id, a brief, or both');
      const sessionId = this.queuePrompt(worker.id, prompt, { ticket_id: p.ticket_id, effort: p.effort });
      // Assigned after the session is queued, so its first prompt (not the assignment notice too) carries the review criteria.
      if (p.ticket_id) this.updateTicket(p.ticket_id, p.by, { assignee: worker.handle });
      const selected = this.db.get<{ payload: string }>(`SELECT payload FROM events WHERE type='session.selected' AND entity_type='session' AND entity_id=? ORDER BY id DESC LIMIT 1`, sessionId);
      return { worker: '@' + worker.handle, session: `S-${sessionId}`, ticket: p.ticket_id ? `T-${p.ticket_id}` : null,
        ...(selected ? { selection: JSON.parse(selected.payload) } : {}) };
    });
  }

  listSessions(opts: { active_only?: boolean; limit?: number; before_id?: number } = {}) {
    const limit = opts.limit ?? 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail('Session limit must be an integer from 1 to 200.');
    if (opts.before_id !== undefined && (!Number.isSafeInteger(opts.before_id) || opts.before_id < 1)) fail('Session cursor must be a positive safe integer.');
    const where: string[] = [], params: number[] = [];
    if (opts.active_only) where.push(`x.status IN ('queued','running','idle')`);
    if (opts.before_id !== undefined) { where.push('x.id < ?'); params.push(opts.before_id); }
    return this.db.all<any>(
      `SELECT x.id, '@'||s.handle AS staff, x.status, x.ticket_id, x.turns, round(x.cost_usd,3) AS cost_usd, x.updated_at,
              x.summary, x.error
       FROM sessions x JOIN staff s ON s.id=x.staff_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY x.id DESC LIMIT ?`, ...params, limit).map(r => ({ ...r, id: `S-${r.id}`, ticket_id: r.ticket_id ? `T-${r.ticket_id}` : null }));
  }

  /** One statement over all durable records, independent of list pagination. */
  sessionsSummary() {
    const counts = { queued: 0, running: 0, idle: 0, done: 0, failed: 0 } as Record<string, number>;
    let total = 0;
    for (const row of this.db.all<{ status: string; n: number }>('SELECT status, COUNT(*) n FROM sessions GROUP BY status')) {
      counts[row.status] = row.n;
      total += row.n;
    }
    return { source: 'durable_database', sampled_at: now(), total, active: counts.queued + counts.running + counts.idle, counts,
      limits: 'Session records only: not observed host capacity, in-memory running turns, runnable queue, account holds, process liveness or reasons for idle work. Counts include paused and retired staff; state can change between calls.' };
  }

  // ───────────────────────────── review affinity (T-36, D-4, design C-9 / C-35) ─────────────────────────────

  /**
   * Ask for a review of a ticket. The reviewer is picked by affinity, not by hand:
   *  a) the reviewer already on this ticket's review check (every round goes back to them; revived if the sweep retired them);
   *  b) a live reviewer of a related ticket: parent, siblings, children, depends-on either way, found-in either way;
   *  c) a live reviewer whose reviewed tickets share the most tags with this one, with fewer than REVIEW_CAPACITY open reviews;
   *  d) a fresh worker from the reviewer pool, reporting to the ticket owner, on the pool's model and account.
   * The assignee is not changed and the reviewer gets no write access (T-25). The ticket goes to "review" with the review check
   * (an item with reviewer_id) open; the reviewer ticks it with a one-line verdict. Findings go in one review chat per ticket.
   */
  reviewRequest(by: number, ticketId: number, note?: string, packet?: ReviewPacket, session?: number) {
    const parsed = packet ? reviewPacketSchema.parse({ ...packet, brief: [packet.brief?.trim(), note?.trim()].filter(Boolean).join('\n\n') || undefined }) : undefined;
    const prs = parsed && !parsed.commit && !parsed.artifact ? parsed.prs : [];
    const checkRequester = (t: Ticket, me: Staff) => {
      if (by !== t.assignee_id && by !== t.owner_id && !this.canManage(me)) fail(`Only the assignee or owner of T-${t.id} (or a manager) can ask for its review.`);
    };
    if (prs.length) checkRequester(this.ticket(ticketId), this.staff(by));
    return this.withPrHeads(prs, 'review', by, ticketId, session, pinned => {
      const heads = pinned.length ? pinned : undefined;
      const t = this.ticket(ticketId), me = this.staff(by);
      const source = parsed ? packetIdentity(parsed, heads) : undefined;
      if (packet?.artifact && !existsSync(this.vaultPath(parseId(packet.artifact)))) fail('Review artifact is not accessible in the vault.');
      if (closed(t.status)) fail(`T-${t.id} is ${t.status}; there is nothing to review. Ask the owner to reopen it.`);
      checkRequester(t, me);
      const blocking = this.itemsOf('ticket', t.id).filter(i => i.state === 'open' && !i.reviewer_id);
      if (blocking.length) fail(`T-${t.id} has open items: ${blocking.map(i => `#${i.id} ${i.text}`).join('; ')}. Mark each done (with its outcome) or strike it (with the reason) before asking for review.`);
      let item = this.db.get<Item>(`SELECT * FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id IS NOT NULL AND state<>'struck' ORDER BY id DESC LIMIT 1`, t.id);
      if (item && !source && this.db.get('SELECT 1 FROM review_rounds WHERE item_id=? LIMIT 1', item.id))
        fail('This check uses structured reviews. Supply its source packet; review_get shows the previous packet.');
      if (item && t.status === 'review' && item.state === 'open' && !item.outcome) {
        const pendingPacket = this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE item_id=? ORDER BY round DESC LIMIT 1', item.id);
        if (pendingPacket && !pendingPacket.superseded_at && !pendingPacket.result_json && source?.id !== pendingPacket.source_id)
          fail('This pending round has an immutable packet. Enter rework before requesting a different source; use review_get for its packet.');
      }
      let reviewer: Staff | undefined, how: string;
      const skipped: string[] = [];
      if (item) {
        reviewer = this.staff(item.reviewer_id!);
        const reason = this.reviewIneligible(reviewer, t, by, true);
        if (reason) fail(`T-${t.id}'s reviewer @${reviewer.handle} is unavailable: ${reason}. Ask the owner to resolve the review assignment; no new round was created.`);
        // A retry while the reviewer has not returned findings must not invalidate an active round.
        // Rework (leaving review) or a verdict outcome makes the next request a new round.
        if (t.status === 'review' && item.state === 'open' && !item.outcome && reviewer.status === 'active' && this.activeSession(reviewer.id)) {
          const pending = this.db.get<{ id: number; payload: string }>(`SELECT id,payload FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1`, t.id);
          if (pending) {
            const prior = JSON.parse(pending.payload);
            const structured = this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE request_event_id=?', pending.id);
            if (structured && prior.round === structured.round && !structured.superseded_at) {
              if (!source || source.id !== structured.source_id) fail('This pending round has an immutable packet. Enter rework before requesting a different source; use review_get for its packet.');
              return `Review round ${structured.round} of T-${t.id} is already pending with @${reviewer.handle}; source ${structured.source_id}. Use review_get; no new round created.`;
            }
            if (!structured && source) fail('A legacy round is pending. Enter rework before switching to a structured packet.');
            if (!structured && prior.reviewer === reviewer.id) return `Review round ${prior.round} of T-${t.id} is already pending with @${reviewer.handle}; check #${item.id}, findings in C-${prior.conversation}. No new round created. Post additional context there; after findings or rework, call review_request again.`;
          }
        }
        how = 'reviewer of this ticket';
      }
      else if ((reviewer = this.lineageReviewer(t, by, skipped))) how = 'reviewer of a related ticket';
      else if ((reviewer = this.tagReviewer(t, by, skipped))) how = 'reviewer on the same area';
      else how = 'new reviewer';
      const revived = reviewer?.status === 'retired';
      if (!reviewer) reviewer = this.hireReviewer(t, me);
      else if (revived) this.reviveWorker(reviewer, 'another review round', undefined, [], false);
      // the review check: created on the first round, reopened on a later one
      if (!item) {
        const itemId = this.db.insert(`INSERT INTO items (owner_type,owner_id,kind,text,reviewer_id,created_by,created_at,updated_at) VALUES ('ticket',?,'check',?,?,?,?,?)`,
          t.id, `Reviewed by @${reviewer.handle}: one-line verdict`, reviewer.id, by, now(), now());
        item = this.db.get<Item>('SELECT * FROM items WHERE id=?', itemId)!;
      } else this.db.run(`UPDATE items SET state='open', outcome=NULL, updated_by=?, updated_at=?, landing_approval_id=NULL WHERE id=?`, by, now(), item.id);
      this.clearReviewApproval(item.id);
      const round = this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=?`, t.id)!.n + 1;
      if (t.status !== 'review') this.updateTicket(t.id, by, { status: 'review' });
      if (source) {
        // T-245: snapshot the criteria now, so later edits never change what this round is judged against.
        const criteria = this.roundCriteriaFor(t), checklist = criteriaChecklist(criteria);
        const criteriaSection = checklist ? `## Additional review criteria\n\nCheck each criterion below and answer by id in review_submit's \`criteria\` as \`{id, met, note}\`. A PASS needs all of them met. An unmet criterion counts as a P2 finding, so give a note saying what must change.\n\n${checklist}` : '';
        const ask = (this.startupGuidance() ? renderEntry('review', {
          'task.round': String(round), 'task.ticket': `T-${t.id}`, 'task.requester': me.handle,
          'task.sourceid': source.id, 'task.packet': source.json, 'task.criteria': criteriaSection,
        }) : `Review round ${round} of T-${t.id}, requested by @${me.handle}. Source ${source.id}.\n\n${source.json}\n\n`
          + `Read ticket_get and review_get(ticket=T-${t.id}, round=${round}). Confirm the PR head matches the pinned head (or the exact commit), read the diff and CI, and don't re-run tests; then use review_submit with this round and source_id. `
          + `Return one overall verdict, every actionable finding grouped P1/P2/P3 with location and requested change, and the full supporting report. `
          + `Use direct clarification only for missing facts that block review. Do not post routine progress/verdict chat or use item_set. Do not edit files, change status or assignee. This generic verdict does not grant Git publication approval.`
          + (criteriaSection ? '\n\n' + criteriaSection : ''))
          + (this.renderCodeRefs(t.id) ? '\n\n' + this.renderCodeRefs(t.id) : '');
        const live = this.activeSession(reviewer.id);
        const event = this.emit({ type: 'review.requested', entity: ['ticket', t.id], actor: by, explicitOnly: true, urgent: true,
          notify: live ? [reviewer.id] : [], summary: ask,
          payload: { reviewer: reviewer.id, round, check: item.id, requester: by, source_id: source.id, reason: how, revived: !!revived, skipped: [...new Set(skipped)] } });
        this.db.run(`INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,created_at,criteria_json) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          event, t.id, round, by, reviewer.id, item.id, source.id, source.json, now(), JSON.stringify(criteria));
        // T-247: a new round on a PR link puts the PR back to draft (the host skips one already in draft).
        if (heads?.length) this.queuePrActions(t.id, event, 'draft', heads.map(h => h.pr), by);
        if (!live) this.queuePrompt(reviewer.id, ask, { ticket_id: t.id, position: REVIEW_POOL, wake: ['review'] });
        this.logTicket(t.id, by, 'note', `Review round ${round} → @${reviewer.handle} (${how}); check #${item.id}; structured source ${source.id}`);
        return `Review round ${round} of T-${t.id} → @${reviewer.handle} (${how}). Source ${source.id}; use review_get for packet/report. One result notice will return to @${me.handle}.`;
      }
      // one review chat per ticket, between whoever asks and the reviewer; later rounds reuse it
      let convId = this.reviewChat(t.id, reviewer.id);
      const ask = `Review round ${round} of T-${t.id} "${t.title}", requested by @${me.handle}.${note?.trim() ? `\n\n${note.trim()}` : ''}\n\n`
        + (this.renderCodeRefs(t.id) ? this.renderCodeRefs(t.id) + '\n\n' : '')
        + `@${reviewer.handle}: read the ticket with ticket_get${round > 1 ? ' and what changed since your last round' : ''}, then check the work yourself. Post findings here, addressed to @${me.handle}. `
        + `Then set check #${item.id} with a one-line verdict: done if it passes, or leave it open with an outcome saying what must change. Do not change the ticket's status or assignee, and do not edit files.`;
      const live = this.activeSession(reviewer.id);
      if (convId) { this.joinConv(convId, me.id); this.joinConv(convId, reviewer.id); this.post(convId, by, ask, true); }
      else convId = this.openConversation({ by, members: [reviewer.handle], title: `Review: T-${t.id} ${shortLabel(t)}`, about: [`T-${t.id}`], tags: ['review', ...this.tagsOf('ticket', t.id)].slice(0, 5), message: ask, urgent: true });
      if (!live) {
        // nobody to wake: a new session takes the request as its prompt, so the chat notice is not delivered a second time
        this.db.run(`UPDATE notices SET delivered_at=?, read_at=? WHERE staff_id=? AND delivered_at IS NULL AND event_id IN
          (SELECT id FROM events WHERE type<>? AND ((entity_type='conversation' AND entity_id=?) OR (entity_type='ticket' AND entity_id=?)))`,
          now(), now(), reviewer.id, BROADCAST_TYPE, convId, t.id);
        const earlier = revived ? `You reviewed T-${t.id} before, in an earlier session that has since ended. Your earlier findings are in C-${convId}: read them first.\n\n` : '';
        const queued = this.startupGuidance() ? renderEntry('review-legacy', {
          'task.earlierreview': earlier, 'task.ticket': `T-${t.id}`, 'task.conversation': `C-${convId}`,
          'task.round': String(round), 'task.title': t.title, 'task.requester': me.handle,
          'task.reviewnote': note?.trim() ? `\n\n${note.trim()}` : '', 'task.reviewer': reviewer.handle,
          'task.revisioncue': round > 1 ? ' and what changed since your last round' : '', 'task.check': String(item.id),
        }) : `${earlier}You have been asked to review T-${t.id} (C-${convId}).\n\n${ask}`;
        this.queuePrompt(reviewer.id, queued, { ticket_id: t.id, position: REVIEW_POOL, conversations: [convId], wake: ['review'] });
      }
      this.emit({ type: 'review.requested', entity: ['ticket', t.id], actor: by, project_id: t.project_id, payload: { reviewer: reviewer.id, round, conversation: convId, reason: how, revived: !!revived, skipped: [...new Set(skipped)] },
        summary: `T-${t.id} review round ${round} → @${reviewer.handle} (${revived ? 'revived ' : ''}${how}), C-${convId}` });
      this.logTicket(t.id, by, 'note', `Review round ${round} → @${reviewer.handle} (${revived ? 'revived ' : ''}${how}); check #${item.id}; findings in C-${convId}`);
      return `Review round ${round} of T-${t.id} → @${reviewer.handle} (${revived ? 'revived ' : ''}${how}). T-${t.id} is in review with check #${item.id} open for their verdict; findings come in C-${convId}. Answer them there; end your turn while you wait.`;
    });
  }

  /** Collect legacy reads outside the write lock. Resume only this call, with the original round and ticket links. */
  private withPrHeads<T>(prs: string[], purpose: 'review' | 'rebase' | 'sign-off', by: number, ticketId: number,
    session: number | undefined, commit: (heads: PinnedHead[]) => T): T | PendingHeads {
    if (!prs.length) return this.db.tx(() => commit([]));
    const bad = prs.filter(u => !githubPrUrl(u));
    if (bad.length) fail(`Not a GitHub pull request URL: ${bad.join(', ')}. Use https://github.com/<owner>/<repo>/pull/<n>, or give an exact commit.`);
    const unique = [...new Set(prs)], project = this.ticket(ticketId).project_id;
    const legacy = new Map<string, PrHead>();
    const read = this.db.tx(() => this.forgeHeadReader(this, by, unique, project, session));
    for (const pr of unique) {
      if (read?.linked.has(pr)) continue;
      try { legacy.set(pr, this.prHeadReader(pr)); }
      catch (e) {
        read?.retire();
        return fail(`Could not read the head of ${pr}: ${(e as Error).message}. ${purpose === 'review' ? 'Retry, or give the exact commit in the packet.' : 'Retry shortly.'}`);
      }
    }
    const finish = () => this.db.tx(() => {
      if (this.ticket(ticketId).project_id !== project) fail('Ticket project changed during the PR read. Retry.');
      const managed = read?.poll();
      if (read && !managed) return;
      return commit(unique.map(pr => {
        const head = managed?.get(pr) ?? legacy.get(pr)!;
        if (head.state !== 'OPEN') fail(`${pr} is ${head.state.toLowerCase()}; ${purpose} requires an open PR.`);
        return { pr, head: head.head };
      }));
    });
    return read ? new PendingHeads(finish, read) : finish()!;
  }

  /** The heads a round was pinned to, its trivial rebases (T-243), and the heads its PASS now covers. */
  roundHeads(r: ReviewRound) {
    const pinned: PinnedHead[] = JSON.parse(r.packet_json).heads ?? [];
    if (!pinned.length) return {};
    const rebases = this.db.all<{ id: number; actor_id: number; payload: string; created_at: string }>(
      `SELECT id,actor_id,payload,created_at FROM events WHERE type='review.rebased' AND entity_type='ticket' AND entity_id=? ORDER BY id`, r.ticket_id)
      .map(e => ({ event: e.id, by: e.actor_id, at: e.created_at, ...JSON.parse(e.payload) as { request_event_id: number; moved: { pr: string; from: string; to: string }[]; note: string } }))
      .filter(e => e.request_event_id === r.request_event_id);
    const current = new Map(pinned.map(h => [h.pr, h.head]));
    for (const e of rebases) for (const m of e.moved) current.set(m.pr, m.to);
    return { heads: pinned,
      rebases: rebases.map(e => ({ event: e.event, by: '@' + this.staff(e.by).handle, at: e.at, moved: e.moved, note: e.note })),
      current_heads: [...current].map(([pr, head]) => ({ pr, head })) };
  }

  /**
   * T-243: the author rebased a PR whose PASS should stand (no conflicts in the changed files). Records old → new head with
   * the author's note, keeps the PASS, and tells the reviewer quietly. A non-trivial rebase is a new review_request round.
   */
  reviewRebase(by: number, ticketId: number, note: string, session?: number) {
    const text = note?.trim() ?? '';
    if (!text || /[\r\n]/.test(text) || text.length > 240) fail('Give one line (max 240 chars) saying why the rebase is trivial, e.g. "no conflicts in changed files".');
    const t = this.ticket(ticketId);
    if (closed(t.status)) fail(`T-${t.id} is ${t.status}.`);
    if (by !== t.assignee_id || this.staff(by).status !== 'active') fail(`Only the active assignee of T-${t.id} can record a rebase of its reviewed PR.`);
    const round = () => {
      const latest = this.db.get<{ id: number }>(`SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1`, t.id);
      const r = latest && this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE request_event_id=?', latest.id);
      if (!r || r.superseded_at) return fail(`T-${t.id} has no current structured review round.`);
      if (!r.result_json || JSON.parse(r.result_json).verdict !== 'pass') return fail(`Round ${r.round} of T-${t.id} has no PASS to keep. Request a review round instead.`);
      const item = this.db.get<Item>('SELECT * FROM items WHERE id=?', r.item_id);
      if (!item || item.state !== 'done') return fail(`The review check of T-${t.id} is no longer passed. Request a review round instead.`);
      const now_ = this.roundHeads(r);
      if (!now_.current_heads) return fail(`Round ${r.round} of T-${t.id} was not requested by PR link, so there is no PR head to move. Request a review round for the new commit.`);
      return { r, current: now_.current_heads };
    };
    const before = round();
    return this.withPrHeads(before.current.map(h => h.pr), 'rebase', by, ticketId, session, fresh => {
      const live = this.ticket(ticketId);
      const { r, current } = round();
      if (closed(live.status) || by !== live.assignee_id || this.staff(by).status !== 'active'
        || r.request_event_id !== before.r.request_event_id || JSON.stringify(current) !== JSON.stringify(before.current))
        fail('The review round or ticket changed while the PR was being read. Retry.');
      const moved = fresh.map(f => ({ pr: f.pr, from: current.find(c => c.pr === f.pr)!.head, to: f.head })).filter(m => m.from !== m.to);
      if (!moved.length) fail('No PR head has moved since the reviewed (or last recorded) head; nothing to record.');
      const reviewer = this.staff(r.reviewer_id), lines = moved.map(m => `${m.pr} ${m.from.slice(0, 12)} → ${m.to.slice(0, 12)}`).join('; ');
      const event = this.emit({ type: 'review.rebased', entity: ['ticket', t.id], actor: by, explicitOnly: true,
        notify: reviewer.status === 'active' ? [reviewer.id] : [],
        summary: `T-${t.id}: the author recorded a trivial rebase; your round ${r.round} PASS stands. ${lines}. Note: ${text}. No action needed.`,
        payload: { request_event_id: r.request_event_id, round: r.round, moved, note: text } });
      this.logTicket(t.id, by, 'note', `Trivial rebase, round ${r.round} PASS kept: ${lines} (${text})`);
      this.refreshPendingForgeSignoff(t.id);
      // T-247: the PASS now covers the new head, so a PR the host could not mark ready (its head had moved) can be marked now.
      this.queuePrActions(t.id, r.request_event_id, 'ready', moved.map(m => m.pr), by);
      return { recorded: event, round: r.round, moved, note: text,
        next: 'The PASS covers the new head. Merge still needs green CI on it. A rebase that resolved conflicts or changed behaviour needs a new review_request round instead.' };
    });
  }

  /** T-125 owns this optional column. Never create an approval here; all review-bearing changes invalidate it. */
  private clearReviewApproval(itemId: number) {
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM items WHERE id=?', itemId);
    if (row && 'landing_approval_id' in row) this.db.run('UPDATE items SET landing_approval_id=NULL WHERE id=?', itemId);
  }

  /** Same all-staff read authorization as ticket_get; reports stay retained even after sign-off. */
  getReview(ticketId: number, round?: number) {
    this.ticket(ticketId);
    const r = round === undefined
      ? this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1', ticketId)
      : this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE ticket_id=? AND round=?', ticketId, round);
    if (!r) return fail('No structured review packet for this ticket/round. Legacy review findings remain in their linked chat.');
    const result: ReviewVerdict | null = r.result_json ? JSON.parse(r.result_json) : null;
    return { ticket: `T-${r.ticket_id}`, round: r.round, request_event_id: r.request_event_id,
      requester: '@' + this.staff(r.requester_id).handle, reviewer: '@' + this.staff(r.reviewer_id).handle, check: r.item_id,
      source_id: r.source_id, packet: JSON.parse(r.packet_json), criteria: roundCriteria(r), result,
      ...this.roundHeads(r),
      outcome: result ? reviewResultText(ticketId, r.round, result, roundCriteria(r)) : 'pending',
      report_link: reviewReportLink(ticketId, r.round), retention: 'retained; no automatic expiry',
      superseded: !!r.superseded_at || r.request_event_id !== this.db.get<{ id: number }>(`SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1`, ticketId)?.id,
      submitted_at: r.submitted_at };
  }

  submitReview(by: number, ticketId: number, round: number, sourceId: string, input: ReviewVerdictInput) {
    return this.db.tx(() => {
      const r = this.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE ticket_id=? AND round=?', ticketId, round)
        ?? fail('No structured round. Use the existing review chat for legacy requests.');
      const t = this.ticket(ticketId), reviewer = this.staff(by);
      if (by !== r.reviewer_id || reviewer.status !== 'active' || this.reviewIneligible(reviewer, t, r.requester_id, true))
        fail('Only the active assigned independent reviewer can submit this verdict.');
      if (sourceId !== r.source_id) fail('Source fingerprint does not match the immutable review packet.');
      const latest = this.db.get<{ id: number }>(`SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1`, ticketId);
      const item = this.db.get<Item>('SELECT * FROM items WHERE id=?', r.item_id)!;
      if (r.superseded_at || latest?.id !== r.request_event_id || item.reviewer_id !== by || item.state === 'struck') fail('This review round is superseded or rerouted. Read the latest packet.');
      const result = reviewVerdictSchema.parse(input), json = JSON.stringify(result), criteria = roundCriteria(r);
      if (r.result_json) {
        // Re-parse the stored verdict so ones recorded before T-245 (no criteria key) still match an exact retry.
        if (json !== JSON.stringify(reviewVerdictSchema.parse(JSON.parse(r.result_json)))) fail('A verdict is already recorded; corrections require rework and a new review_request round.');
        return reviewResultText(ticketId, round, result, criteria);
      }
      if (t.status !== 'review' || item.state !== 'open') fail('Ticket/check is no longer pending review. Request a new round after rework.');
      const problem = criteriaProblem(criteria, result.criteria);
      if (problem) fail(problem);
      if (result.verdict === 'pass' && this.itemsOf('ticket', ticketId).some(i => i.state === 'open' && i.id !== item.id))
        fail('Other checklist items reopened during review. Complete them before submitting a PASS.');
      const tally = criteria.length ? ` [criteria ${result.criteria.filter(c => c.met).length}/${criteria.length} met]` : '';
      const outcome = `${result.verdict === 'pass' ? 'PASS' : 'CHANGES'}${tally}: ${result.summary}`.slice(0, LINE);
      this.db.run('UPDATE items SET state=?, outcome=?, updated_by=?, updated_at=? WHERE id=?', result.verdict === 'pass' ? 'done' : 'open', outcome, by, now(), item.id);
      this.clearReviewApproval(item.id);
      const text = reviewResultText(ticketId, round, result, criteria);
      const event = this.emit({ type: 'review.completed', entity: ['ticket', ticketId], actor: by,
        notify: [r.requester_id, t.assignee_id], excludeNoticeFor: result.verdict === 'pass' ? t.owner_id ?? undefined : undefined,
        explicitOnly: true, delivery: 'batched', summary: text,
        payload: { request_event_id: r.request_event_id, round, source_id: sourceId, reviewer: by, check: item.id,
          verdict: result.verdict, summary: result.summary, findings: result.findings, criteria: result.criteria, report: reviewReportLink(ticketId, round) } });
      this.db.run('UPDATE review_rounds SET result_json=?, result_event_id=?, submitted_at=? WHERE request_event_id=?', json, event, now(), r.request_event_id);
      this.logTicket(ticketId, by, 'note', `Review round ${round}: ${outcome}; report ${reviewReportLink(ticketId, round)}`);
      // T-247: the host, not the reviewer, marks the reviewed PR(s) ready. A failure there shows on the ticket; the verdict stands.
      if (result.verdict === 'pass') {
        const heads = this.roundHeads(r).current_heads;
        this.offerTicketSignoff(ticketId, by, { mode: 'review', heads, review_event_id: event });
        if (heads?.length) this.queuePrActions(ticketId, r.request_event_id, 'ready', heads.map(h => h.pr), by);
      }
      return text;
    });
  }

  /** T-247: queue host-run PR state changes (drained by src/pr-lifecycle.ts). A newer action replaces any still pending on that PR. */
  private queuePrActions(ticketId: number, requestEventId: number, action: 'ready' | 'draft', prs: string[], by: number) {
    for (const pr of new Set(prs)) {
      // A ready whose gh call may already have reached GitHub (mutating_at) stays pending: the host reconciles it first.
      this.db.run(`UPDATE pr_actions SET state='skipped', detail='Replaced by a later review action.', finished_at=? WHERE pr=? AND state='pending' AND mutating_at IS NULL`, now(), pr);
      // The host runs a PR's actions strictly in order; reconcile that uncertain ready now instead of after its retry backoff.
      this.db.run(`UPDATE pr_actions SET next_at=? WHERE pr=? AND state='pending' AND mutating_at IS NOT NULL AND next_at>?`, now(), pr, now());
      this.db.run(`INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,?,?,?,?,?)`,
        ticketId, pr, action, requestEventId, by, now(), now());
    }
  }

  /** T-247: a quiet ticket event (no notices) plus a log line for a PR transition the host made or could not make. */
  recordPrTransition(ticketId: number, actor: number, type: string, summary: string, payload: Record<string, unknown>) {
    this.db.tx(() => {
      this.emit({ type, entity: ['ticket', ticketId], actor, explicitOnly: true, summary, payload });
      this.logTicket(ticketId, actor, 'note', summary);
    });
  }

  /** T-247: the behind-master limit for a ticket's PR: project override, else company setting, else 5. 0 turns the nudge off. */
  rebaseBehindLimit(ticketId: number): number {
    const project = this.db.get<{ n: number | null }>('SELECT p.rebase_behind_limit n FROM tickets t JOIN projects p ON p.id=t.project_id WHERE t.id=?', ticketId)?.n;
    return project ?? this.companyBehindLimit();
  }

  /** Effective company PR policy and the selected project's explicit override, if any. */
  prPolicy(project?: string) {
    const company = this.companyBehindLimit();
    if (project === undefined) return { company, override: null };
    const row = this.db.get<{ rebase_behind_limit: number | null }>('SELECT rebase_behind_limit FROM projects WHERE slug=?', project)
      ?? fail('No such project.');
    return { company, override: row.rebase_behind_limit };
  }

  /** T-247 (managers): set the company behind-master limit, or a project's override (null clears it back to the company value). */
  setPrPolicy(by: number, p: { behind_limit: number | null; project?: string }) {
    if (!this.canManage(this.staff(by))) fail('Only a manager or human can set PR policy.');
    const n = p.behind_limit;
    if (n !== null && (!Number.isInteger(n) || n < 0 || n > 1000)) fail('behind_limit is a whole number from 0 (off) to 1000.');
    return this.db.tx(() => {
      if (p.project) {
        const project = this.db.get<{ id: number; slug: string }>('SELECT id,slug FROM projects WHERE slug=?', p.project.replace(/^P:/i, ''))
          ?? fail(`No project ${p.project}.`);
        this.db.run('UPDATE projects SET rebase_behind_limit=?, updated_at=? WHERE id=?', n, now(), project.id);
        return { project: `P:${project.slug}`, behind_limit: n ?? `inherits company (${this.companyBehindLimit()})` };
      }
      if (n === null) this.db.run(`DELETE FROM company_settings WHERE key='pr.rebase_behind_limit'`);
      else this.db.run(`INSERT INTO company_settings (key,value,updated_by,updated_at) VALUES ('pr.rebase_behind_limit',?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at`, String(n), by, now());
      return { company: true, behind_limit: this.companyBehindLimit() };
    });
  }

  private companyBehindLimit() {
    const v = this.db.get<{ value: string }>(`SELECT value FROM company_settings WHERE key='pr.rebase_behind_limit'`)?.value;
    return v === undefined ? DEFAULT_REBASE_BEHIND_LIMIT : Number(v);
  }

  /** New work must be independent and within capacity. Same-ticket rounds retain their reviewer,
   * including retirement revival, but never override a pause, conflict or removed reviewer role. */
  private reviewIneligible(s: Staff, t: Ticket, by: number, sameTicket = false): string | undefined {
    if (s.id === t.assignee_id || s.id === t.owner_id || s.id === by) return 'reviewer is the assignee, owner or requester';
    if (s.kind !== 'agent') return 'reviewer is not a reviewer agent';
    if (s.admin_retired_at) return 'reviewer was administratively retired';
    if (s.status !== 'active' && !(sameTicket && s.status === 'retired')) return `reviewer is ${s.status}`;
    const earlierRole = s.status === 'retired' ? this.lastWorkerPosition(s.id) : undefined;
    const role = s.status === 'retired'
      ? earlierRole?.slug === REVIEW_POOL && !earlierRole.deleted_at
      : this.seatsOf(s.id).some(p => p.slug === REVIEW_POOL && p.kind === 'worker');
    if (!role) return 'reviewer pool seat is unavailable';
    const open = this.db.get<{ n: number }>(`SELECT COUNT(DISTINCT i.owner_id) n FROM items i JOIN tickets x ON x.id=i.owner_id WHERE i.owner_type='ticket' AND i.reviewer_id=? AND i.state='open' AND x.status NOT IN ('done','cancelled')`, s.id)!.n;
    if (!sameTicket && open >= REVIEW_CAPACITY) return `reviewer already holds ${open} open reviews (capacity ${REVIEW_CAPACITY})`;
    return undefined;
  }

  /** The latest open-or-concluded review chat of a ticket that the reviewer has posted in or been asked in (by its title and link). */
  private reviewChat(ticketId: number, reviewerId: number): number | undefined {
    return this.db.get<{ id: number }>(
      `SELECT c.id FROM conversations c JOIN links l ON l.from_type='conversation' AND l.from_id=c.id AND l.to_type='ticket' AND l.to_id=?
        WHERE c.kind='chat' AND c.title LIKE ? AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=c.id AND (m.author_id=? OR m.body LIKE ?))
        ORDER BY c.id DESC LIMIT 1`, ticketId, `Review: T-${ticketId} %`, reviewerId, `%@${this.staff(reviewerId).handle}%`)?.id;
  }

  /** Reviewers who can take more work: active (not paused or retired), with their review checks on tickets in the given set. */
  private liveReviewers(onTickets: number[]): { id: number; last: string }[] {
    if (!onTickets.length) return [];
    return this.db.all<{ id: number; last: string }>(
      `SELECT i.reviewer_id id, MAX(i.updated_at) last FROM items i JOIN staff s ON s.id=i.reviewer_id
        WHERE i.owner_type='ticket' AND i.state<>'struck' AND i.owner_id IN (${onTickets.map(() => '?').join(',')}) AND s.status='active' GROUP BY i.reviewer_id ORDER BY last DESC, i.reviewer_id`, ...onTickets);
  }

  /** Tickets related to this one by lineage: parent, siblings, children (by parent or farmed-out item), depends-on and found-in, each way. */
  relatedTickets(t: Ticket): number[] {
    const ids = this.db.all<{ id: number | null }>(
      `SELECT ? id UNION SELECT id FROM tickets WHERE parent_id=? OR (? IS NOT NULL AND parent_id=?) OR origin_ticket_id=? UNION SELECT ?
       UNION SELECT depends_on FROM ticket_deps WHERE ticket_id=? UNION SELECT ticket_id FROM ticket_deps WHERE depends_on=?
       UNION SELECT sub_ticket_id FROM items WHERE owner_type='ticket' AND owner_id=? AND sub_ticket_id IS NOT NULL
       UNION SELECT owner_id FROM items WHERE owner_type='ticket' AND sub_ticket_id=?`,
      t.parent_id, t.id, t.parent_id, t.parent_id, t.id, t.origin_ticket_id, t.id, t.id, t.id, t.id);
    return [...new Set(ids.map(r => r.id).filter((x): x is number => x != null && x !== t.id))];
  }

  private lineageReviewer(t: Ticket, by: number, skipped: string[]): Staff | undefined {
    const r = this.liveReviewers(this.relatedTickets(t)).find(r => {
      const s = this.staff(r.id), reason = this.reviewIneligible(s, t, by);
      if (reason) skipped.push(`@${s.handle}: ${reason}`);
      return !reason;
    });
    return r ? this.staff(r.id) : undefined;
  }

  /** A live reviewer whose reviewed tickets share the most tags with this one (at least one), and who has room for another review. */
  private tagReviewer(t: Ticket, by: number, skipped: string[]): Staff | undefined {
    const tags = this.tagsOf('ticket', t.id);
    if (!tags.length) return undefined;
    const reviewed = this.db.all<{ id: number }>(`SELECT DISTINCT owner_id id FROM items WHERE owner_type='ticket' AND reviewer_id IS NOT NULL AND owner_id<>?`, t.id).map(r => r.id);
    let best: { id: number; score: number; last: string } | undefined;
    for (const r of this.liveReviewers(reviewed)) {
      const s = this.staff(r.id), reason = this.reviewIneligible(s, t, by);
      if (reason) { skipped.push(`@${s.handle}: ${reason}`); continue; }
      const theirs = new Set(this.db.all<{ name: string }>(`SELECT DISTINCT g.name FROM items i JOIN taggings x ON x.entity_type='ticket' AND x.entity_id=i.owner_id JOIN tags g ON g.id=x.tag_id
        WHERE i.owner_type='ticket' AND i.state<>'struck' AND i.reviewer_id=?`, r.id).map(x => x.name));
      const score = tags.filter(g => theirs.has(g)).length;
      if (score && (!best || score > best.score || (score === best.score && r.last > best.last))) best = { id: r.id, score, last: r.last };
    }
    return best ? this.staff(best.id) : undefined;
  }

  /** Step (d): a fresh reviewer from the pool. Not through spawnWorker: the one asking is usually a coder, and the ticket's assignee must not change. */
  private hireReviewer(t: Ticket, asker: Staff): Staff {
    const pos = this.db.get<Position>('SELECT * FROM positions WHERE slug=? AND deleted_at IS NULL', REVIEW_POOL);
    if (!pos || pos.kind !== 'worker') fail(`There is no "${REVIEW_POOL}" worker pool to take a review from. Ask a manager to define one (position_define kind "worker").`);
    const manager = t.owner_id ? this.staff(t.owner_id) : this.managersOf(asker)[0] ?? asker;
    const { handle, name } = this.workerName(pos!, t.id);
    return this.hire({ handle, name, kind: 'agent', position: pos!.slug, manager: manager.handle, by: asker.id });
  }

  /** Retirement keeps identity and history; an intentional contact starts a fresh session, never an old native session. */
  /** post (T-314): the C-n:m that woke them, so the prompt names the post rather than a whole conversation. */
  /** Returns the session it continued, if any. */
  private reviveWorker(s: Staff, reason: string, ticketId?: number, conversations: number[] = [], queue = true, post?: string, actor?: number): Session | undefined {
    if (s.status !== 'retired' || s.kind !== 'agent' || s.admin_retired_at) return;
    const role = this.lastWorkerPosition(s.id);
    if (!role || role.deleted_at) return;
    const last = this.db.get<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', s.id);
    const warm = last && last.position_id === role.id && this.continuable(last) ? last : undefined;
    this.db.run(`UPDATE staff SET status='active' WHERE id=?`, s.id);
    this.seat(s.id, role.slug);
    // Within the hold its last session continues where it stopped: same home, same native session, a still-warm cache. Its
    // threads wait for the next retirement; a fresh revival leaves the old sessions' archives due.
    if (warm) cancelThreadArchive(this, warm.id);
    if (warm) this.db.run(`UPDATE sessions SET status='idle', ended_at=NULL, end_requested=0, error=NULL,
      ticket_id=COALESCE(?, ticket_id), updated_at=? WHERE id=?`, ticketId ?? null, now(), warm.id);
    if (queue) {
      const earlier = warm ? `This continues your previous session S-${warm.id}: your home and context are as you left them. `
        : last ? `Earlier session: S-${last.id}. Read its record if needed; its home and native session have ended. ` : '';
      const followup = ticketId ? `Read T-${ticketId} with ticket_get and reassess the issue in light of the follow-up assignment.`
        : post ? `Read the new message with conv_read ${post} (add before to see what led up to it) and answer it.`
        : `Read ${conversations.map(id => `C-${id}`).join(', ')} with conv_read and a limit, and answer the new message.`;
      const prompt = this.startupGuidance() ? renderEntry('revival', {
        'task.reason': reason, 'role.title': role.title, 'task.earlierSession': earlier, 'task.followup': followup,
      }) : `You have been revived for ${reason}. Your role is ${role.title}. ${earlier}${followup}`;
      this.queuePrompt(s.id, prompt, { ticket_id: ticketId, position: role.slug, conversations, wake: ['revival'] });
    }
    this.emit({ type: 'staff.revived', entity: ['staff', s.id], actor, payload: warm ? { continued: `S-${warm.id}` } : undefined,
      summary: `@${s.handle} is back for ${reason}${warm ? `, continuing S-${warm.id}` : ''}` });
    return warm;
  }

  /**
   * Whether a revival can continue this ended session rather than start a fresh one: it is still held (heldForRevival), its home
   * is on disk, nothing was pending on it, its account still exists, is enabled and points to the native profile its last turn
   * ran in, and a Codex thread has not been archived.
   */
  private continuable(s: Session): boolean {
    if (!heldForRevival(this, s) || !existsSync(s.home_dir!)) return false;
    const change = this.switchState(s);
    if (change.pending || change.seed || change.handover || change.live_handover) return false;
    const account = s.account_id ? this.db.get<Account>('SELECT * FROM accounts WHERE id=?', s.account_id) : undefined;
    if (!account || account.disabled_at || !s.native_profile || nativeSessionProfile(account) !== s.native_profile) return false;
    return s.runtime !== 'codex' || !this.db.get(`SELECT 1 FROM native_threads WHERE thread_id=? AND profile=? AND archive IN ('archived','missing')`,
      s.sdk_session_id, s.native_profile);
  }

  private lastWorkerPosition(staffId: number): Position | undefined {
    return this.db.get<Position>(`SELECT p.* FROM seats st JOIN positions p ON p.id=st.position_id
      WHERE st.staff_id=? AND p.kind='worker' ORDER BY st.id DESC LIMIT 1`, staffId);
  }

  /** A plain agent's mention is recorded but must not accidentally start a paid session. */
  retiredMentionWarning(body: string): string {
    const handles = [...new Set([...body.matchAll(/@([a-z0-9][a-z0-9_-]*)/g)].map(m => m[1]))]
      .filter(handle => this.db.get<Staff>('SELECT * FROM staff WHERE handle=? AND deleted_at IS NULL', handle)?.status === 'retired');
    return handles.map(handle => `@${handle} is retired; ask a manager to reassign or revive.`).join(' ');
  }

  /** Is this agent a reviewer (seated in the reviewer pool, or on some review check)? Their worker instructions differ (#148). */
  isReviewer(staffId: number): boolean {
    return this.seatsOf(staffId).some(p => p.slug === REVIEW_POOL) || !!this.db.get('SELECT 1 FROM items WHERE reviewer_id=? LIMIT 1', staffId);
  }

  /**
   * Idle sessions of temporary workers the host should end (T-36 #139, #145): idle longer than `idleMs` (by sessions.updated_at),
   * staff with an explicit manager whose seats are all worker pools (never a standing seat). Skipped (C-35): paused staff, and anyone
   * waiting on someone (a ticket in review or blocked, or an open decision), and anyone
   * with an undelivered notice that is work (C-41 review: one still settling in the debounce window would otherwise be lost).
   * `awarenessTypes` (the host's quiet and lazy event types) never hold a session back: they would keep it alive forever.
   */
  sweepable(idleMs: number, awarenessTypes: string[] = []): Session[] {
    const cutoff = new Date(Date.now() - idleMs).toISOString(), at = now();
    return this.db.all<Session>(
      `SELECT x.* FROM sessions x JOIN staff s ON s.id=x.staff_id
        WHERE x.status='idle' AND x.updated_at<? AND s.kind='agent' AND s.status='active' AND s.manager_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=s.id AND (st.until IS NULL OR st.until>?))
          AND NOT EXISTS (SELECT 1 FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=s.id AND (st.until IS NULL OR st.until>?) AND p.kind<>'worker')
          AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.assignee_id=s.id AND t.status NOT IN ('done','cancelled')
                          AND (t.status IN ('review','blocked') OR ${unfinishedTicketDependency}))
          AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.asker_id=s.id AND r.status='open')
          AND NOT EXISTS (SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=s.id AND n.delivered_at IS NULL
                          AND NOT ${awarenessNoticeSql(awarenessTypes)})
        ORDER BY x.id`, cutoff, at, at);
  }

  /** Close a session for good (session_end at turn end, or the idle sweep): mark it done, tell the managers, retire a temporary worker. The host removes the home. */
  closeSession(sessionId: number, summary?: string, retiredBy?: number) {
    const s = this.session(sessionId), me = this.staff(s.staff_id);
    if (summary) this.db.run('UPDATE sessions SET summary=? WHERE id=?', summary, s.id);
    this.db.run(`UPDATE sessions SET status='done', ended_at=? WHERE id=?`, now(), s.id);
    const summarySuffix = `: ${summary ?? s.summary ?? '(no summary)'}`;
    const managers = this.managersOf(me).map(m => m.id);
    this.emit({ type: 'session.ended', entity: ['session', s.id], actor: retiredBy ?? me.id, notify: managers,
      lazyForManagers: retiredBy === undefined,
      summary: retiredBy === undefined ? `@${me.handle} finished S-${s.id}${s.ticket_id ? ` (T-${s.ticket_id})` : ''}${summarySuffix}`
        : `Closed S-${s.id} for @${me.handle}'s administrative retirement.` });
    const seats = this.seatsOf(me.id);
    // a temporary worker leaves with its session, unless the session handed over to another of its own (T-7)
    if (retiredBy === undefined && managers.length && seats.length && seats.every(p => p.kind === 'worker') && !this.activeSession(me.id)) this.retire(me.id);
  }

  /**
   * The graveyard (C-14): agents who have left, newest first, with the tickets they worked or reviewed and when they ended.
   * Built from existing records: staff, seats (their former role), sessions, ticket assignment and review checks.
   */
  graveyard(limit = 200) {
    const gone = this.db.all<Staff & { ended: string | null }>(
      `SELECT s.*, (SELECT MAX(COALESCE(x.ended_at, x.updated_at)) FROM sessions x WHERE x.staff_id=s.id) ended FROM staff s
        WHERE s.status='retired' AND s.kind='agent' AND s.deleted_at IS NULL ORDER BY ended IS NULL, ended DESC, s.id DESC LIMIT ?`, limit);
    const brief = (id: number) => { const t = this.db.get<Ticket>('SELECT * FROM tickets WHERE id=?', id); return t ? { ref: `T-${t.id}`, title: t.title, short: shortLabel(t), status: t.status } : null; };
    return gone.map(s => {
      const role = this.db.get<{ title: string; slug: string }>(`SELECT p.title, p.slug FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=? ORDER BY st.id DESC LIMIT 1`, s.id);
      const last = this.db.get<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', s.id);
      const worked = this.db.all<{ id: number }>(`SELECT ticket_id id FROM sessions WHERE staff_id=? AND ticket_id IS NOT NULL UNION SELECT id FROM tickets WHERE assignee_id=?`, s.id, s.id).map(r => r.id);
      const reviewed = this.db.all<{ id: number }>(`SELECT DISTINCT owner_id id FROM items WHERE owner_type='ticket' AND reviewer_id=?`, s.id).map(r => r.id);
      return {
        handle: s.handle, name: s.name, role: role?.title ?? null, role_slug: role?.slug ?? null, ended_at: s.ended, sessions: this.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions WHERE staff_id=?', s.id)!.n,
        summary: last?.summary ?? last?.error ?? null, swept: !!last?.summary?.startsWith(SWEEP_SUMMARY),
        worked: worked.filter(id => !reviewed.includes(id)).map(brief).filter(Boolean), reviewed: reviewed.map(brief).filter(Boolean),
      };
    });
  }

  // ───────────────────────────── escalation ─────────────────────────────

  escalate(p: { by: number; subject: string; body: string; to?: string; urgent?: boolean; ticket_id?: number; invite?: string[]; block_ticket?: boolean }) {
    return this.db.tx(() => {
      const me = this.staff(p.by);
      let targets: Staff[];
      if (!p.to || p.to === 'manager') { targets = this.managersOf(me); if (!targets.length) targets = [this.nearestHuman(me)].filter(Boolean) as Staff[]; }
      else if (p.to === 'human') targets = [this.nearestHuman(me)].filter(Boolean) as Staff[];
      else targets = [this.staff(p.to)];
      targets = targets.filter(t => t.id !== me.id);
      if (!targets.length) fail('Nobody to escalate to: no manager or human found. Use staff_list and name someone with `to`.');
      const names = targets.map(t => '@' + t.handle).join(', ');
      const convId = this.openConversation({
        by: p.by, kind: 'escalation', title: `Escalation: ${excerpt(p.subject, 120)}`, members: [...targets.map(t => t.handle), ...(p.invite ?? [])],
        tags: ['escalation'], urgent: p.urgent ?? true, about: p.ticket_id ? [`T-${p.ticket_id}`] : [], message: p.body,
      });
      this.emit({ type: 'escalation.raised', entity: ['conversation', convId], actor: p.by, urgent: true, tags: ['escalation'],
        summary: `@${me.handle} escalated to ${names}: ${p.subject} (C-${convId})` });
      if (p.ticket_id) {
        this.noteTicket(p.ticket_id, p.by, `Escalated to ${names} in C-${convId}: ${excerpt(p.subject, 120)}`);
        if (p.block_ticket) this.updateTicket(p.ticket_id, p.by, { status: 'blocked' });
      }
      return { conversation: `C-${convId}`, escalated_to: names };
    });
  }

  // ───────────────────────────── rest notes and the idle nudge (T-56) ─────────────────────────────

  /**
   * Record why this agent is stopping (T-56). Fresh while its session finishes no further turn, and shown on the waiting card meanwhile.
   * blocked needs a reason and who can resolve it, and sets the caller's own in_progress ticket to blocked (the owner hears it as usual).
   */
  restNote(p: { by: number; session_id?: number; category: string; reason?: string; on?: string; ticket_id?: number }) {
    return this.db.tx(() => {
      const me = this.staff(p.by);
      const cat = (Object.hasOwn(REST_CATEGORIES, p.category) ? REST_CATEGORIES[p.category as RestCategory] : undefined)
        ?? fail(`Unknown category "${p.category}". One of: ${Object.keys(REST_CATEGORIES).join(', ')}.`);
      const reason = (p.reason ?? '').replace(/\s+/g, ' ').trim();
      if (reason.length > LINE) fail(`reason must be one terse line (max ${LINE} chars, got ${reason.length}).`);
      if (cat.reason && !reason) fail(`${p.category} needs a reason: ${cat.reason}`);
      let on: string | null = null;
      const raw = p.on?.trim();
      if (raw) {
        if (/^@?[a-z0-9][a-z0-9_-]*$/i.test(raw) && !/^[TDCV]-?\d+$/i.test(raw)) on = '@' + this.staff(raw.replace(/^@/, '')).handle;
        else if (/^D-?\d+$/i.test(raw)) on = `D-${this.request(parseId(raw)).id}`;
        else on = this.refString(this.resolveRef(raw));
      }
      if (cat.on && (p.category === 'blocked' ? !on?.startsWith('@') : !on || !/^(@|T-|D-)/.test(on))) fail(`${p.category} needs \`on\`: ${cat.on}`);
      const session = p.session_id ? this.session(p.session_id) : this.activeSession(me.id);
      const own = this.db.all<Ticket>(`SELECT * FROM tickets WHERE assignee_id=? AND status NOT IN ('done','cancelled') ORDER BY id`, me.id);
      let ticket: Ticket | undefined;
      if (p.ticket_id) {
        ticket = this.ticket(p.ticket_id);
        if (ticket.assignee_id !== me.id) fail(`T-${ticket.id} is not assigned to you: a rest note only speaks for your own work.`);
      } else ticket = own.find(t => t.id === session?.ticket_id) ?? (own.length === 1 ? own[0] : undefined);
      if (p.category === 'blocked' && !ticket) fail(own.length ? `You are assigned several tickets: name the blocked one with \`ticket\` (${own.map(t => `T-${t.id}`).join(', ')}).` : 'blocked applies to a ticket you are working (in_progress), and you have none.');
      if (p.category === 'blocked' && ticket && ticket.status !== 'in_progress' && ticket.status !== 'blocked') fail(`blocked applies to a ticket you are working (in_progress); T-${ticket.id} is ${ticket.status}.`);
      const id = this.db.insert('INSERT INTO rest_notes (staff_id,session_id,ticket_id,category,reason,on_ref,turns,created_at) VALUES (?,?,?,?,?,?,?,?)',
        me.id, session?.id ?? null, ticket?.id ?? null, p.category, reason, on, session?.turns ?? 0, now());
      const line = `${p.category}${on ? ` on ${on}` : ''}${reason ? `: ${reason}` : ''}`;
      let blocked = '';
      if (p.category === 'blocked' && ticket) {
        if (ticket.status === 'in_progress') {
          this.updateTicket(ticket.id, me.id, { status: 'blocked', now: excerpt(`Blocked: ${reason} (can resolve: ${on})`, LINE) });
          blocked = ` T-${ticket.id} is now blocked and its owner has been told; set it back to in_progress yourself when you can go on.`;
        } else blocked = ` T-${ticket.id} was already blocked.`;
        this.noteTicket(ticket.id, me.id, excerpt(`Blocked on ${on}: ${reason}`, 230));
      }
      this.emit({ type: 'rest.noted', entity: ['staff', me.id], actor: me.id, payload: { note: id, category: p.category, ticket: ticket?.id ?? null },
        summary: `@${me.handle} stopped${ticket ? ` (T-${ticket.id})` : ''}: ${line}` });
      const hint = p.category === 'needs-human' && !this.db.get(`SELECT 1 FROM requests WHERE asker_id=? AND status='open' AND kind='assistance'`, me.id)
        ? ' You have no open assistance request: use ask_assistance so a human gets a card with what to do and buttons to answer.'
        : '';
      return `Rest note recorded: ${line}.${blocked}${hint} Now end your turn.`;
    });
  }

  /** The agent's rest note that is still fresh: written in its live session, which has finished no turn after the one it was written in. */
  freshRest(staffId: number, session?: Pick<Session, 'id' | 'turns'>): RestNote | undefined {
    const s = session ?? this.activeSession(staffId);
    if (!s) return undefined;
    const r = this.db.get<RestNote>(`SELECT * FROM rest_notes WHERE staff_id=? AND session_id=? AND ?<=turns+1 ORDER BY id DESC LIMIT 1`, staffId, s.id, s.turns);
    return r ? { ...r, category: restCategory(r.category) } : undefined;
  }

  /**
   * Idle workers the host should look at for a nudge (T-56): an idle session untouched for `idleMs`, a temporary worker (all seats worker
   * pools; standing seats are never nudged, C-44), active (not paused), assigned unblocked work in progress, no fresh rest note, no open
   * request, and no undelivered notice that is work (it will wake them anyway). The host still drops anyone T-49 shows as waiting.
   */
  nudgeCandidates(idleMs: number, awarenessTypes: string[] = [], onlySession?: number): (Session & { work_ticket: number })[] {
    const cutoff = new Date(Date.now() - idleMs).toISOString(), at = now();
    return this.db.all<Session>(
      `SELECT x.* FROM sessions x JOIN staff s ON s.id=x.staff_id
        WHERE x.status='idle' AND x.updated_at<? AND s.kind='agent' AND s.status='active' AND s.manager_id IS NOT NULL AND (? IS NULL OR x.id=?)
          AND x.id=(SELECT MAX(y.id) FROM sessions y WHERE y.staff_id=s.id AND y.status IN ('queued','running','idle'))
          AND EXISTS (SELECT 1 FROM seats st WHERE st.staff_id=s.id AND (st.until IS NULL OR st.until>?))
          AND NOT EXISTS (SELECT 1 FROM seats st JOIN positions p ON p.id=st.position_id WHERE st.staff_id=s.id AND (st.until IS NULL OR st.until>?) AND p.kind<>'worker')
          AND EXISTS (SELECT 1 FROM tickets t WHERE t.assignee_id=s.id AND t.status='in_progress' AND NOT ${unfinishedTicketDependency})
          AND NOT EXISTS (SELECT 1 FROM rest_notes r WHERE r.staff_id=s.id AND r.session_id=x.id AND x.turns<=r.turns+1)
          AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.asker_id=s.id AND r.status='open')
          AND NOT EXISTS (SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=s.id AND n.delivered_at IS NULL
                          AND NOT ${awarenessNoticeSql(awarenessTypes)})
        ORDER BY x.id`, cutoff, onlySession ?? null, onlySession ?? null, at, at)
      .map(x => { const own = this.db.all<{ id: number }>(`SELECT t.id FROM tickets t WHERE t.assignee_id=? AND t.status='in_progress'
        AND NOT ${unfinishedTicketDependency} ORDER BY t.id`, x.staff_id);
        return { ...x, work_ticket: (own.find(t => t.id === x.ticket_id) ?? own[0]).id }; });
  }

  /**
   * One step of the nudge cycle for a candidate session (T-56). Not nudged since its last rest note: nudge it (a normal notice, so it
   * wakes once). Nudged, a turn has finished since, and still no rest note: tell the ticket owner (else the agent's managers) once,
   * as `staff.silent`. Otherwise nothing: one nudge per idle spell, one silent notice per nudge. The next rest note resets the cycle.
   * `recheck` (the host always passes it): eligibility is checked again inside this write transaction, so a rest note, pause, queued
   * prompt, work notice or new waiting signal written after the candidate list was read still holds the nudge off (T-56 review, C-47).
   */
  nudgeStep(candidate: Session & { work_ticket: number }, recheck?: { idleMs: number; awarenessTypes: string[]; waiting?: (s: Staff) => boolean }): 'nudged' | 'silent' | null {
    return this.db.tx(() => {
      const x = recheck ? this.nudgeCandidates(recheck.idleMs, recheck.awarenessTypes, candidate.id)[0] : candidate;
      if (!x) return null;
      const me = this.staff(x.staff_id), t = this.ticket(x.work_ticket);
      if (recheck?.waiting?.(me)) return null;
      const note = this.db.get<{ created_at: string; id: number }>('SELECT id, created_at FROM rest_notes WHERE staff_id=? ORDER BY id DESC LIMIT 1', me.id);
      const nudge = this.db.get<{ id: number; created_at: string; payload: string }>(
        `SELECT id, created_at, payload FROM events WHERE type='staff.nudged' AND entity_type='session' AND entity_id=? ORDER BY id DESC LIMIT 1`, x.id);
      if (!nudge || (note && note.created_at >= nudge.created_at)) {
        this.emit({ type: 'staff.nudged', entity: ['session', x.id], notify: [me.id], payload: { turns: x.turns, ticket: t.id },
          summary: `You have been idle over ${Math.round(NUDGE_IDLE_MS / 60_000)} minutes with T-${t.id} in progress and nothing saying why. If you can carry on, do. `
            + `Otherwise record why with rest_note before ending your turn: waiting (on required: @agent, T-review or D-decision), blocked (reason, plus who can resolve it with \`on\`), needs-human (ask_assistance first), done (nothing pending) or other (reason required).` });
        return 'nudged';
      }
      const turnsAtNudge = (JSON.parse(nudge.payload) as { turns?: number }).turns ?? 0;
      if (x.turns <= turnsAtNudge) return null;   // the nudge has not been answered by a turn yet
      if (this.db.get(`SELECT 1 FROM events WHERE type='staff.silent' AND entity_type='session' AND entity_id=? AND id>?`, x.id, nudge.id)) return null;
      const to = t.owner_id && t.owner_id !== me.id ? [t.owner_id] : this.managersOf(me).map(m => m.id);
      this.emit({ type: 'staff.silent', entity: ['session', x.id], actor: undefined, notify: to, payload: { staff: me.id, ticket: t.id, nudge: nudge.id }, project_id: t.project_id,
        summary: `@${me.handle} is idle on T-${t.id} "${excerpt(t.title, 80)}" and gave no reason after a nudge. Ask them in a conversation, or check the ticket and their session.` });
      this.noteTicket(t.id, me.id, `Idle with no rest note after a nudge; owner told (S-${x.id})`);
      return 'silent';
    });
  }

  /**
   * The manager view of stoppages (T-56): blocked tickets with the reason and who can resolve it, agents silent after a nudge,
   * and counts of rest notes by category (last 7 days and all time) so stoppage reasons can be tracked over time.
   */
  stoppages() {
    const blocked = this.db.all<Ticket>(`SELECT * FROM tickets WHERE status='blocked' ORDER BY updated_at`).map(t => {
      const r = this.db.get<RestNote>(`SELECT * FROM rest_notes WHERE ticket_id=? AND category='blocked' ORDER BY id DESC LIMIT 1`, t.id);
      return { ticket: `T-${t.id}`, title: t.title, short: shortLabel(t), assignee: this.handleOf(t.assignee_id), owner: this.handleOf(t.owner_id), since: t.updated_at,
        reason: r?.reason ?? null, resolve: r?.on_ref ?? null, now: t.now };
    });
    const silent = this.db.all<{ session_id: number; staff_id: number; ticket_id: number; at: string }>(
      `SELECT e.entity_id session_id, json_extract(e.payload,'$.staff') staff_id, json_extract(e.payload,'$.ticket') ticket_id, e.created_at at FROM events e
        WHERE e.type='staff.silent' AND e.id=(SELECT MAX(id) FROM events WHERE type='staff.silent' AND entity_type='session' AND entity_id=e.entity_id)
          AND EXISTS (SELECT 1 FROM sessions x WHERE x.id=e.entity_id AND x.status IN ('idle','queued','running'))
          AND NOT EXISTS (SELECT 1 FROM rest_notes r WHERE r.session_id=e.entity_id AND r.created_at>=e.created_at)
        ORDER BY e.id`).map(r => { const t = this.db.get<Ticket>('SELECT * FROM tickets WHERE id=?', r.ticket_id);
        return { who: this.handleOf(r.staff_id), session: `S-${r.session_id}`, ticket: t ? `T-${t.id}` : null, title: t?.title ?? null, short: t ? shortLabel(t) : null, owner: this.handleOf(t?.owner_id ?? null), since: r.at }; });
    const week = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const rawCounts = this.db.all<{ category: string; week: number; total: number }>(
      `SELECT category, SUM(created_at>=?) week, COUNT(*) total FROM rest_notes GROUP BY category ORDER BY total DESC`, week);
    const counts = Object.keys(REST_CATEGORIES).map(category => ({ category,
      week: rawCounts.filter(r => restCategory(r.category) === category).reduce((n, r) => n + r.week, 0),
      total: rawCounts.filter(r => restCategory(r.category) === category).reduce((n, r) => n + r.total, 0) }));
    const rawWeekly = this.db.all<{ week: string; category: string; count: number }>(
      `SELECT date(created_at,'weekday 0','-6 days') week, category, COUNT(*) count FROM rest_notes GROUP BY week, category ORDER BY week DESC`);
    const weekly = [...new Set(rawWeekly.map(r => r.week))].map(week => ({ week,
      counts: Object.keys(REST_CATEGORIES).map(category => ({ category,
        count: rawWeekly.filter(r => r.week === week && restCategory(r.category) === category).reduce((n, r) => n + r.count, 0) })) }));
    const otherReasons = this.db.all<{ category: string; reason: string; week: number; total: number }>(
      `SELECT category, reason, SUM(created_at>=?) week, COUNT(*) total FROM rest_notes GROUP BY category, reason`, week)
      .filter(r => restCategory(r.category) === 'other')
      .reduce((out, r) => {
        const reason = r.reason || `[${r.category}: no reason recorded]`;
        const prior = out.find(x => x.reason === reason);
        if (prior) { prior.week += r.week; prior.total += r.total; }
        else out.push({ reason, week: r.week, total: r.total });
        return out;
      }, [] as { reason: string; week: number; total: number }[]).sort((a, b) => b.total - a.total || a.reason.localeCompare(b.reason));
    const nudges = this.db.get<{ week: number; total: number }>(`SELECT SUM(created_at>=?) week, COUNT(*) total FROM events WHERE type='staff.nudged'`, week)!;
    const silents = this.db.get<{ week: number; total: number }>(`SELECT SUM(created_at>=?) week, COUNT(*) total FROM events WHERE type='staff.silent'`, week)!;
    return { blocked, silent, categories: Object.entries(REST_CATEGORIES).map(([category, v]) => ({ category, help: v.help })), counts, weekly, otherReasons, nudges: { week: nudges.week ?? 0, total: nudges.total }, silents: { week: silents.week ?? 0, total: silents.total } };
  }

  // ───────────────────────────── attachments ─────────────────────────────

  /** An attachment and the file behind it. Only paths recorded in the table are ever resolved; nothing comes from the caller. */
  attachment(id: number): Attachment & { file: string; conversation_id: number; author: string } {
    const a = this.db.get<Attachment & { conversation_id: number; author: string }>(
      `SELECT a.*, m.conversation_id, '@'||s.handle AS author FROM attachments a JOIN messages m ON m.id=a.message_id JOIN staff s ON s.id=a.created_by WHERE a.id=?`, id)
      ?? fail(`No such attachment: A-${id}`);
    const root = this.context.attachmentsDir, file = join(this.context.home, a.path);
    if (dirname(file) !== root) fail(`A-${id} has a bad path on record.`);
    if (!existsSync(file)) fail(`The file for A-${id} is missing.`);
    return { ...a, file };
  }

  /** Directories a session may write to, and so attach from: its home, plus what the staff member's open assigned tickets grant (as Host.writable).
   *  Only the assignee gets a ticket's workdirs: a reviewer whose session is on the ticket reads, it does not write (T-25, T-36). */
  writableDirs(sessionId: number): string[] {
    const s = this.session(sessionId);
    return [...new Set([...(s.home_dir ? [s.home_dir] : []), ...this.grantedDirs(s.staff_id)])];
  }

  /** Workdirs granted by the open tickets assigned to a staff member. */
  grantedDirs(staffId: number): string[] {
    return this.db.all<{ workdirs: string }>(`SELECT workdirs FROM tickets WHERE assignee_id=? AND status NOT IN ('done','cancelled')`, staffId)
      .flatMap(t => JSON.parse(t.workdirs) as string[]);
  }

  // ───────────────────────────── vault ─────────────────────────────

  vaultStore(p: { by: number; session_id?: number; src: string; title: string; description?: string; tags?: string[]; ticket_id?: number }) {
    if (!existsSync(p.src)) fail(`Nothing at ${p.src}`);
    const id = this.db.insert('INSERT INTO vault (title,description,rel_path,staff_id,session_id,ticket_id,created_at) VALUES (?,?,?,?,?,?,?)',
      p.title, p.description ?? '', '', p.by, p.session_id ?? null, p.ticket_id ?? null, now());
    const rel = join(String(id), basename(p.src)), dest = join(this.context.vaultDir, rel);
    mkdirSync(join(this.context.vaultDir, String(id)), { recursive: true });
    cpSync(p.src, dest, { recursive: true });
    const size = (f: string): number => statSync(f).isDirectory() ? readdirSync(f).reduce((n, c) => n + size(join(f, c)), 0) : statSync(f).size;
    this.db.run('UPDATE vault SET rel_path=?, bytes=? WHERE id=?', rel, size(dest), id);
    if (p.tags?.length) this.setTags('vault', id, p.tags);
    if (p.ticket_id) this.addLink(`T-${p.ticket_id}`, `V-${id}`, p.by);
    this.emit({ type: 'vault.stored', entity: ['vault', id], actor: p.by, tags: p.tags, summary: `@${this.staff(p.by).handle} stored V-${id} "${p.title}" in the vault${p.ticket_id ? ` for T-${p.ticket_id}` : ''}` });
    return { id: `V-${id}`, path: dest };
  }

  vaultSearch(opts: { query?: string; tags?: string[]; ticket_id?: number; limit?: number }) {
    const where = ['1=1'], params: (string | number)[] = [];
    if (opts.query) { where.push('(title LIKE ? OR description LIKE ?)'); params.push(`%${opts.query}%`, `%${opts.query}%`); }
    if (opts.ticket_id) { where.push('ticket_id=?'); params.push(opts.ticket_id); }
    if (opts.tags?.length) where.push(`id IN ${this.taggedIds('vault', opts.tags)}`);
    return this.db.all<any>(`SELECT * FROM vault WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...params, opts.limit ?? 20).map(v => ({
      id: `V-${v.id}`, title: v.title, description: v.description, file: basename(v.rel_path), bytes: v.bytes, tags: this.tagsOf('vault', v.id),
      by: this.handleOf(v.staff_id), ticket: v.ticket_id ? `T-${v.ticket_id}` : null, stored: day(v.created_at),
    }));
  }

  vaultPath(id: number): string {
    const v = this.db.get<{ rel_path: string }>('SELECT rel_path FROM vault WHERE id=?', id) ?? fail(`No such vault item: V-${id}`);
    return join(this.context.vaultDir, v.rel_path);
  }
}

/** Accepts 12, "12", "T-12", "C-12", "S-12", "V-12". */
/** T-314: a conversation reference for reads. "C-14" names the conversation; "C-14:7619" also names one post in it.
 *  Other conversation tools keep parseId, so the post form is only accepted where a read can centre on it. */
export function parseConversationRef(ref: string | number): { conversation: number; message?: number } {
  const m = typeof ref === 'string' ? /^\s*C-?([1-9]\d*):([1-9]\d*)\s*$/i.exec(ref) : null;
  if (!m) return { conversation: parseId(ref) };
  const conversation = Number(m[1]), message = Number(m[2]);
  if (!Number.isSafeInteger(conversation) || !Number.isSafeInteger(message)) fail(`Bad reference: ${ref}`);
  return { conversation, message };
}

export function parseId(ref: string | number): number {
  const n = typeof ref === 'number' ? ref : Number(String(ref).trim().replace(/^[A-Za-z]-?/, '').replace(/^#/, ''));
  return Number.isInteger(n) && n > 0 ? n : fail(`Bad reference: ${ref}`);
}
