// Agents' writes to GitHub through the company's write-enabled forge account: pushing a managed worktree's topic branch,
// creating and updating pull requests, commenting, and resolving review threads. Tools validate and queue; the Host, which
// alone holds credentials, runs them (pushes in the managed worktree queue, PR changes in the forge cycle). The forge cycle
// also marks signed-off draft PRs ready once any CI gate is green on their signed-off head. Managers merge PRs through it,
// pinned to the head the CI gate was checked on, and the merged repository's mirror advances at once.
import { now } from './db.ts';
import { HarnessError, type Harness } from './harness.ts';
import { forgeCiRules, requireWritableForgeAccount, requireWritableProjectLink, type ForgeAccess } from './forge-config.ts';
import { linkedPullRequests, recordOwnFeedback, type FeedbackItem } from './forge-feedback.ts';
import { callerSession, ownWorktree } from './managed-worktrees.ts';
import type { PullKey } from './forge-merge.ts';
import type { GithubForge, PullView, WriteRepo } from './github-forge.ts';
import { issueWriteTarget, syncTicketIssues } from './ticket-forge-issues.ts';
import { recordOwnIssueComment } from './forge-issues.ts';
import { recordPrMerge } from './forge-pr-merged.ts';
import { ForgeTransportError } from './forge-host.ts';
import { ciVerdict } from './forge-ci.ts';

type Op = {
  id: number; op: 'push' | 'pr_create' | 'pr_update' | 'pr_close' | 'pr_comment' | 'pr_resolve' | 'pr_merge' | 'issue_comment' | 'issue_close'; staff_id: number; session_id: number | null;
  project_id: number; ticket_id: number | null; account_id: number; repo_id: string; worktree_id: number | null; pr_number: number | null;
  args: string; state: 'pending' | 'ready' | 'failed'; result: string | null; error: string | null;
};
type Binding = { project_id: number; account_id: number; repo_id: string; base: string; name: string; access: ForgeAccess };

const refuse = (why: string): never => { throw new HarnessError(why); };
const PULL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[\w.-]+)\/pull\/([1-9]\d{0,9})\/?$/i;
const NODE = /^[A-Za-z0-9_=-]{1,200}$/;
const LIVE = ['open', 'in_progress', 'blocked', 'review', 'signed_off'];
const TITLE = 256, BODY = 60_000;
/** PR operations per forge cycle; the rest wait for the next one. */
const PER_CYCLE = 8;
/** Auto-ready attempts per cycle, and per signed-off head before Serve gives up and says so. */
const READY_PER_CYCLE = 4, READY_ATTEMPTS = 3, READY_RETRY = 60_000;
const short = (sha: string) => sha.slice(0, 12);

// ───────────────────────────── tool side: validate and queue ─────────────────────────────

function activeCaller(h: Harness, by: number) {
  const me = h.staff(by);
  if (me.status !== 'active') refuse('Only active staff can change pull requests.');
  return me;
}

/**
 * The projects whose linked repositories the caller may write to, as for managed worktrees: its role's project, every
 * active project for a company-wide role, a person or a manager, and the projects of open tickets assigned to it.
 */
function writableProjects(h: Harness, by: number, sessionId: number | undefined): 'all' | Set<number> {
  const me = activeCaller(h, by);
  if (me.kind === 'human' || h.canManage(me)) return 'all';
  const s = sessionId === undefined ? undefined : h.session(sessionId);
  const roles = s && s.staff_id === by && s.position_id ? [h.position(s.position_id)] : h.seatsOf(by);
  if (roles.some(role => role.project_id === null)) return 'all';
  const projects = new Set(roles.map(role => role.project_id!));
  for (const row of h.db.all<{ project_id: number }>(`SELECT project_id FROM tickets WHERE assignee_id=? AND project_id IS NOT NULL
    AND status NOT IN ('done','cancelled')`, by)) projects.add(row.project_id);
  return projects;
}

/**
 * The PR named by URL, through a write-enabled account linked to a project the caller may use. A project that links the
 * repository read-only never lends the caller write access, even when another project links it read-write.
 */
function pullFor(h: Harness, by: number, sessionId: number | undefined, pr: string) {
  const match = PULL.exec(pr.trim());
  if (!match) refuse('Give a GitHub pull request URL, e.g. https://github.com/owner/repo/pull/12.');
  const [, name, number] = match!;
  const rows = h.db.all<Binding>(`SELECT p.project_id, p.account_id, p.repo_id, p.base, r.name, p.access FROM forge_project_repositories p
    JOIN forge_account_repositories r USING (account_id, repo_id) JOIN projects j ON j.id=p.project_id
    WHERE r.name=? AND j.status='active' ORDER BY p.project_id`, name.toLowerCase());
  if (!rows.length) refuse(name + ' is not linked to an active project. A manager links it under Projects → Forge repositories.');
  const allowed = writableProjects(h, by, sessionId);
  const mine = rows.filter(row => allowed === 'all' || allowed.has(row.project_id));
  if (!mine.length) refuse('Your role and assigned tickets do not cover a project that links ' + name + '.');
  if (new Set(mine.map(row => row.account_id)).size > 1)
    refuse('Projects link ' + name + ' through different forge accounts. A manager links it through one account.');
  const writable = mine.filter(row => row.access === 'read_write');
  if (!writable.length) refuse('Your projects link ' + name + ' read-only. A manager allows writes under Projects → Forge repositories.');
  requireWritableForgeAccount(h, writable[0].account_id);
  return { binding: writable[0], number: Number(number), url: `https://github.com/${name.toLowerCase()}/pull/${number}` };
}

/** Title, body and draft state belong to the PR's author, the live tickets that link it, and managers. */
function mayEdit(h: Harness, by: number, repoId: string, number: number, url: string) {
  if (h.canManage(h.staff(by))) return true;
  if (h.db.get(`SELECT 1 FROM forge_write_ops WHERE op='pr_create' AND state='ready' AND staff_id=? AND repo_id=? AND pr_number=?`,
    by, repoId, number)) return true;
  return h.db.all<{ id: number }>(`SELECT id FROM tickets WHERE (assignee_id=? OR owner_id=?) AND status IN (${LIVE.map(() => '?').join(',')})`,
    by, by, ...LIVE).some(row => linkedPullRequests(h, row.id).some(link => link.toLowerCase() === url));
}

function text(value: string | undefined, limit: number, what: string) {
  if (value !== undefined && value.length > limit) refuse(what + ' is limited to ' + limit + ' characters.');
  return value;
}

function queue(h: Harness, row: Omit<Op, 'id' | 'state' | 'result' | 'error'>) {
  // An identical pending request is the same operation, so a retried tool call never posts twice.
  const pending = h.db.get<{ id: number }>(`SELECT id FROM forge_write_ops WHERE state='pending' AND op=? AND staff_id=? AND repo_id=?
    AND worktree_id IS ? AND pr_number IS ? AND args=?`, row.op, row.staff_id, row.repo_id, row.worktree_id, row.pr_number, row.args);
  const id = pending?.id ?? h.db.insert(`INSERT INTO forge_write_ops (op,staff_id,session_id,project_id,ticket_id,account_id,repo_id,worktree_id,
    pr_number,args,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, row.op, row.staff_id, row.session_id, row.project_id, row.ticket_id,
  row.account_id, row.repo_id, row.worktree_id, row.pr_number, row.args, now());
  return { operation: id, status: 'pending' as const, next: `Serve runs this within seconds. Read the result with forge_op_status(operation=${id}).` };
}

export function queueWorktreePush(h: Harness, by: number, sessionId: number | undefined, args: { name: string; force_with_lease?: boolean }) {
  return h.db.tx(() => {
    const s = callerSession(h, by, sessionId);
    const row = ownWorktree(h, by, s, args.name);
    requireWritableProjectLink(h, row.project_id, row.repo_id);
    requireWritableForgeAccount(h, row.account_id);
    return queue(h, { op: 'push', staff_id: by, session_id: s.id, project_id: row.project_id, ticket_id: row.ticket_id,
      account_id: row.account_id, repo_id: row.repo_id, worktree_id: row.id, pr_number: null,
      args: JSON.stringify({ force_with_lease: !!args.force_with_lease }) });
  });
}

export function queuePrCreate(h: Harness, by: number, sessionId: number | undefined,
  args: { name: string; title: string; body?: string; draft?: boolean; ticket?: number }) {
  return h.db.tx(() => {
    const s = callerSession(h, by, sessionId);
    const row = ownWorktree(h, by, s, args.name);
    requireWritableProjectLink(h, row.project_id, row.repo_id);
    requireWritableForgeAccount(h, row.account_id);
    const pushed = h.db.get<{ pushed_branch: string | null }>('SELECT pushed_branch FROM managed_worktrees WHERE id=?', row.id)?.pushed_branch;
    if (!pushed) refuse('Push the worktree first with worktree_push(name="' + args.name + '").');
    const title = args.title.trim();
    if (!title) refuse('Give the pull request a title.');
    text(title, TITLE, 'The title');
    text(args.body, BODY, 'The body');
    let ticket = row.ticket_id;
    if (args.ticket !== undefined) {
      const t = h.ticket(args.ticket);
      if (t.assignee_id !== by || t.status === 'done' || t.status === 'cancelled') refuse('Name an open ticket assigned to you.');
      ticket = t.id;
    }
    const base = h.db.get<{ base: string }>('SELECT base FROM forge_project_repositories WHERE project_id=? AND repo_id=?', row.project_id, row.repo_id)?.base
      ?? refuse('The worktree\'s project no longer links its repository.');
    return queue(h, { op: 'pr_create', staff_id: by, session_id: s.id, project_id: row.project_id, ticket_id: ticket,
      account_id: row.account_id, repo_id: row.repo_id, worktree_id: row.id, pr_number: null,
      args: JSON.stringify({ title, body: args.body ?? '', head: pushed, base, draft: args.draft ?? true }) });
  });
}

export function queuePrUpdate(h: Harness, by: number, sessionId: number | undefined,
  args: { pr: string; title?: string; body?: string; draft?: boolean }) {
  return h.db.tx(() => {
    if (args.title === undefined && args.body === undefined && args.draft === undefined) refuse('Give a title, body or draft state to change.');
    if (args.title !== undefined && !args.title.trim()) refuse('A pull request title cannot be empty.');
    text(args.title, TITLE, 'The title');
    text(args.body, BODY, 'The body');
    const { binding, number, url } = pullFor(h, by, sessionId, args.pr);
    if (!mayEdit(h, by, binding.repo_id, number, url))
      refuse('Only the PR\'s author, the assignee or owner of a live ticket that links it, or a manager can change it.');
    return queue(h, { op: 'pr_update', staff_id: by, session_id: sessionId ?? null, project_id: binding.project_id, ticket_id: null,
      account_id: binding.account_id, repo_id: binding.repo_id, worktree_id: null, pr_number: number,
      args: JSON.stringify({ url, title: args.title?.trim(), body: args.body, draft: args.draft }) });
  });
}

export function queuePrClose(h: Harness, by: number, sessionId: number | undefined, args: { pr: string }) {
  return h.db.tx(() => {
    const { binding, number, url } = pullFor(h, by, sessionId, args.pr);
    if (!mayEdit(h, by, binding.repo_id, number, url))
      refuse('Only the PR\'s author, the assignee or owner of a live ticket that links it, or a manager can close it.');
    return queue(h, { op: 'pr_close', staff_id: by, session_id: sessionId ?? null, project_id: binding.project_id, ticket_id: null,
      account_id: binding.account_id, repo_id: binding.repo_id, worktree_id: null, pr_number: number, args: JSON.stringify({ url }) });
  });
}

export function queuePrComment(h: Harness, by: number, sessionId: number | undefined, args: {
  pr: string; body: string; path?: string; line?: number; start_line?: number; side?: 'LEFT' | 'RIGHT'; in_reply_to?: number;
}) {
  return h.db.tx(() => {
    if (!args.body.trim()) refuse('Write the comment body.');
    text(args.body, BODY, 'The body');
    const inline = args.path !== undefined || args.line !== undefined || args.start_line !== undefined || args.side !== undefined;
    if (args.in_reply_to !== undefined && inline) refuse('A reply takes only in_reply_to and body; it joins that comment\'s thread.');
    if (inline && (args.path === undefined || args.line === undefined)) refuse('An inline comment needs both path and line.');
    if (args.path !== undefined && (!args.path || args.path.length > 1024 || /[\x00-\x1f\x7f]|^\/|(?:^|\/)\.\.(?:\/|$)/.test(args.path)))
      refuse('Give path relative to the repository root.');
    if (args.start_line !== undefined && args.line !== undefined && args.start_line >= args.line) refuse('start_line must be before line.');
    const { binding, number, url } = pullFor(h, by, sessionId, args.pr);
    return queue(h, { op: 'pr_comment', staff_id: by, session_id: sessionId ?? null, project_id: binding.project_id, ticket_id: null,
      account_id: binding.account_id, repo_id: binding.repo_id, worktree_id: null, pr_number: number,
      args: JSON.stringify({ url, body: args.body, path: args.path, line: args.line, start_line: args.start_line, side: args.side,
        in_reply_to: args.in_reply_to }) });
  });
}

export function queueThreadResolve(h: Harness, by: number, sessionId: number | undefined, args: { pr: string; thread: string; resolved?: boolean }) {
  return h.db.tx(() => {
    if (!NODE.test(args.thread)) refuse('Give the review thread node_id that pr_comments lists.');
    const { binding, number, url } = pullFor(h, by, sessionId, args.pr);
    return queue(h, { op: 'pr_resolve', staff_id: by, session_id: sessionId ?? null, project_id: binding.project_id, ticket_id: null,
      account_id: binding.account_id, repo_id: binding.repo_id, worktree_id: null, pr_number: number,
      args: JSON.stringify({ url, thread: args.thread, resolved: args.resolved ?? true }) });
  });
}

const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const;
const requireManager = (h: Harness, by: number) => {
  if (!h.canManage(activeCaller(h, by))) refuse('Only a manager can merge pull requests.');
};

/** A manager's merge of one PR: named by URL, or the only PR linked to a ticket. Serve checks and pins its head when it runs. */
export function queuePrMerge(h: Harness, by: number, sessionId: number | undefined,
  args: { pr?: string; ticket?: number; method?: (typeof MERGE_METHODS)[number]; delete_branch?: boolean; head?: string }) {
  return h.db.tx(() => {
    requireManager(h, by);
    if (args.head !== undefined && !/^[0-9a-f]{40}$/.test(args.head)) refuse('Give head as a full 40-character commit SHA.');
    if (args.method !== undefined && !MERGE_METHODS.includes(args.method)) refuse('method is merge, squash or rebase.');
    let pr = args.pr;
    if (args.ticket !== undefined) {
      const linked = linkedPullRequests(h, h.ticket(args.ticket).id);
      if (pr === undefined) {
        if (linked.length !== 1) refuse(linked.length ? `T-${args.ticket} links ${linked.length} pull requests (${linked.join(', ')}). Name one with pr.`
          : `T-${args.ticket} links no pull request. Name one with pr.`);
        pr = linked[0];
      } else if (!linked.some(url => url.toLowerCase() === pr!.trim().toLowerCase().replace(/\/$/, ''))) refuse(`T-${args.ticket} does not link ${pr}.`);
    }
    if (pr === undefined) refuse('Name the pull request with pr, or a ticket that links exactly one.');
    const { binding, number, url } = pullFor(h, by, sessionId, pr!);
    return queue(h, { op: 'pr_merge', staff_id: by, session_id: sessionId ?? null, project_id: binding.project_id, ticket_id: args.ticket ?? null,
      account_id: binding.account_id, repo_id: binding.repo_id, worktree_id: null, pr_number: number,
      args: JSON.stringify({ url, method: args.method ?? 'merge', delete_branch: !!args.delete_branch, head: args.head }) });
  });
}

/**
 * A queued write's authority, derived again as things are now: the requester is active, the account still allows writes,
 * the project the write was queued through still links the repository through it with write access, and the requester still covers that project (and, for pr_update and pr_close,
 * may still edit the PR). A binding, role or link revoked after queueing refuses the write before anything changes.
 */
export function authorizeQueuedWrite(h: Harness, op: Pick<Op, 'op' | 'staff_id' | 'session_id' | 'project_id' | 'account_id' | 'repo_id' | 'worktree_id' | 'pr_number' | 'args'>) {
  if (op.op === 'issue_comment' || op.op === 'issue_close') {
    const { url, generation, revision, project } = JSON.parse(op.args);
    const { binding } = issueWriteTarget(h, op.staff_id, op.session_id ?? undefined, url);
    if (binding.account_id !== op.account_id || binding.repo_id !== op.repo_id || binding.project_id !== project ||
      binding.generation !== generation || binding.revision !== revision)
      refuse('The GitHub issue repository or account changed. Make the request again.');
    return;
  }
  activeCaller(h, op.staff_id);
  requireWritableForgeAccount(h, op.account_id);
  const session = op.session_id ?? undefined;
  if (op.op === 'push' || op.op === 'pr_create') {
    const worktree = h.db.get<{ staff_id: number; project_id: number; account_id: number; repo_id: string; removed_at: string | null }>(
      'SELECT staff_id, project_id, account_id, repo_id, removed_at FROM managed_worktrees WHERE id=?', op.worktree_id);
    if (!worktree || worktree.removed_at !== null || worktree.staff_id !== op.staff_id) refuse('The worktree is no longer one of yours.');
    if (!h.db.get(`SELECT 1 FROM forge_project_repositories p JOIN projects j ON j.id=p.project_id
      WHERE p.project_id=? AND p.repo_id=? AND p.account_id=? AND j.status='active'`, worktree!.project_id, worktree!.repo_id, worktree!.account_id))
      refuse('The worktree\'s project no longer links its repository through this forge account.');
    requireWritableProjectLink(h, worktree!.project_id, worktree!.repo_id);
    const allowed = writableProjects(h, op.staff_id, session);
    if (allowed !== 'all' && !allowed.has(worktree!.project_id)) refuse('Your role and assigned tickets no longer cover the worktree\'s project.');
    return;
  }
  const { url } = JSON.parse(op.args) as { url: string };
  const { binding } = pullFor(h, op.staff_id, session, url);
  if (binding.account_id !== op.account_id || binding.repo_id !== op.repo_id)
    refuse('The repository is now linked through a different forge account. Make the request again.');
  // The project the write was queued through must still link the repository read-write, whatever other projects allow.
  if (h.db.get<{ account_id: number }>(`SELECT p.account_id FROM forge_project_repositories p JOIN projects j ON j.id=p.project_id
      WHERE p.project_id=? AND p.repo_id=? AND j.status='active'`,
    op.project_id, op.repo_id)?.account_id !== op.account_id)
    refuse('The project no longer links the repository through this forge account. Make the request again.');
  if (binding.project_id !== op.project_id) {
    const allowed = writableProjects(h, op.staff_id, session);
    if (allowed !== 'all' && !allowed.has(op.project_id)) refuse('Your role and assigned tickets no longer cover the project used for this write.');
  }
  requireWritableProjectLink(h, op.project_id, op.repo_id);
  if (op.op === 'pr_update' && !mayEdit(h, op.staff_id, op.repo_id, op.pr_number!, url))
    refuse('Only the PR\'s author, the assignee or owner of a live ticket that links it, or a manager can change it.');
  if (op.op === 'pr_close' && !mayEdit(h, op.staff_id, op.repo_id, op.pr_number!, url))
    refuse('Only the PR\'s author, the assignee or owner of a live ticket that links it, or a manager can close it.');
  if (op.op === 'pr_merge') requireManager(h, op.staff_id);
}

type IssueWrite = { issue: string; body?: string; reopen?: boolean; reason?: 'completed' | 'not_planned' };

export function queueIssueWrite(h: Harness, by: number, session: number | undefined, op: 'issue_comment' | 'issue_close', input: IssueWrite) {
  return h.db.tx(() => {
    if ((op === 'issue_comment' || input.body !== undefined) && !input.body?.trim()) refuse('Write the comment body.');
    if (input.reopen && input.reason) refuse('A close reason applies only when closing an issue.');
    text(input.body, BODY, 'The body');
    const { binding, number, url } = issueWriteTarget(h, by, session, input.issue);
    return queue(h, { op, staff_id: by, session_id: session ?? null, project_id: binding.project_id, ticket_id: null,
      account_id: binding.account_id, repo_id: binding.repo_id, worktree_id: null, pr_number: null,
      args: JSON.stringify({ url, number, generation: binding.generation, revision: binding.revision, project: binding.project_id,
        body: input.body, reopen: input.reopen, reason: input.reason }) });
  });
}

export function forgeOpStatus(h: Harness, id: number, by: number) {
  const row = h.db.get<Op>('SELECT * FROM forge_write_ops WHERE id=?', id) ?? refuse('No such forge operation.');
  if (row.staff_id !== by && !h.canManage(h.staff(by))) refuse('Only the requester or a manager can read this result.');
  return { operation: row.id, op: row.op, status: row.state,
    ...(row.state === 'ready' ? JSON.parse(row.result ?? '{}') : row.state === 'failed' ? { error: row.error } : {}) };
}

// ───────────────────────────── Host side: GitHub API ─────────────────────────────

export type ForgeWriteApi = Pick<GithubForge, 'writable' | 'pull' | 'createPull' | 'editPull' | 'closePull' | 'setDraft' | 'comment' | 'resolveThread' | 'headChecks'
  | 'merge' | 'deleteBranch'
  | 'readIssueForWrite' | 'postIssueComment' | 'setIssueState' | 'addIssueLabel' | 'removeIssueLabel'>;

/** A project linking this repository explicitly enabled the CI gate. */
function gated(h: Harness, repoId: string) {
  return !!h.db.get(`SELECT 1 FROM forge_ci_projects g JOIN forge_project_repositories p ON p.project_id=g.project_id
    WHERE p.repo_id=? AND g.enforced=1`, repoId);
}

export class ForgeWriter {
  readonly h: Harness;
  private readonly api: ForgeWriteApi;
  private readonly clock: () => number;
  /** Signed-off heads whose ready flip failed, by "ticket pr head": attempts so far and when to try again. */
  private readonly retries = new Map<string, { attempts: number; at: number }>();
  /** Called once a merge succeeds, to advance that repository's mirror at once. */
  onMerged?: (accountId: number, repoId: string) => void;

  constructor(h: Harness, api: ForgeWriteApi, clock: () => number = Date.now) {
    this.h = h;
    this.api = api;
    this.clock = clock;
  }

  /** One bounded pass: queued PR operations in order, then signed-off drafts. Errors are recorded, never thrown. */
  async drain(stopped: () => boolean = () => false) {
    for (let i = 0; i < PER_CYCLE && !stopped(); i++) {
      const op = this.h.db.get<Op>("SELECT * FROM forge_write_ops WHERE state='pending' AND op<>'push' ORDER BY id LIMIT 1");
      if (!op) break;
      try {
        const result = await this.run(op);
        this.h.db.run("UPDATE forge_write_ops SET state='ready', result=?, pr_number=coalesce(pr_number, ?), finished_at=? WHERE id=? AND state='pending'",
          JSON.stringify(result), typeof result.number === 'number' ? result.number : null, now(), op.id);
      } catch (error) {
        this.h.db.run("UPDATE forge_write_ops SET state='failed', error=?, finished_at=? WHERE id=? AND state='pending'",
          (error as Error).message.slice(0, 2000), now(), op.id);
      }
    }
    if (!stopped()) await syncTicketIssues(this.h, this.api, this.clock, stopped);
    if (!stopped()) await this.readySignedOff(stopped);
  }

  private async repo(op: Pick<Op, 'account_id' | 'repo_id'>) {
    requireWritableForgeAccount(this.h, op.account_id);
    return this.api.writable(this.h, op.account_id, op.repo_id);
  }

  private async run(op: Op): Promise<Record<string, unknown>> {
    authorizeQueuedWrite(this.h, op);
    const args = JSON.parse(op.args);
    const repo = await this.repo(op);
    if (op.op === 'issue_comment' || op.op === 'issue_close') return this.issueWrite(op, repo, args);
    if (op.op === 'pr_create') return this.create(op, repo, args);
    const number = op.pr_number!;
    if (op.op === 'pr_update') return this.update(op, repo, number, args);
    if (op.op === 'pr_close') return this.closePull(op, repo, number);
    if (op.op === 'pr_comment') return this.comment(repo, number, args);
    if (op.op === 'pr_resolve') {
      const resolved = await this.api.resolveThread(repo, number, args.thread, args.resolved);
      this.rememberThread(op.repo_id, number, args.thread, resolved);
      return { pr: args.url, thread: args.thread, resolved };
    }
    if (op.op === 'pr_merge') return this.merge(op, repo, number, args);
    return refuse('Unknown forge operation.');
  }

  private async issueWrite(op: Op, repo: WriteRepo, args: Omit<IssueWrite, 'issue'> & { number: number; url: string }) {
    let changed = false;
    try {
      authorizeQueuedWrite(this.h, op);
      const issue = await this.api.readIssueForWrite(repo, args.number);
      authorizeQueuedWrite(this.h, op);
      let state = issue.state;
      if (op.op === 'issue_close') {
        const desired = args.reopen ? 'open' : 'closed';
        if (state !== desired || (desired === 'closed' && issue.state_reason !== (args.reason ?? 'completed'))) {
          state = (await this.api.setIssueState(repo, args.number, desired, args.reason)).state;
          changed = true;
          this.h.db.run('UPDATE forge_issues SET state=?, state_reason=? WHERE repo_id=? AND number=?',
            state, state === 'closed' ? args.reason ?? 'completed' : 'reopened', op.repo_id, args.number);
        }
      }
      let comment;
      if (args.body !== undefined) {
        authorizeQueuedWrite(this.h, op);
        comment = await this.api.postIssueComment(repo, args.number, args.body);
        recordOwnIssueComment(this.h, op.repo_id, comment);
      }
      return { issue: issue.url, state, ...(comment ? { comment: comment.url, comment_id: Number(comment.id) } : {}) };
    } catch (error) {
      const prefix = changed ? 'The issue state changed, but Serve could not confirm the comment. ' : '';
      if (error instanceof HarnessError) return refuse(prefix + error.message);
      if (error instanceof ForgeTransportError) {
        const hint = [401, 403, 404].includes(error.status) ? ' Check the issue and the token’s Issues: Read and write permission.' : '';
        return refuse(prefix + `GitHub refused the issue request (${error.status}).` + hint);
      }
      return refuse(prefix + 'Serve could not confirm the GitHub issue request.');
    }
  }

  private async create(op: Op, repo: WriteRepo, args: { title: string; body: string; head: string; base: string; draft: boolean }) {
    const worktree = this.h.db.get<{ staff_id: number; removed_at: string | null; pushed_branch: string | null }>(
      'SELECT staff_id, removed_at, pushed_branch FROM managed_worktrees WHERE id=?', op.worktree_id);
    if (!worktree || worktree.staff_id !== op.staff_id || worktree.pushed_branch !== args.head)
      refuse('The worktree no longer has that pushed branch. Push it again.');
    // Under a CI gate a PR is never created ready: it starts as a draft and goes through the checked ready transition.
    const gate = !args.draft && gated(this.h, op.repo_id);
    let pull = await this.api.createPull(repo, { ...args, draft: args.draft || gate });
    if (pull.head_ref !== args.head || pull.head_repo !== op.repo_id) refuse('GitHub created a pull request for a different branch: ' + pull.url);
    let held: string | undefined;
    if (gate) {
      try { pull = await this.markReady(op, repo, pull); }
      catch (error) { held = (error as Error).message; }
    }
    let linked: string | undefined;
    if (op.ticket_id !== null) {
      try {
        this.h.saveCodeRef(op.ticket_id, op.staff_id, { repo_url: 'https://github.com/' + repo.name, branch: 'refs/heads/' + args.head,
          pr_url: pull.url, title: args.title });
        linked = 'T-' + op.ticket_id;
      } catch (error) { return { ...view(pull), ...(held ? { ready_held: held } : {}), link_error: (error as Error).message }; }
    }
    return { ...view(pull), ...(linked ? { linked_ticket: linked } : {}), ...(held ? { ready_held: 'Created as a draft. ' + held } : {}),
      next: 'Change it with pr_update; it is ' + (pull.draft ? 'a draft' : 'ready for review') + '.' };
  }

  private async update(op: Op, repo: WriteRepo, number: number, args: { url: string; title?: string; body?: string; draft?: boolean }) {
    let pull = await this.api.pull(repo, number);
    if (pull.state !== 'open') refuse('The pull request is ' + (pull.merged ? 'merged' : 'closed') + '.');
    if (args.title !== undefined || args.body !== undefined)
      pull = await this.api.editPull(repo, number, { ...(args.title !== undefined ? { title: args.title } : {}), ...(args.body !== undefined ? { body: args.body } : {}) });
    if (args.draft === true && !pull.draft) pull = { ...pull, draft: await this.api.setDraft(repo, pull.node_id, true) };
    if (args.draft === false && pull.draft) pull = await this.markReady(op, repo, pull);
    return view(pull);
  }

  private async closePull(op: Op, repo: WriteRepo, number: number) {
    const pull = await this.api.pull(repo, number);
    if (pull.merged) refuse('The pull request is already merged.');
    authorizeQueuedWrite(this.h, op);
    const changed = pull.state === 'open';
    const closed = changed ? await this.api.closePull(repo, number) : pull;
    return { ...view(closed), state: closed.state, merged: closed.merged, changed };
  }

  /** Mark a draft ready; under a CI gate only with green CI on its head, and back to draft if the head moves. */
  private async markReady(op: Pick<Op, 'account_id' | 'repo_id'>, repo: WriteRepo, pull: PullView): Promise<PullView> {
    const gate = gated(this.h, op.repo_id);
    if (gate) await this.requireGreen(op, repo, pull, 'is ready');
    const ready = { ...pull, draft: await this.api.setDraft(repo, pull.node_id, false) };
    if (gate) {
      // GitHub cannot make ready conditional on a head: a push while it was marked returns it to draft.
      const after = await this.api.pull(repo, pull.number);
      if (after.head !== pull.head) {
        await this.api.setDraft(repo, pull.node_id, true);
        refuse(`The head moved to ${short(after.head)} while the PR was marked ready, so it is a draft again. Wait for CI on the new head and retry.`);
      }
    }
    return ready;
  }

  /** CI passed on exactly this head: every named check by its latest attempt or, with none named, GitHub's check-run rollup. */
  private async requireGreen(op: Pick<Op, 'account_id' | 'repo_id'>, repo: WriteRepo, pull: PullView, purpose: string) {
    const required = forgeCiRules(this.h, { connection: String(op.account_id), repository: op.repo_id } as PullKey);
    const verdict = ciVerdict(required, await this.api.headChecks(repo, pull.head, pull.base, !required.length));
    if (verdict.state === 'pass') return required.length ? 'every required check' : 'every GitHub check run';
    const failing = verdict.checks.filter(check => check.state === 'failure').map(check => `${check.name} (failure)`);
    const reasons = [...new Set([...failing, ...verdict.waiting])].join(', ');
    refuse(required.length
      ? `The CI gate needs every required check to pass on head ${short(pull.head)} before the PR ${purpose}: ${reasons}.`
      : `The CI gate needs every GitHub check run to pass on head ${short(pull.head)} before the PR ${purpose}: ${reasons}.`);
  }

  /**
   * Merge an open, non-draft PR at the head Serve just read and, under a CI gate, found green: GitHub merges only that
   * exact head. Then delete its branch if asked, advance the mirror and record who merged what.
   */
  private async merge(op: Op, repo: WriteRepo, number: number,
    args: { url: string; method: 'merge' | 'squash' | 'rebase'; delete_branch: boolean; head?: string }) {
    const pull = await this.api.pull(repo, number);
    if (pull.state !== 'open') refuse('The pull request is ' + (pull.merged ? 'already merged' : 'closed') + '.');
    if (pull.draft) refuse('The pull request is a draft. Only a PR marked ready for review can be merged.');
    if (args.head && pull.head !== args.head) refuse(`The head is ${short(pull.head)}, not the expected ${short(args.head)}. Check the new head and merge again.`);
    const gate = gated(this.h, op.repo_id);
    const green = gate ? await this.requireGreen(op, repo, pull, 'is merged') : undefined;
    const commit = await this.api.merge(repo, number, { sha: pull.head, method: args.method });
    let branch: 'deleted' | 'kept' | undefined, branchNote: string | undefined;
    if (args.delete_branch) {
      const bases = new Set([pull.base, pull.default_branch, ...this.h.db.all<{ base: string }>(
        'SELECT base FROM forge_project_repositories WHERE repo_id=?', op.repo_id).map(row => row.base)]);
      if (pull.head_repo !== op.repo_id) [branch, branchNote] = ['kept', 'The head branch is in another repository.'];
      else if (bases.has(pull.head_ref)) [branch, branchNote] = ['kept', 'Serve never deletes a base branch.'];
      else {
        try { await this.api.deleteBranch(repo, pull.head_ref); branch = 'deleted'; }
        catch (error) { [branch, branchNote] = ['kept', (error as Error).message]; }
      }
    }
    try { this.onMerged?.(op.account_id, op.repo_id); } catch { /* the next fetch advances the mirror anyway */ }
    const summary = `@${this.h.staff(op.staff_id).handle} merged ${args.url} at head ${short(pull.head)} (${args.method}) through the company forge account` +
      `${green ? `, with ${green} green on that head` : ''}. The base branch ${pull.base} is now ${short(commit)}.`;
    const payload = { pr: args.url, head: pull.head, commit, method: args.method, base: pull.base, ci_gate: gate, ...(branch ? { branch } : {}) };
    recordPrMerge(this.h, { repoId: op.repo_id, number, url: args.url, head: pull.head, commit, base: pull.base },
      { actor: op.staff_id, confirmed: true, tickets: op.ticket_id === null ? [] : [op.ticket_id], project: op.project_id, summary, payload });
    return { pr: args.url, merged: true, head: pull.head, commit, method: args.method, base: pull.base,
      ...(branch ? { branch: pull.head_ref, branch_deleted: branch === 'deleted', ...(branchNote ? { branch_note: branchNote } : {}) } : {}),
      next: 'Serve advances its mirror now; worktree_fetch shows origin/' + pull.base + ' at the merge.' };
  }

  private async comment(repo: WriteRepo, number: number, args: { url: string; body: string; path?: string; line?: number; start_line?: number;
    side?: 'LEFT' | 'RIGHT'; in_reply_to?: number }) {
    let commit: string | undefined;
    if (args.path !== undefined) {
      const pull = await this.api.pull(repo, number);
      if (pull.state !== 'open') refuse('The pull request is closed.');
      commit = pull.head;
    }
    const item: FeedbackItem = await this.api.comment(repo, number, { ...args, commit });
    // Recorded as seen, so the feedback observer never announces Headcount's own post.
    recordOwnFeedback(this.h, repo.repoId, { ...item, pr_number: number });
    return { pr: args.url, kind: item.kind, comment_id: Number(item.id), node_id: item.node_id, url: item.url,
      ...(commit ? { commit_id: commit } : {}) };
  }

  /** Keep pr_comments current until the observer next reads the threads. */
  private rememberThread(repoId: string, number: number, thread: string, resolved: boolean) {
    const row = this.h.db.get<{ threads: string | null }>('SELECT threads FROM forge_pr_feedback_prs WHERE repo_id=? AND pr_number=?', repoId, number);
    if (!row?.threads) return;
    const threads = JSON.parse(row.threads) as { node_id: string; resolved: boolean }[];
    const match = threads.find(entry => entry.node_id === thread);
    if (!match) return;
    match.resolved = resolved;
    this.h.db.run('UPDATE forge_pr_feedback_prs SET threads=? WHERE repo_id=? AND pr_number=?', JSON.stringify(threads), repoId, number);
  }

  /**
   * Signed-off tickets' draft PRs become ready through the company forge account, once per signed-off head: only while the
   * PR's head is still the signed-off one and, under a CI gate, every required check passed on it. A head that moved is held
   * with a ticket note. Only repositories the ticket's project links read-write, through a read_write account, are touched.
   */
  private async readySignedOff(stopped: () => boolean) {
    let budget = READY_PER_CYCLE;
    for (const { id } of this.h.db.all<{ id: number }>("SELECT id FROM tickets WHERE status='signed_off' AND project_id IS NOT NULL ORDER BY id")) {
      const signoff = this.h.ticketSignOff(id);
      for (const signed of signoff?.heads ?? []) {
        if (budget <= 0 || stopped()) return;
        const match = PULL.exec(signed.pr);
        if (!match || this.h.db.get('SELECT 1 FROM forge_pr_ready WHERE ticket_id=? AND pr=? AND head=?', id, signed.pr, signed.head)) continue;
        const binding = this.h.db.get<{ account_id: number; repo_id: string }>(`SELECT p.account_id, p.repo_id FROM forge_project_repositories p
          JOIN forge_account_repositories r USING (account_id, repo_id) JOIN forge_accounts a ON a.id=p.account_id
          JOIN tickets t ON t.project_id=p.project_id WHERE t.id=? AND r.name=? AND p.access='read_write' AND a.access='read_write'
          AND a.state<>'disconnected'`,
        id, match[1].toLowerCase());
        if (!binding) continue;
        const key = `${id} ${signed.pr} ${signed.head}`, retry = this.retries.get(key);
        if (retry && retry.at > this.clock()) continue;
        budget--;
        const actor = this.h.db.get<{ actor_id: number }>('SELECT actor_id FROM events WHERE id=?', signoff!.eventId)?.actor_id ?? this.h.ticket(id).owner_id!;
        const record = (state: 'done' | 'held' | 'skipped' | 'failed', detail: string) => {
          this.retries.delete(key);
          this.h.db.run('INSERT OR REPLACE INTO forge_pr_ready VALUES (?,?,?,?,?,?)', id, signed.pr, signed.head, state, detail, now());
        };
        try {
          const repo = await this.repo(binding);
          const pull = await this.api.pull(repo, Number(match[2]));
          if (pull.state !== 'open') { record('skipped', 'The PR is ' + (pull.merged ? 'merged' : 'closed') + '.'); continue; }
          if (pull.head !== signed.head) {
            record('held', `Head ${short(pull.head)} is not the signed-off ${short(signed.head)}.`);
            this.h.recordPrTransition(id, actor, 'pr.ready_held', `${signed.pr} not marked ready: its head ${short(pull.head)} moved since sign-off at ` +
              `${short(signed.head)}. After a trivial rebase, review_rebase records the new head; otherwise request a review round.`,
            { pr: signed.pr, signed: signed.head, head: pull.head });
            continue;
          }
          if (!pull.draft) { record('done', 'Already ready.'); continue; }
          if (gated(this.h, binding.repo_id)) await this.requireGreen(binding, repo, pull, 'is ready');
          await this.api.setDraft(repo, pull.node_id, false);
          const after = await this.api.pull(repo, pull.number);
          if (after.head !== signed.head) {
            await this.api.setDraft(repo, pull.node_id, true);
            record('held', `Head moved to ${short(after.head)} while it was marked ready; returned to draft.`);
            continue;
          }
          record('done', 'Marked ready.');
          this.h.recordPrTransition(id, actor, 'pr.ready', `Serve marked ${signed.pr} ready for merge through the company forge account: ` +
            `signed off at head ${short(signed.head)}.`, { pr: signed.pr, head: signed.head });
        } catch (error) {
          const attempts = (retry?.attempts ?? 0) + 1, reason = (error as Error).message.slice(0, 300);
          if (attempts < READY_ATTEMPTS) { this.retries.set(key, { attempts, at: this.clock() + READY_RETRY * attempts }); continue; }
          record('failed', reason);
          this.h.recordPrTransition(id, actor, 'pr.action_failed', `Serve could not mark ${signed.pr} ready for merge: ${reason}`,
            { pr: signed.pr, head: signed.head, error: reason });
        }
      }
    }
  }
}

function view(pull: PullView) {
  return { pr: pull.url, number: pull.number, draft: pull.draft, head: pull.head, branch: pull.head_ref, base: pull.base, title: pull.title };
}
