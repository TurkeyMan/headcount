import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { companyRootKey } from './company.ts';
import { now } from './db.ts';
import { HarnessError, type Harness, type Session } from './harness.ts';
import { projectForgeRepositories } from './forge-config.ts';
import { removeTreeWithin } from './worker-delete.ts';
import { checkGitLink, directory } from './worktree-requests.ts';
import { authorizeQueuedWrite } from './forge-writes.ts';

/**
 * Serve-managed repository mirrors and the worktrees agents make from them in their own session homes.
 *
 * Agents queue operations through the worktree tools; the company's Host runs them, because only Serve holds forge
 * credentials and a tool call cannot wait for Git. Each company keeps one bare mirror per linked repository under
 * `<company home>/mirrors/<owner>/<name>.git` (or `$HARNESS_MIRROR_ROOT/<company key>/`), holding every remote branch under
 * `refs/remotes/origin/*` so agents' local topic branches never collide with remote names.
 *
 * Worktrees share the mirror's metadata, so workers can write its config. Credentials therefore never touch it: Serve fetches
 * from GitHub into a private staging repository (`<root>/.serve/<owner>/<name>.git`) that no worktree links to, rewriting its config to a
 * fixed text after the credential arrives and right before the fetch. The mirror then fetches from staging with no credential,
 * borrowing its objects through alternates, and its base must match staging's.
 */

type Op = {
  id: number; op: 'create' | 'fetch' | 'remove'; staff_id: number; session_id: number; project_id: number; ticket_id: number | null;
  account_id: number; repo_id: string; worktree_id: number | null; name: string | null; branch: string | null;
  force: number; delete_branch: number; cleanup: number; state: 'pending' | 'ready' | 'failed'; result: string | null; error: string | null;
};
export type ManagedWorktree = {
  id: number; staff_id: number; session_id: number; project_id: number; ticket_id: number | null; account_id: number; repo_id: string;
  home: string; path: string; branch: string; base_ref: string; base: string; created_at: string; removed_at: string | null;
};
type LinkedRepo = { repo_id: string; name: string; account_id: number; project_id: number; state: string | null; error: string | null; updated_at: string | null };
type Repo = { account_id: number; repo_id: string; name: string; base: string };
type PushOp = { id: number; staff_id: number; session_id: number; worktree_id: number; args: string };

/** A token for Git reads of one linked repository (or a push, with write), from Serve's own credential store. Throws when there is none. */
export type GitCredentials = (h: Harness, accountId: number, repoId: string, write?: boolean) => Promise<string>;
export type GitRun = (args: readonly string[], options: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number; signal: AbortSignal })
  => Promise<{ status: number | null; stdout: string; stderr: string }>;

const refuse = (why: string): never => { throw new HarnessError(why); };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!\/)(?!.*\/$)(?!.*\.$)(?!.*\.lock(?:\/|$))(?!.*\/\.)[A-Za-z0-9._/-]{1,200}$/;
const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[\w./-]{1,200}$/;
const REPO = /^[A-Za-z0-9-]+\/[\w.-]+$/;
const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const WINDOWS_ALIAS = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
/** Mirror config a worker could set to redirect Serve's credentialed fetch or run a command during Serve's Git calls. */
const UNSAFE_CONFIG = /^(?:url\.|https?\.|credential\.|include\.|includeif\.|protocol\.|filter\.|uploadpack\.|transfer\.|fetch\.|core\.(?:sshcommand|askpass|gitproxy|hookspath|fsmonitor|alternaterefscommand|attributesfile|worktree|excludesfile|gitdir)$|remote\..*\.(?:proxy|proxyauthmethod|uploadpack|receivepack|vcs|url|pushurl|tagopt|promisor|partialclonefilter)$|extensions\.(?!objectformat$))/i;
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
/** Staging's whole config. Rewritten before every credentialed fetch. */
const STAGING_CONFIG = '[core]\n\trepositoryformatversion = 0\n\tbare = true\n[gc]\n\tauto = 0\n';
const FETCH_TIMEOUT = 15 * 60_000, LOCAL_TIMEOUT = 2 * 60_000, PRUNE_EVERY = 60_000, CLONE_RETRY = 5 * 60_000;

const samePath = (a: string, b: string) => companyRootKey(a) === companyRootKey(b);
function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

// ───────────────────────────── tool side: validate and queue ─────────────────────────────

export function callerSession(h: Harness, by: number, sessionId: number | undefined) {
  if (sessionId === undefined) return refuse('Managed worktrees live in a session home. Call this from your active session.');
  const staff = h.staff(by), s = h.session(sessionId);
  if (staff.status !== 'active' || s.staff_id !== by || !['queued', 'running', 'idle'].includes(s.status) || !s.home_dir)
    refuse('Managed worktrees need your active session and its home.');
  return s as Session & { home_dir: string };
}

/** The projects the caller may use: its role's project, any project for a company-wide role, and its open assigned tickets' projects. */
function projectFor(h: Harness, by: number, s: Session, args: { project?: string; ticket?: number }) {
  const roles = s.position_id ? [h.position(s.position_id)] : h.seatsOf(by);
  const ticket = args.ticket !== undefined ? h.ticket(args.ticket) : s.ticket_id ? h.ticket(s.ticket_id) : undefined;
  const openAssigned = ticket && ticket.assignee_id === by && ticket.status !== 'done' && ticket.status !== 'cancelled';
  if (args.ticket !== undefined && !openAssigned) refuse('Name an open ticket assigned to you.');
  const project = args.project !== undefined ? h.project(args.project)
    : ticket?.project_id ? h.project(ticket.project_id)
    : roles.find(role => role.project_id !== null) ? h.project(roles.find(role => role.project_id !== null)!.project_id!)
    : refuse('Name the project whose repository you need.');
  if (project.status !== 'active') refuse('P:' + project.slug + ' is not active.');
  const allowed = roles.some(role => role.project_id === null || role.project_id === project.id)
    || (openAssigned && ticket.project_id === project.id);
  if (!allowed) refuse('Your role and assigned tickets do not cover P:' + project.slug + '.');
  return { project, ticket: openAssigned ? ticket : undefined };
}

function repoFor(h: Harness, project: { id: number; slug: string }, repo: string | undefined): Repo {
  const linked = projectForgeRepositories(h, project.id);
  if (!linked.length) refuse('P:' + project.slug + ' has no linked forge repository. A manager links one under Projects → Forge repositories.');
  if (repo === undefined) {
    if (linked.length > 1) refuse('P:' + project.slug + ' links several repositories. Name one: ' + linked.map(r => r.name).join(', '));
    return linked[0];
  }
  const wanted = repo.trim().toLowerCase();
  return linked.find(r => r.name === wanted || r.repo_id === wanted || r.name.split('/')[1] === wanted)
    ?? refuse('P:' + project.slug + ' does not link ' + repo + '. Linked: ' + linked.map(r => r.name).join(', '));
}

function queued(h: Harness, row: Omit<Op, 'id' | 'state' | 'result' | 'error' | 'cleanup'>) {
  const pending = h.db.get<{ id: number }>(`SELECT id FROM managed_worktree_ops WHERE state='pending' AND op=? AND staff_id=? AND session_id=?
    AND project_id=? AND repo_id=? AND worktree_id IS ? AND name IS ? AND branch IS ? AND force=? AND delete_branch=?`,
  row.op, row.staff_id, row.session_id, row.project_id, row.repo_id, row.worktree_id, row.name, row.branch, row.force, row.delete_branch);
  const id = pending?.id ?? h.db.insert(`INSERT INTO managed_worktree_ops (op,staff_id,session_id,project_id,ticket_id,account_id,repo_id,worktree_id,
    name,branch,force,delete_branch,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, row.op, row.staff_id, row.session_id, row.project_id,
  row.ticket_id, row.account_id, row.repo_id, row.worktree_id, row.name, row.branch, row.force, row.delete_branch, now());
  return { operation: id, status: 'pending' as const, next: `Serve runs this shortly. Read the result with worktree_status(operation=${id}).` };
}

export function checkWorktreeName(name: string) {
  if (!NAME.test(name) || name.endsWith('.') || WINDOWS_ALIAS.test(name) || name.toLowerCase() === '.git' || name.toLowerCase() === 'node_modules')
    refuse('Use a plain folder name for the worktree (letters, digits, ".", "_" or "-"; no paths).');
  return name;
}

export function checkBranch(branch: string) {
  if (!BRANCH.test(branch)) refuse('Use a valid Git branch name.');
  return branch;
}

export function createManagedWorktree(h: Harness, by: number, sessionId: number | undefined,
  args: { project?: string; repo?: string; ticket?: number; name?: string; branch?: string }) {
  return h.db.tx(() => {
    const s = callerSession(h, by, sessionId);
    const { project, ticket } = projectFor(h, by, s, args);
    const repo = repoFor(h, project, args.repo);
    const name = checkWorktreeName(args.name ?? repo.name.split('/')[1]);
    const handle = h.staff(by).handle.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
    const branch = checkBranch(args.branch ?? (ticket ? 'ticket/T-' + ticket.id : handle + '/' + name));
    if (liveIn(h, s.home_dir).some(row => samePath(row.path, join(row.home, name))))
      refuse('You already have a worktree named ' + name + '. Remove it first or choose another name.');
    return queued(h, { op: 'create', staff_id: by, session_id: s.id, project_id: project.id, ticket_id: ticket?.id ?? null,
      account_id: repo.account_id, repo_id: repo.repo_id, worktree_id: null, name, branch, force: 0, delete_branch: 0 });
  });
}

export function fetchManagedWorktree(h: Harness, by: number, sessionId: number | undefined,
  args: { project?: string; repo?: string; ticket?: number; name?: string }) {
  return h.db.tx(() => {
    const s = callerSession(h, by, sessionId);
    const own = args.name === undefined ? undefined : ownWorktree(h, by, s, args.name);
    const { project } = own ? { project: h.project(own.project_id) } : projectFor(h, by, s, args);
    const repo = own ? { account_id: own.account_id, repo_id: own.repo_id } : repoFor(h, project, args.repo);
    return queued(h, { op: 'fetch', staff_id: by, session_id: s.id, project_id: project.id, ticket_id: null,
      account_id: repo.account_id, repo_id: repo.repo_id, worktree_id: own?.id ?? null, name: null, branch: null, force: 0, delete_branch: 0 });
  });
}

/** Live worktrees placed in a session home, whoever made them (homes are shared across a worker's handed-over sessions). */
function liveIn(h: Harness, home: string) {
  return h.db.all<ManagedWorktree>('SELECT * FROM managed_worktrees WHERE removed_at IS NULL').filter(row => samePath(row.home, home));
}

export function ownWorktree(h: Harness, by: number, s: Session & { home_dir: string }, name: string) {
  checkWorktreeName(name);
  return liveIn(h, s.home_dir).find(row => row.staff_id === by && samePath(row.path, join(row.home, name)))
    ?? refuse('You have no managed worktree named ' + name + ' in this session home.');
}

export function removeManagedWorktree(h: Harness, by: number, sessionId: number | undefined,
  args: { name: string; force?: boolean; delete_branch?: boolean }) {
  return h.db.tx(() => {
    const s = callerSession(h, by, sessionId);
    const row = ownWorktree(h, by, s, args.name);
    return queued(h, { op: 'remove', staff_id: by, session_id: s.id, project_id: row.project_id, ticket_id: row.ticket_id,
      account_id: row.account_id, repo_id: row.repo_id, worktree_id: row.id, name: args.name, branch: row.branch,
      force: Number(!!args.force), delete_branch: Number(!!args.delete_branch) });
  });
}

/** A worker's live managed worktrees, so people and later sessions can find the code they are working on. */
export function activeWorktrees(h: Harness, staffId: number) {
  return h.db.all<ManagedWorktree & { repo: string | null; removing: number }>(`SELECT w.*, r.name AS repo,
      EXISTS (SELECT 1 FROM managed_worktree_ops o WHERE o.worktree_id=w.id AND o.op='remove' AND o.state='pending') AS removing
    FROM managed_worktrees w LEFT JOIN forge_account_repositories r ON r.account_id=w.account_id AND r.repo_id=w.repo_id
    WHERE w.staff_id=? AND w.removed_at IS NULL ORDER BY w.id`, staffId).map(row => ({
    name: row.path.split(/[\\/]/).pop()!, repo: row.repo ?? 'repository ' + row.repo_id, branch: row.branch, path: row.path,
    ticket: row.ticket_id === null ? null : 'T-' + row.ticket_id, base_ref: row.base_ref, base: row.base,
    session: 'S-' + row.session_id, state: row.removing ? 'removing' as const : 'active' as const, created_at: row.created_at,
  }));
}

export function managedWorktreeStatus(h: Harness, id: number, by: number) {
  const row = h.db.get<Op>('SELECT * FROM managed_worktree_ops WHERE id=?', id) ?? refuse('No such worktree operation.');
  if (row.staff_id !== by && !h.canManage(h.staff(by))) refuse('Only the requester or a manager can read this result.');
  return { operation: row.id, op: row.op, status: row.state,
    ...(row.state === 'ready' ? JSON.parse(row.result ?? '{}') : row.state === 'failed' ? { error: row.error } : {}) };
}

// ───────────────────────────── Host side: Git ─────────────────────────────

const defaultRun: GitRun = (args, options) => new Promise((resolvePromise, reject) => {
  const child = spawn('git', args, { cwd: options.cwd, env: options.env, windowsHide: true, signal: options.signal,
    timeout: options.timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { if (stdout.length < 1024 * 1024) stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < 64 * 1024) stderr += chunk; });
  child.on('error', reject);
  child.on('close', status => resolvePromise({ status, stdout, stderr }));
});

/** Removes every link inside a directory tree without following any, so a junction's target keeps its files. */
export function unlinkLinksWithin(root: string) {
  const walk = (dir: string) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      let entry;
      try { entry = lstatSync(path); } catch { continue; }
      if (entry.isSymbolicLink()) {
        try { unlinkSync(path); } catch { rmdirSync(path); }
      } else if (entry.isDirectory()) walk(path);
    }
  };
  walk(root);
}

export type ManagedWorktreeOptions = {
  credentials: GitCredentials;
  /** Default: `<company home>/mirrors`; with HARNESS_MIRROR_ROOT, a per-company folder under it. */
  mirrorRoot?: string;
  /** The remote of a GitHub repository. Tests substitute a local one. */
  remoteUrl?: (name: string) => string;
  /** Protocols Serve's fetch may use. Default https only. */
  protocols?: readonly string[];
  run?: GitRun;
  log?: (line: string) => void;
};

export function defaultMirrorRoot(h: Harness, env = process.env) {
  const root = env.HARNESS_MIRROR_ROOT;
  if (root === undefined || root === '') return join(h.context.home, 'mirrors');
  if (!isAbsolute(root)) throw new Error('HARNESS_MIRROR_ROOT must be an absolute directory');
  return join(root, createHash('sha256').update(companyRootKey(h.context.home)).digest('hex').slice(0, 16));
}

export class ManagedWorktrees {
  readonly h: Harness;
  private readonly opts: Required<Omit<ManagedWorktreeOptions, 'mirrorRoot'>> & { mirrorRoot: string };
  private inflight?: Promise<void>;
  private abort = new AbortController();
  private stopped = false;
  /** Mirrors to advance after a merge, by "account:repository". Startup and every fetch refresh them anyway. */
  private readonly stale = new Set<string>();
  private readonly pruneDue = new Set<string>();
  private pruneAt = 0;

  constructor(h: Harness, opts: ManagedWorktreeOptions) {
    this.h = h;
    this.opts = { remoteUrl: name => 'https://github.com/' + name + '.git', protocols: ['https'], run: defaultRun,
      log: line => console.error(line), ...opts, mirrorRoot: opts.mirrorRoot ?? defaultMirrorRoot(h) };
    if (!isAbsolute(this.opts.mirrorRoot)) throw new Error('The mirror root must be an absolute directory');
    for (const root of [h.context.homesDir]) {
      if (inside(resolve(root), resolve(this.opts.mirrorRoot)) || samePath(root, this.opts.mirrorRoot))
        throw new Error('Mirrors must be outside worker homes');
    }
  }

  get mirrorRoot() { return this.opts.mirrorRoot; }
  mirrorPath(repoId: string) { return join(this.opts.mirrorRoot, this.folder(repoId) + '.git'); }
  /** Serve's private fetch repository for a mirror. No worktree links to it, so no worker Git command writes it. */
  stagingPath(repoId: string) { return join(this.opts.mirrorRoot, '.serve', this.folder(repoId) + '.git'); }
  private folder(repoId: string) {
    if (!/^[1-9]\d{0,18}$/.test(repoId)) refuse('Invalid repository ID.');
    return this.h.db.get<{ folder: string }>('SELECT folder FROM forge_repository_folders WHERE repo_id=?', repoId)?.folder ?? repoId;
  }
  /**
   * Name a new mirror's folder after its repository. It keeps that folder if the repository is renamed, since worktrees point
   * into it. The id stays the name of a mirror made before this, and of one whose name is taken or reserved by Windows.
   */
  private nameFolder(repo: Repo) {
    if (existsSync(this.mirrorPath(repo.repo_id)) || existsSync(this.stagingPath(repo.repo_id))) return;
    const folder = repo.name.toLowerCase();
    if (!folder.split('/').some(part => WINDOWS_ALIAS.test(part)))
      this.h.db.run('INSERT OR IGNORE INTO forge_repository_folders (repo_id,folder) VALUES (?,?)', repo.repo_id, folder);
  }

  /** A forge merge was made or observed: fetch this repository's mirror on the next tick, before other queued work, if Serve has one. */
  advance(accountId: number | string, repoId: string) {
    if (/^[1-9]\d{0,18}$/.test(repoId) && existsSync(this.mirrorPath(repoId))) this.stale.add(accountId + ':' + repoId);
  }

  tick(): Promise<void> | undefined {
    if (this.stopped || this.inflight) return;
    this.inflight = this.cycle().catch(error => this.opts.log('[worktrees] ' + (error as Error).message))
      .finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  /** Stops any Git call in flight. An interrupted operation stays pending and runs again after restart. */
  stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    return this.inflight ?? Promise.resolve();
  }

  /**
   * Before a session home is deleted: unlink links inside its managed worktrees, so the recursive delete never reaches a
   * junction's target, and retire their registrations. The next tick prunes the mirrors.
   */
  releaseHome(home: string) {
    for (const row of liveIn(this.h, home)) {
      try { if (existsSync(row.path) && inside(home, row.path)) unlinkLinksWithin(row.path); }
      catch (error) { this.opts.log('[worktrees] could not unlink links in ' + row.path + ': ' + (error as Error).message); }
      this.h.db.run('UPDATE managed_worktrees SET removed_at=? WHERE id=? AND removed_at IS NULL', now(), row.id);
      this.pruneDue.add(row.repo_id);
    }
  }

  private async cycle() {
    const next = [...this.stale][0];
    if (next) {
      this.stale.delete(next);
      const [account, repo] = next.split(':');
      try { await this.sync(Number(account), repo); }
      catch (error) { this.opts.log('[worktrees] mirror ' + repo + ' did not advance: ' + (error as Error).message); }
      return;
    }
    const op = this.h.db.get<Op>("SELECT * FROM managed_worktree_ops WHERE state='pending' ORDER BY id LIMIT 1");
    if (op) {
      try {
        const result = await this.run(op);
        this.h.db.run("UPDATE managed_worktree_ops SET state='ready', result=?, finished_at=? WHERE id=? AND state='pending'",
          JSON.stringify(result), now(), op.id);
      } catch (error) {
        if (this.stopped) return;   // interrupted by shutdown: retried after restart
        this.h.db.run("UPDATE managed_worktree_ops SET state='failed', error=?, finished_at=? WHERE id=? AND state='pending'",
          (error as Error).message.slice(0, 2000), now(), op.id);
      }
      return;
    }
    const push = this.h.db.get<PushOp>("SELECT * FROM forge_write_ops WHERE state='pending' AND op='push' ORDER BY id LIMIT 1");
    if (push) {
      try {
        const result = await this.push(push);
        this.h.db.run("UPDATE forge_write_ops SET state='ready', result=?, finished_at=? WHERE id=? AND state='pending'",
          JSON.stringify(result), now(), push.id);
      } catch (error) {
        if (this.stopped) return;   // interrupted by shutdown: retried after restart
        this.h.db.run("UPDATE forge_write_ops SET state='failed', error=?, finished_at=? WHERE id=? AND state='pending'",
          (error as Error).message.slice(0, 2000), now(), push.id);
      }
      return;
    }
    if (Date.now() >= this.pruneAt || this.pruneDue.size) await this.prune();
    const clone = this.cloneDue();
    if (clone) await this.clone(clone);
  }

  /** The next linked repository without a finished clone. A failed one waits CLONE_RETRY. */
  private cloneDue() {
    return this.h.db.all<LinkedRepo>(`SELECT r.repo_id, r.name, MIN(p.account_id) account_id, MIN(p.project_id) project_id, c.state, c.error, c.updated_at
      FROM forge_project_repositories p JOIN forge_account_repositories r USING (account_id,repo_id) JOIN forge_accounts a ON a.id=p.account_id
      LEFT JOIN forge_repository_clones c ON c.repo_id=p.repo_id WHERE a.state<>'disconnected' GROUP BY p.repo_id ORDER BY p.rowid`)
      .find(row => row.state === 'ready' ? !existsSync(this.mirrorPath(row.repo_id))
        : row.state !== 'failed' || Date.now() - Date.parse(row.updated_at!) >= CLONE_RETRY);
  }

  /** Clone a linked repository before anyone needs it, and tell the managers once if it fails and once when it recovers. */
  private async clone(repo: LinkedRepo) {
    const record = (state: 'cloning' | 'ready' | 'failed', error: string | null) =>
      this.h.db.run(`INSERT INTO forge_repository_clones (repo_id,state,error,updated_at) VALUES (?,?,?,?)
        ON CONFLICT(repo_id) DO UPDATE SET state=excluded.state,error=excluded.error,updated_at=excluded.updated_at`, repo.repo_id, state, error, now());
    const tell = (type: string, summary: string, urgent: boolean) => this.h.emit({ type, entity: ['project', repo.project_id], project_id: repo.project_id,
      summary, urgent, notify: this.h.staffList().filter(s => s.status !== 'retired' && this.h.canManage(s)).map(s => s.id) });
    record('cloning', repo.error);
    try { await this.sync(repo.account_id, repo.repo_id, repo.project_id); }
    catch (error) {
      if (this.stopped) return;   // interrupted by shutdown: cloned after restart
      const reason = (error as Error).message.slice(0, 2000);
      record('failed', reason);
      this.opts.log('[worktrees] could not clone ' + repo.name + ': ' + reason);
      if (reason !== repo.error) tell('forge.clone_failed', 'Could not clone ' + repo.name + ': ' + reason
        + ' Agents cannot get worktrees for it until this is fixed. Serve retries every 5 minutes, or now if you save the project link again.', true);
      return;
    }
    record('ready', null);
    if (repo.error) tell('forge.clone_recovered', 'Cloned ' + repo.name + '. The earlier failure is resolved.', false);
  }

  /** Retire registrations whose worktree directory is gone (deleted homes and workers) and prune those mirrors. */
  private async prune() {
    this.pruneAt = Date.now() + PRUNE_EVERY;
    for (const row of this.h.db.all<ManagedWorktree>('SELECT * FROM managed_worktrees WHERE removed_at IS NULL')) {
      if (existsSync(join(row.path, '.git'))) continue;
      this.h.db.run('UPDATE managed_worktrees SET removed_at=? WHERE id=? AND removed_at IS NULL', now(), row.id);
      this.pruneDue.add(row.repo_id);
    }
    for (const repo of [...this.pruneDue]) {
      this.pruneDue.delete(repo);
      const mirror = this.mirrorPath(repo);
      if (existsSync(mirror)) await this.git(['--git-dir=' + mirror, 'worktree', 'prune'], LOCAL_TIMEOUT).catch(error =>
        this.opts.log('[worktrees] prune of ' + repo + ' failed: ' + (error as Error).message));
    }
  }

  private env(protocols: readonly string[], extra: Record<string, string> = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|HARNESS_)|^SSH_ASKPASS$/i.test(key)));
    return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullDevice, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: protocols.join(':') || 'none', GIT_ASKPASS: '', ...extra };
  }

  private async git(args: readonly string[], timeout: number, options: { cwd?: string; token?: string; protocols?: readonly string[]; push?: boolean } = {}) {
    const header: Record<string, string> = options.token === undefined ? {} : { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from('x-access-token:' + options.token).toString('base64') };
    const out = await this.opts.run(['-c', 'core.hooksPath=' + nullDevice, '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
      '-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'core.longpaths=true', ...args],
    { cwd: options.cwd, env: this.env(options.protocols ?? (options.token === undefined ? [] : this.opts.protocols), header),
      timeout, signal: this.abort.signal });
    if (out.status !== 0) {
      let detail = out.stderr.trim().slice(0, 600);
      if (options.token) detail = detail.split(options.token).join('[token]');
      if (options.push && /non-fast-forward|fetch first|stale info/i.test(detail))
        detail += ' GitHub has commits this push would drop. Run worktree_fetch, rebase onto origin/<branch>, and push again; use force_with_lease only to replace your own earlier push.';
      else if (/\b(?:403|404|401)\b|Authentication failed|not found|could not read Username|denied/i.test(detail) && options.token !== undefined)
        detail += options.push ? ' GitHub refused the push. The connected token needs Contents: Read and write on this repository.'
          : ' GitHub refused the read. The connected account needs Contents: Read on this repository.';
      refuse('Git ' + args.filter(arg => !arg.startsWith('-')).slice(0, 2).join(' ') + ' failed: ' + (detail || 'exit ' + out.status));
    }
    return out.stdout;
  }

  /** The base is the project link's. The account's copy of GitHub's default branch can be stale, so it serves only an unlinked repository. */
  private repo(accountId: number, repoId: string, projectId: number | null): Repo {
    return this.h.db.get<Repo>(`SELECT r.account_id, r.repo_id, r.name, COALESCE((SELECT p.base FROM forge_project_repositories p
        WHERE p.account_id=r.account_id AND p.repo_id=r.repo_id ORDER BY p.project_id IS ? DESC, p.project_id LIMIT 1), r.base) base
      FROM forge_account_repositories r
      JOIN forge_accounts a ON a.id=r.account_id WHERE r.account_id=? AND r.repo_id=? AND a.state<>'disconnected'`, projectId, accountId, repoId)
      ?? refuse('The repository is no longer available through a connected forge account.');
  }

  /** Worker-writable mirror config must not redirect Serve's local fetch from staging or run a command in Serve's Git calls. */
  private async checkMirror(mirror: string) {
    const real = directory(mirror).path;
    const config = join(real, 'config');
    const entry = lstatSync(config);
    if (!entry.isFile() || entry.size > 256 * 1024) refuse('The repository mirror config is not a plain file.');
    for (const extra of ['config.worktree', 'commondir']) if (existsSync(join(real, extra))) refuse('The repository mirror has unexpected Git metadata: ' + extra);
    const keys = (await this.git(['config', '--file', config, '--null', '--name-only', '--list'], LOCAL_TIMEOUT))
      .split('\0').filter(Boolean);
    const unsafe = keys.filter(key => UNSAFE_CONFIG.test(key));
    if (unsafe.length) refuse('The repository mirror config has settings Serve will not fetch through: ' + [...new Set(unsafe)].join(', ')
      + '. A manager removes them from ' + config + '.');
    return real;
  }

  /** Create a bare repository at path atomically, via a partial directory renamed into place. */
  private async initBare(path: string, within: string, configure: (partial: string) => Promise<void> | void) {
    const partial = path + '.init-' + process.pid;
    removeTreeWithin(partial, within);
    await this.git(['init', '--bare', '--quiet', partial], LOCAL_TIMEOUT);
    await configure(partial);
    renameSync(partial, path);
  }

  /**
   * Make staging's metadata Serve's again: a fixed config (no remotes, helpers, includes or redirects; no automatic gc, so the
   * mirror's borrowed objects stay), and none of the files that could point Git elsewhere. Run right before each credentialed fetch.
   */
  private trustStaging(staging: string) {
    const real = directory(staging).path;
    for (const extra of ['config.worktree', 'commondir', 'worktrees', join('objects', 'info', 'alternates'), join('objects', 'info', 'http-alternates')])
      rmSync(join(real, extra), { recursive: true, force: true });
    const config = join(real, 'config'), temporary = config + '.serve-' + process.pid;
    writeFileSync(temporary, STAGING_CONFIG, { mode: 0o600 });
    renameSync(temporary, config);
    return real;
  }

  /**
   * Keep file access to Serve's staging folder to Serve's own account: on POSIX it must be owned by Serve's user with mode
   * 0700; on Windows it carries an explicit ACL for Serve's account only, with inheritance removed, which also denies
   * restricted-token (Confined) workers. Processes running unconfined as Serve's own OS account can still write there, and a
   * worker folder grant that covers it is allowed.
   */
  private async isolate(serve: string) {
    const real = directory(serve).path;
    if (process.platform === 'win32') return this.windowsAcl(real);
    const own = () => { const entry = lstatSync(real); return entry.uid === process.getuid!() && (entry.mode & 0o077) === 0; };
    if (!own()) { try { chmodSync(real, 0o700); } catch { /* checked below */ } }
    if (!own()) refuse('Serve will not fetch with credentials: ' + real + ' must be owned by Serve\'s user with mode 0700.');
  }

  private aclVerified = new Set<string>();
  private aclOwner?: { account: string; sid: string };
  private async windowsAcl(dir: string) {
    // System32 by absolute path: a worker's PATH (Git Bash, for one) can shadow whoami and icacls.
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    const run = (file: string, args: string[]) => new Promise<string>((resolvePromise, reject) =>
      execFile(join(system, file + '.exe'), args, { windowsHide: true, timeout: 30_000, signal: this.abort.signal }, (error, stdout) =>
        error ? reject(error) : resolvePromise(stdout)));
    const entries = async () => (await run('icacls', [dir])).split(/\r?\n/)
      .map((line, i) => (i === 0 ? line.slice(dir.length) : line).trim()).filter(line => /:\(/.test(line));
    const principal = (ace: string) => ace.slice(0, ace.indexOf(':(')).toLowerCase();
    try {
      if (!this.aclOwner) {
        const [, account, sid] = /^"([^"]+)","(S-1-[\d-]+)"/.exec((await run('whoami', ['/user', '/fo', 'csv', '/nh'])).trim()) ?? [];
        if (!account || !sid) throw new Error('no account SID');
        this.aclOwner = { account, sid };
      }
      const { account, sid } = this.aclOwner;
      const serve = (ace: string) => [account.toLowerCase(), sid.toLowerCase()].includes(principal(ace));
      // Exactly one explicit, inheritable allow entry: Serve's own account (by name or SID) with full control. Anything else,
      // including another principal's single entry, reduced rights, a deny entry or an inherited entry, is repaired or refused.
      const isolated = (aces: string[]) => aces.length === 1 && serve(aces[0]) && aces[0].slice(aces[0].indexOf(':(') + 1) === '(OI)(CI)(F)';
      if (this.aclVerified.has(dir) && isolated(await entries())) return;
      // Serve's own entries are replaced outright: /grant:r leaves ones with other inheritance flags, and deny entries, in place.
      await run('icacls', [dir, '/inheritance:r', '/q']);
      await run('icacls', [dir, '/remove', '*' + sid, '/q']);
      await run('icacls', [dir, '/grant:r', '*' + sid + ':(OI)(CI)F', '/q']);
      // Explicit entries for anyone else (added later by hand or by a worker) are removed; Serve's own stays.
      for (const ace of await entries()) {
        if (!serve(ace)) await run('icacls', [dir, '/remove', ace.slice(0, ace.indexOf(':(')), '/q']).catch(() => {});
      }
      const aces = await entries();
      if (!isolated(aces)) throw new Error('unexpected entries remain: ' + aces.join('; '));
      this.aclVerified.add(dir);
    } catch (error) {
      if (this.stopped) throw error;
      this.aclVerified.delete(dir);
      refuse('Serve will not fetch with credentials: it could not restrict ' + dir + ' to its own account (' + (error as Error).message + ').');
    }
  }

  /** Fetch every remote branch into staging with the forge credential, then into the mirror from staging. One operation at a time. */
  private async sync(accountId: number, repoId: string, projectId: number | null = null) {
    const repo = this.repo(accountId, repoId, projectId);
    if (!REPO.test(repo.name) || !REF.test(repo.base)) refuse('The linked repository has an invalid name or base.');
    this.nameFolder(repo);
    const serve = join(this.opts.mirrorRoot, '.serve'), staging = this.stagingPath(repoId);
    mkdirSync(serve, { recursive: true, mode: 0o700 });
    await this.isolate(serve);
    mkdirSync(dirname(staging), { recursive: true, mode: 0o700 });
    if (!existsSync(staging)) await this.initBare(staging, serve, () => {});
    const token = await this.opts.credentials(this.h, accountId, repoId);
    if (!token) refuse('Serve has no credential for this repository. Reconnect the forge account.');
    // After the credential wait, so nothing written to staging meanwhile reaches the fetch. Explicit URL and refspec.
    await this.isolate(serve);
    const trusted = this.trustStaging(staging);
    await this.git(['--git-dir=' + trusted, 'fetch', '--quiet', '--prune', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--end-of-options', this.opts.remoteUrl(repo.name), '+refs/heads/*:refs/remotes/origin/*'], FETCH_TIMEOUT, { token });
    const branches = (await this.git(['--git-dir=' + trusted, 'for-each-ref', '--format=%(objectname) %(refname)',
      'refs/remotes/origin/'], LOCAL_TIMEOUT)).split('\n').filter(Boolean);
    if (!branches.length) refuse(repo.name + ' has no branches on GitHub yet. Push a first commit to ' + repo.base + '.');
    const base = branches.find(line => line.endsWith(' refs/remotes/origin/' + repo.base))?.split(' ')[0] ?? '';
    if (!OID.test(base)) refuse(repo.name + ' has no branch named ' + repo.base + ' on GitHub. Correct the base branch on the project\'s repository link.');

    return this.updateMirror(trusted, repo, base);
  }

  /** The worker-facing mirror takes origin/* from staging, with no credential. Its base must then equal staging's. */
  private async updateMirror(trusted: string, repo: Repo, base: string) {
    const mirror = this.mirrorPath(repo.repo_id);
    mkdirSync(dirname(mirror), { recursive: true });
    if (!existsSync(mirror)) await this.initBare(mirror, this.opts.mirrorRoot, partial =>
      writeFileSync(join(partial, 'objects', 'info', 'alternates'), join(trusted, 'objects') + '\n'));
    const real = await this.checkMirror(mirror);
    await this.git(['--git-dir=' + real, 'fetch', '--quiet', '--prune', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--end-of-options', trusted, '+refs/remotes/origin/*:refs/remotes/origin/*'], LOCAL_TIMEOUT, { protocols: ['file'] });
    const mirrored = (await this.git(['--git-dir=' + real, 'rev-parse', '--verify', '--end-of-options',
      'refs/remotes/origin/' + repo.base + '^{commit}'], LOCAL_TIMEOUT)).trim();
    if (mirrored !== base) refuse('The repository mirror did not take the fetched base. A manager checks ' + real + '.');
    return { mirror: real, repo, base, staging: trusted };
  }

  /** The op's session must still be active with the same home, which must be a canonical directory directly in the homes folder. */
  private home(op: Op) {
    const s = this.h.session(op.session_id), staff = this.h.staff(op.staff_id);
    if (staff.status !== 'active' || s.staff_id !== op.staff_id || !['queued', 'running', 'idle'].includes(s.status) || !s.home_dir)
      refuse('The requesting session is no longer active.');
    const home = directory(s.home_dir!).path, homes = directory(this.h.context.homesDir).path;
    if (!samePath(dirname(home), homes)) refuse('The session home is not a Serve worker home.');
    return home;
  }

  /** A retired worker's home, for retirement cleanup: null once it is gone, else canonical and directly in the homes folder. */
  private retiredHome(op: Op, row: ManagedWorktree) {
    if (this.h.staff(op.staff_id).status !== 'retired' || row.staff_id !== op.staff_id) refuse('Retirement cleanup applies to retired workers only.');
    if (!existsSync(row.home)) return null;
    const home = directory(row.home).path, homes = directory(this.h.context.homesDir).path;
    if (!samePath(dirname(home), homes)) refuse('The worktree home is not a Serve worker home.');
    return home;
  }

  private worktreeList(mirror: string) {
    return this.git(['--git-dir=' + mirror, 'worktree', 'list', '--porcelain', '-z'], LOCAL_TIMEOUT).then(out =>
      out.split('\0\0').map(record => record.split('\0')));
  }

  private async run(op: Op): Promise<Record<string, unknown>> {
    if (op.op === 'fetch') {
      const { repo, base } = await this.sync(op.account_id, op.repo_id, op.project_id);
      return { repo: repo.name, base_ref: 'origin/' + repo.base, base, fetched_at: now(),
        next: 'In your worktree, origin/* now matches GitHub. Rebase or diff against origin/' + repo.base + '.' };
    }
    if (op.op === 'remove') return this.remove(op);
    return this.create(op);
  }

  private async create(op: Op) {
    const home = this.home(op);
    const { mirror, repo, base } = await this.sync(op.account_id, op.repo_id, op.project_id);
    const name = checkWorktreeName(op.name!), branch = checkBranch(op.branch!);
    await this.git(['check-ref-format', '--branch', branch], LOCAL_TIMEOUT);
    const path = join(home, name);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink()))
      refuse('The destination ' + path + ' already exists and is not a plain directory.');
    const target = directory(path, true);
    if (!samePath(target.path, path)) refuse('The destination resolves elsewhere.');
    const registered = (await this.worktreeList(mirror)).find(fields => fields[0]?.startsWith('worktree ') && samePath(fields[0].slice(9), path));
    let reused = false;
    if (registered) {
      // A restart interrupted this create after Git finished it: adopt it if it is the same branch.
      if (!registered.includes('branch refs/heads/' + branch)) refuse('The destination is registered for a different branch.');
      reused = true;
    } else {
      if (target.exists && readdirSync(target.path).length) refuse('The destination ' + path + ' already exists and is not empty.');
      const exists = (await this.opts.run(['--git-dir=' + mirror, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + branch],
        { env: this.env([]), timeout: LOCAL_TIMEOUT, signal: this.abort.signal })).status === 0;
      await this.git(['--git-dir=' + mirror, 'worktree', 'add', '--quiet', ...(exists ? [] : ['--no-track', '-b', branch]), '--', path,
        ...(exists ? [branch] : [base])], LOCAL_TIMEOUT);
      reused = exists;
    }
    checkGitLink(mirror, directory(path).path);
    const head = (await this.git(['-C', path, 'rev-parse', 'HEAD'], LOCAL_TIMEOUT)).trim();
    const id = this.h.db.tx(() => {
      const live = this.h.db.get<{ id: number }>('SELECT id FROM managed_worktrees WHERE removed_at IS NULL AND path=?', path);
      if (live) return live.id;
      return this.h.db.insert(`INSERT INTO managed_worktrees (staff_id,session_id,project_id,ticket_id,account_id,repo_id,home,path,branch,
        base_ref,base,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, op.staff_id, op.session_id, op.project_id, op.ticket_id,
      op.account_id, op.repo_id, home, path, branch, 'origin/' + repo.base, base, now());
    });
    this.h.db.run('UPDATE managed_worktree_ops SET worktree_id=? WHERE id=?', id, op.id);
    return { name, path, repo: repo.name, branch, existing_branch: reused, base_ref: 'origin/' + repo.base, base, head,
      next: 'Work in ' + path + '. Use worktree_fetch to refresh origin/*, and worktree_remove(name="' + name + '") when done.' };
  }

  /**
   * worktree_push: publish the branch checked out in the caller's own worktree to GitHub under the same name. The commits go
   * from the mirror into staging with no credential; only staging, with its config rewritten, pushes with the token. Base
   * branches, detached HEADs and branches of other workers' worktrees are refused. A plain push must fast-forward GitHub's
   * branch; force_with_lease replaces it only if it still matches what Serve fetched just before.
   */
  private async push(op: PushOp) {
    const row = this.h.db.get<ManagedWorktree>('SELECT * FROM managed_worktrees WHERE id=?', op.worktree_id) ?? refuse('No such managed worktree.');
    if (row.removed_at !== null || row.staff_id !== op.staff_id) refuse('Only the owner of a live managed worktree can push it.');
    authorizeQueuedWrite(this.h, { ...op, op: 'push', project_id: row.project_id, account_id: row.account_id, repo_id: row.repo_id, pr_number: null });
    const home = this.home({ session_id: op.session_id, staff_id: op.staff_id } as Op);
    if (!samePath(home, row.home) || !inside(home, row.path) || !existsSync(row.path))
      refuse('Push from the session home that holds the worktree.');
    const force = !!JSON.parse(op.args || '{}').force_with_lease;
    // A credentialed fetch first, so the fast-forward rule and the lease compare against GitHub as it is now.
    const { mirror, repo, base, staging } = await this.sync(row.account_id, row.repo_id, row.project_id);
    checkGitLink(mirror, directory(row.path).path);
    const listed = (await this.worktreeList(mirror)).find(fields => fields[0]?.startsWith('worktree ') && samePath(fields[0].slice(9), row.path));
    if (!listed) refuse('The worktree is not registered with the repository mirror.');
    const ref = listed!.find(field => field.startsWith('branch '))?.slice(7);
    if (!ref?.startsWith('refs/heads/')) refuse('The worktree has a detached HEAD. Check out a topic branch, commit, and push again.');
    const branch = checkBranch(ref!.slice('refs/heads/'.length));
    const protectedNames = new Set(['master', 'main', repo.base, ...this.h.db.all<{ base: string }>(
      'SELECT base FROM forge_project_repositories WHERE repo_id=?', row.repo_id).map(binding => binding.base)].map(name => name.toLowerCase()));
    if (protectedNames.has(branch.toLowerCase())) refuse('worktree_push never pushes a base branch (' + branch + '). Check out a topic branch.');
    if (this.h.db.get('SELECT 1 FROM managed_worktrees WHERE removed_at IS NULL AND repo_id=? AND branch=? AND staff_id<>?', row.repo_id, branch, op.staff_id))
      refuse('The branch ' + branch + ' belongs to another worker\'s worktree. Push your own topic branch.');
    const head = (await this.git(['--git-dir=' + mirror, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], LOCAL_TIMEOUT)).trim();
    if (!OID.test(head)) refuse('The branch ' + branch + ' has no commit.');
    // The commits into staging, from the mirror, with no credential.
    await this.git(['--git-dir=' + staging, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--end-of-options', mirror, '+' + ref + ':refs/serve/push'], LOCAL_TIMEOUT, { protocols: ['file'] });
    const staged = (await this.git(['--git-dir=' + staging, 'rev-parse', '--verify', '--end-of-options', 'refs/serve/push^{commit}'], LOCAL_TIMEOUT)).trim();
    if (staged !== head) refuse('The branch moved while it was being pushed. Push again.');
    const remote = await this.opts.run(['--git-dir=' + staging, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/' + branch],
      { env: this.env([]), timeout: LOCAL_TIMEOUT, signal: this.abort.signal });
    const previous = remote.status === 0 ? remote.stdout.trim() : '';
    // Again after the fetch: a binding or role revoked meanwhile stops the push before the write credential is used.
    authorizeQueuedWrite(this.h, { ...op, op: 'push', project_id: row.project_id, account_id: row.account_id, repo_id: row.repo_id, pr_number: null });
    const token = await this.opts.credentials(this.h, row.account_id, row.repo_id, true);
    if (!token) refuse('Serve has no write credential for this repository.');
    await this.isolate(join(this.opts.mirrorRoot, '.serve'));
    const trusted = this.trustStaging(staging);
    await this.git(['--git-dir=' + trusted, 'push', '--quiet', '--no-verify', ...(force ? ['--force-with-lease=refs/heads/' + branch + ':' + previous] : []),
      '--end-of-options', this.opts.remoteUrl(repo.name), head + ':refs/heads/' + branch], FETCH_TIMEOUT, { token, push: true });
    await this.git(['--git-dir=' + trusted, 'update-ref', 'refs/remotes/origin/' + branch, head], LOCAL_TIMEOUT);
    await this.git(['--git-dir=' + trusted, 'update-ref', '-d', 'refs/serve/push'], LOCAL_TIMEOUT);
    await this.updateMirror(trusted, repo, base);
    this.h.db.run('UPDATE managed_worktrees SET pushed_branch=?, pushed_head=? WHERE id=?', branch, head, row.id);
    return { name: row.path.split(/[\\/]/).pop(), repo: repo.name, branch, head, previous: previous || null, forced: force && !!previous,
      next: 'origin/' + branch + ' now matches GitHub. Create a pull request with pr_create(name="' + row.path.split(/[\\/]/).pop() + '").' };
  }

  private async remove(op: Op) {
    const row = this.h.db.get<ManagedWorktree>('SELECT * FROM managed_worktrees WHERE id=?', op.worktree_id)
      ?? refuse('No such managed worktree.');
    const mirror = this.mirrorPath(row.repo_id);
    if (row.removed_at === null) {
      const home = op.cleanup ? this.retiredHome(op, row) : this.home(op);
      if (home && (!samePath(home, row.home) || row.staff_id !== op.staff_id || !inside(home, row.path) || !samePath(dirname(row.path), home)))
        refuse('Only the worktree owner can remove it from their own session home.');
      if (home && existsSync(row.path)) {
        const real = directory(row.path).path;
        checkGitLink(await this.checkMirror(mirror), real);
        if (!op.force || op.cleanup) {
          const dirty = (await this.git(['-C', real, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules'], LOCAL_TIMEOUT)).trim();
          if (dirty) refuse('The worktree has uncommitted or untracked changes. Commit or discard them, or remove with force=true.');
        }
        // Links first, never followed: a node_modules junction into another checkout keeps its packages.
        unlinkLinksWithin(real);
        removeTreeWithin(real, home);
      }
      this.h.db.run('UPDATE managed_worktrees SET removed_at=? WHERE id=? AND removed_at IS NULL', now(), row.id);
    }
    if (existsSync(mirror)) await this.git(['--git-dir=' + mirror, 'worktree', 'prune'], LOCAL_TIMEOUT);
    let branchDeleted = false;
    if (op.delete_branch && existsSync(mirror)) {
      const used = (await this.worktreeList(mirror)).some(fields => fields.includes('branch refs/heads/' + row.branch));
      // Retirement keeps a branch whose tip is not on any remote branch: it may be the only copy of that work.
      const published = !op.cleanup || (await this.git(['--git-dir=' + mirror, 'for-each-ref', '--count=1', '--contains',
        'refs/heads/' + row.branch, 'refs/remotes/origin/'], LOCAL_TIMEOUT).catch(() => '')).trim() !== '';
      if (!used && published) {
        const out = await this.opts.run(['--git-dir=' + mirror, 'branch', '-D', '--', row.branch],
          { env: this.env([]), timeout: LOCAL_TIMEOUT, signal: this.abort.signal });
        branchDeleted = out.status === 0;
      }
    }
    return { name: op.name, path: row.path, removed: true, branch: row.branch, branch_deleted: branchDeleted };
  }
}
