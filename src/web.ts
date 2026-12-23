import { ticketIssue } from './ticket-forge-issues.ts';
import {createTicketPageQuery} from './ticket-page.ts';
import {projectSummary} from './project-summary.ts';
import { burnOf, type BurnScope, type BurnWindow } from './burn.ts';
import { AGY_PLANS, AGY_PLAN_CHECKED, AGY_PLAN_SOURCE } from './agy-quota.ts';
import { commandFile, commandOutput, commandResults } from './command-results.ts';
// Local web UI server. Company grants bind the authenticated user to a local human staff member. Changes go through the same
// tools agents use (POST /api/tool/<name>) or a dedicated local settings endpoint.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROADCAST_TYPE, Harness, HarnessError, shortLabel, restCategory } from './harness.ts';
import type { EntityRef, Session, Staff, Ticket } from './harness.ts';
import { hostState } from './host-control.ts';
import { buildSystemPrompt } from './host.ts';
import { callTool, callToolWaiting, PR_HEAD_TOOLS } from './tools.ts';
import { refreshAccounts } from './accounts.ts';
import { recordsFor } from './records.ts';
import { restOf, waitInputs, waitingOn } from './waiting.ts';
import { modelOptions } from './model-options.ts';
import { knownExhaustion } from './worker-selection.ts';
import { settingsView } from './settings.ts';
import type { HostObservation } from './settings.ts';
export type HostObservationCallback = () => HostObservation;
import { ticketPrLinks, type PrLink, type PrStatusCache } from './pr-status.ts';
import { webDm, webConversation, webConversationAround, parseWebSessionLog } from './web-message-resources.ts';
import type { WaitInputs } from './waiting.ts';
import { codexSandbox, roleCodexSandbox } from './codex-sandbox.ts';
import { effectiveNetwork } from './network.ts';
import { hasProviderEntry } from './provider-entry.ts';
import { SessionImports } from './external-session-import.ts';
import { availableRoleWorkdirs, workerWorkdirsFromEnv } from './worker-workdirs.ts';
import { codeRefLabel, codeRefBranchUrl } from './code-refs.ts';
import { forgeConnectionView, projectForgeRepositories, setForgeAccountAccess } from './forge-config.ts';
import { activeWorktrees } from './managed-worktrees.ts';
import { prRefLabel } from './pr-ref.ts';
import { staticPath, WebFiles } from './web-files.ts';
import { GITHUB_CALLBACK, type GithubForge } from './github-forge.ts';
import { ForgeConnect, type ForgeBrowser, type ForgeService } from './forge-service.ts';
import { FencedHarness, secondaryAllows, type WebCompanies, type WebCompany } from './web-companies.ts';
import { isRunnable } from './providers.ts';
import { z, ZodError } from 'zod';
import { rememberLifetime, ServeAuth, ServeAuthError, serveAuthPath } from './serve-auth.ts';
import { allowedOrigins, apiOrigin, apiPreflight, publicOrigin, WebAuth } from './web-auth.ts';

const DEEP_SLEEP_MS = 30 * 60_000;

/** A session's last ledger row: what its most recent finished turn reported (T-41). */
export type LedgerTurn = { at: string; runtime: string | null; model: string | null; tokens_in: number | null; tokens_out: number | null; cache_read: number | null; cache_write: number | null };
/**
 * T-78: observed cache reuse of a session's last completed turn, from the ledger only (kb:harness-session-cache-visibility-and-idle-warming-t74).
 * It is history, not current state: the harness has no reading of whether the cache is warm now or when it expires.
 * share = cache_read / (tokens_in + cache_read + cache_write), only when all three are reported and the sum is above zero.
 * Scope is the whole turn: every model request in it, and for Claude helper models too (subagents, compaction).
 */
export function cacheView(row: LedgerTurn | undefined) {
  if (!row) return null;
  const codex = row.runtime === 'codex';
  const unreported = (['tokens_in', 'cache_read', 'cache_write'] as const).filter(k => row[k] == null);
  const total = unreported.length ? 0 : row.tokens_in! + row.cache_read! + row.cache_write!;
  const notes = [
    codex ? 'Codex: every model request in the turn. A zero cache write may only mean Codex did not report one.' : 'Claude: every model request in the turn, including helper models (subagents, compaction).',
    'A zero cache read can mean a cold prefix, changed settings, a short prompt or missing telemetry; it does not mean caching is off.',
  ];
  return { at: row.at, runtime: codex ? 'codex' : 'claude', model: row.model, scope: 'turn aggregate',
    share: total > 0 ? row.cache_read! / total : null, input_total: unreported.length ? null : total,
    tokens_in: row.tokens_in, cache_read: row.cache_read, cache_write: row.cache_write, unreported, notes };
}
/** T-78: can the harness carry this session on, keeping its conversation? Says nothing about the provider's cache. */
export const resumability = (s: Pick<Session, 'status' | 'sdk_session_id'>) =>
  !s.sdk_session_id ? 'not_started' : ['queued', 'running', 'idle'].includes(s.status) ? 'resumable' : 'ended';
/** A route's reply that is a file rather than JSON. */
class FileReply { mime: string; data: Buffer; constructor(mime: string, data: Buffer) { this.mime = mime; this.data = data; } }

/** Page-local metadata, using the same Harness/database as the ticket route. No cross-company cache.
 *  The current single-company human web API has no additional ticket read ACL. Retain that
 *  route's visibility checks when integrating company-scoped authorization (T-92). */
export function chatTicketRefs(h: Harness, messages: { body: string }[]) {
  const ids = new Set<number>();
  let budget = 1_000_000;
  for (const { body } of messages) {
    const text = body.slice(0, budget); budget -= text.length;
    for (const m of text.matchAll(/\bT-([1-9]\d*)\b/g)) {
      if (text.length < body.length && m.index! + m[0].length === text.length) continue;
      const id = Number(m[1]);
      if (Number.isSafeInteger(id)) ids.add(id);
      if (ids.size === 256) break;
    }
    if (!budget || ids.size === 256) break;
  }
  return ticketLabels(h, [...ids]);
}

/** The short label and title of each existing ticket, keyed `T-n`. */
function ticketLabels(h: Harness, ids: number[]) {
  if (!ids.length) return {};
  const rows = h.db.all<{ id: number; title: string; label: string | null }>(
    `SELECT id,title,label FROM tickets WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids);
  return Object.fromEntries(rows.map(t => [`T-${t.id}`, { short: shortLabel(t), title: t.title }]));
}

const LOCAL_LANDING_TOOLS = /^\/api\/tool\/land_\w+$/;

export type ServeControls = {
  status: () => unknown;
  settings: () => unknown;
  pause: (paused: boolean, username: string) => unknown;
  restart: (dryRun: boolean, username: string) => unknown;
};

/** Labels for refs a page met in text it was not sent labels for: `T-n` gives a ticket's short label and title, and
 *  `@handle` gives the person's kind and the latest session an agent has had (null when none), so a mention can open
 *  that session. Unknown refs are left out. At most 256 refs are read; the same visibility as the ticket and state routes. */
export function refLabels(h: Harness, refs: string[]) {
  const tickets = new Set<number>(), people = new Set<string>();
  for (const ref of refs.slice(0, 256)) {
    const t = /^T-([1-9]\d*)$/.exec(ref), p = /^@([a-z0-9][a-z0-9_-]*)$/.exec(ref);
    if (t && Number.isSafeInteger(Number(t[1]))) tickets.add(Number(t[1]));
    else if (p) people.add(p[1]);
  }
  const out: Record<string, unknown> = ticketLabels(h, [...tickets]);
  for (const handle of people) {
    const row = h.db.get<{ id: number; kind: string }>('SELECT id,kind FROM staff WHERE handle=?', handle);
    if (!row) continue;
    const last = row.kind === 'agent' ? h.db.get<{ id: number }>('SELECT id FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', row.id) : undefined;
    out['@' + handle] = { kind: row.kind, session: last ? `S-${last.id}` : null };
  }
  return out;
}

const MEMORY_IMPORT_ROUTES = new Set(['POST /api/session-import/memories', 'POST /api/claude-memories/folders',
  'POST /api/claude-memories/preview', 'POST /api/claude-memories/import']);

export function startWeb(primaryHarness: Harness, opts: { me: string; port?: number; onListening?: () => void; portSource?: string; hostSettings?: HostObservationCallback;
  companies?: WebCompanies; prStatuses?: PrStatusCache; forgeService?: ForgeService; githubForge?: GithubForge; sessionImports?: SessionImports;
  authDb?: string; serveHome?: string; webFiles?: WebFiles; serveControls?: ServeControls; publicOrigin?: string;
  /** The unfenced handle of a registered company this Serve schedules (its Host runs here); undefined for any other. */
  scheduled?: (companyId: string) => Harness | undefined;
  /** The GitHub forge of a registered company this Serve schedules, bound to its scheduling handle. */
  githubForgeOf?: (companyId: string) => GithubForge | undefined }) {
  const webFiles = opts.webFiles ?? new WebFiles();
  const port = opts.port ?? 4780;
  const ticketCursorKeys = new WeakMap<Harness, Buffer>();
  // Import needs a company this Serve runs: its own, or any registered one. Each company's own runtime is checked per request.
  const imports = opts.sessionImports ?? ((opts.hostSettings && !hasProviderEntry(primaryHarness)) || opts.scheduled
    ? new SessionImports(opts.companies?.list.map(c => c.h) ?? []) : undefined);
  /** The handle a company's runtime uses on this Serve (the Serve home's own, or a scheduled company's); none for other mounts. */
  const runtimeOf = (company: { id: string; primary: boolean; h: Harness }) => company.primary ? company.h : opts.scheduled?.(company.id);
  /** A company's own GitHub forge: the Serve home's, or a scheduled company's. Mounts with no runtime have none. */
  const githubForgeOf = (company: { id: string; primary: boolean }) => company.primary ? opts.githubForge
    : opts.scheduled?.(company.id) ? opts.githubForgeOf?.(company.id) : undefined;
  // One connection flow per forge service, so attempts survive between the begin and finish requests.
  const connects = new WeakMap<ForgeService, ForgeConnect>();
  const forgeConnectOf = (githubForge: GithubForge | undefined) => {
    // An injected service (tests and the coordinated adapter) stands in for a forge that has no App configuration.
    const service = githubForge?.oauthAvailable ? githubForge : opts.forgeService;
    if (!service) return undefined;
    let connect = connects.get(service);
    if (!connect) connects.set(service, connect = new ForgeConnect(service));
    return connect;
  };
  const callbackUrl = () => (browserOrigin?.origin ?? `http://127.0.0.1:${boundPort()}`) + GITHUB_CALLBACK;
  /** T-219: the same routes for every company, bound to that company's Harness and the request's local human.
   *  runtime: this Serve runs the company, so its worker controls, host settings and remote PR status are available. */
  const companyApp = (h: Harness, meId: number, runtime: boolean, serverAdmin: boolean, trackConversationRead: boolean,
    forgeBrowser: ForgeBrowser | undefined, stillAuthorized: () => boolean, tokenAuthorized: () => boolean, githubForge: GithubForge | undefined, checkAccess: () => void) => {
  const forgeConnect = runtime ? forgeConnectOf(githubForge) : undefined;
  const workerControls = runtime;
  const { recordSize, recordWithLive, recordVersion } = recordsFor(h.context);
  const prStatuses = runtime ? opts.prStatuses : undefined, hostSettings = runtime ? opts.hostSettings : undefined;
  const sharedWorkdirs = workerWorkdirsFromEnv();
  const codexMode = codexSandbox(hostSettings?.().sandbox ?? process.env.HARNESS_CODEX_SANDBOX);
  const nativeRuntime = !hasProviderEntry(h);
  const canSetCodexSandbox = runtime && nativeRuntime && h.canManageCodexSandbox(h.staff(meId));
  const workdirs = (grants: ReturnType<Harness['positionWorkdirs']>, roleOverride?: Parameters<typeof roleCodexSandbox>[0]) => {
    const sandbox = roleCodexSandbox(nativeRuntime ? roleOverride : null, codexMode);
    const configured = grants.map(grant => grant.path);
    const available = availableRoleWorkdirs(configured);
    const roots = [...new Set([...sharedWorkdirs, ...available])];
    return { configured, available, version: grants.map(grant => grant.id).join(','),
      shared: sharedWorkdirs, claude: roots, codex: sandbox === 'full' ? null : roots };
  };

  const activity = (s: Staff) => {
    if (s.kind === 'human') return { state: 'human', session: null as string | null, ticket: null as string | null, ticket_label: null as string | null, ticket_title: null as string | null, now: '' };
    const live = h.activeSession(s.id);
    const last = live ?? h.db.get<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', s.id);
    const ticket = (s.status === 'retired' ? last : live)?.ticket_id;
    const work = ticket ? h.ticket(ticket) : undefined;
    // working: mid-turn. queued: about to start. needs_input: has asked someone for a decision and is waiting on it.
    // stopped: finished a turn recently and will wake on the next notice. sleeping: nothing for a long while, or no session at all.
    const asking = h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM requests WHERE asker_id=? AND status='open'`, s.id)!.n;
    // Held work waits on the account it would dispatch on, including the target of a queued switch.
    const { account, model } = live?.status === 'queued' ? h.dispatchTarget(live) : { account: null, model: null };
    const sw = live && h.switchState(live);
    const exhausted = account && sw?.explicit && !sw.pending ? knownExhaustion(account, model) : null;
    const pause = h.accountPause(account, model) ?? (exhausted ? { until: exhausted.resets_at } : null);
    // T-43: paused by a person (staff.status); pausing = paused, but the turn in progress is still finishing
    const state = s.status === 'retired' ? 'retired' : s.status === 'paused' ? (live?.status === 'running' ? 'pausing' : 'paused')
      : live?.status === 'running' ? 'working' : pause ? 'held' : live?.status === 'queued' ? 'queued' : asking ? 'needs_input'
      : !live && last?.status === 'failed' ? 'failed' : live && Date.now() - Date.parse(live.updated_at) < DEEP_SLEEP_MS ? 'stopped' : 'sleeping';
    return { state, live: !!live, held_until: pause?.until ?? null, since: (live ?? last)?.updated_at ?? null, finished_at: s.status === 'retired' ? last?.ended_at ?? last?.updated_at ?? null : null, session: last ? `S-${last.id}` : null, ticket: work ? `T-${work.id}` : null,
      ticket_label: work ? shortLabel(work) : null, ticket_title: work?.title ?? null, now: work?.now ?? '' };
  };
  // Workers are named "Coder · T-37 <ticket title>" (older spawns) or "... <label>" (T-37 on): show the short form either way, without renaming anyone.
  const displayName = (s: Staff) => s.name_custom ? s.name : s.name.replace(/^(.+ · T-(\d+)) .+?( \(#\d+\))?$/, (whole, head: string, n: string, k = '') => {
    const t = h.db.get<{ title: string; label: string | null }>('SELECT title, label FROM tickets WHERE id=?', Number(n));
    return t ? `${head} ${shortLabel(t)}${k}` : whole;
  });
  const dispatchedEffort = (activePrompt: string | null): { value: string | null; default_effort: string | null } | null => {
    try { return activePrompt ? JSON.parse(activePrompt).effort ?? null : null; }
    catch { return null; }
  };
  const staffRow = (s: Staff, w: WaitInputs = waitInputs(h), includeRuntimeBadge = false) => {
    const a = activity(s), live = w.live.get(s.id) ?? (s.status === 'retired' ? h.db.get<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', s.id) : undefined);
    const preview = s.kind === 'agent' && !live ? h.explainRuntime(s) : null;
    // T-58: a live session keeps its model even after staff/role defaults change. NULL means it has not reported yet.
    const model = preview ? { name: preview.model, runtime: preview.provider, source: 'default' } : s.kind === 'agent' && live
      ? { name: live.model, runtime: live.runtime, source: 'session' }
      : null;
    const badge = includeRuntimeBadge && s.kind === 'agent' ? (() => {
      const account = live?.account_id ? h.account(live.account_id).name : preview?.account ?? null;
      const effort = live?.status === 'running' ? dispatchedEffort(live.active_prompt)
        : preview ? h.previewEffort(s, preview)
        : live?.runtime && a.live ? h.sessionEffort(live) : null;
      return { account, effort: effort?.value ?? effort?.default_effort ?? null, default_effort: effort?.default_effort ?? null };
    })() : {};
    const role = live?.position_id ? h.position(live.position_id) : h.seatsOf(s.id)[0];
    return { handle: s.handle, name: s.name, name_custom: !!s.name_custom, display: displayName(s), kind: s.kind, status: s.status, admin_retired: !!s.admin_retired_at, positions: h.seatsOf(s.id).map(p => ({ slug: p.slug, title: p.title, kind: p.kind })), ...a, model, ...badge, waiting: waitingOn(s, a.state, w), rest: restOf(s, a.state, w),
      // T-222: why the host last could not start this agent, until a session starts
      start_error: s.kind === 'agent' && s.start_error ? { reason: s.start_error, at: s.start_error_at } : null,
      // T-8: the network the next turn gets, by the same rule the host applies
      network: s.kind === 'human' ? null : hasProviderEntry(h) ? 'Role setting not applied (coordinated provider)' : effectiveNetwork({ role: role?.network,
        runtime: model?.runtime, codexSandbox: roleCodexSandbox(role?.codex_sandbox, codexMode), codexNetworkEnv: process.env.HARNESS_CODEX_NETWORK !== 'off',
        geminiFullAccess: role?.codex_sandbox === 'full' }).label,
      // T-281: estimated prompt-cache warmth of the live (or, for a finished worker, the last) session
      warmth: s.kind === 'agent' && live ? h.cacheWarmth(live.id) : null };
  };
  const dmWith = (other: number) => webDm(h, meId, other);
  // Repositories linked to projects: one project's list decides naked `#123`; the company-wide list catches name clashes.
  const linkedRepos = (project: number | null) => project ? projectForgeRepositories(h, project).map(r => r.name) : [];
  const allLinkedRepos = () => [...new Set(h.db.all<{ name: string }>(`SELECT DISTINCT r.name FROM forge_project_repositories p
    JOIN forge_account_repositories r USING (account_id,repo_id) ORDER BY r.name`).map(r => r.name))];
  const prRepoOf = (url: string) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url)?.[1] ?? null;
  // `shown` are the pull request URLs on screen together: their repositories can clash by name even when no project links them.
  const prLabelIn = (project: number | null, url: string, number: number, shown: string[]) => {
    const repo = prRepoOf(url);
    return repo ? prRefLabel(repo, number, linkedRepos(project), [...allLinkedRepos(), ...shown.map(prRepoOf).filter((r): r is string => !!r)]) : null;
  };
  // The one repository a ticket's naked #123 can mean: its project's only linked repository.
  const soleRepo = (project: number | null) => { const linked = linkedRepos(project); return linked.length === 1 ? linked[0] : null; };
  const stateRows = () => {
    const waits = waitInputs(h), rows = h.staffList(true).map(s => staffRow(s, waits, true));
    const tickets = new Map<string, PrLink[]>();
    for (const row of rows) {
      if (row.kind !== 'agent' || row.status === 'retired' || !row.ticket || tickets.has(row.ticket)) continue;
      tickets.set(row.ticket, ticketPrLinks(h.codeRefs(Number(row.ticket.slice(2)))));
    }
    const unique = new Map<string, PrLink>();
    for (const links of tickets.values()) for (const link of links) unique.set(link.url.toLowerCase(), link);
    // One host-owned cache batch; no remote fetch or refresh from individual row rendering.
    prStatuses?.refresh(h.context.id, [...unique.values()]);
    return rows.map(row => {
      const project = row.ticket ? h.ticket(Number(row.ticket.slice(2))).project_id : null;
      return { ...row, pr_links: (row.ticket && tickets.get(row.ticket) || []).map(link => ({
        ...(prStatuses?.project(h.context.id, link) ?? { url: link.url, number: link.number, state: 'unknown', age_seconds: null, stale: true }),
        label: prLabelIn(project, link.url, link.number, (tickets.get(row.ticket!) ?? []).map(l => l.url)) })) };
    });
  };

  // T-38: tickets as records for the UI to draw (the text from renderTicket stays the agents' view).
  const handleOf = (id: number | null) => id ? '@' + h.staff(id).handle : null;
  const ticketSummary = (t: Ticket) => {
    const items = h.itemsOf('ticket', t.id).filter(i => i.state !== 'struck');
    return { ref: `T-${t.id}`, kind: t.kind, title: t.title, label: t.label, short: shortLabel(t), status: t.status, priority: t.priority,
      ...h.ticketBlocking(t),
      assignee: handleOf(t.assignee_id), assignee_paused: !!t.assignee_id && h.staff(t.assignee_id).status === 'paused', owner: handleOf(t.owner_id), due_at: t.due_at, now: t.now, updated_at: t.updated_at,
      done: items.filter(i => i.state === 'done').length, total: items.length, tags:h.tagsOf('ticket',t.id) };
  };
  let ticketCursorKey = ticketCursorKeys.get(h);
  if (!ticketCursorKey) {
    ticketCursorKey = randomBytes(32);
    ticketCursorKeys.set(h, ticketCursorKey);
  }
  const ticketPage = createTicketPageQuery(h, meId, ticketSummary, ticketCursorKey);
  const refTitle = (type: string, id: number) => {
    const table = ({ ticket: 'tickets', conversation: 'conversations', kb_article: 'kb_articles', vault: 'vault' } as Record<string, string>)[type];
    return table ? h.db.get<{ title: string }>(`SELECT title FROM ${table} WHERE id=?`, id)?.title ?? null : null;
  };
  const ticketDetail = (id: number, logN: number) => {
    const t = h.ticket(id);
    const total = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?', id)!.n, refs = h.codeRefs(id);
    return {
      ...ticketSummary(t), brief: t.brief, result: t.result, spend: h.spendOf('ticket', id), tags: h.tagsOf('ticket', id), created_at: t.created_at,
      sign_off: h.ticketSignOff(id),
      review: h.db.get('SELECT 1 FROM review_rounds WHERE ticket_id=? LIMIT 1', id) ? h.getReview(id) : null,
      project: t.project_id ? 'P:' + h.project(t.project_id).slug : null, milestone: t.milestone_id ? `M-${t.milestone_id}` : null,
      parent: t.parent_id ? ticketSummary(h.ticket(t.parent_id)) : null, origin: t.origin_ticket_id ? ticketSummary(h.ticket(t.origin_ticket_id)) : null,
      items: h.itemsOf('ticket', id).map(i => ({ id: i.id, kind: i.kind, text: i.text, state: i.state, outcome: i.outcome, sub: i.sub_ticket_id ? ticketSummary(h.ticket(i.sub_ticket_id)) : null })),
      depends_on: h.ticketDependencies(id).map(ticketSummary),
      command_results: commandResults(h, id).map(r => ({ ...r, by: '@' + h.staff(r.staff_id).handle, tail: commandOutput(h, r.id).slice(-4000) })),
      workdirs: JSON.parse(t.workdirs) as string[],
      pr_repo: soleRepo(t.project_id),
      code_refs: refs.map(r => ({ ...r, label: codeRefLabel(r), pr_label: (r.pr_url && prLabelIn(t.project_id, r.pr_url, Number(/\/pull\/(\d+)/.exec(r.pr_url)?.[1]), refs.flatMap(x => x.pr_url ? [x.pr_url] : [])) || codeRefLabel({ ...r, branch: null }).slice(1, -1)), branch_url: codeRefBranchUrl(r) })),
      can_edit_code_refs: h.canEditCodeRefs(id, meId),
      forge_issue: ticketIssue(h, id),
      links: h.db.all<{ t: string; i: number; note: string | null }>(
        `SELECT to_type AS t, to_id AS i, note FROM links WHERE from_type='ticket' AND from_id=?
         UNION SELECT from_type, from_id, note FROM links WHERE to_type='ticket' AND to_id=?`, id, id)
        .map(l => ({ ref: h.refString([l.t, l.i] as EntityRef), title: refTitle(l.t, l.i), note: l.note })),
      log: { total, entries: h.db.all<{ at: string; by: string; body: string }>(
        `SELECT l.created_at AS at, '@' || s.handle AS by, l.body FROM ticket_log l JOIN staff s ON s.id=l.author_id WHERE ticket_id=? ORDER BY l.id DESC LIMIT ?`, id, logN).reverse() },
    };
  };

  /** Whether a host process is running the agents right now: it leaves a heartbeat every few seconds. */
  const hostAlive = () => { return !!hostState(h.context); };

  /** Parse a session's audit log into entries. */
  function sessionLog(id: number, tail: number) {
    const file = join(h.context.logsDir, `S-${id}.log`);
    if (!existsSync(file)) return [];
    const entries = parseWebSessionLog(readFileSync(file, 'utf8'), tail);
    return entries;
  }

  /** One session as the Session tab shows it; also served alone so the tab can keep it current while open (T-78). */
  const sessionRow = (x: Session) => ({ id: `S-${x.id}`, status: x.status, turns: x.turns, cost_usd: Math.round(x.cost_usd * 1000) / 1000, spend: h.spendOf('session', x.id),
          selection: (r => r ? JSON.parse(r.payload) : null)(h.db.get<{ payload: string }>(`SELECT payload FROM events WHERE type='session.selected' AND entity_type='session' AND entity_id=? ORDER BY id DESC LIMIT 1`, x.id)),
          cache: cacheView(h.db.get<LedgerTurn>('SELECT at, runtime, model, tokens_in, tokens_out, cache_read, cache_write FROM ledger WHERE session_id=? ORDER BY id DESC LIMIT 1', x.id)), resumable: resumability(x),
          warmth: h.cacheWarmth(x.id),   // T-281: an estimate from the ledger; no provider is asked
          ticket: x.ticket_id ? `T-${x.ticket_id}` : null, ticket_label: x.ticket_id ? shortLabel(h.ticket(x.ticket_id)) : null, model: x.model, runtime: x.runtime, account: x.account_id ? h.account(x.account_id).name : null, effort: h.sessionEffort(x),
          summary: x.summary, error: x.error, interrupting: x.status === 'running' && !!x.interrupt_by,
          imported: !!x.import_ancestor || (!!x.import_source && !x.import_pending),
          switching: (st => ({ pending: st.pending ? { model: st.pending.model, account: st.pending.account_id ? h.account(st.pending.account_id).name : null } : null,
            handover: st.handover ? { model: st.handover.model, account: st.handover.account_id ? h.account(st.handover.account_id).name : null } : null,
            from: st.from_session ? `S-${st.from_session}` : null, to: st.to_session ? `S-${st.to_session}` : null }))(h.switchState(x)),
          record_bytes: recordSize(x.id) });

  // T-29: explicit display contract. Never serialize event payloads or unknown summaries.
  const activityLabels: Record<string, string> = {
    'worker.progress': 'Progress', 'ticket.created': 'Filed ticket', 'ticket.updated': 'Updated ticket',
    'ticket.revised': 'Revised ticket', 'ticket.progress': 'Ticket progress', 'ticket.misdirection': 'Changed ticket',
    'ticket.status': 'Changed ticket status', 'ticket.assigned': 'Changed ticket assignment', 'ticket.unblocked': 'Unblocked ticket',
    'ticket.landed': 'Completed ticket', 'ticket.signed_off': 'Signed off ticket', 'review.requested': 'Requested review',
    'kb.created': 'Wrote article', 'kb.updated': 'Updated article', 'kb.archived': 'Archived article',
    'conversation.opened': 'Opened conversation', 'conversation.invited': 'Invited participants',
    'conversation.concluded': 'Concluded conversation',
    'session.input': 'Sent session input', 'session.ended': 'Ended session',
    'staff.paused': 'Paused member', 'staff.resumed': 'Resumed member', 'rest.noted': 'Recorded a rest note',
  };
  // Strip only the emitter's known envelope, never a current/renamed ticket title.
  const conciseActivity = (e: {type:string;entity_type:string;entity_id:number;summary:string}, handle:string) => {
    let text=e.summary;
    if(e.type==='worker.progress') {
      const prefix=`@${handle}${e.entity_type==='ticket'?` (T-${e.entity_id})`:''}: `;
      if(text.startsWith(prefix))text=text.slice(prefix.length);
    } else if(e.entity_type==='ticket') {
      const prefix=`T-${e.entity_id} "`, marker=`" — @${handle}`;
      if(text.startsWith(prefix)) {
        const end=text.indexOf(marker,prefix.length);
        if(end>=0) {
          const body=text.slice(end+marker.length);
          const match=/^(?: noted| revised the ticket)?: (.*)$/s.exec(body);
          if(match)text=match[1];
        }
      }
      if(e.type==='ticket.created')text='Filed ticket';
      if(e.type==='ticket.landed') {
        const match=new RegExp(`^Landed: T-${e.entity_id} ".*?" — (.*)$`,'s').exec(text);
        text=match?'Completed: '+match[1]:'Completed ticket';
      }
    }
    return text.replace(/\s+/g,' ').trim().slice(0,320);
  };
  const activityPage = (handle: string, before: string | null) => {
    const member = h.staff(handle);
    if (before !== null && (!/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(Number(before))))
      throw new HarnessError('Invalid activity cursor');
    // Reference resolution is bound to this request's company database.
    const readableRef = (ref: string) => {
      if (!/^(T-\d+|C-\d+|kb:[a-z0-9-]+)$/.test(ref)) return false;
      try { h.resolveRef(ref); return true; } catch { return false; }
    };
    type ActivityRow = { id:number; type:string; entity_type:string; entity_id:number; summary:string; created_at:string;
      rest_id:number|null; rest_category:string|null; rest_reason:string|null; rest_on:string|null; rest_ticket:number|null; old_category:string|null };
    const rows = h.db.all<ActivityRow>(
      `SELECT e.id,e.type,e.entity_type,e.entity_id,e.summary,e.created_at,r.id rest_id,r.category rest_category,
       r.reason rest_reason,r.on_ref rest_on,r.ticket_id rest_ticket,
       CASE WHEN e.type='rest.noted' THEN json_extract(CASE WHEN json_valid(e.payload) THEN e.payload ELSE '{}' END,'$.category') END old_category
       FROM events e LEFT JOIN rest_notes r ON e.type='rest.noted' AND r.staff_id=e.actor_id
       AND r.id=json_extract(CASE WHEN json_valid(e.payload) THEN e.payload ELSE '{}' END,'$.note')
       WHERE e.actor_id=? AND e.id<?
       AND e.type IN (${Object.keys(activityLabels).map(() => '?').join(',')}) ORDER BY e.id DESC LIMIT 51`,
      member.id, before === null ? Number.MAX_SAFE_INTEGER : Number(before), ...Object.keys(activityLabels));
    const events = rows.slice(0, 50).map(e => {
      const refs = new Set<string>();
      const entity = ['ticket', 'conversation', 'kb_article'].includes(e.entity_type)
        ? h.refString([e.entity_type, e.entity_id] as EntityRef) : null;
      if (entity && readableRef(entity)) refs.add(entity);
      // Only approved progress text and summaries of readable tickets/articles carry content.
      const readableEntity = !!entity && refs.has(entity);
      const textAllowed = e.type === 'worker.progress' && (e.entity_type === 'staff' && e.entity_id === member.id || e.entity_type === 'ticket' && readableEntity)
        || /^ticket\.(created|updated|revised|progress|misdirection|landed|signed_off|status|assigned)$/.test(e.type) && e.entity_type === 'ticket' && readableEntity
        || /^kb\.(created|updated|archived)$/.test(e.type) && e.entity_type === 'kb_article' && readableEntity;
      let summary = textAllowed ? conciseActivity(e,member.handle) : activityLabels[e.type];
      if(e.type==='rest.noted') {
        // Only this event's retained note, never restOf()/latest note. C727 approved fields.
        const rawCategory=e.rest_id!=null?e.rest_category:e.old_category;
        const category=typeof rawCategory==='string'&&rawCategory.length<=40?restCategory(rawCategory):null;
        const reason=e.rest_id!=null&&typeof e.rest_reason==='string'?e.rest_reason.replace(/\s+/g,' ').trim().slice(0,160):'';
        let target:string|null=null;
        if(e.rest_id!=null&&typeof e.rest_on==='string'&&e.rest_on.length<=128&&/^(@[a-z0-9][a-z0-9_-]*|[TDC]-\d+|kb:[a-z0-9-]+)$/.test(e.rest_on)) {
          try {
            if(e.rest_on.startsWith('@'))h.staff(e.rest_on.slice(1));
            else if(e.rest_on.startsWith('D-'))h.request(Number(e.rest_on.slice(2)));
            else h.resolveRef(e.rest_on);
            target=e.rest_on;
          }catch{}
        }
        if(target)refs.add(target);
        if(e.rest_ticket&&readableRef(`T-${e.rest_ticket}`))refs.add(`T-${e.rest_ticket}`);
        summary=`Stopped${category?': '+category:''}${target?' on '+target:''}${reason?' — '+reason:' — No reason recorded.'}`;
      }
      for (const m of summary.matchAll(/\b(T-\d+|C-\d+|kb:[a-z0-9-]+)\b/g)) if (readableRef(m[0])) refs.add(m[0]);
      return { id: e.id, type: e.type, at: e.created_at, summary, refs: [...refs] };
    });
    const active = h.activeSession(member.id);
    const current = active?.ticket_id ? h.ticket(active.ticket_id) : undefined;
    const assigned = current?.assignee_id === member.id && !['done', 'cancelled'].includes(current.status) ? current : undefined;
    return { member: member.handle, current: assigned ? ticketSummary(assigned) : null, events,
      older: rows.length > 50 ? rows[49].id : null };
  };

  type Progress = { summary: string; at: string; refs:string[] };
  const progressRow=(e:{summary:string;created_at:string;type:string;entity_type:string;entity_id:number;actor_id:number}):Progress=>{
    const ticket=e.entity_type==='ticket'&&h.db.get('SELECT id FROM tickets WHERE id=?',e.entity_id);
    const readable=ticket||e.type==='worker.progress'&&e.entity_type==='staff'&&e.entity_id===e.actor_id;
    return {summary:readable?conciseActivity(e,h.staff(e.actor_id).handle):activityLabels[e.type],at:e.created_at,
      refs:ticket?[`T-${e.entity_id}`]:[]};
  };
  // Only shared progress summaries, in event order. Other actors' ticket changes don't count as this agent's work.
  const memberProgress = (staffId: number) => h.db.all<{summary:string;created_at:string;type:string;entity_type:string;entity_id:number;actor_id:number}>(
    `SELECT summary,created_at,type,entity_type,entity_id,actor_id FROM events WHERE actor_id=?
     AND (type='worker.progress' OR type='ticket.progress' OR type='ticket.status') ORDER BY id DESC LIMIT 8`, staffId).map(progressRow);
  // Ticket activity has no session provenance. The payload is used only to match explicit updates to this session.
  const sessionProgress = (x: Session) => {
    const e=h.db.get<{summary:string;created_at:string;type:string;entity_type:string;entity_id:number;actor_id:number}>(
      `SELECT summary,created_at,type,entity_type,entity_id,actor_id FROM events WHERE type='worker.progress' AND actor_id=?
       AND json_extract(payload, '$.session')=? ORDER BY id DESC LIMIT 1`,x.staff_id,x.id);
    return e?progressRow(e):null;
  };

  // Each key ("METHOD /api/path/:param") names the route in the secondary action table (web-companies.ts).
  const availableImports = workerControls && nativeRuntime ? imports : undefined;
  const sessionImports = () => {
    if (!availableImports) throw new HarnessError('Session import is unavailable on this Serve instance.');
    return availableImports;
  };
  const routes: [key: string, pattern: RegExp, handler: (m: RegExpExecArray, body: any, url: URL) => unknown][] = [
    ['GET /api/session-import/accounts', /^\/api\/session-import\/accounts$/, () => sessionImports().accounts(h, meId)],
    // cache=1 answers { sessions, refreshing, refresh_error? } at once; refresh=1 also asks for a background listing.
    ['GET /api/session-import/list', /^\/api\/session-import\/list$/, (_m, _b, url) => {
      const p = url.searchParams;
      const args = [h, meId, p.get('account') ?? '', p.get('q') ?? '', p.get('group_titles') === '1'] as const;
      return p.get('cache') === '1' ? sessionImports().cachedList(...args, p.get('refresh') === '1') : sessionImports().list(...args);
    }],
    ['POST /api/session-import', /^\/api\/session-import$/, (_m, body) => sessionImports().import(h, meId, body)],
    // Claude project memories read host files, so they are POST-only interactive actions (see MEMORY_IMPORT_ROUTES).
    ['POST /api/session-import/memories', /^\/api\/session-import\/memories$/, (_m, body) => sessionImports().memoryPreview(h, meId, body)],
    ['POST /api/claude-memories/folders', /^\/api\/claude-memories\/folders$/, (_m, body) => sessionImports().memoryFolders(h, meId, body)],
    ['POST /api/claude-memories/preview', /^\/api\/claude-memories\/preview$/, (_m, body) => sessionImports().memoryFolderPreview(h, meId, body)],
    ['POST /api/claude-memories/import', /^\/api\/claude-memories\/import$/, (_m, body) => sessionImports().memoryFolderImport(h, meId, body)],
    ['GET /api/forge/accounts', /^\/api\/forge\/accounts$/, () => {
      if (!h.canManage(h.staff(meId))) throw new HarnessError('Only a manager can administer forge accounts');
      return { accounts: forgeConnectionView(h).accounts, can_connect: !!forgeConnect && serverAdmin && !!forgeBrowser,
        can_use_token: !!githubForge?.tokenAvailable && tokenAuthorized(),
        callback_url: forgeConnect ? callbackUrl() : null };
    }],
    ['POST /api/forge/connect/begin', /^\/api\/forge\/connect\/begin$/, (_m, body) => {
      if (!forgeConnect) throw new HarnessError('Configure the GitHub App in Serve before connecting.');
      if (!forgeBrowser) throw new HarnessError('Open Serve at the origin shown in the GitHub callback URL.');
      return forgeConnect.begin(h, meId, body, githubForge?.oauthAvailable ? forgeBrowser : undefined);
    }],
    ['POST /api/forge/connect/finish', /^\/api\/forge\/connect\/finish$/, (_m, body) => {
      if (!forgeConnect) throw new HarnessError('Configure the GitHub App in Serve before connecting.');
      if (!forgeBrowser) throw new HarnessError('Open Serve at the origin shown in the GitHub callback URL.');
      return forgeConnect.finish(h, meId, body, githubForge?.oauthAvailable ? forgeBrowser : undefined, stillAuthorized);
    }],
    ['POST /api/forge/token/:action', /^\/api\/forge\/token\/(connect|refresh|disconnect|access)$/, (m, body) => {
      const forge = githubForge;
      if (!forge?.tokenAvailable) throw new HarnessError('GitHub token sign-in is unavailable.');
      if (m[1] === 'access') return setForgeAccountAccess(h, meId, body);
      if (m[1] === 'connect') return forge.connectToken(h.context.id, meId, body, tokenAuthorized);
      if (m[1] === 'refresh') return forge.refreshToken(h.context.id, meId, body, tokenAuthorized);
      return forge.disconnectToken(h.context.id, meId, body);
    }],
    ['GET /api/project/:slug/forge', /^\/api\/project\/([a-z0-9-]+)\/forge$/, m => {
      if (!h.canManage(h.staff(meId))) throw new HarnessError('Only a manager can administer project forge repositories');
      const { accounts, ci_gate } = forgeConnectionView(h);
      return { accounts, repositories: projectForgeRepositories(h, m[1]),
        ci_gate: { enabled: ci_gate.projects.includes('P:' + m[1]), active: ci_gate.active } };
    }],
    ['GET /api/pr-policy', /^\/api\/pr-policy$/, (_m, _body, url) => {
      if (!h.canManage(h.staff(meId))) throw new HarnessError('Only a manager can read PR policy settings');
      return h.prPolicy(url.searchParams.get('project') ?? undefined);
    }],
    ['GET /api/company-guidance', /^\/api\/company-guidance$/, () => {
      if (!h.canManage(h.staff(meId))) throw new HarnessError('Only a manager can read company startup guidance');
      const guidance = h.startupGuidance();
      const projects = h.db.all<{ slug: string; text: string }>('SELECT slug,startup_guidance AS text FROM projects ORDER BY slug');
      return { exists: !!guidance, company: guidance ? { name: guidance.company_name, text: guidance.company_text } : null, can_edit: true, projects };
    }],
    ['GET /api/review-criteria', /^\/api\/review-criteria$/, () => {
      if (!h.canManage(h.staff(meId))) throw new HarnessError('Only a manager can read review criteria settings');
      return h.reviewCriteria();
    }],
    ['GET /api/staff/:handle/activity', /^\/api\/staff\/([\w-]+)\/activity$/, (m, _b, url) => activityPage(m[1], url.searchParams.get('before'))],
    ['GET /api/settings', /^\/api\/settings$/, () => settingsView({ home: h.context.home, host: hostSettings?.(), port: boundPort(),
      companyOnly: !!opts.serveControls, portSource: opts.portSource ?? (opts.port === undefined ? 'startWeb default' : 'startWeb port argument'), me: h.staff(meId).handle })],
    ['GET /api/model-options', /^\/api\/model-options$/, () => modelOptions(h)],
    ['GET /api/state', /^\/api\/state$/, () => ({
      can_import_session: !!availableImports && h.canManageAdditionalWorkdirs(meId),
      // Whether this Serve runs the company's agents, so runtime actions such as spawning a worker can succeed here.
      worker_controls: workerControls,
      host: hostAlive(), can_pause: serverAdmin && h.canManage(h.staff(meId)), host_paused: h.hostHold() ?? null,
      running_turns: h.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE status='running'`)!.n, waiting_on_host: h.db.get<{ n: number }>(`SELECT (SELECT COUNT(*) FROM notices n JOIN events e ON e.id=n.event_id JOIN staff s ON s.id=n.staff_id WHERE n.delivered_at IS NULL AND e.type<>? AND s.kind='agent' AND s.status='active') + (SELECT COUNT(*) FROM sessions WHERE status='queued') AS n`, BROADCAST_TYPE)!.n,
      me: h.staff(meId).handle, server_admin: serverAdmin, unread: h.inbox(meId).length, decisions: h.requests({ to: meId }),
      accounts: h.accounts().map(a => { const v = h.accountView(a); const held = h.accountPause(a); return { name: v.name, provider: v.provider, runnable: v.runnable, ok: v.usage?.ok ?? null, windows: v.usage?.windows ?? [], unavailable: v.usage?.unavailable ?? [], error: v.usage?.error ?? null, paused_until: held?.until ?? null, paused_reason: held?.reason ?? null }; }),
      staff: stateRows(), pr_repos: allLinkedRepos(),
      // The position tree org_chart walks; occupants come from each staff row's `positions`. Sidebar team list (T-19).
      org: (ps => ps.map(p => ({ slug: p.slug, title: p.title, kind: p.kind, reports_to: ps.find(x => x.id === p.reports_to)?.slug ?? null })))(h.positions()),
      retired: h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM staff WHERE status='retired'`)!.n,
      // T-56: blocked tickets plus agents silent after a nudge, for the Stoppages badge
      stopped: (x => x.blocked.length + x.silent.length)(h.stoppages()),
    })],
    ['GET /api/staff/:handle', /^\/api\/staff\/([\w-]+)$/, m => {
      const s = h.staff(m[1]);
      const sessions = h.db.all<Session>(`SELECT * FROM sessions WHERE staff_id=? AND (import_ancestor=1 OR id IN
        (SELECT id FROM sessions WHERE staff_id=? AND import_ancestor=0 ORDER BY id DESC LIMIT 12)) ORDER BY id DESC`, s.id, s.id);
      const current = h.activeSession(s.id) ?? sessions[0];
      const dm = dmWith(s.id);
      return {
        ...staffRow(s), persona: s.persona, dm: dm ? `C-${dm}` : null,
        model: s.model ?? '', account: s.account_id ? h.account(s.account_id).name : '', effort: s.effort ?? null, expertise: h.tagsOf('staff', s.id),
        runtime: (r => ({ model: r.model ?? '', account: (r.account ?? h.defaultAccount())?.name ?? '', provider: r.provider }))(h.runtimeFor(s)),
        asking: h.requests({ asker: s.id }),
        resolved: h.explainRuntime(s), fallback: h.explainRuntime({ ...s, account_id: null, model: null }),
        by_account: Object.fromEntries(h.accounts().filter(a => isRunnable(a)).map(a => [a.name, h.explainRuntime({ ...s, account_id: a.id, model: null })])),   // the model default if this account were picked   // what clearing this person's own choices would give
        active: (a => a ? { session: `S-${a.id}`, status: a.status, started: !!a.sdk_session_id, provider: a.runtime ?? 'claude', account: a.account_id ? h.account(a.account_id).name : null, model: a.model, effort: h.sessionEffort(a) } : null)(h.activeSession(s.id)),
        reports_to: h.managersOf(s).map(x => x.handle), reports: h.reportsOf(s).map(x => x.handle),
        // Index rows only; bodies are fetched on demand from GET /api/memory.
        context: (m => ({ personal: m.personal, positions: m.roles.map(r => ({ slug: r.slug, title: r.title, notes: r.entries })),
          projects: m.projects.map(p => ({ slug: p.slug, name: p.name, notes: p.entries })) }))(h.memoryIndex(s.id, (a => a ? { ticketId: a.ticket_id, positionId: a.position_id } : {})(h.activeSession(s.id)))),
        system_prompt: s.kind === 'agent' ? (() => { try { return buildSystemPrompt(h, current ?? ({ staff_id: s.id, position_id: null, ticket_id: null } as Session), sharedWorkdirs,
          roleCodexSandbox((current?.position_id ? h.position(current.position_id) : h.seatsOf(s.id)[0])?.codex_sandbox, codexMode)); } catch (e) { return `(The system prompt cannot be rendered: ${(e as Error).message})`; } })() : null,
        sessions: sessions.map(sessionRow),
        tickets: h.findTickets({ assignee: s.handle, open_only: true }).map(ticketSummary), owned: h.findTickets({ owner: s.handle, open_only: true }).map(ticketSummary),
        worktrees: activeWorktrees(h, s.id),
      };
    }],
    ['GET /api/staff/:handle/progress', /^\/api\/staff\/([\w-]+)\/progress$/, m => {
      const s = h.staff(m[1]);
      return s.kind === 'agent' ? memberProgress(s.id) : [];
    }],
    ['GET /api/session/:id', /^\/api\/session\/S?-?(\d+)$/, m => {
      const session = h.session(Number(m[1])), row = sessionRow(session);
      const home = h.mayReadRecord(meId, session) && session.status !== 'done' ? session.home_dir : null;
      return { ...row, home, progress: sessionProgress(session) };
    }],
    ['GET /api/session/:id/log', /^\/api\/session\/S?-?(\d+)\/log$/, (m, _b, url) => sessionLog(Number(m[1]), Number(url.searchParams.get('tail') ?? 300))],
    // T-7: the full record, as one history across runtimes: [{n, kind, role, name, text}], newest last.
    // `live`: a running Codex turn's entries not yet captured, after the saved ones. `since`: the version a caller already has.
    ['GET /api/session/:id/record', /^\/api\/session\/S?-?(\d+)\/record$/, (m, _b, url) => {
      const session = h.session(Number(m[1])), running = session.status === 'running';
      const version = recordVersion(session.id, running);
      if (url.searchParams.get('since') === version) return { unchanged: true, version };
      const { entries: all, live } = recordWithLive(session.id, running), tail = Number(url.searchParams.get('tail') ?? 400);
      return { total: all.length, version, entries: all.slice(-tail).map((t, i) => ({ n: all.length - Math.min(tail, all.length) + i + 1, kind: t.kind, role: t.role,
        name: t.kind === 'text' ? null : t.name, text: t.kind === 'text' ? t.text : t.kind === 'call' ? t.input : t.output })),
        live: live && { session: `S-${session.id}`, ...live } };
    }],
    // The session's notices as this viewer may see them: waiting ones and those its runtime received, each placed in the record
    // (`entry`, the `n` of /record) or its live tail (`live_key`) once there. `since`: the version a caller already has.
    ['GET /api/session/:id/notices', /^\/api\/session\/S?-?(\d+)\/notices$/, (m, _b, url) => {
      const p = url.searchParams, limit = p.get('limit'), state = p.get('state');
      return h.sessionNotices(meId, Number(m[1]), { limit: limit === null ? undefined : Number(limit),
        state: state === null ? undefined : state as 'waiting', since: p.get('since') ?? undefined });
    }],
    ['GET /api/conversation-page', /^\/api\/conversation-page$/, (_m, _b, url) => h.conversationPage({
      member: meId, mode: url.searchParams.get('mode') ?? 'mine', query: url.searchParams.get('query') ?? '',
      status: url.searchParams.get('status') || undefined, cursor: url.searchParams.get('cursor') || undefined,
      limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 40,
    })],
    ['GET /api/conversations', /^\/api\/conversations$/, (_m, _b, url) => h.listConversations({ reader: meId, member: url.searchParams.get('mine') === '1' ? meId : undefined, limit: 100 })],
    ['GET /api/conversation/:id', /^\/api\/conversation\/C?-?(\d+)$/, (m, _b, url) => {
      const raw = url.searchParams.get('before_id');
      if (raw !== null && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))) throw new HarnessError('Invalid before_id');
      // T-314: a centered window; the counts and the anchor's conversation are checked by readConversation, as for conv_read.
      const around = url.searchParams.get('around_id'), count = (name: string) => {
        const v = url.searchParams.get(name);
        if (v === null) return undefined;
        if (!/^\d{1,3}$/.test(v)) throw new HarnessError(`Invalid ${name}`);
        return Number(v);
      };
      if (around !== null) {
        if (!/^[1-9]\d*$/.test(around) || !Number.isSafeInteger(Number(around))) throw new HarnessError('Invalid around_id');
        if (raw !== null) throw new HarnessError('around_id cannot be combined with before_id');
        const c = webConversationAround(h, meId, Number(m[1]), Number(around), count('before'), count('after'), trackConversationRead);
        return { ...c, ticket_refs: chatTicketRefs(h, c.messages.filter(m => !m.author.includes(':'))) };
      }
      if (url.searchParams.has('before') || url.searchParams.has('after')) throw new HarnessError('before and after counts need around_id');
      const c = webConversation(h, meId, Number(m[1]), raw === null ? undefined : Number(raw), trackConversationRead);
      return { ...c, ticket_refs: chatTicketRefs(h, c.messages.filter(m => !m.author.includes(':'))) };
    }],
    ['GET /api/project/:slug/workdirs', /^\/api\/project\/([\w-]+)\/workdirs$/, m =>
      h.additionalWorkdirs(meId, 'project', m[1])],
    ['POST /api/project/:slug/workdirs', /^\/api\/project\/([\w-]+)\/workdirs$/, (m, body) =>
      h.saveAdditionalWorkdirs(meId, 'project', m[1], body?.folders, body?.version)],
    ['GET /api/staff/:handle/workdirs', /^\/api\/staff\/([\w-]+)\/workdirs$/, m =>
      h.additionalWorkdirs(meId, 'worker', m[1])],
    ['GET /api/session/:id/workdirs', /^\/api\/session\/S?-?(\d+)\/workdirs$/, m =>
      h.additionalWorkdirs(meId, 'session', Number(m[1]))],
    ['POST /api/staff/:handle/workdirs', /^\/api\/staff\/([\w-]+)\/workdirs$/, (m, body) =>
      h.saveAdditionalWorkdirs(meId, 'worker', m[1], body?.folders, body?.version)],
    ['POST /api/session/:id/workdirs', /^\/api\/session\/S?-?(\d+)\/workdirs$/, (m, body) =>
      h.saveAdditionalWorkdirs(meId, 'session', Number(m[1]), body?.folders, body?.version)],
    ['GET /api/projects', /^\/api\/projects$/, () => projectSummary(h)],
    // Side-context memories: ?scope=me|@handle|P:<slug>|<role-slug> lists the index; &key= reads one body.
    ['GET /api/memory', /^\/api\/memory$/, (_m, _b, url) => {
      const me = h.staff(meId), scope = url.searchParams.get('scope') ?? 'me', key = url.searchParams.get('key');
      return key == null ? h.ctxScopeIndex(me, scope) : h.ctxGet(me, scope, key);
    }],
    ['GET /api/positions', /^\/api\/positions$/, () => h.positions().map(p => ({
      id: p.id, slug: p.slug, title: p.title, description: p.description, role_prompt: p.role_prompt, kind: p.kind, worker_models: JSON.parse(p.worker_models ?? '[]'), model: p.model ?? '', can_manage: !!p.can_manage, cross_company_send: !!p.cross_company_send, network: p.network ?? null, network_applies: !hasProviderEntry(h), exhaustion_migration: p.exhaustion_migration ?? 'off',
      worker_model_pairs: h.workerModelPairs(p), role_model_choices: h.roleModelChoices(p),
      codex_sandbox: p.codex_sandbox ?? null, codex_sandbox_editable: canSetCodexSandbox, codex_sandbox_default: codexMode,
      workdirs: workdirs(h.positionWorkdirs(p.id), p.codex_sandbox),
      reports_to: p.reports_to ? h.position(p.reports_to).slug : '', project: h.roleProject(p), account: p.account_id ? h.account(p.account_id).name : '', occupants: h.occupants(p.id).map(s => s.handle),
      past: h.db.get<{ n: number }>(`SELECT COUNT(DISTINCT staff_id) n FROM seats WHERE position_id=?`, p.id)!.n,
      context: h.ctxIndex('position', p.id), expertise: h.tagsOf('position', p.id), resolved: h.explainRuntime(undefined, p),
      by_account: Object.fromEntries(h.accounts().filter(a => isRunnable(a)).map(a => [a.name, h.explainRuntime(undefined, { ...p, account_id: a.id, model: null })])),
    }))],
    // The same loopback trust as other Roles writes. Agent MCP tools do not expose this operation.
    ['POST /api/positions/:slug/workdirs', /^\/api\/positions\/([\w-]+)\/workdirs$/, (m, body) =>
      workdirs(h.savePositionWorkdirs(m[1], body?.folders, body?.version), h.position(m[1]).codex_sandbox)],
    // T-36 (C-14): agents who have left, with what they worked and reviewed and when they ended
    ['GET /api/graveyard', /^\/api\/graveyard$/, () => h.graveyard()],
    // T-56: blocked tickets, agents silent after a nudge, stoppage reason counts (the manager view)
    ['GET /api/stoppages', /^\/api\/stoppages$/, () => h.stoppages()],
    ['GET /api/ticket/:id', /^\/api\/ticket\/T?-?(\d+)$/, m => ticketDetail(Number(m[1]), 200)],
    ['GET /api/tickets/:id/reviews/:round/report', /^\/api\/tickets\/(\d+)\/reviews\/(\d+)\/report$/, m => {
      const review = h.getReview(Number(m[1]), Number(m[2]));
      if (!review.result) throw new HarnessError('This review report is still pending.');
      return new FileReply('text/plain; charset=utf-8', Buffer.from(`${review.superseded ? 'Historical/superseded round.\n\n' : ''}${review.outcome}\n\n${review.result.report}`));
    }],
    ['GET /api/ref-labels', /^\/api\/ref-labels$/, (_m, _b, url) => refLabels(h, (url.searchParams.get('refs') ?? '').split(',').map(s => s.trim()).filter(Boolean))],
    ['GET /api/tickets', /^\/api\/tickets$/, (_m, _b, url) => url.searchParams.get('filters')==='1'?ticketPage(url.searchParams):h.findTickets({ open_only: url.searchParams.get('all') !== '1', limit: 200 }).map(ticketSummary)],
    ['GET /api/accounts', /^\/api\/accounts$/, () => ({ default: h.defaultAccount()?.name ?? null, accounts: h.accounts().map(a => ({ ...h.accountView(a), checked_at: a.usage_at })),
      agy_plans: { plans: AGY_PLANS, source: AGY_PLAN_SOURCE, checked: AGY_PLAN_CHECKED } })],
    // T-57: bounded reset detail, all-time/monthly waste summaries and account ledger spend.
    ['GET /api/usage-history', /^\/api\/usage-history$/, () => h.archivedUsage()],
    ['GET /api/accounts/:name/history', /^\/api\/accounts\/([^/]+)\/history$/, m => h.usageHistory(h.account(decodeURIComponent(m[1])).id)],
    // T-304: cost and token burn for one context over a window (src/burn.ts); read-only over the ledger.
    ['GET /api/burn', /^\/api\/burn$/, (_m, _b, url) => burnOf(h, (url.searchParams.get('scope') ?? 'company') as BurnScope,
      url.searchParams.get('id') ?? undefined, (url.searchParams.get('window') ?? '7d') as BurnWindow)],
    ['POST /api/accounts/refresh', /^\/api\/accounts\/refresh$/, async (_m, body) => { await refreshAccounts(h, body?.name); return { ok: true }; }],
    ['GET /api/command-result/:id/:file', /^\/api\/command-result\/R?-?(\d+)\/(log|screenshot)$/, m => {
      const f = commandFile(h, Number(m[1]), m[2] === 'screenshot'); return new FileReply(f.mime, readFileSync(f.file));
    }],
    // T-22: the image behind an attachment. Only files recorded in the attachments table are served; the id is the only input.
    ['GET /api/attachment/:id', /^\/api\/attachment\/A?-?(\d+)$/, m => { const a = h.attachment(Number(m[1])); return new FileReply(a.mime, readFileSync(a.file)); }],
    ['GET /api/inbox', /^\/api\/inbox$/, (_m, _b, url) => h.inbox(meId, {
      include_read: url.searchParams.get('collaborations_only') !== '1',
      collaborations_only: url.searchParams.get('collaborations_only') === '1', limit: 60 })],
    ['POST /api/inbox/read', /^\/api\/inbox\/read$/, (_m, body) => {
      if (body?.collaborations_only === true) h.markCollaborationRead(meId, body.from_id, body.through_id);
      else h.markRead(meId);
      return { ok: true };
    }],
    ['POST /api/tool/:name', /^\/api\/tool\/(\w+)$/, async (m, body) => {
      // A secondary tool runs in one transaction: if any indirect path reaches the runtime fence, nothing of it commits.
      // SQLite rolls back; files are not transactional. runTool removes exactly the attachment files this call placed
      // (the only files a classified tool writes), never another request's. Review requests, rebases and sign-offs wait
      // briefly for the PR head read they queued for the Host, as MCP callers do.
      const ctx = { h, staffId: meId, checkAccess, ...(runtime ? {} : { shellAccess: false as const }) };
      const text = h instanceof FencedHarness ? h.runTool(() => callTool(ctx, m[1], body ?? {}))
        : PR_HEAD_TOOLS.has(m[1]) ? await callToolWaiting(ctx, m[1], body ?? {}) : callTool(ctx, m[1], body ?? {});
      try { return { ok: true, result: JSON.parse(text) }; } catch { return { ok: true, result: text }; }
    }],
  ];
  return routes;
  };
  const mounted = opts.companies?.list ?? [];
  if (mounted.some(c => c.primary && (c.h !== primaryHarness || c.operator !== primaryHarness.staff(opts.me).handle)))
    throw new HarnessError('The primary company must be the Serve database and operator');
  const primary = mounted.find(c => c.primary) ?? mounted[0] ?? { id: primaryHarness.context.id, name: 'Headcount',
    primary: true, h: primaryHarness, operator: opts.me };
  const registry = new Map(mounted.map(c => [c.id, c]));
  const browserOrigin = publicOrigin(opts.publicOrigin ?? process.env.HARNESS_PUBLIC_ORIGIN);
  const origins = allowedOrigins(process.env.HARNESS_ALLOWED_ORIGINS);
  const rememberMs = rememberLifetime(process.env.HARNESS_REMEMBER_DAYS);
  const store = new ServeAuth(serveAuthPath(opts.serveHome ?? primaryHarness.context.home, opts.authDb));
  const auth = new WebAuth(store, mounted.length ? mounted : [primary], browserOrigin, rememberMs);

  const send = (res: ServerResponse, code: number, body: unknown, type = 'application/json') => {
    res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const authPagePolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
  const missingWebFile = (res: ServerResponse) => send(res, 404, { ok: false, error: 'Web page or asset unavailable. Check the Serve web directory.' });
  const sendWebFile = (res: ServerResponse, file: NonNullable<ReturnType<WebFiles['file']>>) => {
    res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-store' });
    res.end(file.body);
  };
  const readBody = (req: IncomingMessage, limit = 2_000_000) => new Promise<string>((ok, bad) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > limit) { bad(new HarnessError('Request too large')); req.destroy(); } });
    req.on('end', () => ok(data)); req.on('error', bad);
  });

  // Admitted company-qualified requests; close settles them before closing owned company databases.
  const companyWork = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  const server = createServer(async (req, res) => {
    const work = serve(req, res);
    companyWork.add(work);
    try { await work; } finally { companyWork.delete(work); }
  });
  async function serve(req: IncomingMessage, res: ServerResponse) {
    let credentialExchange = false;
    try {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const origin = auth.origin(req, boundPort());
      if (!origin || !req.url?.startsWith('/') || req.url.startsWith('//')) return send(res, 400, { ok: false, error: 'Invalid request origin' });
      const url = new URL(req.url, origin);
      if (url.origin !== origin) return send(res, 400, { ok: false, error: 'Invalid request origin' });
      const pathname = url.pathname;
      const isApi = pathname === '/api' || pathname.startsWith('/api/');
      const rawApi = /^\/api(?:[/?]|$)/.test(req.url);
      const webPath = isApi && rawApi ? null : staticPath(req.url);
      if (webPath === null && !(isApi && rawApi)) return missingWebFile(res);
      if (isApi && !apiOrigin(req, res, origin, origins))
        return send(res, 403, { ok: false, error: 'Cross-origin request refused' });
      if (isApi && req.method === 'OPTIONS') {
        if (apiPreflight(req, res, origins)) return;
        return send(res, 403, { ok: false, error: 'Preflight refused' });
      }
      const serveApi = pathname === '/api/serve' || pathname.startsWith('/api/serve/');
      credentialExchange = req.method === 'POST' && (pathname === '/api/auth/login' || pathname === '/api/auth/refresh');
      const hasAuthorization = req.headers.authorization !== undefined;
      const actor = isApi ? auth.apiPrincipal(req, true) : auth.principal(req, true);
      const pat = actor && 'pat_id' in actor ? actor : null;
      if (isApi && hasAuthorization && !actor) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="Headcount", error="invalid_token"');
        return send(res, 401, { ok: false, error: 'Invalid access token' });
      }
      if (pathname === '/api/auth/status' && req.method === 'GET') return send(res, 200, auth.status());
      const requestMethod = pat && req.method === 'HEAD' ? 'GET' : req.method;
      if (pat && pat.scope === 'read' && requestMethod !== 'GET')
        return send(res, 403, { ok: false, error: 'Read-only access token' });
      // The deployed successor probe requires a non-redirecting response from the root.
      if (req.method === 'GET' && (pathname === '/login' || (pathname === '/' && !actor))) {
        const file = webFiles.file('login.html');
        if (!file) return pathname === '/'
          ? send(res, 200, { ok: true, web_ui: false, message: 'Web sign-in page unavailable. Check the Serve web directory.' })
          : missingWebFile(res);
        res.setHeader('Content-Security-Policy', authPagePolicy);
        const bootstrap = store.hasUsers() ? '' : '<p>Set up the first administrator from the Serve host with <code>harness auth-bootstrap</code>.</p>';
        return send(res, 200, file.body.toString('utf8').replace('<!--bootstrap-->', bootstrap), 'text/html');
      }
      if (!actor && !credentialExchange) {
        if (isApi || req.method !== 'GET') return send(res, 401, { ok: false, error: 'Sign in required' });
        const next = /^\/c\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\/?$/.test(pathname) ? '?next=' + encodeURIComponent(pathname.replace(/\/?$/, '/')) : '';
        res.writeHead(303, { location: '/login' + next, 'cache-control': 'no-store' });
        return res.end();
      }
      if ((!isApi || !hasAuthorization) && !credentialExchange && (serveApi || req.headers.origin !== undefined || req.method === 'POST') &&
          (req.headers.origin !== origin || req.headersDistinct.origin?.length !== 1))
        return send(res, 403, { ok: false, error: 'Cross-origin request refused' });
      if (req.method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
        return send(res, 415, { ok: false, error: 'JSON only' });
      if (!hasAuthorization && !credentialExchange && req.headers['x-headcount-user'] !== undefined && req.headers['x-headcount-user'] !== String(actor?.id))
        return send(res, 401, { ok: false, error: 'Browser account changed. Sign in again.' });
      if (serveApi) {
        if (pat) return send(res, 403, { ok: false, error: 'Interactive sign-in required' });
        const admin = auth.requireAdmin(req);
        const body = async () => JSON.parse(await readBody(req, 16_384)) as unknown;
        if (pathname === '/api/serve/admin' || pathname.startsWith('/api/serve/admin/'))
          return await auth.adminRoute(req, res, pathname, send, body);
        const controls = opts.serveControls;
        if (controls && (req.method === 'GET' || req.method === 'POST')) {
          if (pathname === '/api/serve/status') return send(res, 200, controls.status());
          if (pathname === '/api/serve/settings') return send(res, 200, controls.settings());
          if (req.method === 'POST' && pathname === '/api/serve/pause') {
            const { paused } = z.strictObject({ paused: z.boolean() }).parse(await body());
            return send(res, 200, controls.pause(paused, auth.requireAdmin(req).username));
          }
          if (req.method === 'POST' && pathname === '/api/serve/restart') {
            const { dry_run } = z.strictObject({ dry_run: z.boolean().default(true) }).parse(await body());
            const current = auth.requireAdmin(req);
            if (admin.session_id !== current.session_id) throw new ServeAuthError('Sign in required', 401);
            return send(res, 200, controls.restart(dry_run, current.username));
          }
        }
        return send(res, 404, { ok: false, error: 'Not found' });
      }
      if (pathname.startsWith('/api/auth/')) {
        if (pat) {
          if (pathname === '/api/auth/me' && requestMethod === 'GET')
            return send(res, 200, { id: pat.id, username: pat.username, display_name: pat.display_name, pat_id: pat.pat_id, scope: pat.scope });
          return send(res, 403, { ok: false, error: 'Interactive sign-in required' });
        }
        const interactive = actor && 'session_id' in actor ? actor : null;
        return await auth.accountRoute(req, res, pathname, origin, interactive, send, async () => JSON.parse(await readBody(req, 16_384)));
      }
      if (!actor) return send(res, 401, { ok: false, error: 'Sign in required' });
      if (pathname === GITHUB_CALLBACK && req.method === 'GET') {
        if (hasAuthorization || !actor.is_server_admin || !('session_id' in actor)) return send(res, 403, { ok: false, error: 'Browser administrator sign-in required' });
        // The callback belongs to the company whose forge issued its state; the browser must manage that same company.
        const candidates = [primary, ...[...registry.values()].filter(c => !c.primary)];
        const target = candidates.find(c => githubForgeOf(c)?.awaitsCallback(url)) ?? primary;
        const forge = githubForgeOf(target);
        const targetHarness = (target.primary ? undefined : opts.scheduled?.(target.id)) ?? target.h;
        const staff = auth.staff(actor, target);
        if (!staff || !targetHarness.canManage(staff)) return send(res, 403, { ok: false, error: 'Company manager required' });
        const callback = callbackUrl();
        if (origin !== new URL(callback).origin || !forge?.oauthAvailable)
          return send(res, 400, { ok: false, error: 'GitHub callback is unavailable at this origin' });
        const session = JSON.stringify([actor.id, actor.session_id, target.id, staff.id]);
        const authorized = () => {
          const current = auth.principal(req), member = current && auth.staff(current, target);
          return !!current?.is_server_admin && current.id === actor.id && current.session_id === actor.session_id &&
            member?.id === staff.id && targetHarness.canManage(member);
        };
        const ok = await forge.callback(url, { session, callback }, authorized);
        return send(res, ok ? 200 : 400, ok
          ? 'GitHub authorization received. Return to Company Settings to complete the connection.'
          : 'GitHub authorization could not be completed. Return to Company Settings and start again.', 'text/plain');
      }
      const visible = () => auth.visible(actor).filter(c => registry.has(c.id));
      if (requestMethod === 'GET' && (pathname === '/api/companies' || pathname === '/api/company-registry')) {
        return send(res, 200, { companies: visible().map(c => ({ id: c.id, name: c.name })) });
      }
      const scoped = /^\/api\/company\/([a-zA-Z0-9._-]+)(\/.*)?$/.exec(pathname)
        ?? /^\/api\/companies\/([a-zA-Z0-9._-]+)(\/session-import(?:\/accounts|\/list|\/memories)?)$/.exec(pathname);
      const page = /^\/c\/([a-zA-Z0-9._-]+)(\/.*)?$/.exec(pathname);
      const selected = scoped ?? page;
      const company = selected ? registry.get(selected[1]) : primary;
      const staff = company && auth.staff(actor, company);
      if ((selected && (!company || !staff)) || (pathname.startsWith('/api/company/') && !scoped) || (pathname.startsWith('/c/') && !page))
        return send(res, 404, { ok: false, error: 'Unknown company' });
      const path = scoped ? '/api' + (scoped[2] ?? '') : pathname;
      if (scoped && (path === '/api' || /^\/api\/(?:companies|company-registry|auth|serve)(?:\/|$)/.test(path)))
        return send(res, 404, { ok: false, error: 'Not found' });
      // The retired dedicated company page stays absent.
      if (path === '/companies' || path.startsWith('/companies/')) return send(res, 404, { ok: false, error: 'Not found' });
      if ((req.method === 'GET' || req.method === 'HEAD') && webPath !== null) {
        if (pathname === '/account') {
          const file = webFiles.file('serve-users.html');
          if (!file) return missingWebFile(res);
          res.setHeader('Content-Security-Policy', authPagePolicy);
          return sendWebFile(res, file);
        }
        const name = page ? webPath.split('/').slice(2).join('/') : webPath;
        if (name === 'assets' || name.startsWith('assets/') || /\.[^/]+$/.test(name)) {
          // The standalone sign-in and account pages are only served through their routes above.
          if (/(?:^|\/)(?:login|serve-users)\.html$/i.test(name) || (!staff && /\.html$/i.test(name)))
            return missingWebFile(res);
          const file = webFiles.file(name);
          return file ? sendWebFile(res, file) : missingWebFile(res);
        }

        // Company URLs use the same app with a company-scoped API base.
        if (page && !page[2]) { res.writeHead(308, { location: `/c/${page[1]}/`, 'cache-control': 'no-store' }); return res.end(); }
        if (!staff) {
          const first = visible()[0];
          if (first) { res.writeHead(303, { location: `/c/${first.id}/`, 'cache-control': 'no-store' }); return res.end(); }
          return send(res, 403, '<!doctype html><meta charset="utf-8"><title>Company access</title><p>No company access. Ask a Serve administrator for a grant.</p><p><a href="/account">Account settings</a></p>', 'text/html');
        }
        const file = webFiles.file('index.html');
        return file ? sendWebFile(res, file) : missingWebFile(res);
      }
      if (!company || !staff) return send(res, 404, { ok: false, error: 'Unknown company' });
      if (path === '/api/tool/host_restart' || path === '/api/tool/host_hold_release')
        return send(res, 403, { ok: false, error: 'Use the Serve administration page' });
      if (req.method === 'GET' && path === '/api/events') return auth.stream(req, res, actor, company, staff.id);
      // A company this Serve runs uses its scheduling handle, so its runtime actions reach its own Host. Every such company
      // has the same capabilities; only a registry mount with no runtime here keeps the record fence.
      const runtime = runtimeOf(company);
      const callback = callbackUrl();
      const forgeBrowser = !hasAuthorization && 'session_id' in actor && (opts.forgeService || origin === new URL(callback).origin)
        ? { session: JSON.stringify([actor.id, actor.session_id, company.id, staff.id]), callback } : undefined;
      const tokenAuthorized = () => {
        if (pat || !('session_id' in actor)) return false;
        const current = auth.interactivePrincipal(req), member = current && auth.staff(current, company);
        return current?.id === actor.id && current.session_id === actor.session_id &&
          member?.id === staff.id && company.h.canManage(member);
      };
      const stillAuthorized = () => !!auth.principal(req)?.is_server_admin && tokenAuthorized();
      const routes = companyApp(runtime ?? company.h, staff.id, !!runtime, !!actor.is_server_admin,
        pat?.scope !== 'read' && req.method !== 'HEAD', forgeBrowser, stillAuthorized, tokenAuthorized, githubForgeOf(company), () => {
          if (res.destroyed) throw new HarnessError('PR read cancelled.');
          const current = auth.apiPrincipal(req);
          if (!current || auth.staff(current, company)?.id !== staff.id) throw new HarnessError('Company access changed during the PR read.');
        });
      for (const [key, pattern, handler] of routes) {
        const method = key.slice(0, key.indexOf(' '));
        const m = requestMethod === method ? pattern.exec(path) : null;
        if (!m) continue;
        // posting with images (T-22): up to 4 × 5 MB as base64, plus the message; every other route keeps the 2 MB cap
        const tokenMutation = key === 'POST /api/forge/token/:action';
        if (tokenMutation && !tokenAuthorized())
          return send(res, 403, { ok: false, error: 'Interactive sign-in as a company manager required' });
        const limit = tokenMutation ? 4096 : /^\/api\/tool\/conv_(post|open)$/.test(path) ? 30_000_000 : 2_000_000;
        const raw = method === 'POST' ? await readBody(req, limit) : '';
        const body = raw ? JSON.parse(raw) : undefined;
        // A grant or local staff identity may have changed while a client was uploading a request body.
        if (method === 'POST') {
          const current = auth.apiPrincipal(req);
          if (!current) return send(res, 401, { ok: false, error: 'Sign in required' });
          if (auth.staff(current, company)?.id !== staff.id) return send(res, 404, { ok: false, error: 'Unknown company' });
          if (tokenMutation && !tokenAuthorized())
            return send(res, 403, { ok: false, error: 'Interactive sign-in as a company manager required' });
          if (pat && key === 'POST /api/tool/:name' && /^forge_(?:account_stage|connection_set|connection_clear)$/.test(m[1]))
            return send(res, 403, { ok: false, error: 'Interactive sign-in required' });
          // Memory imports read host files and require an interactive session.
          if ((MEMORY_IMPORT_ROUTES.has(key) || (key === 'POST /api/session-import' && body?.memories !== undefined))
              && (pat || !('session_id' in current)))
            return send(res, 403, { ok: false, error: 'Interactive sign-in required' });
          if (path.startsWith('/api/forge/connect/') && (!forgeBrowser || !stillAuthorized()))
            return send(res, 403, { ok: false, error: 'Browser administrator sign-in on the GitHub callback origin required' });
          if ((LOCAL_LANDING_TOOLS.test(path) || path === '/api/tool/host_pause' || path.startsWith('/api/forge/connect/')) &&
              (pat || !current.is_server_admin))
            return send(res, 403, { ok: false, error: 'Serve administrator required' });
        }
        // A mount with no runtime here: only classified record operations; everything else stops here, before its handler.
        if (!runtime && !secondaryAllows(key, key === 'POST /api/tool/:name' ? m[1] : undefined, body ?? {}))
          return send(res, 403, { ok: false, error: `Not available for company ${company.id}: it has no runtime here` });
        if (pat && method === 'POST') store.auditPat(pat.pat_id, pat.id, 'write', {
          company_id: company.id, route: key,
        });
        const out = await handler(m, body, url);
        if (out instanceof FileReply) {
          res.writeHead(200, { 'content-type': out.mime, 'content-length': out.data.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" });
          return res.end(out.data);
        }
        return send(res, 200, out);
      }
      send(res, 404, { ok: false, error: 'Not found' });
    } catch (e) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.end(); return; }
      if (e instanceof ServeAuthError) {
        if (e.retryAfter !== undefined) res.setHeader('Retry-After', e.retryAfter);
        return send(res, e.status, { ok: false, error: e.message });
      }
      if (e instanceof SyntaxError || e instanceof ZodError) return send(res, 400, { ok: false, error: 'Invalid request' });
      if (e instanceof HarnessError) return send(res, 400, { ok: false, error: e.message });
      if (credentialExchange) console.error('Serve credential exchange failed');
      else console.error(e);
      send(res, 500, { ok: false, error: 'Request failed' });
    }
  }
  server.listen(port, '127.0.0.1', opts.onListening);
  // Owned secondary handles close with the web; the borrowed Headcount handle stays with its CLI lifecycle.
  server.once('error', error => { try { store.close(); opts.companies?.close(); } finally { throw error; } });
  const boundPort = () => {
    const address = server.address();
    return port === 0 && address && typeof address !== 'string' ? address.port : port;
  };
  return {
    get port() { return boundPort(); },
    get url() { return `http://127.0.0.1:${boundPort()}`; },
    close: () => closing ||= (async () => {
      auth.closeStreams();
      await new Promise<void>((ok, bad) => { server.close(e => e ? bad(e) : ok()); server.closeIdleConnections(); });
      // A disconnected socket does not settle an awaited application handler.
      while (companyWork.size) await Promise.allSettled([...companyWork]);
      try { opts.companies?.close(); } finally { store.close(); }
    })(),
  };
}


