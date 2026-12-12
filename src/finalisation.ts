// T-76 phase one: read-only evidence, deliberately no executor or Harness/DB import.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

export interface FinalisationManifest {
  ticket: string;
  owner: string;
  repository: string; // authoritative local repository; master is read here, never fetched
  reviewedRevision?: string; // full SHA captured at review; legacy tickets have none
  protectedPaths: string[]; // shared tree, live data, other tickets' homes and evidence
  artifacts: Array<{ path: string; kind: 'repository' | 'helper' | 'temporary' | 'evidence'; owner: string }>;
  processes: Array<{ pid: number; createdAt: string; owner: string }>;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', cwd, ...args], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const lines = (s: string) => s.trim().split('\n').filter(Boolean);
const sha = (s: unknown): s is string => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
function canonical(path: string): string {
  if (!isAbsolute(path)) throw new Error('Paths must be absolute');
  return realpathSync.native(path);
}
function contains(parent: string, child: string): boolean {
  const r = relative(parent, child);
  return !r || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}
function historySafe(repo: string) {
  if (git(repo, 'rev-parse', '--is-shallow-repository').trim() !== 'false') throw new Error('shallow history');
  if (git(repo, 'for-each-ref', '--format=%(refname)', 'refs/replace').trim()) throw new Error('replace refs present');
  // Grafts alter ancestry even with replacement objects disabled.
  if (existsSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'info/grafts').trim())) throw new Error('grafts present');
  if (git(repo, 'rev-parse', '--is-inside-work-tree').trim() !== 'true') throw new Error('not a working repository');
}
function booleanConfig(repo: string, key: string): boolean {
  try { return git(repo, 'config', '--bool', '--get', key).trim() === 'true'; }
  catch (e) {
    if ((e as { status?: number }).status === 1) return false; // unset
    throw e;
  }
}
export function auditFinalisation(manifest: FinalisationManifest) {
  if (!/^T-[1-9]\d*$/.test(manifest.ticket) || !manifest.owner || !Array.isArray(manifest.artifacts)
      || !Array.isArray(manifest.processes) || !Array.isArray(manifest.protectedPaths) || !manifest.protectedPaths.length) {
    throw new Error('Invalid manifest: ticket, owner, artifacts, processes and protected paths required');
  }
  const blockers: string[] = ['execution not approved; audit only'];
  const branch = `refs/heads/ticket/${manifest.ticket}`;
  const tag = `refs/tags/landed/${manifest.ticket}`;
  let master: string | undefined, reviewed: string | undefined, historicalLanding = false;
  let inventory: { branches: string[]; worktrees: string } | undefined;
  let repo: string | undefined;
  const protectedPaths: string[] = [];
  for (const path of manifest.protectedPaths) {
    try { protectedPaths.push(canonical(path)); } catch { blockers.push(`protected path cannot be resolved: ${path}`); }
  }
  try {
    repo = canonical(manifest.repository);
    historySafe(repo);
    master = git(repo, 'rev-parse', '--verify', 'refs/heads/master^{commit}').trim();
    inventory = {
      branches: lines(git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/ticket/', tag)),
      worktrees: git(repo, 'worktree', 'list', '--porcelain'),
    };
    const branchTip = git(repo, 'rev-parse', '--verify', branch).trim();
    if (branchTip !== manifest.reviewedRevision) blockers.push('authoritative ticket branch differs from reviewed revision');
    if (!sha(manifest.reviewedRevision)) blockers.push('landing unconfirmed: no full reviewed revision recorded');
    else {
      reviewed = git(repo, 'rev-parse', '--verify', `${manifest.reviewedRevision}^{commit}`).trim();
      // Do not accept tag objects or symbolic expressions as the reviewed commit.
      if (reviewed !== manifest.reviewedRevision) throw new Error('reviewed revision is not a commit');
      try { git(repo, 'merge-base', '--is-ancestor', reviewed, master); historicalLanding = true; }
      catch (e) {
        if ((e as { status?: number }).status !== 1) throw e;
        blockers.push('landing unconfirmed: reviewed revision is not an ancestor of master');
      }
    }
  } catch (e) { blockers.push(`repository evidence unavailable: ${(e as Error).message}`); }
  const artifacts = manifest.artifacts.map(artifact => {
    const reasons: string[] = [];
    const evidence: Record<string, unknown> = {};
    if (artifact.owner !== manifest.ticket) reasons.push('ownership unconfirmed');
    try {
      const path = canonical(artifact.path);
      if (protectedPaths.some(p => contains(p, path) || contains(path, p))) reasons.push('protected path overlap');
      if (artifact.kind !== 'repository') reasons.push(artifact.kind === 'evidence' ? 'retained evidence: keep' : 'non-repository lifecycle needs owner decision');
      else {
        const top = canonical(git(path, 'rev-parse', '--show-toplevel').trim());
        if (path !== top) throw new Error('artifact must be the repository root');
        historySafe(path);
        const tip = git(path, 'rev-parse', '--verify', 'HEAD^{commit}').trim();
        evidence.tip = tip;
        evidence.branch = git(path, 'symbolic-ref', '-q', 'HEAD').trim();
        // Status trusts index flags and sparse rules; it cannot establish clean bytes
        // when these are present. Inspect, never clear/refresh, the existing index.
        const indexFlags = git(path, 'ls-files', '--sparse', '-v', '-z').split('\0').filter(Boolean);
        evidence.indexExceptions = indexFlags.filter(entry => !entry.startsWith('H '));
        const indexStages = git(path, 'ls-files', '--sparse', '--stage', '-z').split('\0').filter(Boolean);
        evidence.indexSpecialEntries = indexStages.filter(entry => !/^100(?:644|755) [a-f0-9]+ 0\t/.test(entry)
          && !/^120000 [a-f0-9]+ 0\t/.test(entry));
        evidence.sparseCheckout = booleanConfig(path, 'core.sparseCheckout');
        evidence.sparseIndex = booleanConfig(path, 'index.sparse');
        evidence.sparseRulesPresent = existsSync(git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'info/sparse-checkout').trim());
        if ((evidence.indexExceptions as string[]).length) reasons.push('index flags may hide work (assume-unchanged/skip-worktree or other flags): preserve');
        if ((evidence.indexSpecialEntries as string[]).length) reasons.push('special index entries (sparse/unmerged/submodule): preserve');
        if (evidence.sparseCheckout || evidence.sparseIndex || evidence.sparseRulesPresent) reasons.push('sparse checkout/index state: preserve');
        evidence.status = git(path, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching');
        evidence.stashes = git(path, 'stash', 'list');
        evidence.branches = lines(git(path, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'));
        evidence.worktrees = git(path, 'worktree', 'list', '--porcelain');
        if (evidence.status) reasons.push('dirty, untracked or ignored files: preserve');
        if (evidence.stashes) reasons.push('stashed work: preserve');
        if (tip !== reviewed) reasons.push('tip differs from reviewed revision');
        if (evidence.branch !== branch) reasons.push('unexpected checked-out branch');
        if ((evidence.branches as string[]).some(b => b !== `${branch} ${reviewed}`)) reasons.push('additional local branches: preserve');
        if (lines(evidence.worktrees as string).filter(l => l.startsWith('worktree ')).length !== 1) reasons.push('additional worktrees: preserve');
        if (!historicalLanding) reasons.push('historical landing unconfirmed');
      }
    } catch (e) { reasons.push(`artifact evidence unavailable: ${(e as Error).message}`); }
    return { ...artifact, evidence, disposition: reasons.length ? 'stop' : 'candidate-for-reviewed-plan', reasons };
  });
  if (!artifacts.length) blockers.push('artifact inventory empty: completeness unconfirmed');
  for (const process of manifest.processes) blockers.push(`process ${process.pid}: ownership/creation-time verification and shutdown not implemented`);
  return {
    mode: 'read-only-dry-run', ticket: manifest.ticket, owner: manifest.owner,
    observation: { actor: 'audit-command', master, reviewed, historicalLanding,
      meaning: 'Historical ancestry only; current content, reverts and inventory completeness are not established.' },
    inventory, artifacts, processes: manifest.processes, blockers,
    finalised: false, actions: [],
    requiredPlan: ['confirm complete ownership inventory', 'review concrete plan and relevant policy decisions',
      'revalidate history, tips, paths, all files/stashes and process identities under quiescence',
      `retain reviewed revision at ${tag} before any removal`, 'retain vault evidence and record each artifact outcome'],
  };
}
