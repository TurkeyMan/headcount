import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export const MASTER = 'refs/heads/master';
export const TAIL = 4000;

type Publication = { base_id: string; candidate_id: string | null };

export function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
}

export function gitArgs(args: string[]) {
  return ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args];
}

export function tail(output: string) {
  return output.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@').trim().slice(-TAIL);
}

export function localGit(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', gitArgs(args), {
    cwd, env: gitEnv(), windowsHide: true, timeout: 30_000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new Error(`git ${args[0]} failed\n${tail(result.error?.message ?? result.stderr ?? '')}`);
  return args.includes('-z') ? result.stdout : result.stdout.trim();
}

export function targetHead(cwd: string) {
  if (localGit(cwd, 'symbolic-ref', 'HEAD') !== MASTER) throw new Error('Target must have master checked out.');
  return localGit(cwd, 'rev-parse', '--verify', MASTER);
}

export function commonGitDir(cwd: string) {
  if (realpathSync(localGit(cwd, 'rev-parse', '--show-toplevel')) !== realpathSync(cwd))
    throw new Error('Landing target must be the root of the serve checkout.');
  return realpathSync(localGit(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
}

function requireNoGitOperation(cwd: string) {
  const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_START',
    'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock'];
  const gitDir = localGit(cwd, 'rev-parse', '--absolute-git-dir');
  const marker = operations.find(path => existsSync(join(gitDir, path)));
  if (marker) throw new Error(`A Git operation is already in progress (${marker}).`);
}

export function cleanTarget(cwd: string, head: string) {
  if (targetHead(cwd) !== head) throw new Error('Target master moved from the expected HEAD.');
  requireNoGitOperation(cwd);
  requireFullCheckout(cwd);
  if (localGit(cwd, 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=none'))
    throw new Error('Target has modified tracked files.');
}

export function requireFullCheckout(cwd: string) {
  if (localGit(cwd, 'config', '--type=bool', '--default=false', '--get', 'core.sparseCheckout') === 'true')
    throw new Error('Sparse checkouts cannot serve or publish a landing.');
  if (localGit(cwd, 'ls-files', '-v').split('\n').some(line => /^[a-zS] /.test(line)))
    throw new Error('Tracked files marked skip-worktree or assume-unchanged prevent a clean-tree check.');
}

export function publicationLocked(target: string) {
  return ['HEAD.lock', 'index.lock', 'refs/heads/master.lock', 'packed-refs.lock'].some(lock => {
    const path = localGit(target, 'rev-parse', '--path-format=absolute', '--git-path', lock);
    return existsSync(path);
  });
}

export function matchesCheckedOutTree(target: string, commit: string) {
  return !localGit(target, 'diff-files', '--name-only', '--ignore-submodules=none') &&
    localGit(target, 'write-tree') === localGit(target, 'rev-parse', `${commit}^{tree}`);
}

export function protectUntracked(target: string, from: string, to: string) {
  const fold = (path: string) => process.platform === 'linux' ? path : path.toLowerCase();
  // Without --exclude-standard this includes ignored files and directories.
  const untracked = new Set(localGit(target, 'ls-files', '--others', '--directory', '-z').split('\0')
    .filter(Boolean).map(path => fold(path.replace(/\/$/, ''))));
  const added = localGit(target, 'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', from, to)
    .split('\0').filter(Boolean);
  for (const path of added) {
    const name = fold(path);
    let prefix = name;
    while (prefix) {
      if (untracked.has(prefix)) throw new Error(`Untracked or ignored path would be overwritten: ${path}`);
      const slash = prefix.lastIndexOf('/');
      prefix = slash < 0 ? '' : prefix.slice(0, slash);
    }
    for (const existing of untracked)
      if (existing.startsWith(name + '/')) throw new Error(`Untracked or ignored path would be overwritten: ${path}`);
  }
}

export function recoverPublication(target: string, row: Publication): 'published' | 'rolled_back' {
  const head = targetHead(target), candidate = row.candidate_id;
  if (!candidate || !/^[0-9a-f]{40}$/.test(candidate) || !/^[0-9a-f]{40}$/.test(row.base_id)) throw new Error('Publication journal object IDs are invalid.');
  // The journal tree may also be the staged tree of a foreign Git operation.
  // Check its markers before write-tree inspects the index or read-tree rolls it back.
  requireNoGitOperation(target);
  requireFullCheckout(target);
  if (head === candidate) {
    cleanTarget(target, candidate);
    return 'published';
  }
  if (head !== row.base_id) throw new Error('Master moved outside the landing. The host left the checkout as found.');
  if (!matchesCheckedOutTree(target, row.base_id)) {
    if (!matchesCheckedOutTree(target, candidate))
      throw new Error('The tracked state matches neither journaled tree. The host left the checkout as found.');
    protectUntracked(target, candidate, row.base_id);
    requireNoGitOperation(target);
    localGit(target, 'read-tree', '--no-sparse-checkout', '-m', '-u', candidate, row.base_id);
  }
  cleanTarget(target, row.base_id);
  return 'rolled_back';
}
