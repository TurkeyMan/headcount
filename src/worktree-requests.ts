import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { companyRootKey } from './company.ts';
import { now } from './db.ts';
import { HarnessError } from './harness.ts';
import type { Harness } from './harness.ts';
import { hostState } from './host-control.ts';
import { containsPath } from './worker-workdirs.ts';

const bindingSchema = z.object({
  company: z.string().min(1), project: z.string().min(1), repo: z.string().min(1),
  base: z.string().regex(/^refs\/(?:heads|remotes)\/[A-Za-z0-9._/-]+$/),
  destinations: z.array(z.string().min(1)).min(1).max(64),
}).strict();
type Binding = z.infer<typeof bindingSchema>;
type Request = {
  id: number; company_id: string; ticket_id: number; project_id: number; staff_id: number; session_id: number | null;
  requested_path: string; path: string | null; repo: string | null; base_ref: string | null; base: string | null;
  state: 'pending' | 'ready' | 'failed'; reused: number; error: string | null;
};

const refuse = (why: string): never => { throw new HarnessError(why); };
const samePath = (a: string, b: string) => companyRootKey(a) === companyRootKey(b);
const topic = (ticket: number) => 'ticket/T-' + ticket;

export function directory(path: string, allowMissing = false) {
  const resolved = resolve(path), root = parse(resolved).root;
  const parts = relative(root, resolved).split(sep).filter(Boolean);
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    let entry;
    try { entry = lstatSync(current); }
    catch (error) {
      if (allowMissing && i === parts.length - 1 && (error as NodeJS.ErrnoException).code === 'ENOENT')
        return { path: join(realpathSync.native(dirname(current)), part), exists: false };
      return refuse('Directory is inaccessible: ' + current);
    }
    if (!entry.isDirectory() || entry.isSymbolicLink()) refuse('Use a directory without symlinks or junctions: ' + current);
  }
  const actual = realpathSync.native(resolved);
  if (!samePath(actual, resolved)) refuse('Use the canonical directory path: ' + actual);
  return { path: actual, exists: true };
}

function requestedPath(path: string) {
  const root = parse(path).root;
  if (!isAbsolute(path) || /[\x00-\x1f]/.test(path)
    || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]$/.test(root)))
    refuse('Use an absolute local directory path.');
  for (const part of path.slice(root.length).split(process.platform === 'win32' ? /[\\/]/ : /\//)) {
    if (part === '.' || part === '..' || part.toLowerCase() === '.git'
      || (process.platform === 'win32' && (/[:<>|"*?]|[ .]$/.test(part)
        || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))))
      refuse('Use a directory path without traversal, Git metadata, or Windows aliases.');
  }
  return resolve(path);
}

function authority(h: Harness, ticket: number, by: number, sessionId: number | null) {
  const t = h.ticket(ticket), staff = h.staff(by);
  if (t.status === 'done' || t.status === 'cancelled') refuse('The ticket is closed.');
  if (staff.status !== 'active' || (t.assignee_id !== by && !h.canManage(staff)))
    refuse('Only the active ticket assignee or a manager can request its worktree.');
  if (sessionId === null ? staff.kind === 'agent' : h.activeSession(by)?.id !== sessionId)
    refuse('Request a worktree from your active session.');
  return t;
}

function projectKey(h: Harness, project: number | null) {
  return project === null ? null : h.project(project).slug;
}

function presentation(row: Request) {
  return { request: row.id, status: row.state, ...(row.state === 'ready' ? {
    path: row.path, branch: topic(row.ticket_id), base_ref: row.base_ref, base: row.base, reused: !!row.reused,
  } : row.state === 'failed' ? { error: row.error } : {}) };
}

export function requestWorktree(h: Harness, ticket: number, by: number, session: number | undefined, path: string) {
  const destination = requestedPath(path);
  return h.db.tx(() => {
    const projectId = authority(h, ticket, by, session ?? null).project_id
      ?? refuse('The ticket must belong to a project with a configured worktree repository.');
    const projects = hostState(h.context)?.worktreeProjects;
    if (!Array.isArray(projects) || !projects.includes(h.project(projectId).slug))
      refuse('Primary Serve has no configured worktree repository for this ticket project.');
    const pending = h.db.get<Request>("SELECT * FROM worktree_requests WHERE company_id=? AND ticket_id=? AND project_id=? AND staff_id=? AND session_id IS ? AND requested_path=? AND state='pending'",
      h.context.id, ticket, projectId, by, session ?? null, destination);
    if (pending) return presentation(pending);
    const id = h.db.insert('INSERT INTO worktree_requests (company_id,ticket_id,project_id,staff_id,session_id,requested_path,created_at) VALUES (?,?,?,?,?,?,?)',
      h.context.id, ticket, projectId, by, session ?? null, destination, now());
    return { request: id, status: 'pending' as const };
  });
}

export function worktreeStatus(h: Harness, id: number, by: number) {
  const row = h.db.get<Request>('SELECT * FROM worktree_requests WHERE id=? AND company_id=?', id, h.context.id)
    ?? refuse('No such worktree request.');
  if (row.staff_id !== by && !h.canManage(h.staff(by))) refuse('Only the requester or a manager can read this result.');
  return presentation(row);
}

function git(repo: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const out = spawnSync('git', ['-c', 'core.hooksPath=' + nullDevice, '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never', ...args], {
    cwd: repo, encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 256 * 1024,
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullDevice, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
  });
  if (out.error || out.status !== 0)
    refuse('Git ' + args.slice(0, 2).join(' ') + ' failed: ' + (out.error?.message ?? out.stderr.trim().slice(0, 600)));
  return out.stdout;
}

function protect(path: string, roots: readonly string[]) {
  if (roots.some(root => containsPath(root, path) || containsPath(path, root)))
    refuse('The path overlaps protected Serve data, its checkout, or the backing repository.');
}

function liveDirectory(path: string): string[] {
  try { return [directory(requestedPath(path)).path]; }
  catch { return []; }
}

function registeredWorktree(repo: string, destination: string) {
  return git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    .map(record => record.split('\0'))
    .find(fields => fields[0]?.startsWith('worktree ') && samePath(fields[0].slice(9), destination));
}

export function checkGitLink(common: string, destination: string) {
  const dotGit = join(destination, '.git');
  const entry = lstatSync(dotGit);
  if (!entry.isFile() || entry.size > 4096) refuse('The existing directory has unrelated Git metadata.');
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(dotGit, 'utf8'));
  if (!match) return refuse('The existing directory has unrelated Git metadata.');
  const metadata = directory(resolve(destination, match[1])).path;
  if (!samePath(dirname(metadata), join(common, 'worktrees')))
    refuse('The existing worktree points to a different backing repository.');
  const backlink = resolve(metadata, readFileSync(join(metadata, 'gitdir'), 'utf8').trim());
  if (!samePath(backlink, dotGit)) refuse('The existing worktree metadata points elsewhere.');
}

export class WorktreeQueue {
  private readonly bindings = new Map<string, Binding>();
  private readonly h: Harness;
  private readonly protectedRoots: readonly string[];

  constructor(h: Harness, protectedRoots: readonly string[], raw: string) {
    this.h = h;
    this.protectedRoots = protectedRoots;
    for (const binding of z.array(bindingSchema).max(100).parse(JSON.parse(raw))) {
      if (binding.company !== h.context.id) continue;
      if (this.bindings.has(binding.project)) refuse('Duplicate worktree repository for project ' + binding.project);
      const repo = directory(requestedPath(binding.repo)).path;
      protect(repo, protectedRoots);
      const destinations = binding.destinations.map(path => {
        const root = directory(requestedPath(path)).path;
        protect(root, [...protectedRoots, repo]);
        return root;
      });
      this.bindings.set(binding.project, { ...binding, repo, destinations });
    }
  }

  projects() { return [...this.bindings.keys()]; }

  private inspect(row: Request, rootsFor: (session: number | null, staff: number) => readonly string[]) {
    const ticket = authority(this.h, row.ticket_id, row.staff_id, row.session_id);
    if (ticket.project_id !== row.project_id) refuse('The ticket changed projects. Request its worktree again.');
    const binding = this.bindings.get(projectKey(this.h, ticket.project_id) ?? '')
      ?? refuse('Primary Serve has no configured worktree repository for this ticket project.');
    const root = directory(binding.repo).path;
    protect(root, this.protectedRoots);
    const grants = rootsFor(row.session_id, row.staff_id).flatMap(liveDirectory);
    if (grants.some(grant => containsPath(grant, root) || containsPath(grant, join(root, '.git'))))
      refuse('The backing repository configuration must be outside your write grants.');
    const granted = grants.filter(grant => containsPath(grant, row.requested_path));
    if (!granted.length) refuse('The destination or its existing parent must be in a current write grant.');
    const target = directory(row.requested_path, true);
    const anchor = target.exists ? target.path : dirname(target.path);
    protect(target.path, [...this.protectedRoots, ...Array.from(this.bindings.values(), entry => entry.repo)]);
    if (!granted.some(grant => containsPath(grant, anchor)))
      refuse('The destination or its existing parent must be in a current write grant.');
    // Ticket workdirs can change through ordinary ticket edits. Only the operator's
    // startup mapping can approve a destination for a Host-side Git write.
    if (!binding.destinations.flatMap(liveDirectory).some(root => containsPath(root, anchor)))
      refuse('The destination must be in an operator-configured worktree root for this project.');
    try { accessSync(anchor, constants.W_OK); }
    catch { return refuse('The destination or its existing parent is inaccessible to Serve.'); }
    const common = directory(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim()).path;
    if (!samePath(common, root) && !samePath(common, join(root, '.git')))
      refuse('Configure a standalone backing repository with local Git metadata.');
    for (let parent = dirname(target.path); dirname(parent) !== parent; parent = dirname(parent)) {
      if (existsSync(join(parent, '.git'))) refuse('The destination is inside an existing Git checkout.');
    }
    return { binding, common, target };
  }

  /** Persist the base before Git so an interrupted request can verify a completed add. */
  tick(rootsFor: (session: number | null, staff: number) => readonly string[]) {
    const h = this.h;
    if (h.hostHold()) return;
    const row = h.db.get<Request>("SELECT * FROM worktree_requests WHERE company_id=? AND state='pending' ORDER BY id LIMIT 1", h.context.id);
    if (!row) return;
    try {
      const prepared = h.db.tx(() => {
        if (h.hostHold() || !h.db.get("SELECT 1 FROM worktree_requests WHERE id=? AND state='pending'", row.id)) return;
        const { binding, target } = this.inspect(row, rootsFor);
        const prior = h.db.all<Request>("SELECT * FROM worktree_requests WHERE company_id=? AND ticket_id=? AND base IS NOT NULL AND state IN ('pending','ready') ORDER BY id DESC",
          row.company_id, row.ticket_id).find(x => x.path && samePath(x.path, target.path));
        if (prior && (!samePath(prior.repo!, binding.repo) || prior.base_ref !== binding.base))
          refuse('This destination was prepared with a different repository or base ref.');
        if (!prior && (registeredWorktree(binding.repo, target.path) || (target.exists && readdirSync(target.path).length)))
          refuse('The destination is occupied by an unrelated directory or worktree.');
        const base = prior?.base ?? git(binding.repo, 'rev-parse', '--verify', '--end-of-options', binding.base + '^{commit}').trim();
        h.db.run('UPDATE worktree_requests SET path=?,repo=?,base_ref=?,base=? WHERE id=?',
          target.path, binding.repo, binding.base, base, row.id);
        return { path: target.path, base, binding, alreadyReady: prior?.state === 'ready' };
      });
      if (!prepared) return;
      h.db.tx(() => {
        if (h.hostHold() || !h.db.get("SELECT 1 FROM worktree_requests WHERE id=? AND state='pending'", row.id)) return;
        const { binding, common, target } = this.inspect(row, rootsFor);
        if (!samePath(target.path, prepared.path) || !samePath(binding.repo, prepared.binding.repo) || binding.base !== prepared.binding.base)
          refuse('The destination or repository changed during preparation.');
        const branch = topic(row.ticket_id);
        const registration = registeredWorktree(binding.repo, target.path);
        if (!registration) {
          if (prepared.alreadyReady) refuse('The previously prepared worktree is no longer registered.');
          const destination = directory(target.path, true);
          if (!samePath(destination.path, target.path) || (destination.exists && readdirSync(destination.path).length))
            refuse('The destination is occupied by an unrelated directory.');
          git(binding.repo, 'worktree', 'add', '-b', branch, '--', destination.path, prepared.base);
        } else if (!registration.includes('branch refs/heads/' + branch) || registration.some(field => field.startsWith('prunable')))
          refuse('The existing worktree uses a different branch or is unavailable.');
        checkGitLink(common, directory(target.path).path);
        h.db.run("UPDATE worktree_requests SET state='ready',reused=? WHERE id=?", Number(!!registration), row.id);
      });
    } catch (error) {
      h.db.run("UPDATE worktree_requests SET state='failed',error=? WHERE id=? AND state='pending'",
        (error as Error).message, row.id);
    }
  }
}
