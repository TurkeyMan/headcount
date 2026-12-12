import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Landing } from './landing-queue.ts';
import { MASTER, TAIL, cleanTarget, gitArgs, gitEnv, localGit,
  matchesCheckedOutTree, protectUntracked, requireFullCheckout, tail, targetHead } from './landing-worktree.ts';

const GIT_TIMEOUT = 120_000;
const CHECK_TIMEOUT = 180_000;

function command(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number, label: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', output = '', expired = false;
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
      output = (output + data.toString()).slice(-TAIL);
      if (stream === child.stdout) stdout = (stdout + data.toString()).slice(-TAIL);
    });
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
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeout);
    child.once('error', error => { clearTimeout(timer); fail(new Error(`${label}: ${error.message}`)); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !expired) done(stdout.trim());
      else fail(new Error(`${label} ${expired ? 'timed out' : `failed (${signal ?? code})`}\n${tail(output)}`));
    });
  });
}

const git = (cwd: string, args: string[], env = gitEnv()) =>
  command('git', gitArgs(args), cwd, env, GIT_TIMEOUT, `git ${args[0]}`);

function trustedSource(source: string) {
  if (isAbsolute(source)) return realpathSync(source);
  const url = new URL(source);
  if (!['https:', 'ssh:'].includes(url.protocol) || url.password || (url.protocol === 'https:' && url.username))
    throw new Error('The host landing source must be an absolute local path or a credential-free HTTPS/SSH URL.');
  return url.href;
}

export async function prepareCandidate(source: string, scratch: string, row: Landing) {
  const candidateDir = join(scratch, 'checkout');
  mkdirSync(candidateDir);
  await git(candidateDir, ['init', '--initial-branch=master']);
  await git(candidateDir, ['fetch', '--no-tags', '--', trustedSource(source), row.commit_id]);
  if (await git(candidateDir, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']) !== row.commit_id)
    throw new Error('The trusted source did not return the reviewed commit.');
  const parents = (await git(candidateDir, ['show', '-s', '--format=%P', row.commit_id])).split(' ');
  const transitionMerge = parents.length === 2 && parents[0] === row.base_id;
  if (!transitionMerge) {
    if (parents.length !== 1 || row.commit_id === row.base_id)
      throw new Error('The reviewed linear head must be a strict descendant of the expected master.');
    try {
      await git(candidateDir, ['merge-base', '--is-ancestor', row.base_id, row.commit_id]);
    } catch (error) {
      throw new Error(`The reviewed linear head must descend from the expected master.\n${(error as Error).message}`);
    }
    if (await git(candidateDir, ['rev-list', '--count', '--merges', `${row.base_id}..${row.commit_id}`]) !== '0')
      throw new Error('The reviewed linear range contains a merge commit.');
  }
  if (await git(candidateDir, ['rev-parse', `${row.commit_id}^{tree}`]) !== row.tree_id)
    throw new Error('The resulting commit does not match the reviewed base and tree.');
  const candidate = row.commit_id;
  await git(candidateDir, ['checkout', '--detach', candidate]);
  // A source landing does not install or replace the live host's dependencies.
  if (await git(candidateDir, ['diff', '--name-only', row.base_id, candidate, '--', 'package-lock.json']))
    throw new Error('The dependency lock changed. Deploy dependencies separately before enabling a source-only landing.');
  return { candidate, candidateDir };
}

const manualFixtures = new Set([
  'browser-restart.ts', 'codex-cost-browser.ts', 'draft-fixture.ts',
  'live-shutdown.ts', 'migrate-live-copy.ts', 'shutdown-child.ts',
]);
export async function checkCandidate(cwd: string, scratch: string, log: (line: string) => void) {
  const home = join(scratch, 'test-home');
  mkdirSync(home);
  // Start checks with ambient process essentials only, plus disposable harness/provider paths.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SYSTEMDRIVE|OS|LANG|LC_ALL|NUMBER_OF_PROCESSORS)$/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
    HARNESS_HOME: join(home, 'data'), CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'),
    npm_config_cache: join(home, 'npm-cache'), npm_config_userconfig: join(home, 'npmrc'), npm_config_globalconfig: join(home, 'global-npmrc') });
  const run = async (file: string, args: string[], label: string) => {
    log(`Running ${label}`);
    await command(file, args, cwd, env, CHECK_TIMEOUT, label);
  };
  const npm = (args: string[], label: string) => process.platform === 'win32'
    ? run(env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'npm.cmd', ...args], label)
    : run('npm', args, label);
  await npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund'], 'npm ci');
  await run(process.execPath, [join('node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], 'tsc --noEmit');
  await npm(['test'], 'npm test');
  for (const file of readdirSync(join(cwd, 'test')).sort()) {
    if (!file.endsWith('.ts') || file === 'smoke.ts' || manualFixtures.has(file)) continue;
    await run(process.execPath, ['--disable-warning=ExperimentalWarning', join('test', file)], `test/${file}`);
  }
}

export async function importCandidate(target: string, candidateDir: string, candidate: string) {
  await git(target, ['fetch', '--no-tags', '--no-write-fetch-head', '--', resolve(candidateDir), candidate]);
}

export function publishCandidate(target: string, row: Landing, candidate: string) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename,
    '--publish', String(row.id), row.base_id, candidate, String(process.pid)],
    { cwd: target, env: gitEnv(), windowsHide: true, timeout: 75_000, encoding: 'utf8' });
  if (result.error || result.status !== 0)
    throw new Error(`Git publication failed\n${tail(result.error?.message ?? result.stderr ?? '')}`);
}

async function publishWithRefLock(target: string, id: string, base: string, candidate: string, owner: number) {
  if (!/^\d+$/.test(id) || ![base, candidate].every(oid => /^[0-9a-f]{40}$/.test(oid)) || !Number.isSafeInteger(owner) || owner < 1)
    throw new Error('Invalid publication arguments.');
  cleanTarget(target, base);
  const child = spawn('git', gitArgs(['update-ref', '-m', `Harness landing ${id}`, '--stdin']), {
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
