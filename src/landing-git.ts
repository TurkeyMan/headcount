import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Landing, LandingTuple } from './landing-queue.ts';
import { backendNpmScript, directNpmTests, discoverBackendTests } from './landing-test-plan.ts';
import { MASTER, TAIL, cleanTarget, gitArgs, gitEnv, localGit,
  matchesCheckedOutTree, protectUntracked, requireFullCheckout, tail, targetHead } from './landing-worktree.ts';

const GIT_TIMEOUT = 120_000;
const CHECK_TIMEOUT = 180_000;
const BACKEND_SUITE_TIMEOUT = 600_000;

class CommandExit extends Error {
  readonly code: number | null;
  constructor(message: string, code: number | null) {
    super(message);
    this.code = code;
  }
}

export class LandingConflict extends Error {}

function command(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number, label: string, stdin: number | 'ignore' = 'ignore', log?: (line: string) => void): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: [stdin, 'pipe', 'pipe'] });
    let stdout = '', output = '', expired = false;
    const stdoutPipe = child.stdout!, stderrPipe = child.stderr!;
    for (const stream of [stdoutPipe, stderrPipe]) stream.on('data', data => {
      output = (output + data.toString()).slice(-TAIL);
      if (stream === stdoutPipe) stdout = (stdout + data.toString()).slice(-TAIL);
    });
    if (log) {
      for (const input of [stdoutPipe, stderrPipe]) {
        createInterface({ input }).on('line', line => log(tail(line)));
      }
    }
    const timer = setTimeout(() => {
      expired = true;
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        if (process.platform === 'win32') {
          spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 5000 });
          child.kill('SIGKILL');
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
        }
      }
      // An inherited pipe in a surviving subprocess must not keep the host waiting.
      stdoutPipe.destroy();
      stderrPipe.destroy();
    }, timeout);
    child.once('error', error => { clearTimeout(timer); fail(new Error(`${label}: ${error.message}`)); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !expired) done(stdout.trim());
      else fail(new CommandExit(`${label} ${expired ? 'timed out' : `failed (${signal ?? code})`}\n${tail(output)}`, expired ? null : code));
    });
  });
}

const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv = gitEnv()) =>
  command('git', gitArgs(args), cwd, env, GIT_TIMEOUT, `git ${args[0]}`);

function trustedSource(source: string) {
  if (isAbsolute(source)) return realpathSync(source);
  const url = new URL(source);
  if (!['https:', 'ssh:'].includes(url.protocol) || url.password || (url.protocol === 'https:' && url.username))
    throw new Error('The host landing source must be an absolute local path or a credential-free HTTPS/SSH URL.');
  return url.href;
}

async function fetchCommit(cwd: string, source: string, commit: string) {
  await git(cwd, ['fetch', '--no-tags', '--', source, commit]);
  if (await git(cwd, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']) !== commit)
    throw new Error('The trusted source did not return the reviewed commit.');
}

async function verifyTuple(cwd: string, { commit, base, tree }: LandingTuple, allowTransitionMerge: boolean) {
  const parents = (await git(cwd, ['show', '-s', '--format=%P', commit])).split(' ');
  const transitionMerge = allowTransitionMerge && parents.length === 2 && parents[0] === base;
  if (!transitionMerge) {
    if (parents.length !== 1 || commit === base)
      throw new Error('The reviewed linear head must be a strict descendant of the expected master.');
    try {
      await git(cwd, ['merge-base', '--is-ancestor', base, commit]);
    } catch (error) {
      throw new Error(`The reviewed linear head must descend from the expected master.\n${(error as Error).message}`);
    }
    if (await git(cwd, ['rev-list', '--count', '--merges', `${base}..${commit}`]) !== '0')
      throw new Error('The reviewed linear range contains a merge commit.');
  }
  if (await git(cwd, ['rev-parse', `${commit}^{tree}`]) !== tree)
    throw new Error('The resulting commit does not match the reviewed base and tree.');
  return transitionMerge;
}

async function patchId(cwd: string, path: string, base: string, commit: string) {
  await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--full-index',
    '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', `--output=${path}`, base, commit, '--']);
  const input = openSync(path, 'r');
  try {
    const output = await command('git', gitArgs(['patch-id', '--verbatim']), cwd, gitEnv(), GIT_TIMEOUT, 'git patch-id', input);
    return /^([0-9a-f]{40}) [0-9a-f]{40}$/.exec(output)?.[1];
  } finally { closeSync(input); }
}

async function verifyRebase(cwd: string, scratch: string, original: LandingTuple, rebased: LandingTuple) {
  // Keep the commit list within the bounded command output and limit replay work.
  const limit = 64;
  const commits = async ({ base, commit }: LandingTuple) =>
    (await git(cwd, ['rev-list', '--reverse', `--max-count=${limit + 1}`, `${base}..${commit}`])).split('\n');
  const patch = join(scratch, 'rebase.patch');
  const diff = (base: string, commit: string) => localGit(cwd, '-c', 'core.quotePath=true', 'diff',
    '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', base, commit, '--');
  try {
    if (original.base === rebased.base) throw new Error('The master base must advance.');
    await git(cwd, ['merge-base', '--is-ancestor', original.base, rebased.base]);
    const before = await commits(original), after = await commits(rebased);
    if (before.length > limit || before.length !== after.length)
      throw new Error(`The linear stacks must have the same commit count (maximum ${limit}).`);
    let oldParent = original.base, newParent = rebased.base;
    let usedPatchId = false;
    const noConfig = join(scratch, 'unused-git-config');
    const replayEnv = { ...gitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noConfig, GIT_ATTR_NOSYSTEM: '1' };
    for (const [i, oldCommit] of before.entries()) {
      const newCommit = after[i];
      const oldDelta = diff(oldParent, oldCommit), newDelta = diff(newParent, newCommit);
      if (!oldDelta || !newDelta) throw new Error(`Commit ${i + 1} has an empty delta.`);
      if (oldDelta !== newDelta) {
        const oldPatch = await patchId(cwd, patch, oldParent, oldCommit);
        if (!oldPatch || oldPatch !== await patchId(cwd, patch, newParent, newCommit))
          throw new Error(`Commit ${i + 1} has a different patch.`);
        usedPatchId = true;
      }
      // Use the old parent as the merge base, just as a cherry-pick would.
      // No checkout or caller-provided merge driver can resolve a replay conflict.
      const replayArgs = ['-c', `core.attributesFile=${noConfig}`, 'merge-tree', '--write-tree',
        '--no-messages', `--merge-base=${oldParent}`, newParent, oldCommit];
      const replayed = await command('git', gitArgs(replayArgs), cwd, replayEnv, GIT_TIMEOUT, 'git merge-tree');
      if (replayed !== await git(cwd, ['rev-parse', `${newCommit}^{tree}`]))
        throw new Error(`Commit ${i + 1} differs from the clean replay tree.`);
      oldParent = oldCommit;
      newParent = newCommit;
    }
    return usedPatchId ? 'patch-id-and-replay' : 'objects-and-replay';
  } catch (error) {
    throw new Error(`Carry-forward could not verify an equal, conflict-free rebase. Request review of the rebase delta.\n${(error as Error).message}`);
  }
}

async function mergeReviewedHead(cwd: string, scratch: string, master: string, reviewed: LandingTuple) {
  // Ignore host merge drivers and global attributes. The union driver can
  // silently resolve overlaps, so require review if a merge would invoke it.
  const noConfig = join(scratch, 'unused-git-config');
  const env = { ...gitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noConfig,
    GIT_ATTR_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Harness', GIT_AUTHOR_EMAIL: 'landing@harness.invalid',
    GIT_COMMITTER_NAME: 'Harness', GIT_COMMITTER_EMAIL: 'landing@harness.invalid' };
  const base = await git(cwd, ['merge-base', '--all', master, reviewed.commit], env);
  if (base === reviewed.commit) throw new Error('The reviewed head is already included in master.');
  if (base !== reviewed.base)
    throw new Error('Current master and the reviewed head must share exactly the approved merge base. Review the updated PR delta.');
  let tree: string;
  try {
    tree = await git(cwd, ['-c', `core.attributesFile=${noConfig}`, '-c', 'merge.union.driver=false',
      'merge-tree', '--write-tree', '--no-messages', master, reviewed.commit], env);
  } catch (error) {
    if (error instanceof CommandExit && error.code === 1) {
      throw new LandingConflict(`Merge conflicts on master ${master}. Rebase the PR, resolve the conflicts and request review of the resolution delta.\n${error.message}`);
    }
    throw error;
  }
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error('Git did not return a single clean merge tree.');
  const commit = await git(cwd, ['commit-tree', tree, '-p', master, '-p', reviewed.commit,
    '-m', `Merge reviewed change ${reviewed.commit}`], env);
  return { commit, tree };
}

async function requireUnchangedDependencyLock(checkout: string, base: string, candidate: string) {
  // Source-only deployment keeps the live host's existing dependency installation.
  if (await git(checkout, ['diff', '--name-only', base, candidate, '--', 'package-lock.json']))
    throw new Error('The dependency lock changed. Operator provisioning is required before a source-only deployment.');
}

export async function prepareCandidate(source: string, target: string, scratch: string, row: Landing, master: string, original?: LandingTuple) {
  const trusted = trustedSource(source);
  const candidateDir = join(scratch, 'checkout');
  mkdirSync(candidateDir);
  await git(candidateDir, ['init', '--template=', '--initial-branch=master']);
  const reviewed = { commit: row.commit_id, base: row.review_base_id ?? row.base_id, tree: row.tree_id };
  await fetchCommit(candidateDir, trusted, reviewed.commit);
  const transitionMerge = await verifyTuple(candidateDir, reviewed, !original);
  let rebaseMethod: Awaited<ReturnType<typeof verifyRebase>> | undefined;
  if (original) {
    await fetchCommit(candidateDir, trusted, original.commit);
    await verifyTuple(candidateDir, original, false);
    rebaseMethod = await verifyRebase(candidateDir, scratch, original, reviewed);
  }
  if (transitionMerge && master !== reviewed.base)
    throw new Error('A prebuilt merge can only land on its approved first parent. Review the updated PR delta.');
  if (master !== reviewed.base) await fetchCommit(candidateDir, target, master);
  const merge = original || transitionMerge ? undefined : await mergeReviewedHead(candidateDir, scratch, master, reviewed);
  const candidate = merge?.commit ?? reviewed.commit;
  await git(candidateDir, ['checkout', '--detach', candidate]);
  await requireUnchangedDependencyLock(candidateDir, master, candidate);
  return { candidate, candidateDir, rebaseMethod, merge };
}

function checkEnv(home: string): NodeJS.ProcessEnv {
  mkdirSync(home);
  // Start checks with ambient process essentials only, plus disposable harness/provider paths.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SYSTEMDRIVE|OS|LANG|LC_ALL|NUMBER_OF_PROCESSORS)$/i.test(key)));
  return Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
    HARNESS_HOME: join(home, 'data'), CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'),
    npm_config_cache: join(home, 'npm-cache'), npm_config_userconfig: join(home, 'npmrc'), npm_config_globalconfig: join(home, 'global-npmrc') });
}

type CheckLog = (line: string) => void;

async function runCheck(cwd: string, env: NodeJS.ProcessEnv, log: CheckLog, file: string, args: string[], label: string, timeout = CHECK_TIMEOUT, stream?: CheckLog) {
  const start = performance.now();
  log(`Running ${label}`);
  try {
    await command(file, args, cwd, env, timeout, label, 'ignore', stream);
    log(`Passed ${label} in ${Math.round(performance.now() - start)}ms`);
  } catch (error) {
    log(`Failed ${label} after ${Math.round(performance.now() - start)}ms`);
    throw error;
  }
}

function testConcurrency() {
  const configured = process.env.HARNESS_TEST_JOBS;
  if (configured === undefined) return availableParallelism();
  const jobs = Number(configured);
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error('HARNESS_TEST_JOBS must be a positive integer');
  return jobs;
}

function runTestFile(cwd: string, home: string, file: string, log: CheckLog) {
  const env = checkEnv(home);
  // Pass browser install and artifact locations through the disposable environment.
  for (const key of ['PLAYWRIGHT_BROWSERS_PATH', 'WEB_BOOT_CHROMIUM', 'FAILURE_DIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return runCheck(cwd, env, log, process.execPath, ['--disable-warning=ExperimentalWarning', file], file);
}

export async function runTestFiles(cwd: string, scratch: string, files: string[], log: CheckLog) {
  const workers = Math.min(testConcurrency(), files.length);
  log(`Running ${files.length} test files with ${workers} workers`);
  let next = 0;
  const failures: string[] = [];
  async function work() {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      try {
        await runTestFile(cwd, join(scratch, `t${index}`), file, log);
      } catch (error) {
        failures.push(file);
        log(error instanceof Error ? error.message : String(error));
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, work));
  if (failures.length) throw new Error(`${failures.length} test files failed: ${failures.join(', ')}`);
}

export async function runBackendTests(cwd: string, scratch: string, log: CheckLog, discovered = discoverBackendTests(cwd)) {
  // Exercise the intentional SQLite contention without unrelated suite load.
  const files = new Set(discovered);
  if (files.delete('db-startup.ts')) await runTestFile(cwd, join(scratch, 'db-test'), 'test/db-startup.ts', log);
  // Start lengthy Git, Serve and runtime fixtures early to overlap their waits.
  const priority = ['landing-startup.ts', 'github-forge.ts', 'pilot.ts', 'multi-company-forge.ts',
    'finalisation-metadata.ts', 'serve-companies.ts', 'landings.ts', 'company-open.ts', 'host-process.ts']
    .filter(file => files.delete(file));
  await runTestFiles(cwd, scratch, [...priority, ...files].map(file => 'test/' + file), log);
}

// The canonical entry point and its local runtime imports. If the candidate
// changes any of these, its npm command still runs, followed by independent discovery.
const backendRunnerFiles = ['tools/run-tests.ts', 'src/landing-git.ts', 'src/landing-test-plan.ts', 'src/landing-worktree.ts'];

function sameBackendRunner(cwd: string) {
  const current = resolve(import.meta.dirname, '..');
  return backendRunnerFiles.every(file => {
    const candidate = join(cwd, file), reference = join(current, file);
    return existsSync(candidate) && existsSync(reference) && readFileSync(candidate).equals(readFileSync(reference));
  });
}

export async function checkCandidate(cwd: string, scratch: string, log: CheckLog) {
  const env = checkEnv(join(scratch, 'test-home'));
  const run = (file: string, args: string[], label: string, timeout?: number, stream?: CheckLog) =>
    runCheck(cwd, env, log, file, args, label, timeout, stream);
  const npm = (args: string[], label: string, timeout?: number, stream?: CheckLog) => process.platform === 'win32'
    ? run(env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'npm.cmd', ...args], label, timeout, stream)
    : run('npm', args, label, timeout, stream);
  await npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund'], 'npm ci');
  await run(process.execPath, [join('node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], 'tsc --noEmit');

  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
  const discovered = discoverBackendTests(cwd);
  const scripts = manifest.scripts;
  const ordinaryNpm = !manifest.config && !existsSync(join(cwd, '.npmrc'));
  const npmFiles = ordinaryNpm ? directNpmTests(scripts) : undefined;
  if (npmFiles) {
    await runBackendTests(cwd, scratch, log, [...npmFiles, ...discovered]);
    return;
  }

  const backendRunner = scripts?.test === backendNpmScript;
  const coversDiscovery = backendRunner && ordinaryNpm
    && !Object.hasOwn(scripts, 'pretest') && !Object.hasOwn(scripts, 'posttest') && sameBackendRunner(cwd);
  if (process.env.HARNESS_TEST_JOBS !== undefined) env.HARNESS_TEST_JOBS = process.env.HARNESS_TEST_JOBS;
  await npm(['test'], 'npm test', backendRunner ? BACKEND_SUITE_TIMEOUT : CHECK_TIMEOUT, log);
  // The legacy custom-script path already assumes npm ran smoke. A changed
  // canonical runner must prove coverage through the entire discovered suite.
  if (!coversDiscovery) await runBackendTests(cwd, scratch, log, backendRunner ? discovered : discovered.filter(file => file !== 'smoke.ts'));
}

export async function importCandidate(target: string, candidateDir: string, candidate: string) {
  await git(target, ['fetch', '--no-tags', '--no-write-fetch-head', '--', resolve(candidateDir), candidate]);
}

export function githubSyncDestination(source: string) {
  const match = /^https:\/\/github\.com\/([a-z\d-]+)\/([a-z\d_.-]+)$/i.exec(source.replace(/\.git$/, ''));
  if (!match || ['.', '..'].includes(match[2]))
    throw new Error('GitHub master sync requires a canonical HTTPS GitHub landing source.');
  return `https://github.com/${match[1]}/${match[2]}.git`;
}

function githubRead(cwd: string, args: string[]) {
  const env = { ...gitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'unused-git-config'),
    GIT_CEILING_DIRECTORIES: dirname(cwd) };
  return git(cwd, ['-c', 'http.followRedirects=false', '-c', 'credential.helper=', ...args], env);
}

export async function githubMasterTip(scratch: string, source: string) {
  const output = await githubRead(scratch, ['ls-remote', '--exit-code', '--refs', '--', source, MASTER]);
  const match = /^([0-9a-f]{40})\trefs\/heads\/master$/.exec(output);
  if (!match) throw new Error('The repository did not advertise one exact master ref.');
  return match[1];
}

export async function importGithubMaster(target: string, scratch: string, source: string, base: string, candidate: string) {
  const checkout = join(scratch, 'source');
  await githubRead(scratch, ['clone', '--local', '--shared', '--no-checkout', '--', target, checkout]);
  await githubRead(checkout, ['fetch', '--no-tags', '--no-recurse-submodules', '--', source, MASTER]);
  if (localGit(checkout, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}') !== candidate)
    throw new Error('GitHub master moved during fetch.');
  await git(checkout, ['merge-base', '--is-ancestor', base, candidate]);
  await requireUnchangedDependencyLock(checkout, base, candidate);
  await importCandidate(target, checkout, candidate);
}

export async function pushLandedMaster(target: string, scratch: string, destination: string, base: string, candidate: string,
  currentMaster = candidate) {
  if (![base, candidate, currentMaster].every(oid => /^[0-9a-f]{40}$/.test(oid)) || base === candidate)
    throw new Error('The GitHub sync journal does not contain valid publication object IDs.');
  const unusedConfig = join(scratch, 'unused-git-config');
  const env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: unusedConfig,
    GH_PROMPT_DISABLED: '1', HARNESS_SYNC_DESTINATION: destination, HARNESS_SYNC_BASE: base, HARNESS_SYNC_CANDIDATE: candidate };
  for (const key of Object.keys(env)) if (/^(GH|GITHUB)(_ENTERPRISE)?_TOKEN$/i.test(key)) delete env[key];
  await git(scratch, ['init', '--template=', '--initial-branch=master'], env);
  const remoteGit = (args: string[]) => git(scratch,
    ['-c', 'http.followRedirects=false', '-c', 'credential.helper=!gh auth git-credential', ...args], env);
  const remoteHead = async () => {
    let output: string;
    try { output = await remoteGit(['ls-remote', '--exit-code', '--refs', '--', destination, MASTER]); }
    catch { throw new Error('Could not read GitHub master. Check the repository and the authorized host login.'); }
    const match = /^([0-9a-f]{40})\trefs\/heads\/master$/.exec(output);
    if (!match) throw new Error('The repository did not advertise one exact master ref.');
    return match[1];
  };

  const old = await remoteHead();
  if (currentMaster !== candidate) {
    // An operator may have disabled sync, landed locally, then caught GitHub up.
    // Confirm ancestry locally so an older outbox entry can be settled without a write.
    if (old !== currentMaster) throw new Error('Local master advanced with sync disabled. Reconcile the audited range before retrying sync.');
    await git(scratch, ['fetch', '--no-tags', '--', target, currentMaster], env);
    await git(scratch, ['merge-base', '--is-ancestor', candidate, currentMaster], env);
    return old;
  }
  if (old === candidate) return old;
  if (old !== base) throw new Error(`GitHub master is ${old}; expected ${base}. Reconcile the refs before retrying sync.`);
  await git(scratch, ['fetch', '--no-tags', '--', target, candidate], env);
  await git(scratch, ['merge-base', '--is-ancestor', base, candidate], env);
  const hooks = join(scratch, 'sync-hooks');
  mkdirSync(hooks);
  // Git feeds the exact old OID it will put in the server-side ref transaction.
  writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh
set -eu
IFS=' ' read -r local_ref local_oid remote_ref remote_oid
test "$2" = "$HARNESS_SYNC_DESTINATION"
test "$local_oid" = "$HARNESS_SYNC_CANDIDATE"
test "$remote_ref" = refs/heads/master
test "$remote_oid" = "$HARNESS_SYNC_BASE"
if IFS= read -r extra; then exit 1; fi
`, { mode: 0o755 });
  try {
    await remoteGit(['-c', `core.hooksPath=${hooks}`, 'push', '--no-force', '--no-signed', '--no-follow-tags',
      '--recurse-submodules=no', '--', destination, `${candidate}:${MASTER}`]);
  } catch {
    // Transport can fail after receive-pack commits. Re-read before reporting failure.
    const observed = await remoteHead();
    if (observed === candidate) return observed;
    throw new Error(`GitHub did not accept the guarded push. Master is ${observed}; expected ${base} before the push.`);
  }
  const observed = await remoteHead();
  if (observed !== candidate) throw new Error(`GitHub master is ${observed}; expected the landed commit ${candidate} after the push.`);
  return observed;
}

export function publishCandidate(target: string, row: Landing, candidate: string) {
  publishMaster(target, `Harness landing ${row.id}`, row.base_id, candidate);
}

export function publishMaster(target: string, reason: string, base: string, candidate: string) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename,
    '--publish', reason, base, candidate, String(process.pid)],
    { cwd: target, env: gitEnv(), windowsHide: true, timeout: 75_000, encoding: 'utf8' });
  if (result.error || result.status !== 0)
    throw new Error(`Git publication failed\n${tail(result.error?.message ?? result.stderr ?? '')}`);
}

async function publishWithRefLock(target: string, reason: string, base: string, candidate: string, owner: number) {
  if (!/^Harness (landing|GitHub deployment) \d+$/.test(reason) || ![base, candidate].every(oid => /^[0-9a-f]{40}$/.test(oid)) || !Number.isSafeInteger(owner) || owner < 1)
    throw new Error('Invalid publication arguments.');
  cleanTarget(target, base);
  const child = spawn('git', gitArgs(['update-ref', '-m', reason, '--stdin']), {
    cwd: target, env: gitEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk.toString()).slice(-TAIL); });
  child.stdin.on('error', () => { /* the child's exit and stderr carry the failure */ });
  const closed = new Promise<number | null>(resolve => {
    child.once('error', error => { errors = error.message; resolve(null); });
    child.once('close', resolve);
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill(), 65_000);
  const expect = async (line: string) => {
    if ((await lines.next()).value !== line) throw new Error(tail(errors) || 'Git refused the ref transaction.');
  };
  try {
    child.stdin.write(`start\nupdate ${MASTER} ${candidate} ${base}\nprepare\n`);
    await expect('start: ok');
    await expect('prepare: ok');
    process.kill(owner, 0);
    // Preparing the compare-and-swap locks the branch before any tracked file changes.
    cleanTarget(target, base);
    protectUntracked(target, base, candidate);
    // Two-tree read-tree protects untracked and ignored paths without an ignore override.
    localGit(target, 'read-tree', '--no-sparse-checkout', '-m', '-u', base, candidate);
    requireFullCheckout(target);
    if (targetHead(target) !== base || !matchesCheckedOutTree(target, candidate))
      throw new Error('The tracked state changed during checkout publication.');
    process.kill(owner, 0);
    child.stdin.end('commit\n');
    await expect('commit: ok');
    if (await closed !== 0) throw new Error(tail(errors) || 'Git could not commit the ref transaction.');
  } finally {
    child.stdin.end();
    await closed;
    clearTimeout(timer);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename && process.argv[2] === '--publish') {
  try { await publishWithRefLock(process.cwd(), process.argv[3], process.argv[4], process.argv[5], Number(process.argv[6])); }
  catch (error) { console.error((error as Error).message); process.exitCode = 1; }
}
