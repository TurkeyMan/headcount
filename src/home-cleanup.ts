// Session home teardown: remove the home without following any link, then let Git prune the worktrees it held. The sweep finds
// every ended home on disk, so a home that could not be removed is retried after a restart.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Harness, Session } from './harness.ts';
import { isInside, removeTreeWithin } from './worker-delete.ts';

/** An ended home is left alone this long, so a runtime process that is still exiting can let go of it. */
export const HOME_GRACE_MS = 5 * 60_000;
/** How often the host looks for ended homes on disk. */
export const HOME_SWEEP_MS = 5 * 60_000;
/**
 * A retired worker's last session keeps its home and native session this long after it ends: past the provider's prompt-cache
 * lifetime, so a revival meanwhile continues the same session warm. Its Codex threads are archived after the same wait.
 */
export const REVIVAL_HOLD_MS = 60 * 60_000;

/**
 * Whether a revival may still continue this ended session: the newest session of a plainly retired agent (not administratively
 * retired or deleted), ended normally with a native session and a home still on record, within REVIVAL_HOLD_MS of its end.
 */
export function heldForRevival(h: Harness, s: Session, at = Date.now()): boolean {
  if (s.status !== 'done' || !s.sdk_session_id || !s.home_dir || s.home_removed_at || s.import_ancestor || s.import_pending) return false;
  const ended = Date.parse(s.ended_at ?? '');
  if (!Number.isFinite(ended) || at - ended >= REVIVAL_HOLD_MS) return false;
  const staff = h.db.get<{ kind: string; status: string; admin_retired_at: string | null; deleted_at: string | null }>(
    'SELECT kind, status, admin_retired_at, deleted_at FROM staff WHERE id=?', s.staff_id);
  if (!staff || staff.kind !== 'agent' || staff.status !== 'retired' || staff.admin_retired_at || staff.deleted_at) return false;
  return !h.db.get('SELECT 1 FROM sessions WHERE staff_id=? AND id>?', s.staff_id, s.id);
}

const LIVE = new Set(['queued', 'running', 'idle']);
const key = (p: string) => { const r = resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
const samePath = (a: string, b: string) => key(a) === key(b);
const within = (p: string, root: string) => samePath(p, root) || isInside(key(p), key(root));
const lstat = (p: string) => { try { return lstatSync(p); } catch { return undefined; } };
/** The OS's own canonical path. On Windows this also expands 8.3 short names, which Git never writes into worktree metadata. */
const real = (p: string) => { try { return realpathSync.native(p); } catch { return resolve(p); } };

// ───────────────────────────── linked worktrees ─────────────────────────────

/** Throws unless `home` is a plain directory that lies inside `root` both as written and physically (no link on the way out). */
export function assertHomeWithin(home: string, root: string) {
  const target = resolve(home), base = resolve(root);
  if (!isInside(key(target), key(base))) throw new Error(`${target} is not inside ${base}`);
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${target} is not a plain directory`);
  const realTarget = realpathSync.native(target), realBase = realpathSync.native(base);
  if (!within(realTarget, realBase) || samePath(realTarget, realBase))
    throw new Error(`${target} resolves outside ${base}`);
}

/** The repository a linked worktree belongs to: its `.git` file names `<common>/worktrees/<name>`, whose `gitdir` points back. */
function worktreeCommon(checkout: string): string | undefined {
  const text = readFileSync(join(checkout, '.git'), 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
  if (!text) return undefined;
  const admin = resolve(checkout, text);
  if (basename(dirname(admin)) !== 'worktrees') return undefined;   // a submodule or something else: not a linked worktree
  try {
    const back = readFileSync(join(admin, 'gitdir'), 'utf8').trim();
    return samePath(real(resolve(admin, back)), real(join(checkout, '.git'))) ? real(dirname(dirname(admin))) : undefined;
  } catch { return undefined; }
}

/** Repositories the company has approved: every ticket workdir (set by managers, never by the worker), plus any the caller adds. */
export function trustedRepoRoots(h: Harness, extra: readonly string[] = []): string[] {
  const dirs = h.db.all<{ workdirs: string }>("SELECT workdirs FROM tickets WHERE workdirs<>'[]'")
    .flatMap(t => { try { return JSON.parse(t.workdirs) as string[]; } catch { return []; } });
  return [...new Set([...dirs, ...extra])].filter(d => isAbsolute(d) && existsSync(d));
}

export type WorktreePlan = { repos: string[]; detached: string[]; untrusted: string[] };

/**
 * Read-only survey of the Git worktrees a home holds, made before anything is removed. The home must lie physically inside `root`.
 * A worktree whose repository is inside a trusted root is detached afterwards by `git worktree prune` in that repository, so Git
 * itself decides what is stale and nothing outside the home is deleted by hand. Other worktrees are listed as untrusted and their
 * repositories are not touched. Refuses (throws) if a repository inside the home still has a worktree outside it.
 */
export function planWorktrees(home: string, root: string, trusted: readonly string[]): WorktreePlan {
  assertHomeWithin(home, root);
  const plan: WorktreePlan = { repos: [], detached: [], untrusted: [] };
  const roots = trusted.flatMap(t => { try { return [realpathSync.native(t)]; } catch { return []; } });
  const realHome = real(home);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name), s = lstatSync(path);
      if (s.isSymbolicLink()) continue;
      if (name === '.git' && s.isDirectory()) {
        const registry = join(path, 'worktrees');
        for (const wt of existsSync(registry) ? readdirSync(registry) : []) {
          let target: string;
          try { target = resolve(registry, wt, readFileSync(join(registry, wt, 'gitdir'), 'utf8').trim()); } catch { continue; }
          if (!within(real(target), realHome) && existsSync(target)) throw new Error(`${path} owns the worktree ${dirname(target)} outside the home`);
        }
        continue;
      }
      if (name === '.git' && s.isFile()) {
        const common = worktreeCommon(dir);
        if (common && !within(common, realHome)) {
          if (existsSync(common) && roots.some(r => within(common, r))) {
            if (!plan.repos.some(r => samePath(r, common))) plan.repos.push(common);
            plan.detached.push(dir);
          } else plan.untrusted.push(dir);
        }
        continue;
      }
      if (s.isDirectory() && name !== 'node_modules') walk(path);
    }
  };
  walk(home);
  return plan;
}

/** `git worktree prune` in one repository, with hooks, fsmonitor and user or system config disabled. Returns the error, if any. */
function pruneRepo(repo: string): string | undefined {
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullDevice, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  const out = spawnSync('git', ['-c', 'core.hooksPath=' + nullDevice, '-c', 'core.fsmonitor=false', '--git-dir=' + repo, 'worktree', 'prune'],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true, env });
  return out.error || out.status !== 0 ? (out.error?.message ?? out.stderr.trim().slice(0, 300)) || `exit ${out.status}` : undefined;
}

/**
 * Prune the repositories still waiting (all of them, or only `repos`). A row goes once its prune succeeds, or once the repository
 * is gone and there is nothing left to prune; otherwise it stays with its error for the next sweep. Returns what failed.
 */
export function retryPrunes(h: Harness, repos?: readonly string[]): string[] {
  const failed: string[] = [];
  for (const row of h.db.all<{ repo: string }>('SELECT repo FROM worktree_prunes ORDER BY created_at')) {
    if (repos && !repos.some(r => samePath(r, row.repo))) continue;
    const error = existsSync(row.repo) ? pruneRepo(row.repo) : undefined;
    if (error === undefined) h.db.run('DELETE FROM worktree_prunes WHERE repo=?', row.repo);
    else {
      h.db.run('UPDATE worktree_prunes SET attempts=attempts+1, error=? WHERE repo=?', error, row.repo);
      failed.push(`${row.repo}: ${error}`);
    }
  }
  return failed;
}

export type HomeRemoval = { detached: string[]; untrusted: string[]; pruneFailed: string[] };

/**
 * Remove a home inside `root`: survey its worktrees (read-only, after the boundary check), record the approved repositories to
 * prune, remove the tree without following any link, then let Git prune them. A home that is itself a link only loses the link.
 */
export function removeHomeTree(h: Harness, home: string, root: string, trusted: readonly string[]): HomeRemoval {
  if (lstat(home)?.isSymbolicLink()) { removeTreeWithin(home, root); return { detached: [], untrusted: [], pruneFailed: [] }; }
  const plan = planWorktrees(home, root, trusted);
  const at = new Date().toISOString();
  for (const repo of plan.repos) h.db.run('INSERT OR IGNORE INTO worktree_prunes (repo,home,created_at) VALUES (?,?,?)', repo, home, at);
  removeTreeWithin(home, root);
  return { detached: plan.detached, untrusted: plan.untrusted, pruneFailed: plan.repos.length ? retryPrunes(h, plan.repos) : [] };
}

// ───────────────────────────── teardown ─────────────────────────────

/** The company's own homes folders: where homes are made today, and beside the company database for repository guidance. */
export function homeRoots(h: Harness): string[] {
  const file = h.db.get<{ file: string }>("SELECT file FROM pragma_database_list WHERE name='main'")?.file;
  const roots = [h.context.homesDir, ...(file ? [join(dirname(file), 'homes')] : [])];
  return roots.filter((r, i) => roots.findIndex(o => samePath(o, r)) === i);
}

/** The session a home directory belongs to: `S-<id>-<handle>`. */
const HOME_NAME = /^S-(\d+)-/;

type HomeUser = Session & { import_pending: number };

/** Every session that uses the path as its home or is named by it (`S-<id>-…`: its home before the first turn records it), newest first. */
function homeUsers(h: Harness, home: string): HomeUser[] {
  const id = Number(basename(home).match(HOME_NAME)?.[1] ?? 0);
  return h.db.all<HomeUser>('SELECT * FROM sessions WHERE id=? OR home_dir IS NOT NULL ORDER BY id DESC', id)
    .filter(s => s.id === id || (!!s.home_dir && samePath(s.home_dir, home)));
}

/** Why a home must stay, or undefined when nothing needs it. */
export function homeBlocker(h: Harness, home: string): string | undefined {
  if (!homeRoots(h).some(r => samePath(dirname(home), r))) return 'not directly inside a homes folder';
  const users = homeUsers(h, home);
  const live = users.find(s => LIVE.has(s.status));
  if (live) return `S-${live.id} is ${live.status}`;
  const importing = users.find(s => s.import_pending);
  if (importing) return `S-${importing.id} is being imported`;
  const workdir = h.db.all<{ id: number; workdirs: string }>("SELECT id, workdirs FROM tickets WHERE status NOT IN ('done','cancelled') AND workdirs<>'[]'")
    .find(t => (JSON.parse(t.workdirs) as string[]).some(w => isAbsolute(w) && within(w, home)));
  if (workdir) return `open ticket T-${workdir.id} works in it`;
  return undefined;
}

/** `live`: a session still uses the home, which is the ordinary state after a handover and not worth reporting. */
export type Teardown = { removed: boolean; detached: string[]; untrusted?: string[]; pruneFailed?: string[]; kept?: string; live?: true };

/**
 * Erase one ended session home: unlink every link without following it, remove the tree, then prune its worktrees. Anything
 * that needs the home (see homeBlocker) keeps it. Throws if removal fails; the sweep retries later.
 */
/** `trustedRepos`: more approved repository roots. `afterRemove`: runs only once the home has been removed. */
export type TeardownOptions = { trustedRepos?: readonly string[]; afterRemove?: (home: string) => void };

export function tearDownHome(h: Harness, home: string, opts: TeardownOptions = {}): Teardown {
  const blocker = homeBlocker(h, home);
  if (blocker) return { removed: false, detached: [], kept: blocker, ...(homeUsers(h, home).some(s => LIVE.has(s.status)) ? { live: true as const } : {}) };
  const st = lstat(home);
  if (!st) return { removed: false, detached: [] };
  const users = homeUsers(h, home);
  const removal = removeHomeTree(h, home, dirname(home), trustedRepoRoots(h, opts.trustedRepos));   // throws if refused or not removed
  opts.afterRemove?.(home);
  const at = new Date().toISOString();
  for (const s of users) if (s.home_dir && samePath(s.home_dir, home)) h.db.run('UPDATE sessions SET home_removed_at=? WHERE id=? AND home_removed_at IS NULL', at, s.id);
  return { removed: true, ...removal };
}

/** `more`: the time budget ran out with homes still to look at. `pruneFailed`: repositories whose prune is still pending. */
export type SweepResult = { removed: string[]; kept: { home: string; why: string }[]; failed: { home: string; error: string }[]; pruneFailed: string[]; more?: true };
/** Removing large homes blocks the host, so one sweep stops starting new removals after this long and the next tick carries on. */
export const HOME_SWEEP_BUDGET_MS = 2_000;

/**
 * Remove every ended home in the company's homes folders: homes of finished or failed sessions, homes whose session is gone, and
 * homes left behind by a removal that failed before a restart. Prunes still pending from earlier removals are retried first.
 * Only `S-<id>-*` entries directly in a homes folder are considered, and each is checked against the database just before
 * removal. Recently ended homes wait HOME_GRACE_MS, and a retired worker's last session waits REVIVAL_HOLD_MS.
 */
export function sweepHomes(h: Harness, at = Date.now(), graceMs = HOME_GRACE_MS, budgetMs = Infinity, opts: TeardownOptions = {}): SweepResult {
  const result: SweepResult = { removed: [], kept: [], failed: [], pruneFailed: retryPrunes(h) }, started = Date.now();
  for (const root of homeRoots(h)) {
    let names: string[];
    try { names = readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!HOME_NAME.test(name)) continue;
      const home = join(root, name), users = homeUsers(h, home);
      if (users.some(s => LIVE.has(s.status))) continue;
      const ended = Math.max(0, ...users.map(s => Date.parse(s.ended_at ?? s.updated_at) || 0), users.length ? 0 : lstat(home)?.mtimeMs ?? 0);
      if (at - ended < graceMs || users.some(s => heldForRevival(h, s, at))) continue;
      if (Date.now() - started > budgetMs) { result.more = true; return result; }
      try {
        const done = tearDownHome(h, home, opts);
        result.pruneFailed.push(...done.pruneFailed ?? []);
        if (done.removed) result.removed.push(home);
        else if (done.kept) result.kept.push({ home, why: done.kept });
      } catch (e) { result.failed.push({ home, error: (e as Error).message }); }
    }
  }
  return result;
}
