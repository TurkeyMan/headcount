import { commandFile, commandLogPath, commandOutput, commandResult, recordCommand } from './command-results.ts';
// The harness tool set. Each tool is bound to a caller identity (ctx), so an agent can only ever act as itself.
// The same definitions serve agent sessions (as MCP tools) and humans (through the CLI).
import { cpSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { BROADCAST_DELIVERIES, Harness, HarnessError, MIGRATION_NOT_APPLIED, IMAGE_MAX_BYTES, IMAGES_PER_MESSAGE, ITEM_KINDS, PRIORITIES, REST_CATEGORIES, TICKET_KINDS, TICKET_STATUSES, parseId, parseConversationRef, AROUND_DEFAULT, AROUND_MAX, CTX_MAX } from './harness.ts';
import { whoamiMemory } from './memory-index.ts';
import type { ImageFile } from './harness.ts';
import { now } from './db.ts';
import { clearForgeConnection, forgeConnectionView, setForgeCiPolicy, setForgeConnection, setProjectForgeRepository, stageForgeAccount } from './forge-config.ts';
import { knowledgeShape, queryKnowledge } from './knowledge-query.ts';
import { FEEDBACK_KINDS, prComments } from './forge-feedback.ts';
import { forgeOpStatus, queueIssueWrite, queuePrClose, queuePrComment, queuePrCreate, queuePrMerge, queuePrUpdate, queueThreadResolve, queueWorktreePush } from './forge-writes.ts';
import { forgeIssueGet, forgeIssues, subscribeForgeRepo } from './forge-issues.ts';
import { PendingHeads, artifactStatus, queueArtifactDownload, queueArtifactRead } from './forge-artifacts.ts';
import { requestRestart } from './host-control.ts';
import { requestWorktree, worktreeStatus } from './worktree-requests.ts';
import { activeWorktrees, createManagedWorktree, fetchManagedWorktree, managedWorktreeStatus, removeManagedWorktree } from './managed-worktrees.ts';
import { approveLanding, assertLandingRebase, requestLanding, landingStatus } from './landing-queue.ts';
import { reviewPacketSchema, reviewVerdictSchema, reviewCriteriaSchema } from './reviews.ts';
import { backfillSessionInstructions } from './home-bootstrap.ts';
import { startupDocuments } from './startup-documents.ts';
import type { Session } from './harness.ts';
import { recordsFor } from './records.ts';
import { querySessionRecords } from './record-query.ts';
import { AGY_PLANS, AGY_PLAN_CHECKED } from './agy-quota.ts';
import { hasProviderEntry } from './provider-entry.ts';
import { NETWORK_NOT_APPLIED } from './network.ts';
import { artifactInputSchema, planInputSchema, stepInputSchema } from './finalisation-metadata-format.ts';
import { recordFinalisationArtifact, recordFinalisationPlan, recordFinalisationObservation, readFinalisationMetadata } from './finalisation-metadata.ts';

/** shellAccess: false when the calling surface may not set Shell access, as for a secondary company in Serve. */
export type Ctx = { h: Harness; staffId: number; sessionId?: number; home?: string; shellAccess?: false; checkAccess?: () => void; heads?: McpHeadCalls; signal?: AbortSignal };
/** wait: for a tool that queues work, the finished result of the operation it returned, or undefined while it is pending. */
export type ToolDef = { name: string; description: string; shape: z.ZodRawShape; run: (ctx: Ctx, args: any) => unknown; humanOnly?: boolean; strict?: boolean;
  wait?: (ctx: Ctx, operation: number) => unknown };

const id = (what: string) => z.union([z.string(), z.number()]).describe(what);
const modelEffort = z.string().min(1).max(40).nullable().describe('A reasoning effort reported for the chosen account/model, or null to inherit effort.');
const tags = z.array(z.string()).optional().describe('Relevance tags, lowercase (shared vocabulary across KB, conversations, tickets; see tags_list)');
const handles = (what: string) => z.array(z.string()).describe(what);
const defs: ToolDef[] = [];
const tool = <S extends z.ZodRawShape>(name: string, description: string, shape: S, run: (ctx: Ctx, a: z.infer<z.ZodObject<S>>) => unknown, strict = false,
  wait?: ToolDef['wait']) => defs.push({ name, description, shape, run: run as ToolDef['run'], strict, ...(wait ? { wait } : {}) });
/** Tools that pin PR heads, which a linked repository's forge account reads through the Host. */
export const PR_HEAD_TOOLS: ReadonlySet<string> = new Set(['review_request', 'review_rebase', 'ticket_sign_off']);
const requireManager = (c: Ctx) => { if (!c.h.canManage(c.h.staff(c.staffId))) throw new HarnessError('Your position does not carry management rights for this. Ask your manager.'); };
tool('finalisation_artifact_record', 'Append a D-103 artifact metadata declaration/version. Operator attestation requires management. No ownership verification, grant or filesystem action.', {
  ticket: id('T-12'), input: artifactInputSchema,
}, (c, a) => recordFinalisationArtifact(c.h, c.staffId, parseId(a.ticket), a.input), true);
tool('finalisation_plan_record', 'Append an immutable metadata-only proposal with exact expected review/artifact/reference tokens. Supersession is CAS. Never grants execution or completion.', {
  ticket: id('T-12'), input: planInputSchema,
}, (c, a) => recordFinalisationPlan(c.h, c.staffId, parseId(a.ticket), a.input), true);
tool('finalisation_observation_record', 'Append a simulated, blocked or informational metadata observation. Requires exact current plan/artifact and previous attempt. No actual intent/success or Finalised.', {
  ticket: id('T-12'), input: stepInputSchema,
}, (c, a) => recordFinalisationObservation(c.h, c.staffId, parseId(a.ticket), a.input), true);
tool('finalisation_metadata_get', 'Read metadata-only finalisation history and derived drift. All-staff ticket read policy. Records do not imply execution authority.', {
  ticket: id('T-12'), kind: z.enum(['artifact','plan','step','all']).default('all'), record: z.number().int().positive().optional(),
}, (c, a) => readFinalisationMetadata(c.h, parseId(a.ticket), a.kind, a.record), true);
const startupText = z.string().max(8000);
const startupRecord = z.object({ slug: z.string(), text: startupText }).strict();
const scopedReviewCriteria = z.array(z.object({ slug: z.string(), criteria: reviewCriteriaSchema }).strict()).max(100);
tool('startup_guidance_set', 'Configure startup guidance and review criteria for the company, projects and roles. Saving the company record enables repository templates for new sessions. Omitted fields stay as they are. A criteria list replaces the stored list in full; every new review round must answer each applicable criterion by id.', {
  company: z.object({ name: z.string().trim().min(1).max(160), text: startupText }).strict().optional(),
  projects: z.array(startupRecord).max(100).optional(), roles: z.array(startupRecord).max(100).optional(),
  review_criteria: z.object({
    company: reviewCriteriaSchema.optional().describe('Ordered company criteria [{id, text}]; [] clears them'),
    projects: scopedReviewCriteria.optional(),
    roles: scopedReviewCriteria.optional(),
  }).strict().optional().describe('Ordered {id, text} criteria each review must check off (company, ticket project, assignee role)'),
},(c, a) => { requireManager(c); c.h.setStartupGuidance(c.staffId, a); return { saved: true }; });
tool('startup_homes_backfill', 'Inventory existing company session homes and optionally create their missing instruction pair. Defaults to preview. Preserves existing instruction files, skips running and missing homes, and never starts or restarts sessions.', {
  apply: z.boolean().default(false),
}, (c, { apply }) => {
  requireManager(c);
  const { h } = c;
  if (!h.startupGuidance()) throw new HarnessError('Configure company startup guidance before backfilling homes');
  const database = h.db.get<{ file: string }>("SELECT file FROM pragma_database_list WHERE name='main'")?.file;
  if (!database || !isAbsolute(database)) throw new HarnessError('Backfill requires a file-backed company database');
  const root = join(dirname(database), 'homes');
  const homes = h.db.all<{ home_dir: string; id: number }>(
    'SELECT home_dir, MAX(id) AS id FROM sessions WHERE home_dir IS NOT NULL GROUP BY home_dir ORDER BY id');
  const results = homes.map(home => {
    try {
      return h.db.tx(() => {
        const session = h.db.get<Session>('SELECT * FROM sessions WHERE home_dir=? ORDER BY id DESC LIMIT 1', home.home_dir);
        if (!session) return { session: `S-${home.id}`, outcome: 'no retained session' };
        const ref = `S-${session.id}`;
        if (h.db.get("SELECT 1 FROM sessions WHERE home_dir=? AND status='running'", home.home_dir))
          return { session: ref, outcome: 'running session' };
        const staff = h.staff(session.staff_id);
        const role = session.position_id ? h.position(session.position_id) : h.seatsOf(staff.id)[0];
        const documents = startupDocuments(h, session, staff, role);
        return { session: ref, outcome: backfillSessionInstructions(root, home.home_dir, documents!.homeText, apply) };
      });
    } catch (error) {
      return { session: `S-${home.id}`, outcome: error instanceof Error ? error.message : String(error) };
    }
  });
  return { apply, results };
});
const objectId = z.string().regex(/^[0-9a-f]{40}$/);
const landingObjects = {
  commit: objectId.describe('Full reviewed commit ID from the configured source'),
  base: objectId.describe('Full reviewed base commit ID'),
  tree: objectId.describe('Full reviewed resulting tree ID'),
};
tool('land_review', 'Record a PASS for an exact reviewed master landing, bound to its head, base and tree. Only the active assigned reviewer can record it using the round number in the review request. Marks the review check done.', {
  review_item: id('Reviewer-owned check ID'),
  round: z.number().int().positive().describe('Exact round number from the review request'),
  ...landingObjects,
}, (c, a) => approveLanding(c.h, c.staffId, { ...a, review_item: parseId(a.review_item) }));
tool('land_request', 'In legacy host landing mode only, queue a reviewed head as manager using its exact land_review tuple. In GitHub follower mode, merge the reviewed PR on GitHub. The host checks a clean merge into current master and publishes that commit. For an explicitly rebased head, supply the land_assert_rebase ID and tuple from events_recent(type="landing.rebase_asserted").', {
  review_item: id('Reviewer-owned check ID, e.g. 601'),
  rebase_assertion: z.number().int().positive().optional().describe('Assertion ID returned by land_assert_rebase for this exact tuple'),
  ...landingObjects,
}, (c, a) => requestLanding(c.h, c.staffId, { ...a, review_item: parseId(a.review_item) }));
tool('land_assert_rebase', 'The active ticket assignee who performed a conflict-free linear rebase can assert the exact new commit, master base and tree. The assertion appears silently in the landing activity feed for managers. If the rebase needed conflict resolution, request review of that delta.', {
  review_item: id('Reviewer-owned check ID'), conflict_free: z.literal(true), ...landingObjects,
}, (c, a) => assertLandingRebase(c.h, c.staffId, { ...a, review_item: parseId(a.review_item) }));
tool('land_status', 'Read the durable state and diagnostics of a landing you requested. Managers can inspect any landing.', {
  landing: id('Landing ID returned by land_request'),
}, (c, a) => landingStatus(c.h, c.staffId, parseId(a.landing)));
const inside = (root: string, p: string) => { const r = relative(root, p); return !r.startsWith('..') && !isAbsolute(r); };

tool('host_restart', 'Gracefully restart the host. Active sessions resume; idle sessions stay idle. Requires management rights. dry_run defaults to true and lists turns that would be interrupted and sessions already queued.', {
  dry_run: z.boolean().optional(),
}, (c, a) => { requireManager(c); return requestRestart(c.h, c.staffId, a.dry_run ?? true); });
tool('host_pause', 'Pause or resume all agents at once (humans and managers). Paused: turns in progress finish, then nothing new is delivered or started; notices, messages and queued work wait and go out on resume. Survives host restarts. Agents paused individually with staff_pause stay paused after a global resume.', {
  paused: z.boolean(),
}, (c, a) => c.h.setHostPaused(c.staffId, a.paused));

// ── images posted with a message (T-22) ──
tool('knowledge_query', 'Opt-in Knowledge Base search over actual articles, conversations and tickets in the caller context. No types means all three; types OR, tags AND text. Each bounded batch returns counts and tag overlaps for that batch only. Accumulate continuations for full discovery; counts remain incomplete until complete=true. Legacy search and tags_list are unchanged.', knowledgeShape,
  (c, a) => queryKnowledge(c.h, c.staffId, a));

/** What a tool returns to show the caller an image: MCP image content for agents, a text line for the CLI and web. */
export class ToolImage { text: string; mime: string; data: Buffer; constructor(text: string, mime: string, data: Buffer) { this.text = text; this.mime = mime; this.data = data; } }
const imagesArg = z.array(z.object({
  name: z.string().optional().describe('File name shown in the marker, e.g. "error.png"'),
  data: z.string().optional().describe('The image as base64 (a data: URL prefix is allowed). For callers that hold the bytes, such as the web UI'),
  path: z.string().optional().describe('Agents: path to an image file in your home or a work directory your tickets grant'),
})).optional().describe(`Images to post with the message: png, jpeg, gif or webp, at most 5 MB each and ${IMAGES_PER_MESSAGE} per message. Each needs either data or path. The message gets a marker "[image A-n: name]" per image; readers open one with attachment_view.`);
/** Turn image arguments into bytes. A path must lie inside the caller's writable dirs, so a chat cannot lift arbitrary files off the machine. */
function readImages(c: Ctx, list: z.infer<typeof imagesArg>): ImageFile[] | undefined {
  if (!list?.length) return undefined;
  if (list.length > IMAGES_PER_MESSAGE) throw new HarnessError(`At most ${IMAGES_PER_MESSAGE} images per message (got ${list.length}).`);
  return list.map((x, i) => {
    const label = x.name || x.path || `image ${i + 1}`;
    if (!x.data === !x.path) throw new HarnessError(`${label}: give either data (base64) or path, not both or neither.`);
    if (x.data) {
      const b64 = x.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
      if (b64.length > Math.ceil(IMAGE_MAX_BYTES / 3) * 4) throw new HarnessError(`${label} is over 5 MB; the limit is 5 MB per image.`);
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new HarnessError(`${label}: data is not base64.`);
      return { name: x.name ?? '', bytes: Buffer.from(b64, 'base64') };
    }
    if (!c.sessionId) throw new HarnessError(`${label}: attaching by path is for agent sessions; send the image as data.`);
    const granted = c.h.writableDirs(c.sessionId).map(d => resolve(d));
    const dirs = granted.map(d => { try { return realpathSync(d); } catch { return d; } });
    const refuse = () => new HarnessError(`${label}: you can only attach files from your home or a work directory your tickets grant.`);
    const asked = resolve(c.home ?? granted[0] ?? '.', x.path!);
    if (![...granted, ...dirs].some(d => inside(d, asked))) throw refuse();   // before touching the file: no probing outside
    let file: string;
    try { file = realpathSync(asked); } catch { throw new HarnessError(`${label}: no such file.`); }
    if (!dirs.some(d => inside(d, file))) throw refuse();   // again after links are resolved
    const st = statSync(file);
    if (!st.isFile()) throw new HarnessError(`${label}: not a file.`);
    if (st.size > IMAGE_MAX_BYTES) throw new HarnessError(`${label} is ${(st.size / 1048576).toFixed(1)} MB; the limit is 5 MB per image.`);
    return { name: x.name ?? basename(file), bytes: readFileSync(file) };
  });
}

// ── identity & org ──
// T-62: explicitly recorded evidence, usable by workers and local helpers.
tool('record_command', 'Attach evidence of a command already run to a ticket (does not execute it). Retains at most 64 KiB UTF-8 output, keeping head and tail. Supply output or log_path in your granted workspace, an optional checklist item and at most one screenshot.', {
  ticket: id('T-n'), item: id('Checklist item number').optional(), command: z.string().min(1), cwd: z.string().min(1),
  exit_code: z.number().int(), started_at: z.string(), ended_at: z.string(), note: z.string().optional(),
  output: z.string().optional(), log_path: z.string().optional(), screenshot: imagesArg,
}, (c, a) => {
  if ((a.output == null) === (a.log_path == null)) throw new HarnessError('Give exactly one of output or log_path.');
  if ((a.screenshot?.length ?? 0) > 1) throw new HarnessError('At most one screenshot per command result.');
  const file = a.log_path == null ? undefined : commandLogPath(c.h, c.sessionId, c.home, a.log_path);
  return recordCommand(c.h, { by: c.staffId, sessionId: c.sessionId, ticket: parseId(a.ticket), item: a.item == null ? undefined : parseId(a.item),
    command: a.command, cwd: a.cwd, exit_code: a.exit_code, started_at: a.started_at, ended_at: a.ended_at, note: a.note,
    output: a.output, file, screenshot: readImages(c, a.screenshot)?.[0] });
});
tool('command_result_view', 'Read retained command output as text with metadata, without filesystem access. Set screenshot to view its optional image.', {
  result: id('R-n'), screenshot: z.boolean().optional(),
}, (c, a) => {
  const r = commandResult(c.h, parseId(a.result));
  if (a.screenshot) { const f = commandFile(c.h, r.id, true); return new ToolImage(`R-${r.id} screenshot`, f.mime, readFileSync(f.file)); }
  return { ...r, output: commandOutput(c.h, r.id) };
});

tool('whoami', 'Your identity, seats, managers, reports, side-context, assigned tickets and unread notice count. Start here when you wake up unsure of your state.', {}, c => {
  const me = c.h.staff(c.staffId);
  return {
    ...c.h.describeStaff(me), direct_reports: c.h.reportsOf(me).map(s => '@' + s.handle),
    ...whoamiMemory(c.h, me.id, c.sessionId ? c.h.session(c.sessionId) : undefined),
    assigned_tickets: c.h.listTickets({ assignee: me.handle, open_only: true }),
    owned_tickets: c.h.listTickets({ owner: me.handle, open_only: true }),
    worktrees: activeWorktrees(c.h, me.id),
    unread_notices: c.h.inbox(me.id).length,
  };
});
tool('staff_list', 'Everyone in the organisation: handle, kind (agent/human), positions, who they report to, and what they are working on.', { include_retired: z.boolean().optional() },
  (c, a) => c.h.staffList(a.include_retired).map(s => c.h.describeStaff(s)));
tool('org_chart', 'The position hierarchy with current occupants. Use @[role-slug] to address a role in an announcement.', {}, c => c.h.orgChart());
tool('position_define', 'Create or update a position (role). Requires management rights. kind "worker" makes it a pool that worker_spawn draws temporary staff from.', {
  slug: z.string(), title: z.string().optional(), description: z.string().optional().describe('What the role is responsible for'),
  role_prompt: z.string().optional().describe('Standing instructions given to any agent occupying this position'),
  worker_models: z.array(z.string()).max(50).optional().describe('Legacy model IDs eligible on any compatible account. Prefer exact account/model pairs.'),
  worker_model_pairs: z.array(z.object({ account_id: z.number().int().positive(), model: z.string().max(200), effort: modelEffort.optional() })).optional()
    .describe('Exact account/model pairs eligible for new role sessions. Use the account ID and a model listed by account_list. With no role choices, each available account contributes its default model.'),
  reports_to: z.string().optional().describe('Slug of the position this one reports to'), kind: z.enum(['standing', 'worker']).optional(),
  model: z.string().optional().describe('Legacy role model entry. Prefer an exact account/model pair. "" clears it.'),
  account: z.string().optional().describe('Legacy account for the role model entry. Prefer an exact account/model pair. "" clears it.'), can_manage: z.boolean().optional(),
  expertise: z.array(z.string()).optional().describe('Topics this role is the authority on (repos, subsystems, domains), so others can find its occupants with who_knows'),
  network: z.boolean().nullable().optional().describe('Network access for agents in this role: false removes it, true or null (the default) leaves it on. The operator setting HARNESS_CODEX_NETWORK=off still wins. Applies from each session\'s next turn, except in a company whose turns run through a coordinated provider, where it is stored but not applied.'),
  project: z.string().optional().describe('Slug of the project this role works in: its guidance is the default prompt context and the default project for tickets its agents file. "" makes the role company-wide.'),
  cross_company_send: z.boolean().optional().describe('Allow agents working in this role to send and reply to same-Serve peer chats. Defaults to false, including on clones.'),
  codex_sandbox: z.enum(['confined', 'full']).nullable().optional().describe('Shell access for native Codex and Gemini. null inherits the Codex default. Gemini approves native tool requests only when set to full. Human managers only. Applies on the next turn.'),
  exhaustion_migration: z.enum(['off', 'swap', 'handover']).nullable().optional().describe('What happens to an agent\'s waiting work when its account runs out of quota. off or null (the default): it waits for the account. swap: the same session moves to another eligible account/model from this role, keeping its history. handover: a fresh session of the same agent starts there from a host-written brief. Agents whose own account is set, or whose account and model are pinned, always wait. Not applied in a company whose turns run through a coordinated provider.'),
}, (c, a) => {
  requireManager(c);
  if (a.codex_sandbox !== undefined && (!c.h.canManageCodexSandbox(c.h.staff(c.staffId)) || hasProviderEntry(c.h)))
    throw new HarnessError('Shell access can only be set by a human manager for roles run by the local Host.');
  const p = c.h.definePosition(a);
  const notes = [a.network !== undefined && hasProviderEntry(c.h) ? `Network: ${NETWORK_NOT_APPLIED}` : '',
    a.exhaustion_migration && a.exhaustion_migration !== 'off' && hasProviderEntry(c.h) ? `Exhaustion migration: ${MIGRATION_NOT_APPLIED}` : ''].filter(Boolean);
  return `Position ${p.slug} "${p.title}" saved${notes.map(n => `. ${n}`).join('')}`;
});
tool('position_clone', 'Create a role as a copy of another: same reporting line, kind, project, prompt, responsibilities, review criteria, management rights, account/model choices with effort, network, quota handling and expertise. Occupants, side-context and cross-company sending permission are not copied. Shell access is copied only when you may set it, and extra folders only when a human clones. Requires management rights.', {
  source: z.string().describe('Slug of the role to copy'),
  slug: z.string().max(60).describe('Slug for the new role'),
  title: z.string().max(200).describe('Title for the new role'),
}, (c, a) => {
  requireManager(c);
  const me = c.h.staff(c.staffId);
  // The same authority that sets each grant directly: Shell access through position_define, folders through the Roles page.
  return c.h.clonePosition(c.staffId, a.source, { slug: a.slug, title: a.title }, {
    shellAccess: c.shellAccess !== false && c.h.canManageCodexSandbox(me) && !hasProviderEntry(c.h),
    folders: me.kind === 'human',
  });
});
tool('position_delete', 'Remove a role while retaining historical records. Requires management rights. Supply the exact current occupants to retire an occupied worker pool. Agents with pending work or sessions that are not quiescent prevent removal.', {
  slug: z.string(),
  expected_position_id: z.number().int().positive().optional().describe('Reject deletion if the slug now belongs to a different position ID.'),
  expected_occupants: z.array(z.string()).default([]).describe('Exact current occupant handles. Omit for a vacant role.'),
}, (c, a) => c.h.deletePosition(c.staffId, a.slug, a.expected_occupants, a.expected_position_id));
tool('staff_hire', 'Add a standing staff member (agent or human) and seat them in a position. Requires management rights. For temporary task workers use worker_spawn.', {
  handle: z.string(), name: z.string().optional(), kind: z.enum(['agent', 'human']), position: z.string().describe('Position slug'),
  persona: z.string().optional().describe('Individual character/working style, beyond the role prompt'),
  account: z.string().optional().describe('Agents only, with model: an explicit account|model pair used exactly as chosen, outside the role\'s list. Its sessions wait while that account is held or out of quota. Omit both for automatic selection'),
  model: z.string().optional().describe('Agents only, with account: the model of the explicit pair'),
  effort: modelEffort.optional().describe('Reasoning effort saved for the explicit pair; needs account and model'),
}, (c, a) => { requireManager(c); return c.h.describeStaff(c.h.hire({ ...a, by: c.staffId })); });
tool('seat_assign', 'Seat an existing staff member in a position, or end their seat. A position can have several occupants and a person several seats. Requires management rights.', {
  handle: z.string(), position: z.string(), until: z.string().optional().describe('ISO date/time the seat ends (e.g. a human covering for a day)'), remove: z.boolean().optional(),
}, (c, a) => {
  requireManager(c);
  const s = c.h.staff(a.handle);
  if (a.remove) { c.h.unseat(s.id, a.position); return `@${s.handle} left ${a.position}`; }
  c.h.seat(s.id, a.position, { until: a.until });
  return `@${s.handle} seated in ${a.position}${a.until ? ` until ${a.until}` : ''}`;
});

tool('staff_set', 'Change a staff member\'s own settings: model and account (overriding their position\'s defaults; "" clears the override), persona, or name. Model and account apply from the next session. Effort applies from the next turn when the live session inherits it. Explicit names are trimmed, must be 1–120 characters and contain no control characters; omit name to keep it. Handles never change. Requires management rights.', {
  handle: z.string(), model: z.string().optional(), account: z.string().optional(), effort: modelEffort.optional(), persona: z.string().optional(), name: z.string().optional(),
  expertise: z.array(z.string()).optional().describe('Topics this person holds context on'),
}, (c, a) => { requireManager(c); return c.h.describeStaff(c.h.setStaff(a.handle, a)); });
tool('staff_pause', 'Pause or resume an agent. Paused, nothing of theirs runs: no session starts, notices to them wait unread, and their session is kept to carry on when resumed. By default a turn in progress finishes first; now=true stops it at once (it may be cut off mid-tool, so prefer the default). Their manager gets a quiet notice. For humans and the agent\'s own managers.', {
  handle: z.string(), paused: z.boolean().default(true).describe('false resumes'), now: z.boolean().optional().describe('Stop a turn in progress at once instead of letting it finish'),
}, (c, a) => c.h.setPaused(c.staffId, a.handle, a.paused, { now: a.now }));
tool('staff_retire', 'Retire a temporary worker for good. Sticky: mentions, messages, reassignment and review affinity no longer revive them, and they cannot take a seat. Refused while they are working, have a queued turn or a delivery in progress, or still hold open tickets, review checks, requests waiting on their answer, reports or a project. Open decisions and assistance requests they asked are withdrawn in the same step (listed as withdrawn) and their side-chats concluded. An idle session is closed with its home kept; their subscriptions are removed. History, handle and records are kept. For humans and the worker\'s own managers.', {
  handle: z.string(),
}, (c, a) => c.h.retireWorker(c.staffId, a.handle));
tool('staff_restore', 'Restore a retired temporary worker, whether they finished naturally or were retired with staff_retire. They return to their last worker pool with the same handle and history, and no turn is started. If their last session can still be continued warm it reopens idle (continued_session); otherwise their next message or assignment starts a session. Subscriptions and requests removed at retirement stay removed. Refused for deleted workers, a missing or deleted pool, and workers who handed their work over to another agent. For humans and the worker\'s own managers, including those above their former pool.', {
  handle: z.string(),
}, (c, a) => c.h.restoreWorker(c.staffId, a.handle));
tool('staff_delete', 'Delete a worker and their records for good (D-118), in one step. A worker not yet retired is retired first, with every staff_retire guard, in the same transaction. Removes their sessions and transcripts (including the runtime\'s own copies), session homes, seats, notices, subscriptions, personal side-context, rest notes and expertise. What others rely on (messages, tickets, reviews, landings, cost, decisions, KB history) stays, attributed to their tombstone: renamed @deleted-worker-<id> and shown as "Deleted worker". Their handle is never reissued; text that mentions it is not rewritten. Refused, writing nothing, while they are working, have a queued turn, a delivery in progress or undelivered notices, or hold open tickets, review checks, decisions, a pending landing or review round, reports, a project or a standing role; the refusal says what to resolve. Cannot be undone. Humans only.', {
  handle: z.string(),
}, (c, a) => c.h.deleteWorker(c.staffId, a.handle));
tool('account_list', 'The registered accounts, each with its provider (claude, codex or gemini), whether agent sessions can run on it, the models it offers and its current usage limits. Usage a credential cannot read is listed under unavailable, never as zero. An account is a named sign-in; secrets are never stored or shown.', {},
  c => c.h.accounts().map(a => { const v = c.h.accountView(a); return { id: v.id, name: v.name, provider: v.provider, kind: v.kind, note: v.note, ...(v.disabled ? { disabled: true, disabled_at: v.disabled_at, disabled_reason: v.disabled_reason } : {}), default_model: v.default_model || v.usage?.default_model || null, signed_in: v.usage?.ok ?? null,
    runnable: v.runnable, ...(v.no_runtime_reason ? { no_runtime_reason: v.no_runtime_reason } : {}), ...(v.usage?.ok === false && v.usage.error ? { error: v.usage.error } : {}),
    ...('plan' in v ? { plan: v.plan } : {}),
    ...(v.quota_bucket ? { quota_bucket: v.quota_bucket, parent_account: v.parent_account } : {}),
    limits: v.usage?.windows.map(w => `${w.label} ${w.used_pct ?? '?'}% used`) ?? [], ...(v.usage?.unavailable?.length ? { unavailable: v.usage.unavailable } : {}),
    ...(v.usage?.not_applicable?.length ? { not_applicable: v.usage.not_applicable } : {}), models: v.usage?.models.map(m => m.id) ?? [],
    model_effort: Object.fromEntries((v.usage?.models ?? []).filter(m => m.effort_levels?.length).map(m => [m.id, m.effort_levels])) }; }));
tool('account_define', 'Register or update an account. kind "default" uses the machine sign-in. kind "config_dir" uses a separate profile directory. Gemini sign-ins use Antigravity and create a companion account for Claude and GPT quota. Configure the sign-in and Google plan on the primary account. kind "api_key_env" (Claude or Gemini) takes the NAME of an environment variable, never the key. Gemini API keys list models only. Requires management rights.', {
  name: z.string(), provider: z.enum(['claude', 'codex', 'gemini']).optional(), kind: z.enum(['default', 'config_dir', 'api_key_env']).optional(), value: z.string().optional(), note: z.string().optional(),
  default_model: z.string().max(200).optional().describe('The model to offer when a role has no configured pairs. Leave blank to use the provider default.'),
  plan: z.string().max(40).optional().describe(`Antigravity sign-ins only: the Google plan (${AGY_PLANS.map(p => `"${p.id}" $${p.usd_month}/month`).join(', ')}; US list prices checked ${AGY_PLAN_CHECKED}), "custom" with plan_usd_month, or "" to clear. It prices the estimated subscription allocation of turns from the next cluster on.`),
  plan_usd_month: z.number().min(0).max(99_999).nullable().optional().describe('Monthly USD for plan "custom"'),
  disabled: z.boolean().optional().describe('true retires the account: it stays as history (sessions, usage and ledger keep pointing at it) but nothing selects it and naming it is refused. Refused while a person or role still names it; clear those first. false re-enables it.'),
  disabled_reason: z.string().max(300).optional().describe('Why it is disabled, shown with the account'),
}, (c, a) => {
  requireManager(c);
  const { account, live_sessions } = c.h.manageAccount(c.staffId, a);
  return { ...c.h.accountView(account), ...(live_sessions.length ? { live_sessions_left_running: live_sessions } : {}) };
});
tool('account_delete', 'Remove an account. Remove the primary Antigravity account to remove both quota accounts. Roles retain unavailable model entries for deleted accounts. Requires management rights.', { name: z.string() },
  (c, a) => { requireManager(c); c.h.deleteAccount(a.name); return 'Deleted'; });

// ── side-context ──
const memoryScope = z.string().optional().describe('"me" (default, private to you), one of your position slugs (shared by its occupants) or "P:<project-slug>" (shared by everyone on the project)');
tool('context_set', `Save a memory in side-context: state that should outlive this session but is not company-wide knowledge (that belongs in the knowledge base). Sessions see only the index of key and summary at start and in whoami; the Markdown body is read on demand with context_get. Bodies up to ${CTX_MAX} characters. Keep memories current and delete stale ones.`, {
  key: z.string(), value: z.string().describe('Markdown body'), scope: memoryScope,
  summary: z.string().optional().describe('One line for the index (max 160 chars). Omit to keep the stored summary; "" uses the body\'s first line.'),
}, (c, a) => { c.h.ctxSet(c.h.staff(c.staffId), a.scope ?? 'me', a.key, a.value, a.summary); return `Saved ${a.scope ?? 'me'}/${a.key}`; });
tool('context_get', 'Read side-context memories. With a key, the full Markdown body of that memory. Without one, the whole index of the scope (key, summary, size). Role and project memories are readable by anyone in the company.', {
  key: z.string().optional(), scope: memoryScope,
}, (c, a) => {
  const me = c.h.staff(c.staffId);
  return a.key == null ? c.h.ctxScopeIndex(me, a.scope ?? 'me') : c.h.ctxGet(me, a.scope ?? 'me', a.key);
});
tool('context_delete', 'Remove a side-context memory that is no longer true or needed.', { key: z.string(), scope: memoryScope },
  (c, a) => { c.h.ctxDelete(c.h.staff(c.staffId), a.scope ?? 'me', a.key); return 'Deleted'; });

// ── conversations ──
function peerSendResult(h: Harness, id: number, action: string) {
  h.peerChats.drain();
  const state = h.peerChats.metadata(id).delivery;
  return action + (state === 'failed' ? '. Delivery failed. Serve will retry.' : state === 'queued' ? '. Queued for delivery.' : '');
}

tool('conv_open', 'Open a recorded conversation with one or more staff (agents or humans). For several rounds of joint work, open a new purpose-named 1:1 chat: state the goal, why you need to work together and the first step; keep follow-up there. When human collaboration needs their attention, supply a stable collaboration_id for one alert; reuse it for unchanged retries. Ordinary chats omit it. A choice belongs on ask_decision; a one-off human action on ask_assistance. For an existing topic, prefer conv_post on the earlier conversation (find it with search or conv_list); open a new one for a new subject. Give group discussions a clear title, an agenda and tags.', {
  members: handles('Local handles, or one @company:handle on this Serve for a private text chat. Agents need role permission to open and reply. Omit images, tags, about and collaboration_id for peer chats.'), title: z.string().optional().describe('Optional; an untitled chat is named after the people in it'),
  collaboration_id: z.string().min(1).max(128).optional().describe('Explicitly request one human collaboration alert for a new purpose-named 1:1. Supply a stable retry key; identical retries return the original chat, changed intent is refused. Dedup lasts while its event exists. Requires an active agent, one active human, title and opening message.'),
  agenda: z.string().optional().describe('What this conversation is meant to settle'), message: z.string().optional().describe('Opening message'), images: imagesArg,
  tags, about: z.array(z.string()).optional().describe('References this concerns, e.g. ["T-12","kb:deploy-process"]'),
  urgent: z.boolean().optional(),
}, (c, a) => {
  const peer = a.members.some(handle => handle.includes(':'));
  if (peer && a.images?.length) throw new HarnessError('Peer chats support text only.');
  const id = c.h.openConversation({ ...a, images: readImages(c, a.images), by: c.staffId, sessionId: c.sessionId });
  if (peer) return peerSendResult(c.h, id, `Opened C-${id}`);
  const warning = c.h.retiredMentionWarning(a.message ?? '');
  return `Opened C-${id}` + (warning ? `\n${warning}` : '');
});
tool('conv_post', 'Post a message to a conversation you are a member of, or answer once where you were @mentioned without being a member (you do not join). In a chat of two the other person is notified; in a group chat only the people you @mention and the author you are answering are woken (humans see everything). @handle mentions notify that person even if they are not a member. Posting to a concluded conversation reopens it. Peer chats accept participant text only. Mentions and references in remote messages are literal.', {
  conversation: id('e.g. C-5'), message: z.string().describe('May be empty when images are given'), urgent: z.boolean().optional(), images: imagesArg,
}, (c, a) => {
  const id = parseId(a.conversation);
  const peer = c.h.peerChats.link(id, c.staffId);
  if (peer && a.images?.length) throw new HarnessError('Peer chats support text only.');
  const mid = c.h.post(id, c.staffId, a.message, a.urgent, readImages(c, a.images), undefined, c.sessionId);
  if (peer) return peerSendResult(c.h, id, 'Posted');
  const ids = c.h.db.all<{ id: number }>('SELECT id FROM attachments WHERE message_id=? ORDER BY id', mid).map(x => `A-${x.id}`);
  const warning = c.h.retiredMentionWarning(a.message);
  return (ids.length ? `Posted with ${ids.join(', ')}` : 'Posted') + (warning ? `\n${warning}` : '');
});
tool('attachment_view', 'Look at an image someone posted in a conversation. Messages show images as markers like "[image A-12: name.png]"; pass the A-n here to see the image itself. Only do so when you need to: an image costs far more than text.', {
  attachment: id('e.g. A-12'),
}, (c, a) => {
  const x = c.h.attachment(parseId(a.attachment));
  return new ToolImage(`A-${x.id}: ${x.mime}, ${x.bytes < 1024 ? `${x.bytes} bytes` : `${Math.round(x.bytes / 1024)} KB`}, posted by ${x.author} in C-${x.conversation_id} at ${x.created_at}`, x.mime, readFileSync(x.file));
});
tool('conv_read', 'Read a conversation transcript (ordinary local conversations are open to all, cross-company chats only to participants). Say how much you need. "C-5:812" names one post (message 812) and returns just that post; add before/after to include that many older/newer messages around it (oldest first; the reply says whether more exists either side). Or give limit for the latest N messages of "C-5", paging back with before_id (or forward with after_id) and the same limit; limit 0 returns only the header. A message ID is "id" here, "message_id" in search, or the last number of a web link …/#/conversations/C-5/message/812.', {
  conversation: id('e.g. C-5, or C-5:812 for one post and its surroundings'),
  limit: z.number().optional().describe('How many messages, 0-200: the latest, or the next page from before_id/after_id. Agents must give this unless they name a post.'),
  before_id: z.number().optional(), after_id: z.number().optional(),
  around_id: z.number().optional().describe('Message ID to centre on (same as C-5:812); must belong to this conversation. Not combinable with limit, before_id or after_id.'),
  before: z.number().optional().describe(`Centered read: older messages to include, 0-${AROUND_MAX} (default ${AROUND_DEFAULT})`),
  after: z.number().optional().describe(`Centered read: newer messages to include, 0-${AROUND_MAX} (default ${AROUND_DEFAULT})`),
}, (c, a) => {
  const ref = parseConversationRef(a.conversation);
  if (ref.message !== undefined && a.around_id !== undefined && a.around_id !== ref.message)
    throw new HarnessError(`${a.conversation} already names message ${ref.message}; around_id ${a.around_id} conflicts with it. Give one anchor.`);
  // T-313 (C-748): an agent chooses how much transcript enters its context. Humans (CLI, web) keep the default page.
  // (before/after without an anchor fall through to readConversation's more specific error)
  if (ref.message === undefined && a.around_id === undefined && a.limit === undefined && a.before === undefined && a.after === undefined
      && c.h.staff(c.staffId).kind === 'agent')
    throw new HarnessError(`Say how much of C-${ref.conversation} to read: name a post (C-${ref.conversation}:<message id>, with before/after for context), or give limit (1-200) for the latest messages, or with before_id/after_id to page.`);
  return c.h.readConversation(ref.conversation, c.staffId, { ...a, around_id: a.around_id ?? ref.message });
});
tool('conv_list', 'List conversations, most recently active first. Defaults to the ones you are in.', {
  mine: z.boolean().optional().describe('Default true; false lists the whole organisation'), kind: z.enum(['chat', 'escalation', 'decision']).optional(),
  status: z.enum(['open', 'concluded']).optional(), tags, limit: z.number().optional(),
}, (c, a) => c.h.listConversations({ ...a, reader: c.staffId, member: a.mine === false ? undefined : c.staffId }));
tool('conv_invite', 'Bring more staff (agents or humans) into a conversation.', { conversation: id('e.g. C-5'), members: handles('Handles to invite') },
  (c, a) => `Invited ${c.h.invite(parseId(a.conversation), c.staffId, a.members).join(', ') || 'nobody new'}`);
tool('conv_edit', 'Retitle a conversation, revise its agenda, or set its tags so it can be found later.', {
  conversation: id('e.g. C-5'), title: z.string().optional(), agenda: z.string().optional(), tags,
}, (c, a) => { c.h.editConversation(parseId(a.conversation), a); return 'Updated'; });
tool('conv_conclude', 'Mark a conversation concluded and record its outcome: what was decided and what follows. The summary is what future searches will find, so make it stand on its own.', {
  conversation: id('e.g. C-5'), summary: z.string(),
}, (c, a) => { c.h.concludeConversation(parseId(a.conversation), c.staffId, a.summary); return 'Concluded'; });

// ── knowledge & search ──
tool('who_knows', 'Find who already holds context on a topic, and what is already written about it. Returns existing articles and finished tickets to read first, then the people to ask, with the evidence for each (declared expertise, articles written, projects led, tickets worked). Use it after search comes up short and before investigating something yourself: a short question to the right person costs far less than rediscovering it.', {
  topic: z.string().describe('A subsystem, repo, feature, or question in a few words'),
}, (c, a) => c.h.whoKnows(a.topic, c.staffId));
tool('expertise_set', 'Declare the topics you now hold real working context on (a repo, a subsystem, a domain), so colleagues can find you with who_knows. Keep it honest and current: replace the whole list each time.', {
  topics: z.array(z.string()),
}, (c, a) => { c.h.setStaff(c.h.staff(c.staffId).handle, { expertise: a.topics }); return `Expertise: ${a.topics.join(', ') || '(none)'}`; });
tool('search', 'Search company knowledge: knowledge base articles and conversation history together, by text and/or tags (with neither, lists the most recent). Do this before starting work, before asking a colleague, and before writing a new article.', {
  query: z.string().optional(), tags, in: z.array(z.enum(['kb', 'conversations'])).optional().describe('Default both'), limit: z.number().optional(),
}, (c, a) => c.h.search({ ...a, reader: c.staffId }));
tool('kb_read', 'Read a knowledge base article.', { slug: z.string().describe('e.g. kb:deploy-process'), version: z.number().optional() }, (c, a) => c.h.kbRead(a.slug, a.version));
tool('kb_write', 'Create or update a knowledge base article. The KB holds reusable knowledge: how something works, conventions and decisions others (or a future you) will need. It is not for work records: ticket progress, findings and evidence go on the ticket (ticket_note, items, result), review verdicts in review_submit, files in vault_store, handovers in handover_give. Keep each article short and about one thing; update the existing article rather than adding a near-duplicate. Pass slug to update; omit it to create.', {
  slug: z.string().optional(), title: z.string().optional(), body: z.string().optional().describe('Markdown. Short and factual.'), tags,
  note: z.string().optional().describe('One line on what changed and why'), about: z.array(z.string()).optional().describe('Related references, e.g. ["C-5","T-12"]'),
}, (c, a) => c.h.kbWrite({ ...a, by: c.staffId }));
tool('kb_history', 'Revision history of an article.', { slug: z.string() }, (c, a) => c.h.kbHistory(a.slug));
tool('kb_archive', 'Archive an article that is obsolete (it stops appearing in search).', { slug: z.string() }, (c, a) => { c.h.kbArchive(a.slug, c.staffId); return 'Archived'; });
tool('tags_list', 'The tag vocabulary in use, with counts. Reuse existing tags before inventing new ones. scope "kb" counts only live articles and conversations, as the knowledge base view lists them.', {
  scope: z.enum(['kb']).optional().describe('"kb": count only what the knowledge base lists (live articles and conversations)'),
}, (c, a) => c.h.tagCloud(a.scope));
tool('link_add', 'Cross-reference two records, e.g. a ticket and the conversation or article that explains it. References: T-12, C-5, kb:slug, P:slug, V-3.', {
  from: z.string(), to: z.string(), note: z.string().optional(),
}, (c, a) => c.h.addLink(a.from, a.to, c.staffId, a.note));

// ── tickets ──
/** T-2: say when a new ticket's project came from the filer's role, so the agent can see it and correct it. */
function roleProjectNote(c: Ctx, ticketId: number, defaulted: boolean, lead = ''): string {
  const projectId = c.h.ticket(ticketId).project_id;
  if (!defaulted || !projectId || projectId !== c.h.roleProjectOf(c.staffId, c.sessionId)) return '';
  const line = `project: P:${c.h.project(projectId).slug} (from role)`;
  return lead ? `${lead}(${line})` : line + '\n';
}
const itemSpec = z.array(z.object({ kind: z.enum(ITEM_KINDS), text: z.string() })).optional()
  .describe('Initial items: scope (what is in), risk, consideration, check (completion checklist). One terse line each.');
const issueUrlArg = z.string().max(280).optional().describe('GitHub issue URL on a repository linked to this ticket project. Empty clears the link.');
const labelArg = z.string().optional().describe('Short label of 1–2 words (max 24 chars), e.g. "back-nav": shown as "T-n label" wherever the ticket appears beside a person. Without one the UI trims the title.');
tool('ticket_create', 'Create a ticket: a task, an epic (whose scope items are sub-tickets), or an issue. Give it a 1–2 word label. State scope, key risks and considerations as items rather than prose. Use parent to create a sub-ticket of an epic; it appears on the parent as a scope item that follows its status.', {
  title: z.string().describe('One terse line'), label: labelArg, kind: z.enum(TICKET_KINDS).optional(), brief: z.string().optional().describe('What is wanted and what done looks like'),
  template: z.string().optional().describe('Template slug (see template_list): supplies brief skeleton, tags and checklist'), items: itemSpec,
  owner: z.string().optional().describe('Responsible manager; defaults to you'), assignee: z.string().optional(), project: z.string().optional(), milestone: z.number().optional(),
  parent: id('Parent ticket, e.g. T-3').optional(), priority: z.enum(PRIORITIES).optional(), due_at: z.string().optional().describe('ISO date'), tags,
  workdirs: z.array(z.string()).optional().describe('Absolute directories outside the session home the assignee may modify (e.g. a repo checkout)'),
  depends_on: z.array(id('ticket')).optional(), issue_url: issueUrlArg,
}, (c, a) => {
  const tid = c.h.createTicket({ ...a, by: c.staffId, session: c.sessionId, parent: a.parent ? parseId(a.parent) : undefined, depends_on: a.depends_on?.map(parseId) });
  return roleProjectNote(c, tid, !a.project && !(a.parent && c.h.ticket(parseId(a.parent)).project_id)) + c.h.renderTicket(tid, { log: 0 });
});
tool('issue_file', 'File something outside your current charter so it is not lost: a bug you noticed, a todo, future work. It lands in the backlog for triage; you carry on with your own task. Cheap: use it freely instead of expanding your scope or leaving a note nobody will find.', {
  title: z.string().describe('One terse line'), label: labelArg, detail: z.string().optional().describe('Enough for someone else to act on it'), priority: z.enum(PRIORITIES).optional(),
  project: z.string().optional(), tags, found_in: id('Ticket you were working when you found it').optional(),
}, (c, a) => {
  const origin = a.found_in ? parseId(a.found_in) : c.sessionId ? c.h.session(c.sessionId).ticket_id ?? undefined : undefined;
  const tid = c.h.createTicket({ by: c.staffId, kind: 'issue', title: a.title, label: a.label, brief: a.detail, priority: a.priority, project: a.project, tags: a.tags, origin_ticket: origin, origin_session: c.sessionId });
  return `Filed T-${tid} in the backlog` + roleProjectNote(c, tid, !a.project && !(origin && c.h.ticket(origin).project_id), ' ');
});
tool('ticket_get', 'The at-a-glance state of a ticket: header, where it is right now, scope/risk/consideration/checklist items (struck ones shown crossed out with why), links, and recent log.', {
  ticket: id('e.g. T-12'), log: z.number().optional().describe('How many log lines (default 8)'),
}, (c, a) => c.h.renderTicket(parseId(a.ticket), { log: a.log }));
tool('ticket_list', 'List tickets, soonest due and highest priority first. With no filters, lists everything open.', {
  mine: z.boolean().optional().describe('Assigned to you'), owned: z.boolean().optional().describe('You are the responsible owner'), kind: z.enum(TICKET_KINDS).optional(),
  status: z.enum(TICKET_STATUSES).optional(), assignee: z.string().optional(), project: z.string().optional(), unassigned: z.boolean().optional(),
  query: z.string().optional(), tags, include_closed: z.boolean().optional(), limit: z.number().optional(),
}, (c, a) => {
  const me = c.h.staff(c.staffId).handle;
  return c.h.listTickets({ ...a, assignee: a.mine ? me : a.assignee, owner: a.owned ? me : undefined, open_only: !a.include_closed && !a.status });
});
tool('worktree_request', 'Ask Serve to create this ticket’s Git worktree in a project destination within an existing write grant. Use the returned request number with worktree_status. An exact retry preserves a matching checkout and local changes. On Windows, Confined can edit checkout files, but Git add and commit hit the protected index.lock. Git publication is verified under Full access.', {
  ticket: id('T-12'), path: z.string().min(1).max(1024).describe('Absolute destination directory'),
}, (c, a) => requestWorktree(c.h, parseId(a.ticket), c.staffId, c.sessionId, a.path), true);
tool('worktree_status', 'Read a worktree_request result (request) or a worktree_create, worktree_fetch or worktree_remove result (operation). When ready, a create returns the path, branch, repository and pinned base commit.', {
  request: z.number().int().positive().optional().describe('Number returned by worktree_request'),
  operation: z.number().int().positive().optional().describe('Number returned by worktree_create, worktree_fetch or worktree_remove'),
}, (c, a) => {
  if ((a.request === undefined) === (a.operation === undefined)) throw new HarnessError('Give either request or operation.');
  return a.request !== undefined ? worktreeStatus(c.h, a.request, c.staffId) : managedWorktreeStatus(c.h, a.operation!, c.staffId);
}, true);
const worktreeRepo = {
  project: z.string().max(80).optional().describe('P:slug. Default: the ticket\'s project, else your role\'s project'),
  repo: z.string().max(200).optional().describe('owner/name of a repository linked to the project. Default: its only linked repository'),
  ticket: id('An open ticket assigned to you. Default: your session\'s ticket').optional(),
};
tool('worktree_create', 'Create a Git worktree of a project\'s linked repository in a folder of your session home, from Serve\'s mirror of it. Serve fetches the base first, so you need no GitHub credentials. Returns an operation number; worktree_status(operation) then gives the path, branch, repository and pinned base commit. Commit with Full access; on Windows, Confined Git writes are denied.', {
  ...worktreeRepo,
  name: z.string().max(64).optional().describe('Folder name in your session home. Default: the repository name'),
  branch: z.string().max(200).optional().describe('Topic branch. Default: ticket/T-n for a ticket, else <handle>/<name>. An existing branch is checked out as it is'),
}, (c, a) => createManagedWorktree(c.h, c.staffId, c.sessionId, { ...a, ticket: a.ticket === undefined ? undefined : parseId(a.ticket) }), true);
tool('worktree_fetch', 'Refresh origin/* in Serve\'s mirror of a linked repository, so your worktrees can rebase and diff against current GitHub branches. Name one of your worktrees, or the repository as for worktree_create. Returns an operation number for worktree_status.', {
  ...worktreeRepo,
  name: z.string().max(64).optional().describe('One of your managed worktrees'),
}, (c, a) => fetchManagedWorktree(c.h, c.staffId, c.sessionId, { ...a, ticket: a.ticket === undefined ? undefined : parseId(a.ticket) }), true);
tool('worktree_remove', 'Remove one of your managed worktrees from your session home. Links inside it, such as a node_modules junction, are unlinked first and never followed. Refuses uncommitted or untracked changes unless force is true. Returns an operation number for worktree_status.', {
  name: z.string().max(64).describe('The worktree folder name'),
  force: z.boolean().optional().describe('Discard uncommitted and untracked changes'),
  delete_branch: z.boolean().optional().describe('Also delete its local branch from the mirror'),
}, (c, a) => removeManagedWorktree(c.h, c.staffId, c.sessionId, a), true);
tool('ticket_update', 'Change a ticket. Keep `now` current: one line saying where the work is at this moment (it is overwritten, not appended). Use review_request for independent review or ticket_sign_off when review is unnecessary. Approval moves the ticket to signed_off. The owner or a manager records done after landing.', {
  ticket: id('e.g. T-12'), now: z.string().optional().describe('One line: where it is at right now'), status: z.enum(TICKET_STATUSES).optional(),
  result: z.string().optional().describe('Outcome and where the deliverable is (branch, PR, vault item, files)'), title: z.string().optional(),
  label: z.string().optional().describe('Short label of 1–2 words (max 24 chars) shown beside people in the UI; "" clears it'), brief: z.string().optional(),
  kind: z.enum(TICKET_KINDS).optional().describe('e.g. promote an issue to a task'), priority: z.enum(PRIORITIES).optional(), due_at: z.string().optional(),
  owner: z.string().optional(), assignee: z.string().optional().describe('Handle, or "" to unassign'), project: z.string().optional(), milestone: z.number().optional(), tags,
  workdirs: z.array(z.string()).optional(), add_depends_on: z.array(id('ticket')).optional(), issue_url: issueUrlArg,
}, (c, a) => {
  const { ticket, ...patch } = a;
  return c.h.updateTicket(parseId(ticket), c.staffId, { ...patch, add_depends_on: patch.add_depends_on?.map(parseId) }, undefined, c.sessionId);
});
const codeRefFields = {
  repo_url: z.string().nullable().optional().describe('Credential-free HTTPS repository identity; distinct from checkout path'),
  local_path: z.string().nullable().optional().describe('Absolute local checkout location; does not grant access or establish remote identity'),
  branch: z.string().nullable().optional().describe('Declared branch/ref, preferably full refs/heads/...'),
  base_ref: z.string().nullable().optional().describe('Intended landing/base ref; no default inferred'),
  pr_url: z.string().nullable().optional().describe('Credential-free HTTPS PR pointer, not proof of merge'),
  title: z.string().nullable().optional(),
};
tool('code_ref_add', 'Add a declared code pointer to a ticket. Give repository URL or local checkout path, and branch or PR URL. Add separate rows for multiple PRs; do not assume they share a branch. Assignee, owner or manager only. No fetch or merge verification.', {
  ticket: id('T-12'), ...codeRefFields,
}, (c, a) => { const { ticket, ...fields } = a; return c.h.saveCodeRef(parseId(ticket), c.staffId, fields); });
tool('code_ref_update', 'Update a declared code pointer. Omitted fields remain; null or empty clears a field. Supply current version to reject stale changes. No verified review or merge evidence is changed.', {
  ticket: id('T-12'), reference: z.number().int().positive(), version: z.number().int().positive(), ...codeRefFields,
}, (c, a) => { const { ticket, reference, version, ...fields } = a; return c.h.saveCodeRef(parseId(ticket), c.staffId, fields, reference, version); });
tool('code_ref_remove', 'Remove a declared code pointer from its ticket, with current version. Assignee, owner or manager only; no filesystem or remote changes.', {
  ticket: id('T-12'), reference: z.number().int().positive(), version: z.number().int().positive(),
}, (c, a) => c.h.removeCodeRef(parseId(a.ticket), c.staffId, a.reference, a.version));

tool('ticket_note', 'Append one terse line to a ticket log: a finding, a decision, a handover fact. Not for discussion (open a conversation and link it) and not for status (use ticket_update now).', {
  ticket: id('e.g. T-12'), text: z.string().describe('One line, max 240 chars'),
}, (c, a) => { c.h.noteTicket(parseId(a.ticket), c.staffId, a.text); return 'Noted'; });
tool('item_add', 'Add a structured item to a ticket (or project): something determined to be in scope, a key risk, a consideration, or a completion check. One terse line. On an epic, pass sub_ticket to farm a scope item out.', {
  on: z.string().describe('T-12 or P:slug'), kind: z.enum(ITEM_KINDS), text: z.string(), sub_ticket: id('Existing ticket that delivers this item').optional(),
  reason: z.string().optional().describe('One line on why. Required when you change a ticket someone else is working.'),
}, (c, a) => `Added #${c.h.addItem({ on: a.on, by: c.staffId, kind: a.kind, text: a.text, reason: a.reason, sub_ticket: a.sub_ticket ? parseId(a.sub_ticket) : undefined })}`);
tool('item_set', 'Update an item. state "done": it has been addressed (checklist items need an outcome stating the proof). state "struck": the original assessment was wrong, excessive, or the path was abandoned; the outcome must say why so nobody repeats it. Struck items stay visible, crossed out; on a ticket already under way, striking adds a check to prove nothing of it remains in the deliverable.', {
  item: id('Item number, e.g. #31'), state: z.enum(['open', 'done', 'struck']).optional(), outcome: z.string().optional().describe('One line: how addressed / proof / why struck'),
  text: z.string().optional().describe('Reword the item'),
  reason: z.string().optional().describe('One line on why. Required when you change a ticket someone else is working (for a strike, the outcome serves).'),
}, (c, a) => c.h.setItem(parseId(a.item), c.staffId, a));
tool('review_request', 'Request independent review as assignee, owner or manager; automatic affinity chooses the reviewer. Every non-review item must be done or struck; status becomes review and the assignee stays. The packet is normally just the PR link(s): packet.prs=[url], with an optional one-line note. The harness reads each PR head itself and pins the round to it, so you type no hashes. Only for work with no PR, give an exact commit or a retained artifact plus SHA-256. The reviewer returns one verdict/report/result notice to the requester; use review_get to read it. Duplicate identical pending requests return the existing round. After corrections, enter rework and resubmit the packet for the same reviewer. Keep related follow-up patches on the same open PR and request a new round; stack PRs only when dependent changes deliberately need separate review and merge decisions. Unavailable assigned reviewers need owner action. Omit packet for compatible legacy chat/check reviews. For bounded preparation while implementation stays open, ticket_create a dedicated task with the same owner, yourself as assignee and depends_on pointing to implementation; complete only that deliverable and request its review.', {
  ticket: id('e.g. T-12'), note: z.string().optional().describe('What to look at this round. For a follow-up on a reviewed PR, cite the previous PASS round or head and describe the delta'),
  packet: reviewPacketSchema.optional().describe('For PR review, supply only packet.prs with the PR URLs. The harness pins each head. For work with no PR, supply an exact commit or a retained artifact plus SHA-256. Optional brief. Omit only for legacy chat reviews.'),
}, (c, a) => c.h.reviewRequest(c.staffId, parseId(a.ticket), a.note, a.packet, c.sessionId));
tool('review_rebase', 'Assignee only: after rebasing a PR whose latest review round PASSED (requested by PR link), record that the rebase is trivial so the PASS carries to the new head. The harness reads each PR head and records old → new with your note on the ticket. The reviewer gets a quiet notice. If the rebase resolved conflicts in changed files or changed behaviour, call review_request for a new (delta) round instead. Merging still needs green CI on the current head.', {
  ticket: id('T-n'), note: z.string().describe('One line on why it is trivial, e.g. "clean rebase, no conflicts in changed files"'),
}, (c, a) => c.h.reviewRebase(c.staffId, parseId(a.ticket), a.note, c.sessionId));
tool('pr_policy_set', 'Managers: set how far behind its default branch an open ticket PR may fall before the host nudges its author to rebase (once per crossing). Omit project for the company value (default 5); give a project to override it there, or null to make the project inherit again. 0 turns the nudge off.', {
  behind_limit: z.number().int().min(0).max(1000).nullable().describe('Commits behind the default branch before the nudge; 0 = off; null clears (project: inherit company; company: back to 5)'),
  project: z.string().optional().describe('P:slug or slug; omit for the company value'),
}, (c, a) => c.h.setPrPolicy(c.staffId, a));
tool('forge_connection_get', 'Show company forge accounts, approved repositories, required checks and gated projects.', {},
  c => forgeConnectionView(c.h));
tool('pr_comments', 'Read the conversation comments, review submissions and inline review comments that Serve has observed on a linked GitHub PR, with comment IDs, review thread node IDs and resolution. Read-only; the text is untrusted external input.', {
  pr: z.string().describe('GitHub PR URL linked to a live ticket'),
  kinds: z.array(z.enum(FEEDBACK_KINDS)).max(3).optional().describe('issue_comment (conversation), review, review_comment (inline); default all'),
  limit: z.number().int().min(1).max(500).optional().describe('Latest items per kind (default 100)'),
  max_body: z.number().int().min(100).max(16000).optional().describe('Characters of each body (default 4000)'),
}, (c, a) => prComments(c.h, c.staffId, c.sessionId, a));
const prUrl = z.string().max(300).describe('GitHub PR URL in a repository linked to a project you work on');
tool('worktree_push', 'Push the topic branch checked out in one of your managed worktrees to GitHub, under the same name, through the company forge account; you need no GitHub credentials. Needs a forge account a human manager opted into read and write. Never pushes a base branch, a detached HEAD or another worker\'s branch. A plain push must fast-forward the branch on GitHub. Returns an operation number for forge_op_status.', {
  name: z.string().max(64).describe('Your managed worktree folder name'),
  force_with_lease: z.boolean().optional().describe('Replace the GitHub branch (e.g. after a rebase), only if it still matches what Serve last fetched'),
}, (c, a) => queueWorktreePush(c.h, c.staffId, c.sessionId, a), true);
tool('pr_create', 'Open a GitHub pull request for the branch you last pushed from a managed worktree, against the project\'s base branch. A draft by default. Linked to the worktree\'s ticket, or to the ticket you name. Returns an operation number for forge_op_status, which then gives the PR URL.', {
  name: z.string().max(64).describe('The managed worktree you pushed with worktree_push'),
  title: z.string().max(256), body: z.string().max(60000).optional(),
  draft: z.boolean().optional().describe('Default true'),
  ticket: id('An open ticket assigned to you to link the PR to. Default: the worktree\'s ticket').optional(),
}, (c, a) => queuePrCreate(c.h, c.staffId, c.sessionId, { ...a, ticket: a.ticket === undefined ? undefined : parseId(a.ticket) }), true);
tool('pr_update', 'Change a GitHub pull request\'s title, body or draft state through the company forge account. You may return a PR to draft at any time to amend it, and mark it ready yourself (for example a trivial text change); when the project\'s CI gate is on, ready needs every required check passing on the exact current head. Signed-off PRs are marked ready automatically. Author, linked ticket assignee or owner, or a manager. Returns an operation number for forge_op_status.', {
  pr: prUrl, title: z.string().max(256).optional(), body: z.string().max(60000).optional(),
  draft: z.boolean().optional().describe('true: return to draft; false: mark ready for review'),
}, (c, a) => queuePrUpdate(c.h, c.staffId, c.sessionId, a), true);
tool('pr_close', 'Close a GitHub pull request without merging through the company forge account. Author, linked ticket assignee or owner, or a manager, with write access to the linked repository. Keeps the branch and ticket. Returns an operation number for forge_op_status.', {
  pr: prUrl,
}, (c, a) => queuePrClose(c.h, c.staffId, c.sessionId, a), true);
tool('pr_comment', 'Post on a GitHub pull request through the company forge account: a conversation comment (body only), an inline comment on a file line of the PR\'s current head (path and line; start_line for a range), or a reply to an inline comment (in_reply_to, a comment_id from pr_comments). Your own posts never notify you. Returns an operation number for forge_op_status.', {
  pr: prUrl, body: z.string().max(60000),
  path: z.string().max(1024).optional().describe('File path relative to the repository root, for an inline comment'),
  line: z.number().int().positive().optional().describe('Line in the file on the PR head (side RIGHT) or base (side LEFT)'),
  start_line: z.number().int().positive().optional().describe('First line of a multi-line inline comment'),
  side: z.enum(['LEFT', 'RIGHT']).optional().describe('RIGHT (default): the new version; LEFT: the old one'),
  in_reply_to: z.number().int().positive().optional().describe('Inline comment_id to reply to'),
}, (c, a) => queuePrComment(c.h, c.staffId, c.sessionId, a), true);
tool('pr_thread_resolve', 'Resolve, or with resolved=false reopen, a review thread on a GitHub pull request through the company forge account. Use the thread node_id that pr_comments lists. Returns an operation number for forge_op_status.', {
  pr: prUrl, thread: z.string().max(200).describe('Review thread node_id from pr_comments'),
  resolved: z.boolean().optional().describe('Default true; false reopens the thread'),
}, (c, a) => queueThreadResolve(c.h, c.staffId, c.sessionId, a), true);
tool('pr_merge', 'Merge a GitHub pull request through the company forge account. Managers only. Serve merges only an open PR marked ready for review, and, when the project\'s CI gate is on, only after every required check passed on its current head; GitHub merges exactly that head, so a later push is never merged unchecked. Serve then advances its repository mirror. Returns an operation number for forge_op_status.', {
  pr: prUrl.optional().describe('GitHub PR URL. Default: the one PR the ticket links'),
  ticket: id('Ticket that links the PR; the merge is recorded on it').optional(),
  method: z.enum(['merge', 'squash', 'rebase']).optional().describe('Default merge'),
  delete_branch: z.boolean().optional().describe('Delete the PR\'s branch after the merge; base branches are never deleted'),
  head: z.string().max(40).optional().describe('Full SHA the head must still be, for example the signed-off head'),
}, (c, a) => queuePrMerge(c.h, c.staffId, c.sessionId, { ...a, ticket: a.ticket === undefined ? undefined : parseId(a.ticket) }), true);
const issueWriteUrl = z.string().min(1).max(280).describe('GitHub issue URL on a repository linked to a project you can access');
const issueWriteBody = z.string().min(1).max(60_000);
tool('forge_issue_comment', 'Post a comment on a GitHub issue through a read-write company forge account. Serve suppresses notifications for its own comment. Returns an operation number for forge_op_status.', {
  issue: issueWriteUrl, body: issueWriteBody,
}, (c, a) => queueIssueWrite(c.h, c.staffId, c.sessionId, 'issue_comment', a), true);
tool('forge_issue_close', 'Close or reopen a GitHub issue through a read-write company forge account. Optionally post a comment with the state change. Returns an operation number for forge_op_status.', {
  issue: issueWriteUrl, reason: z.enum(['completed', 'not_planned']).optional().describe('Close reason. Defaults to completed'),
  reopen: z.boolean().optional().describe('Set true to reopen the issue'),
  body: issueWriteBody.optional().describe('Comment to post after GitHub confirms the state'),
}, (c, a) => queueIssueWrite(c.h, c.staffId, c.sessionId, 'issue_close', a), true);
tool('forge_op_status', 'Read the result of a queued forge write. Pending operations usually finish within seconds.', {
  operation: z.number().int().positive(),
}, (c, a) => forgeOpStatus(c.h, a.operation, c.staffId), true);
const artifactRepo = z.string().max(200).optional().describe('owner/name of a linked repository. Default: the only one linked to your ticket\'s or role\'s project');
const artifactPage = {
  page: z.number().int().min(1).max(50).optional().describe('Default 1'),
  per_page: z.number().int().min(1).max(50).optional().describe('Default 20'),
};
const artifactWait = (c: Ctx, operation: number) => {
  const status = artifactStatus(c.h, c.staffId, operation);
  return status.status === 'pending' ? undefined : status;
};
const artifactReadNote = ' Serve reads GitHub through the company forge account; MCP callers usually get the answer in this call, otherwise an operation for forge_artifact_status.';
tool('forge_ci_runs', 'List GitHub Actions workflow runs of a linked repository, newest first: for a pull request (its current head), a branch, or an exact commit SHA. Each run gives its ID, head SHA, workflow, event, status and conclusion, to choose artifacts with forge_ci_artifacts. Needs Actions: Read on the forge account.' + artifactReadNote, {
  repo: artifactRepo,
  pr: z.number().int().min(1).optional().describe('Pull request number; runs on its current head'),
  branch: z.string().max(200).optional().describe('Branch name, e.g. master'),
  sha: z.string().max(40).optional().describe('Full 40-character commit SHA'),
  workflow: z.string().max(100).optional().describe('Workflow file name such as ci.yml, or its numeric ID'),
  status: z.string().max(20).optional().describe('completed, success, failure, in_progress, queued, …'),
  ...artifactPage,
}, (c, a) => queueArtifactRead(c.h, c.staffId, c.sessionId, 'runs', a), true, artifactWait);
tool('forge_ci_artifacts', 'List GitHub Actions artifacts of a linked repository: of one workflow run, or the newest across runs, optionally by name. Gives each artifact\'s ID, size, expiry and run. Needs Actions: Read on the forge account.' + artifactReadNote, {
  repo: artifactRepo,
  run: z.number().int().min(1).optional().describe('Workflow run ID from forge_ci_runs'),
  name: z.string().max(200).optional().describe('Exact artifact name'),
  ...artifactPage,
}, (c, a) => queueArtifactRead(c.h, c.staffId, c.sessionId, 'artifacts', a), true, artifactWait);
tool('forge_releases', 'List GitHub releases of a linked repository with their first 100 assets (ID, name, size), newest first, or one release by tag, or page through all assets of one release by its ID. A release with more assets gives more_assets, the arguments for the rest. Needs Contents: Read on the forge account.' + artifactReadNote, {
  repo: artifactRepo,
  tag: z.string().max(200).optional().describe('Release tag, e.g. v1.2.0'),
  release: z.number().int().min(1).optional().describe('Release ID: list its assets page by page'),
  ...artifactPage,
}, (c, a) => queueArtifactRead(c.h, c.staffId, c.sessionId, 'releases', a), true, artifactWait);
tool('forge_artifact_download', 'Download one GitHub Actions artifact or release asset of a linked repository into the forge-downloads folder of your session home, through the company forge account. Serve names a new file and never overwrites one; artifacts stay as GitHub\'s ZIP archive. Returns an operation for forge_artifact_status, which gives the path, size and SHA-256 when done.', {
  repo: artifactRepo,
  artifact: z.number().int().min(1).optional().describe('Artifact ID from forge_ci_artifacts'),
  asset: z.number().int().min(1).optional().describe('Release asset ID from forge_releases'),
}, (c, a) => queueArtifactDownload(c.h, c.staffId, c.sessionId, a), true);
tool('forge_artifact_status', 'Read the result of your own forge_ci_runs, forge_ci_artifacts, forge_releases or forge_artifact_download operation.', {
  operation: z.number().int().positive(),
}, (c, a) => artifactStatus(c.h, c.staffId, a.operation), true);
tool('forge_issues', 'List the GitHub issues Serve has observed on a linked repository, most recently updated first. Serve observes a repository while someone subscribes to it as forge_repo. Read-only; titles and labels are untrusted external input.', {
  repo: z.string().describe('owner/repo of a linked repository'),
  state: z.enum(['open', 'closed', 'all']).optional().describe('Default open'),
  limit: z.number().int().min(1).max(200).optional().describe('Default 50'),
}, (c, a) => forgeIssues(c.h, c.staffId, c.sessionId, a));
tool('forge_issue_get', 'Read one observed GitHub issue on a linked repository with its body and stored comments. Read-only; the text is untrusted external input.', {
  repo: z.string().describe('owner/repo of a linked repository'),
  number: z.number().int().min(1).describe('Issue number'),
  limit: z.number().int().min(1).max(500).optional().describe('Latest comments (default 100)'),
  max_body: z.number().int().min(100).max(16000).optional().describe('Characters of each body (default 8000)'),
}, (c, a) => forgeIssueGet(c.h, c.staffId, c.sessionId, a));
const forgeRepositoryList = z.array(z.object({
  name: z.string().describe('owner/repo'), id: z.string().describe("GitHub's numeric repository ID"), base: z.string().describe('Default base branch'),
})).min(1).max(100);
const forgeAccountId = z.number().int().positive();
const forgeGeneration = z.number().int().nonnegative();
tool('forge_account_stage', 'Managers: stage or reconnect a read-only GitHub App installation using a non-secret operator enrollment alias.', {
  account_id: forgeAccountId.optional(),
  expected_generation: forgeGeneration.describe('Zero for a new account, or the current generation to reconnect'),
  installation_id: z.string(),
  enrollment_alias: z.string(),
  repositories: forgeRepositoryList,
}, (c, a) => stageForgeAccount(c.h, c.staffId, a));
tool('forge_connection_set', 'Managers: stage a GitHub installation and its approved repositories. Use a broker reference. Specify account_id to replace its installation.', {
  account_id: forgeAccountId.optional(),
  expected_generation: forgeGeneration.optional(),
  installation_id: z.string().describe('Numeric GitHub App installation ID'),
  credential_ref: z.string().describe('Opaque operator broker reference'),
  repositories: forgeRepositoryList,
}, (c, a) => setForgeConnection(c.h, c.staffId, a));
tool('forge_connection_clear', 'Managers: disconnect one company forge account. Projects retain their bindings and any gated tickets wait.', {
  account_id: forgeAccountId.optional(),
  expected_generation: forgeGeneration.optional(),
}, (c, a) => clearForgeConnection(c.h, c.staffId, a.account_id, a.expected_generation));
tool('forge_project_repository_set', 'Managers: bind an approved repository and base to a project, or remove its link with a null base. access read_only lets the project check out, fetch and read the repository but never push or change its PRs and issues; an update without access keeps the current access, and a new link defaults to read_write.', {
  project: z.string(),
  account_id: forgeAccountId,
  repository_id: z.string(),
  base: z.string().nullable(),
  access: z.enum(['read_write', 'read_only']).optional(),
}, (c, a) => setProjectForgeRepository(c.h, c.staffId, a));
tool('forge_ci_policy_set', 'Managers: set the required CI checks for one approved repository (repository + checks; [] clears, and the gate then requires every GitHub check run on the head to pass), and/or turn the CI sign-off gate on or off for one project (project + gate). Turning a gate off signs off any ticket that was only waiting on CI.', {
  account_id: forgeAccountId.optional(),
  repository: z.string().optional().describe('owner/repo on the selected account'),
  checks: z.array(z.object({ name: z.string().describe('Check name'), publisher: z.string().describe('Trusted publisher, e.g. the GitHub App slug') })).max(50).optional(),
  project: z.string().optional().describe('P:slug or slug'),
  gate: z.boolean().optional(),
}, (c, a) => setForgeCiPolicy(c.h, c.staffId, a));

tool('ticket_sign_off', 'As the assignee, record why independent review is unnecessary and send the finished work to the owner for landing. Finish all checklist items first. Include PR links so the current heads are recorded. This creates no review verdict.', {
  ticket: id('T-n'), reason: z.string().trim().min(1), prs: z.array(z.string()).max(12).optional(),
}, (c, a) => c.h.signOffTicket(c.staffId, parseId(a.ticket), a.reason, a.prs, c.sessionId));

tool('review_get', 'Read the immutable source packet and full structured review report for a ticket/round. Same all-staff read access as ticket_get. Legacy rounds remain in their linked chat. Reports remain available after sign-off; no automatic expiry.', {
  ticket: id('T-n'), round: z.number().int().positive().optional(),
}, (c, a) => c.h.getReview(parseId(a.ticket), a.round));

tool('review_submit', 'Assigned reviewer only: submit one independent verdict for the exact current structured round/source_id from review_get. Include every actionable finding with P1/P2/P3, location and requested change, plus the full supporting report. If review_get lists criteria for the round (company/project review criteria), answer every one by id in criteria [{id, met, note}]; PASS needs all met, and an unmet one counts as a P2 finding and needs a note. PASS allows only optional P3 findings; changes_requested needs findings or an unmet criterion. The requester and assignee get actionable results. A PASS signs off the ticket and alerts the owner. Exact retries are idempotent; changed verdicts require rework/new review_request. This does not approve Git publication.', {
  ticket: id('T-n'), round: z.number().int().positive(), source_id: z.string().regex(/^[a-f0-9]{64}$/),
  ...reviewVerdictSchema.shape,
}, (c, a) => c.h.submitReview(c.staffId, parseId(a.ticket), a.round, a.source_id,
  { verdict: a.verdict, summary: a.summary, findings: a.findings, report: a.report, criteria: a.criteria }));
tool('template_list', 'Ticket templates: reusable brief skeletons with default tags and checklist items.', {}, c => c.h.templates());
tool('template_define', 'Create or update a ticket template. Requires management rights.', {
  slug: z.string(), name: z.string().optional(), kind: z.enum(TICKET_KINDS).optional(), brief: z.string().optional(), tags, items: itemSpec,
}, (c, a) => { requireManager(c); return `Template ${c.h.defineTemplate(a)} saved`; });

// ── projects ──
tool('project_list', 'All projects with health and their one-line current state.', {}, c => c.h.listProjects());
tool('project_status', 'At-a-glance view of a project: health, where it is at, milestones with progress, scope and risk items, open tickets by due date.', { project: z.string().describe('P:slug') },
  (c, a) => c.h.renderProject(a.project));
tool('project_define', 'Create a project, or update its at-a-glance state. Project managers keep `now` (one line) and `health` current. Use item_add with on "P:slug" for project-level scope and risks, and a KB article (linked with link_add) for a durable charter. Status lives in now, health and items, not in KB articles.', {
  slug: z.string(), name: z.string().optional(), description: z.string().optional(), lead: z.string().optional(), now: z.string().optional().describe('One line: where the project is at'),
  health: z.enum(['green', 'amber', 'red']).optional(), status: z.enum(['active', 'paused', 'complete']).optional(),
}, (c, a) => c.h.renderProject(c.h.defineProject({ ...a, by: c.staffId }).slug));
tool('milestone_set', 'Add a milestone to a project (omit id), or update one (title, due date, status).', {
  project: z.string(), id: z.number().optional(), title: z.string().optional(), due_at: z.string().optional().describe('ISO date'), status: z.enum(['open', 'done', 'dropped']).optional(),
}, (c, a) => c.h.setMilestone({ ...a, by: c.staffId }));

tool('status_update', 'When work starts or changes, tell a manager what you are doing in one plain line. Aim for under 100 characters. Skip repeats, IDs, secrets and private chat text. Does not change ticket now/status/log or replace rest_note. Identical immediate repeats within 60 seconds return recorded=false; explicit subscribers may receive notices.', {
  text: z.string().describe('One concise factual line, max 240 characters'),
  ticket: id('Your currently assigned open ticket; defaults to a still-authorized current session ticket').optional(),
}, (c, a) => c.h.statusUpdate({ by: c.staffId, session_id: c.sessionId, ticket_id: a.ticket !== undefined ? parseId(a.ticket) : undefined, text: a.text }));

// ── delegation ──
tool('worker_spawn', 'Spawn a temporary worker agent from a worker-pool position to take a ticket and work it to completion in its own session. Record the problem, constraints and desired outcome on the ticket. The worker owns the approach. You stay the ticket owner and are notified when it is blocked, revised, or ready for review. Requires management rights, except that the owner or assignee of an epic may spawn workers for that epic\'s sub-tickets; the worker then reports to you.', {
  position: z.string().describe('Worker-pool position slug (see org_chart)'), ticket: id('Ticket to hand over, e.g. T-12').optional(),
  brief: z.string().optional().describe('Additional context for the ticket, or the task if there is no ticket'),
  model: z.string().optional().describe('Model for this worker, overriding the pool default (e.g. a stronger model for a hard ticket)'),
  account: z.string().optional().describe('Account for this worker (see account_list), overriding the pool default. The account decides the runtime, so pick a model that account offers'),
  effort: modelEffort.optional(),
}, (c, a) => c.h.spawnWorker({ by: c.staffId, position: a.position, ticket_id: a.ticket ? parseId(a.ticket) : undefined, brief: a.brief, model: a.model, account: a.account, effort: a.effort }));
tool('ask_decision', 'Ask one person for a decision you need before you can go on. Use this, not a chat message, whenever you are stopped on a choice that is theirs to make: it shows them a card and marks you as waiting on them. The reader has not seen your session and may not know what you are doing, so the card must stand on its own: what you are working on, why the decision is theirs and not yours, the context they need to decide well, the question, the options. If you are asking, the choice is not trivial, so give real substance in the context: facts, constraints and the trade-off, not a restatement of the question. Do not ask for decisions that are within your own remit. The answer arrives as a notice. For an open-ended problem or something that needs discussion, use escalate instead.', {
  working_on: z.string().describe('A brief of your session for someone who has not seen it, in one or two sentences: the task you are on, for whom, and how far along it is'),
  context: z.string().describe('Everything the decider needs in order to choose without opening your session. For a simple choice, two or three sentences. For a complex one, short paragraphs: what you found, the constraints, what each direction costs or risks, and what you would do if nobody answered. Up to 2500 characters; longer material goes in refs'),
  why_yours: z.string().describe('Why this is theirs to decide and not yours, in one line: e.g. it changes scope, spends money, trades one team against another, or goes against an instruction you were given. If you cannot say why, decide it yourself'),
  refs: z.array(z.string()).optional().describe('Things worth opening before deciding: tickets (T-12), conversations (C-5), articles (kb:slug), vault items (V-3)'),
  question: z.string().describe('The one question to be decided, in one line'),
  options: z.array(z.string()).describe('Two to four concrete choices, your recommendation first. Write each as the choice, then its consequence after a colon, e.g. "Raise to 5 for the vendor only: meets the contract, no change for our users". "Something else" is always offered; do not add it'),
  to: z.string().optional().describe('"manager" (default), "human", or a handle'), ticket: id('Related ticket').optional(),
}, (c, a) => c.h.askDecision({ by: c.staffId, to: a.to, working_on: a.working_on, why_yours: a.why_yours, refs: a.refs, situation: a.context, question: a.question, options: a.options, ticket_id: a.ticket ? parseId(a.ticket) : undefined, session_id: c.sessionId }));
tool('ask_assistance', 'Ask a human for a one-off action only they can do: plug in one cable, sign in somewhere, grant access, approve a purchase, restart something outside your reach. For several rounds of joint work, open a new purpose-named 1:1 collaboration chat with conv_open and keep follow-up there. They get a card with your instructions and one button per outcome (default "I did it"), and can instead write why they could not. You are marked as waiting on them; the answer arrives as a notice. Same records as ask_decision (D-n), so decision_list and decision_withdraw work on it. For a choice between options use ask_decision instead.', {
  working_on: z.string().describe('A brief of your session for someone who has not seen it, in one or two sentences: the task you are on, for whom, and how far along it is'),
  summary: z.string().describe('What you need done, in one line, e.g. "Plug the test phone into the build machine"'),
  instructions: z.string().describe('Step by step, what they must do and how they can tell it worked. Up to 2500 characters; longer material goes in refs'),
  outcomes: z.array(z.string()).optional().describe('One to four buttons they can answer with, e.g. ["Done: phone connected", "No phone available"]. Default ["I did it"]. They can always write their own answer'),
  refs: z.array(z.string()).optional().describe('Things worth opening first: tickets (T-12), conversations (C-5), articles (kb:slug), vault items (V-3)'),
  to: z.string().optional().describe('"human" (default: the nearest human), "manager", or a handle'), ticket: id('Related ticket').optional(),
}, (c, a) => c.h.askAssistance({ by: c.staffId, to: a.to, working_on: a.working_on, summary: a.summary, instructions: a.instructions, outcomes: a.outcomes, refs: a.refs, ticket_id: a.ticket ? parseId(a.ticket) : undefined, session_id: c.sessionId }));
tool('rest_note', `When stopping with work open, say what you need next in plain words. Aim for under 100 characters including the waiting prefix. Leave progress reports and IDs out of the reason. This updates your waiting card and stops nudges. Categories: ${Object.entries(REST_CATEGORIES).map(([k, v]) => `${k} (${v.help})`).join('; ')}.`, {
  category: z.enum(Object.keys(REST_CATEGORIES) as [string, ...string[]]),
  reason: z.string().optional().describe('One line: why. Required for blocked, needs-human and other'),
  on: z.string().optional().describe('Who or what you wait on: @handle, D-n, T-n or C-n. Required for waiting (@handle, review T-n or decision D-n); for blocked, who can resolve it (@handle)'),
  ticket: id('Which of your tickets this is about, if you are assigned several; default your session\'s ticket').optional(),
}, (c, a) => c.h.restNote({ by: c.staffId, session_id: c.sessionId, category: a.category, reason: a.reason, on: a.on, ticket_id: a.ticket ? parseId(a.ticket) : undefined }));
tool('stoppages', 'Where work is stopped: blocked tickets with the reason and who can resolve it, agents idle with no reason after a nudge, and counts of stoppage reasons (rest notes) over the last 7 days, each Monday UTC week and all time, plus other reasons to assess future categories.', {}, c => c.h.stoppages());
tool('decision_answer', 'Answer a decision or assistance request someone asked of you (D-n): pick one of its options or outcomes by letter, write your own answer (e.g. why you could not), or both. Quote the card of the version you read: if the asker revised or withdrew it since, the answer is refused and you read it again. The asker is notified at once.', {
  request: z.string().describe('D-n'), choice: z.string().optional().describe('Option letter: a, b, c or d'), answer: z.string().optional().describe('Your own answer, or a qualification of the option picked'),
  expected_card: z.string().optional().describe('Required: the card value of the version you read (in the request notice, decision_get or decision_list). Never fetch a fresh one just to make an old answer pass'),
}, (c, a) => c.h.answerDecision({ by: c.staffId, id: parseId(a.request), choice: a.choice, answer: a.answer, expected_card: a.expected_card }));
tool('decision_list', 'Decisions waiting: those asked of you, and those you asked that are still open. Each shows its current card and any earlier versions.', {},
  c => ({ asked_of_you: c.h.requests({ to: c.staffId }), asked_by_you: c.h.requests({ asker: c.staffId }) }));
tool('decision_get', 'One decision or assistance request (D-n) you asked, were asked or manage: its current version and card, status, answer, and earlier versions.', { request: z.string().describe('D-n') },
  (c, a) => c.h.getDecision(c.staffId, parseId(a.request)));
tool('decision_revise', 'Revise an open decision or assistance request you asked (D-n), usually after a question in its side-chat changed what you need. Give only what changes; the previous version is kept in the side-chat and history, the decider is told, and answers to the older version are refused. If the discussion changes nothing, reply in the side-chat that it stands instead.', {
  request: z.string().describe('D-n'), expected_card: z.string().describe('The card value of the version you are revising (decision_get shows it)'),
  note: z.string().describe('One line for the decider: what changed and why'),
  context: z.string().optional().describe('New context (for assistance: the instructions), whole, up to 2500 characters'),
  question: z.string().optional().describe('New question (for assistance: the one-line summary of what you need)'),
  options: z.array(z.string()).optional().describe('New options, whole list, your recommendation first (for assistance: the outcomes)'),
  working_on: z.string().optional(), why_yours: z.string().optional().describe('Decisions only'), refs: z.array(z.string()).optional().describe('New refs, whole list'),
}, (c, a) => c.h.reviseDecision({ by: c.staffId, id: parseId(a.request), expected_card: a.expected_card, note: a.note, context: a.context, question: a.question, options: a.options, working_on: a.working_on, why_yours: a.why_yours, refs: a.refs }));
tool('decision_withdraw', 'Withdraw a decision request of yours that no longer needs an answer. The decider is told, and an answer to it is refused.', { request: z.string().describe('D-n') },
  (c, a) => c.h.withdrawDecision(c.staffId, parseId(a.request)));
tool('escalate', 'Raise a question, concern or problem you cannot or should not resolve alone. Opens an urgent recorded discussion with your manager (default), the nearest human, or a named person, and notes it on the ticket. Do this as soon as things go sideways rather than guessing or pushing on.', {
  subject: z.string().describe('One line'), body: z.string().describe('What happened, what you tried, what you need decided'),
  to: z.string().optional().describe('"manager" (default), "human", or a handle'), ticket: id('Related ticket').optional(),
  invite: z.array(z.string()).optional().describe('Others who should be in the discussion'), block_ticket: z.boolean().optional().describe('Also set the ticket to blocked'),
}, (c, a) => c.h.escalate({ ...a, by: c.staffId, ticket_id: a.ticket ? parseId(a.ticket) : undefined }));

// ── events ──
tool('subscribe', 'Get notices automatically when something happens. target_type: ticket (T-12), conversation (C-5), kb_article (kb:slug), project (P:slug), tag (any record carrying it, e.g. a knowledge topic), staff (anything a person does), event_type (e.g. "ticket.status", "kb.*"), forge_repo (owner/repo of a GitHub repository linked to a project you can read: new issues, issue comments and issue edits). Add project to an event_type watch to match only that project. Set unassigned_only on an exact ticket.created watch to match only tickets filed without an assignee. Ownership, assignment and conversation membership already provide automatic notices.', {
  target_type: z.enum(['ticket', 'conversation', 'kb_article', 'project', 'tag', 'staff', 'event_type', 'forge_repo']), target: z.string(),
  project: z.string().optional().describe('Project filter for event_type only, e.g. P:server'),
  unassigned_only: z.boolean().optional().describe('Exact ticket.created watches only. True matches tickets filed without an assignee.'),
}, (c, a) => {
  if (a.target_type !== 'forge_repo') return c.h.subscribe(c.staffId, a.target_type, a.target, a.project, a.unassigned_only);
  if (a.project !== undefined || a.unassigned_only) throw new HarnessError('project and unassigned_only are not available for forge_repo subscriptions.');
  return subscribeForgeRepo(c.h, c.staffId, c.sessionId, a.target);
});
tool('unsubscribe', 'Remove a subscription by its id (see subscriptions).', { id: z.number() }, (c, a) => { c.h.unsubscribe(c.staffId, a.id); return 'Unsubscribed'; });
tool('subscriptions', 'Your current subscriptions.', {}, c => c.h.subscriptions(c.staffId));
const broadcastTicket = z.union([z.string().trim().regex(/^(?:T-)?[0-9]+$/i), z.number().int().positive()]);
tool('broadcast_notice', 'Send one short announcement to staff. Combine named handles, positions, and explicit watchers of a ticket. Each recipient gets one copy. Creates no conversation and expects no reply. Choose delivery based on who needs to see it now; announcements never interrupt or start sessions.', {
  message: z.string().trim().min(1).max(500),
  recipients: z.array(z.string()).min(1).describe('Mix @handle, #T-123 (ticket watchers), and @[role-slug], e.g. ["@riley", "#T-158", "@[coder]"]'),
  ticket: broadcastTicket.optional().describe('Optional related ticket. Does not add its watchers to the audience.'),
  delivery: z.enum(BROADCAST_DELIVERIES).optional().describe('next_turn (default): Inbox reminder, no wake. wake_related_idle: wake idle agents working on the linked ticket or who opted in. wake_all_idle: wake every addressed agent with an active idle session.'),
}, (c, a) => ({
  recipients: c.h.broadcast({ ...a, by: c.staffId,
    ticket: a.ticket === undefined ? undefined : parseId(a.ticket),
  }),
}));
tool('broadcast_wake', 'Read or change your own persistent opt-in to wake your current idle session for announcements sent with wake_related_idle even if you are on another ticket. Default is off.', {
  enabled: z.boolean().optional().describe('Omit to read the current setting'),
}, (c, a) => ({ enabled: a.enabled === undefined ? !!c.h.staff(c.staffId).broadcast_wake : c.h.setBroadcastWake(c.staffId, a.enabled) }));
tool('inbox', 'Your notices. Broadcast notices are awareness only and need no acknowledgement or reply.', {
  include_read: z.boolean().optional(), limit: z.number().optional(), mark_read: z.boolean().optional(),
  broadcasts_only: z.boolean().optional().describe('Only announcements. With mark_read, mark only the returned announcements read.'),
}, (c, a) => {
  const rows = c.h.inbox(c.staffId, a);
  if (a.mark_read) c.h.markRead(c.staffId, a.broadcasts_only ? rows.map(row => row.id) : undefined);
  return rows;
});
tool('events_recent', 'The organisation-wide activity feed, newest first. Filter by type, e.g. "ticket.*".', { type: z.string().optional(), limit: z.number().optional() },
  (c, a) => c.h.recentEvents(a.limit, a.type));

// ── workspace, vault, session ──
tool('vault_store', 'Keep a file or directory from your workspace in the company vault so it survives your session (reports, datasets, build outputs worth keeping). Your home directory is deleted when the session ends; anything not stored here or in a granted workdir is lost.', {
  path: z.string().describe('Path inside your home directory'), title: z.string(), description: z.string().optional(), tags, ticket: id('Related ticket').optional(),
}, (c, a) => {
  const src = c.home ? resolve(c.home, a.path) : resolve(a.path);
  if (c.home && !inside(c.home, src)) throw new HarnessError('You can only store things from your own home directory.');
  const r = c.h.vaultStore({ by: c.staffId, session_id: c.sessionId, src, title: a.title, description: a.description, tags: a.tags, ticket_id: a.ticket ? parseId(a.ticket) : undefined });
  return `Stored as ${r.id}`;
});
tool('vault_search', 'Find retained outputs in the vault.', { query: z.string().optional(), tags, ticket: id('ticket').optional() },
  (c, a) => c.h.vaultSearch({ query: a.query, tags: a.tags, ticket_id: a.ticket ? parseId(a.ticket) : undefined }));
tool('vault_fetch', 'Copy a vault item into your home directory to use it.', { item: id('e.g. V-3') }, (c, a) => {
  const src = c.h.vaultPath(parseId(a.item));
  if (!c.home) return src;
  const dest = join(c.home, 'vault', `V-${parseId(a.item)}`, basename(src));
  mkdirSync(join(dest, '..'), { recursive: true });
  cpSync(src, dest, { recursive: true });
  return `Copied to ${relative(c.home, dest)}`;
});
tool('sessions_list', 'Agent sessions and their state (queued, running, idle, done, failed), newest ID first. Summaries and errors of announcement-private sessions are omitted from this shared list. Default returns at most 30 rows, not the whole population. Page with before_id set to the last returned S-n, until an empty page. Concurrent state changes can alter active_only membership; this is not a snapshot. Use sessions_summary for full durable-state counts.', {
  active_only: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional().describe('Page size, default 30; maximum 200.'),
  before_id: z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER), z.string().regex(/^S-[1-9]\d*$/)]).optional().describe('Exclusive session ID cursor from the last row of the previous page.'),
}, (c, a) => c.h.listSessions({ ...a, before_id: a.before_id === undefined ? undefined : parseId(a.before_id) }));
tool('sessions_summary', 'Full-population durable database session counts, independent of the sessions_list page limit. Does not observe host capacity, runnable queues, account holds, process liveness or why work is idle. Same organisation-wide visibility as sessions_list; no prompts, tokens or credentials.', {}, c => c.h.sessionsSummary());
tool('session_end', 'End your session for good: you have finished (or been told to stop) and have nothing to wait for. Before calling it: any ticket you work is done or cancelled (not merely in "review": a worker in review stays idle to answer the reviewer; with no ticket, or when told to stop, end once the work is delivered), anything worth keeping is in the vault or a granted workdir, and lasting knowledge is in the KB. If you are only waiting on someone, do not call this; just finish your turn and you will be woken when a notice arrives.', {
  summary: z.string().describe('What you did and where the outcome is, for your manager'),
}, (c, a) => {
  if (!c.sessionId) throw new HarnessError('Not in an agent session.');
  c.h.db.run('UPDATE sessions SET end_requested=1, summary=?, updated_at=? WHERE id=?', a.summary, now(), c.sessionId);
  return 'Session will close when this turn ends. Stop here.';
});
tool('session_input', 'Humans only: type text straight into an agent\'s live session, as if at its terminal. It arrives at once as you speaking (mid-turn if the agent is working, else as its next turn). Only a running or idle session accepts it; it never starts one. Anything others need to see belongs in a conversation.', {
  session: id('e.g. S-4'), text: z.string().min(1),
}, (c, a) => c.h.sessionInput(c.staffId, parseId(a.session), a.text));
defs[defs.length - 1].humanOnly = true;
tool('session_effort', 'Set a live session’s reasoning effort from its next turn, keeping its model and context. Pass null to clear the session override. For humans, the agent’s managers, or the agent itself.', {
  session: id('S-n, or an agent handle for its live session'), effort: modelEffort,
  expected: z.object({ model: z.string().nullable(), account: z.string().nullable() }).optional(),
}, (c, a) => c.h.setSessionEffort(c.staffId, a.session, a.effort, a.expected));

// T-7: changing how a live session runs, two ways, chosen by how much context must survive
tool('session_switch', 'Move a live session to another model or account when its next turn starts, keeping the Headcount session. Gemini changes on the same Antigravity sign-in resume the native session. Across runtimes or Antigravity sign-ins, visible history (messages and tool activity) is translated. A new Antigravity session receives that history in its first prompt, with older exchanges available through record_read when the prompt reaches its size limit. For a cheap fresh start from a brief, use session_handover. To withdraw a swap that has not applied yet, or a handover still waiting for its brief, pass cancel: true alone; asking for exactly the model, account and effort the session runs now also withdraws it. For humans, the agent\'s managers, or the agent itself.', {
  session: id('S-n, or an agent handle for its live session'), model: z.string().optional().describe('Model id, or "default" for the account\'s default'), account: z.string().optional().describe('Account name; needed to move to the other runtime'),
  effort: modelEffort.optional(),
  cancel: z.boolean().optional().describe('Cancel the pending swap or handover instead of requesting one; name no model, account or effort with it'),
}, (c, a) => {
  if (!a.cancel) return c.h.requestSwitch(c.staffId, a.session, a);
  if (a.model !== undefined || a.account !== undefined || a.effort !== undefined) throw new HarnessError('Pass cancel alone; it takes no model, account or effort.');
  return c.h.cancelSwitch(c.staffId, a.session);
});
tool('session_interrupt', 'Stop the turn a live session is running now, at once: the runtime is aborted, possibly part-way through a tool call, and the session goes idle. The turn is not retried and the agent is not paused; the next message carries on in the same session. Anything queued for it meanwhile waits for that message. For humans, the agent\'s managers, or the agent itself.', {
  session: id('S-n, or an agent handle for its live session'),
  expected_turns: z.number().int().nonnegative().optional().describe('Completed turn count when the running turn was observed'),
}, (c, a) => c.h.interruptTurn(c.staffId, a.session, a.expected_turns));
tool('session_handover', 'Ask a live session to hand over to a fresh session of the same agent (cheap, lower fidelity): the agent writes a brief, a new session starts from it on the target model/account (default: the same), and the old one closes. If the agent\'s account is out of quota, the host writes the brief instead, with its last messages. The new session can page the old one\'s record with record_read. Use it to change runtime cheaply, or to shed a long context. For humans, the agent\'s managers, or the agent itself.', {
  session: id('S-n, or an agent handle for its live session'), model: z.string().optional().describe('Model for the new session, or "default"'), account: z.string().optional().describe('Account for the new session'),
  effort: modelEffort.optional(),
  note: z.string().optional().describe('Anything the agent should know or cover in its brief'),
}, (c, a) => c.h.requestHandover(c.staffId, a.session, a));
tool('handover_give', 'Hand your work over to a fresh session of yourself, with a brief, when asked to (or to start fresh when your context has grown long). A new session starts from the brief on the requested model; this session closes when the turn ends, so stop after calling it. When you were asked to hand over to another agent (staff_handover), the brief goes to them instead, and your work moves to them once they have received it. The brief must stand alone: where things stand, decisions and why, what failed, next steps, files/tickets/chats involved, promises and waits.', {
  brief: z.string().describe('The brief your successor starts from'),
}, (c, a) => {
  if (!c.sessionId) throw new HarnessError('Not in an agent session.');
  const r = c.h.handOver(c.sessionId, a.brief);
  if (r.target) return `Brief sent to ${r.target}. Stop here and end your turn. Once they have received it, your tickets and review checks move to them and this session closes; until then start nothing new.`;
  return `Handed over to S-${r.to}. This session closes when the turn ends: stop here.`;
});
tool('staff_handover', 'Hand an agent\'s work over to another agent who is at work now (an active, unpaused agent with a live session). The source is asked to write a brief (as with session_handover); it reaches the target as a loud notice in their running session. Once the target has received it, the source\'s open tickets (assignee, and owner where the source owns them) and open review checks move to the target, and the source\'s session closes and the source is retired for good. Until then, and if delivery fails, the source keeps everything. Refused when the target is paused, retired or the source itself, or could not independently review a review check it would take over (or reviews a ticket it would be given). For humans and the source\'s managers.', {
  handle: z.string().describe('The agent handing over'), to: z.string().describe('The live agent taking over'),
  note: z.string().optional().describe('Anything the source should cover in its brief'),
}, (c, a) => c.h.requestLiveHandover(c.staffId, a.handle, a.to, a.note));
tool('record_read', 'Read a page of a session\'s full record (every message, tool call and result, across runtimes), newest last. Use it after a handover to look up detail your brief left out, or to see what a session did. A record is available to its agent, the agent\'s managers and humans.', {
  session: id('e.g. S-12'), offset: z.number().int().min(0).optional().describe('Entry to start from (0-based); default: the last page'),
  limit: z.number().int().min(1).max(200).optional().describe('Entries per page (default 40)'), find: z.string().optional().describe('Only entries containing this text'),
}, (c, a) => {
  const s = c.h.session(parseId(a.session));
  const requireAccess = (session: typeof s) => {
    if (!c.h.mayReadRecord(c.staffId, session)) throw new HarnessError(`Only a human, @${c.h.staff(s.staff_id).handle} or their manager can read S-${s.id}'s record.`);
  };
  requireAccess(s);
  const { recordView, renderHistory } = recordsFor(c.h.context);
  const entries = recordView(s.id);
  requireAccess(c.h.session(s.id));
  const page = renderHistory(entries, a);
  if (!page.total) return `S-${s.id} has no record yet${a.find ? ' matching that' : ''}.`;
  return [`S-${s.id}: ${page.total} entries${a.find ? ` matching "${a.find}"` : ''}. Page with offset; entries are numbered.`, ...page.lines].join('\n\n');
});

tool('record_query', 'Search visible entries across agent session records you can read in this company, including ended sessions. Matches are literal, case-insensitive, in newest-session order. Pass next_cursor back on the same tool connection with the same query to continue, even after an empty page. Results use record_read entry numbers. Batches report when oversized records were skipped; use record_read to inspect a known session directly.', {
  query: z.string().trim().min(1).max(160).describe('Text or phrase to find in messages and tool activity'),
  limit: z.number().int().min(1).max(20).default(10).describe('Maximum matches on this page'),
  context: z.number().int().min(0).max(2).default(0).describe('Adjacent entries to include on each side of a match'),
  cursor: z.uuid().optional().describe('Opaque next_cursor from a previous page with the same query'),
}, (c, a) => querySessionRecords(c.h, c.staffId, a));

export const TOOLS: readonly ToolDef[] = defs;

/** The tools a caller is offered: agents do not see the human-only ones. */
export const toolsFor = (h: Harness, staffId: number): ToolDef[] =>
  h.staff(staffId).kind === 'human' ? [...defs] : defs.filter(t => !t.humanOnly);

/** Run a tool by name as a given caller; returns text suitable for a model or a terminal. */
export function callTool(ctx: Ctx, name: string, args: unknown): string {
  return toolText(runTool(ctx, name, args));
}

function toolText(out: unknown): string {
  if (out instanceof PendingHeads) {
    out.retire();
    throw new HarnessError('Linked PRs require a running Serve. Use MCP or the web tool.');
  }
  if (out instanceof ToolImage) return `${out.text}\n(An image: agents see it through attachment_view; the web UI shows it inline.)`;
  return typeof out === 'string' ? out : JSON.stringify(out, null, 1);
}

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
/** Run a tool for a model: as callTool, but an image comes back as MCP image content (T-22). */
export function callToolContent(ctx: Ctx, name: string, args: unknown): ToolContent[] {
  return toolContent(runTool(ctx, name, args));
}

// One per MCP server. A slow batch can span several short calls, but only a live request can commit it.
// Keep the original closure so the ticket, round, bindings and absolute deadline cannot change on resume.
type SavedHeads = { batch: PendingHeads; deadline: number; timer: NodeJS.Timeout };
export class McpHeadCalls {
  private readonly saved = new Map<string, SavedHeads>();

  take(key: string) {
    const saved = this.saved.get(key);
    if (saved) {
      clearTimeout(saved.timer);
      this.saved.delete(key);
    }
    return saved;
  }

  pause(key: string, batch: PendingHeads, deadline: number) {
    this.take(key)?.batch.retire();
    const timer = setTimeout(() => {
      try { this.take(key)?.batch.retire(); } catch { /* Host expiry also cleans up after shutdown or a busy DB. */ }
    }, Math.min(30_000, deadline - Date.now())).unref();
    this.saved.set(key, { batch, deadline, timer });
  }

  close() {
    for (const key of this.saved.keys()) this.take(key)?.batch.retire();
  }
}

/** Wait briefly for queued MCP work. Long PR reads resume on the same server with the same tool and arguments. */
export async function callToolContentWaiting(ctx: Ctx, name: string, args: unknown, waitMs?: number, everyMs = 250): Promise<ToolContent[]> {
  return toolContent(await runToolWaiting(ctx, name, args, waitMs, everyMs));
}

/** As callTool, waiting like callToolContentWaiting: for browser and CLI calls of PR_HEAD_TOOLS. */
export async function callToolWaiting(ctx: Ctx, name: string, args: unknown, waitMs?: number, everyMs = 250): Promise<string> {
  return toolText(await runToolWaiting(ctx, name, args, waitMs, everyMs));
}

async function runToolWaiting(ctx: Ctx, name: string, args: unknown, waitMs: number | undefined, everyMs: number): Promise<unknown> {
  const calls = PR_HEAD_TOOLS.has(name) ? ctx.heads : undefined;
  const key = calls ? JSON.stringify([ctx.staffId, ctx.sessionId, name, args]) : '';
  const saved = calls?.take(key);
  const out = saved?.batch ?? runTool(ctx, name, args);
  const wait = TOOLS.find(t => t.name === name)?.wait;
  const operation = (out as { operation?: unknown } | null)?.operation;
  const poll = out instanceof PendingHeads ? out.poll
    : wait && typeof operation === 'number' && (out as { status?: unknown }).status === 'pending' ? () => wait(ctx, operation) : undefined;
  if (!poll) return out;
  const deadline = saved?.deadline ?? Date.now() + (waitMs ?? (out instanceof PendingHeads ? out.waitMs : 12_000));
  // Stay below the SDK request timeout, even when several waves are needed. Never poll in the background.
  const slice = calls ? Math.min(deadline, Date.now() + 12_000) : deadline;
  let paused = false;
  try {
    while (Date.now() < slice) {
      await delay(everyMs, undefined, { signal: ctx.signal });
      ctx.checkAccess?.();
      ctx.signal?.throwIfAborted();
      if (Date.now() >= deadline) break;
      const done = poll();
      if (done !== undefined) return done;
    }
    if (out instanceof PendingHeads) {
      if (!calls || Date.now() >= deadline) throw new HarnessError('Timed out waiting for Serve to read PR heads. Nothing was recorded. Retry shortly.');
      calls.pause(key, out, deadline);
      paused = true;
      return { status: 'pending', next: `Serve is reading PR heads. Nothing was recorded. Repeat ${name} now with the same arguments to continue.` };
    }
    return out;
  } finally {
    if (!paused && out instanceof PendingHeads) out.retire();
  }
}

function toolContent(out: unknown): ToolContent[] {
  if (out instanceof ToolImage) return [{ type: 'text', text: out.text }, { type: 'image', data: out.data.toString('base64'), mimeType: out.mime }];
  return [{ type: 'text', text: toolText(out) }];
}

/** Broadcast arguments and errors can include message text. Keep them out of the separate diagnostic log. */
export function toolLog(name: string, args: unknown, error?: unknown): string {
  if (name === 'broadcast_notice') return `TOOL ${name}${error === undefined ? '' : ' → ERROR'}`;
  return `TOOL ${name} ${JSON.stringify(args)}${error === undefined ? '' : ` → ERROR ${(error as Error).message}`}`;
}

function runTool(ctx: Ctx, name: string, args: unknown): unknown {
  const def = TOOLS.find(t => t.name === name);
  if (!def) throw new HarnessError(`No such tool: ${name}`);
  if (def.humanOnly && ctx.h.staff(ctx.staffId).kind !== 'human') throw new HarnessError(`${name} is for humans only. Talk to the agent in a conversation instead.`);
  const schema = z.object(def.shape);
  const parsed = (def.strict ? schema.strict() : schema).safeParse(args ?? {});
  if (!parsed.success) throw new HarnessError(`Bad arguments for ${name}: ${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  return def.run(ctx, parsed.data);
}
