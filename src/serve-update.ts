// A deployment that changes package-lock.json needs its packages replaced while no Serve is
// using them. The running Serve stages and verifies them here; the restart waiter calls
// runUpdate after that Serve exits, then starts the replacement with the same invocation.
// The waiter runs a copy of this file from the stage, so it must import only Node built-ins
// and modules that do the same.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { publishMaster } from './landing-git.ts';
import { commonGitDir, localGit, recoverPublication, targetHead } from './landing-worktree.ts';
import { dependencyProblems } from './serve-dependencies.ts';

export type ServeUpdate = { id: number; base: string; candidate: string; checkout: string; home: string; stage: string };
type Lock = { packages?: Record<string, { version?: string; resolved?: string; integrity?: string; link?: boolean }> };

const INSTALL_TIMEOUT = 300_000;
const READY_TIMEOUT = 120_000;
const FILE_TIMEOUT = 30_000;
const REGISTRY = 'https://registry.npmjs.org/';

// Beside the checkout: directories are moved between the two, which needs one volume.
export const stageDir = (checkout: string) => join(dirname(checkout), `.${basename(checkout)}-update`);
export const helperUrl = (stage: string) => pathToFileURL(join(stage, 'helper', 'serve-update.ts')).href;

/** What a lock change installs, for the manager who approves it. */
export function packageChanges(before: Lock, after: Lock): string[] {
  const old = before.packages ?? {}, next = after.packages ?? {}, changes: string[] = [];
  for (const path of [...new Set([...Object.keys(old), ...Object.keys(next)])].filter(Boolean).sort()) {
    const name = path.replace(/^node_modules\//, ''), from = old[path], to = next[path];
    if (!to) changes.push(`remove ${name} ${from.version ?? ''}`.trim());
    else if (!from) changes.push(`add ${name} ${to.version ?? ''}`.trim());
    else if (from.version !== to.version) changes.push(`${name} ${from.version} -> ${to.version}`);
    else if (from.integrity !== to.integrity || from.resolved !== to.resolved) changes.push(`${name} ${to.version} from a different source`);
  }
  return changes;
}

function requireRegistryPackages(checkout: string) {
  if (existsSync(join(checkout, '.npmrc'))) throw new Error('Project npm configuration needs operator review.');
  const lock = JSON.parse(readFileSync(join(checkout, 'package-lock.json'), 'utf8')) as Lock;
  for (const [path, entry] of Object.entries(lock.packages ?? {}))
    if (path && (entry.link || !entry.integrity || !entry.resolved?.startsWith(REGISTRY)))
      throw new Error(`Package source needs operator review: ${path}`);
}

async function cleanInstall(checkout: string) {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|SystemDrive|ComSpec|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(key)));
  // The stage is removed afterwards, so its cache never fills the profile volume.
  Object.assign(env, { npm_config_cache: join(dirname(checkout), 'npm-cache'), npm_config_userconfig: join(checkout, '.unused-user-npmrc'), npm_config_globalconfig: join(checkout, '.unused-global-npmrc') });
  const args = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', `--registry=${REGISTRY}`];
  const child = process.platform === 'win32'
    ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd: checkout, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn('npm', args, { cwd: checkout, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const collect = (data: Buffer) => { output = (output + data.toString()).slice(-2000); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const timer = setTimeout(() => { output += '\n(timed out)'; killTree(child); }, INSTALL_TIMEOUT);
  const code = await new Promise<number | null>(done => {
    child.once('error', error => { output += `\n${error.message}`; done(null); });
    child.once('close', done);
  });
  clearTimeout(timer);
  if (code !== 0) throw new Error(`Package install failed in the stage: ${output.trim().split(/\r?\n/).slice(-3).join(' | ')}`);
}

/** Installs and verifies the candidate's packages beside the checkout. Serve keeps running throughout. */
export async function stageUpdate(checkout: string, candidate: string): Promise<string> {
  const stage = stageDir(checkout);
  rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  mkdirSync(stage);
  if (statSync(stage).dev !== statSync(checkout).dev) throw new Error('The update stage must be on the checkout volume.');
  const staged = join(stage, 'checkout');
  localGit(stage, 'clone', '--local', '--shared', '--no-checkout', '--', checkout, staged);
  localGit(staged, 'checkout', '--detach', candidate);
  requireRegistryPackages(staged);
  await cleanInstall(staged);
  const problems = await dependencyProblems(staged);
  if (problems.length) throw new Error(`Staged packages did not verify: ${problems.slice(0, 3).join('; ')}`);
  // Publishing replaces the checkout's source, so the waiter keeps using this version's code.
  const helper = join(stage, 'helper');
  cpSync(import.meta.dirname, helper, { recursive: true,
    filter: path => path === import.meta.dirname || (dirname(path) === import.meta.dirname && extname(path) === '.ts') });
  writeFileSync(join(helper, 'package.json'), '{"type":"module"}\n');
  return stage;
}

function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 10_000 });
  else child.kill('SIGKILL');
}

async function retry<T>(action: () => T, retryable: (error: unknown) => boolean): Promise<T> {
  for (const deadline = Date.now() + FILE_TIMEOUT; ; await delay(250)) {
    try { return action(); }
    catch (error) { if (Date.now() >= deadline || !retryable(error)) throw error; }
  }
}

// Windows refuses to move a directory while a process that is still exiting has a file open in it.
const move = (from: string, to: string) => retry(() => renameSync(from, to),
  error => ['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? ''));

function openDb(file: string, readOnly = false) {
  const db = new DatabaseSync(file, { readOnly });
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}

/** The locks Serve's preflight holds: while we have them no other Serve can start from this checkout or home. */
async function exclusive<T>(update: ServeUpdate, action: () => Promise<T>): Promise<T> {
  const gitDir = commonGitDir(update.checkout), held: DatabaseSync[] = [];
  try {
    for (const path of [join(gitDir, 'harness-serve-v1.sqlite'), join(update.home, 'harness-serve-v1.sqlite'), join(gitDir, 'harness-landing.sqlite')])
      held.push(await retry(() => {
        const db = new DatabaseSync(path);
        try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); return db; }
        catch (error) { db.close(); throw error; }
      }, () => true));
    return await action();
  } finally { for (const db of held.reverse()) db.close(); }
}

function journalState(update: ServeUpdate) {
  const db = openDb(join(update.home, 'harness.db'), true);
  try { return (db.prepare('SELECT state FROM github_deployments WHERE id=?').get(update.id) as { state: string } | undefined)?.state; }
  finally { db.close(); }
}

function record(update: ServeUpdate, state: 'restart_pending' | 'rolled_back' | 'blocked', detail: string, failure?: string) {
  const db = openDb(join(update.home, 'harness.db'));
  try {
    db.exec('BEGIN IMMEDIATE');
    if (db.prepare('UPDATE github_deployments SET state=?,detail=? WHERE id=?').run(state, detail, update.id).changes !== 1)
      throw new Error('The deployment journal row is missing.');
    // Without its approval the same update is not tried again until a manager asks.
    if (failure !== undefined) db.prepare('UPDATE github_package_updates SET requested_by=NULL,failure=?,announced=0 WHERE candidate_id=?')
      .run(failure, update.candidate);
    db.exec('COMMIT');
  } finally { db.close(); }
}

const paths = (update: ServeUpdate) => ({
  live: join(update.checkout, 'node_modules'),
  staged: join(update.stage, 'checkout', 'node_modules'),
  previous: join(update.stage, 'previous-node_modules'),
  failed: join(update.stage, 'failed-node_modules'),
  snapshot: join(update.home, 'harness.before-update.db'),
});
const reason = (update: ServeUpdate) => `Harness GitHub deployment ${update.id}`;

async function apply(update: ServeUpdate) {
  const { live, staged, previous, snapshot } = paths(update);
  if (journalState(update) !== 'publishing' || targetHead(update.checkout) !== update.base)
    throw new Error('The checkout or deployment journal changed while Serve was stopping.');
  rmSync(snapshot, { force: true });
  const db = openDb(join(update.home, 'harness.db'), true);
  try { await backup(db, snapshot); } finally { db.close(); }
  // Packages first: if this process dies before the source moves, preflight starts the old source again.
  await move(live, previous);
  await move(staged, live);
  publishMaster(update.checkout, reason(update), update.base, update.candidate);
  const problems = await dependencyProblems(update.checkout);
  if (problems.length) throw new Error(`Installed packages did not verify: ${problems.slice(0, 3).join('; ')}`);
  record(update, 'restart_pending', `Deployment ${update.id} applied ${update.candidate} and its packages. Awaiting Serve.`);
}

async function restore(update: ServeUpdate, failure: string) {
  const { live, previous, failed } = paths(update);
  try {
    if (targetHead(update.checkout) === update.candidate)
      publishMaster(update.checkout, reason(update), update.candidate, update.base);
    else recoverPublication(update.checkout, { base_id: update.base, candidate_id: update.candidate });
    if (existsSync(previous)) {
      if (existsSync(live)) await move(live, failed);
      await move(previous, live);
    }
    record(update, 'rolled_back', `Deployment ${update.id} failed and ${update.base} was restored: ${failure}`, failure);
  } catch (error) {
    const detail = `Deployment ${update.id} failed (${failure}) and could not be undone: ${(error as Error).message} Files are kept in ${update.stage}.`;
    record(update, 'blocked', detail, failure);
    throw new Error(detail, { cause: error });
  }
}

/** The replacement marks its own deployment succeeded once its listener and follower are running. */
async function ready(update: ServeUpdate, child: ChildProcess) {
  let failure: Error | undefined;
  child.once('error', error => { failure = error; });
  for (const deadline = Date.now() + READY_TIMEOUT; Date.now() < deadline; await delay(250)) {
    if (failure) throw failure;
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`The new Serve exited at startup (${child.signalCode ?? child.exitCode}).`);
    if (journalState(update) === 'succeeded') return;
  }
  throw new Error(`The new Serve was not ready after ${READY_TIMEOUT / 1000} seconds.`);
}

async function stop(child: ChildProcess) {
  killTree(child);
  for (const deadline = Date.now() + FILE_TIMEOUT; child.pid !== undefined && child.exitCode === null && child.signalCode === null; await delay(100))
    if (Date.now() >= deadline) throw new Error(`The failed Serve (PID ${child.pid}) did not stop.`);
}

function discard(path: string) {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { console.error(`[update] Could not remove ${path}: ${(error as Error).message}`); }
}

/**
 * Runs in the restart waiter once the old Serve has exited. Returns the new Serve when it is ready,
 * or undefined when the previous version was put back and the caller should start that instead.
 * The database is not rewound: that would drop work recorded since. A copy from before is kept after a failure.
 */
export async function runUpdate(update: ServeUpdate, launch: () => ChildProcess): Promise<ChildProcess | undefined> {
  let child: ChildProcess | undefined;
  try {
    await exclusive(update, () => apply(update));
    console.log(`[update] Deployment ${update.id}: source and packages replaced. Starting the new Serve.`);
    child = launch();
    await ready(update, child);
    console.log(`[update] Deployment ${update.id}: the new Serve is ready.`);
    discard(update.stage);
    discard(paths(update).snapshot);
    return child;
  } catch (error) {
    const failure = (error as Error).message;
    console.error(`[update] Deployment ${update.id} failed: ${failure} Restoring ${update.base}.`);
    if (child) await stop(child);
    await exclusive(update, () => restore(update, failure));
    console.error(`[update] The previous version is restored. Starting it. Database copy from before the update: ${paths(update).snapshot}`);
    discard(update.stage);
    return undefined;
  }
}
