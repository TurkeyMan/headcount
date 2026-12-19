// Installed outside the Serve checkout with its three local imports. This entry
// point can run before a Serve version with dependency deployment support.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { cleanTarget, commonGitDir, localGit, protectUntracked } from './landing-worktree.ts';
import { createGithubMasterCiVerifier, type GithubMasterCiResult } from './github-master-ci.ts';
import { dependencyProblems } from './serve-dependencies.ts';

const SOURCE = 'https://github.com/TurkeyMan/headcount.git';
const WORKFLOW = '.github/workflows/full-suite.yml';
const PINS = ['src/landing-preflight.ts', 'src/landing-worktree.ts', WORKFLOW];
const OID = /^[0-9a-f]{40}$/;
const BLOCKED = 'An unfinished GitHub deployment requires follower recovery.';
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

export type Bootstrap = {
  checkout: string; home: string; staging: string; preflight: string; manager: string;
  operator: string; operatorLauncher: string;
  port: number; max?: number; companies?: string;
};
type CiPassed = Extract<GithubMasterCiResult, { status: 'passed' }>;
type Plan = { base: string; candidate: string; lock: string; ci: CiPassed; stage: string };
type Heartbeat = { pid: number; at: string; clean: boolean; running: number; restartable?: boolean; requested?: boolean };
type Runtime = {
  source: string;
  verify: (candidate: string) => Promise<GithubMasterCiResult>;
  // The Windows process query reports the old listener, any surviving restart waiter, and the successor.
  processes: () => { pid: number; parent: number; command: string }[];
};

function outside(parent: string, child: string) {
  const path = relative(parent, child);
  return isAbsolute(path) || path === '..' || /^\.\.[\\/]/.test(path);
}

function tree(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== resolve(path))
    throw new Error(`Expected an ordinary directory: ${path}`);
  return path;
}

function serveHome(cfg: Bootstrap) {
  return resolve(process.env.HARNESS_SERVE_HOME ?? cfg.home);
}

function deploymentJournal(cfg: Bootstrap) {
  const path = join(serveHome(cfg), 'serve.db');
  if (existsSync(path)) {
    const db = openDb(path, true);
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deployment_import'").get() &&
          db.prepare('SELECT 1 FROM deployment_import WHERE singleton=1').get()) return path;
    } finally { db.close(); }
  }
  return join(cfg.home, 'harness.db');
}

function readServeHeartbeat(cfg: Bootstrap): Heartbeat | undefined {
  const file = join(serveHome(cfg), 'serve.db');
  if (existsSync(file)) {
    const db = openDb(file, true);
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='serve_runtime'").get()) {
        const row = db.prepare('SELECT pid, heartbeat AS at, clean, restart_by FROM serve_runtime WHERE singleton=1').get();
        if (row) return { pid: Number(row.pid), at: String(row.at), clean: !!row.clean, running: row.clean ? 0 : -1,
          restartable: true, requested: row.restart_by !== null };
      }
    } finally { db.close(); }
  }
  return readHeartbeat(cfg.home);
}

function readHeartbeat(home: string): Heartbeat | undefined {
  try { return JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')); }
  catch { return; }
}

function restartable(host: Heartbeat | undefined): host is Heartbeat {
  if (!host?.restartable || host.clean || !Number.isSafeInteger(host.pid) || host.pid <= 0) return false;
  const age = Date.now() - Date.parse(host.at);
  return age >= 0 && age < 15_000;
}

async function listenerReady(port: number) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
    await response.body?.cancel();
    return response.ok;
  } catch { return false; }
}

function openDb(file: string, readOnly = false) {
  const db = new DatabaseSync(file, { readOnly });
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}

function lease(file: string) {
  const db = openDb(file);
  try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); return db; }
  catch (error) { db.close(); throw error; }
}

function installEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(Path|PathExt|SystemRoot|SystemDrive|ComSpec|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(key)));
}

function checkDependencies(checkout: string) {
  return dependencyProblems(checkout, async (file, args, cwd, timeout) => {
    const result = spawnSync(file, args, { cwd, timeout, env: installEnv(), encoding: 'utf8', windowsHide: true });
    return { code: result.status, output: result.error?.message ?? result.stderr };
  });
}

function npmCi(stage: string, networkInstall: boolean) {
  if (networkInstall) {
    if (existsSync(join(stage, '.npmrc'))) throw new Error('Project npm configuration needs operator review.');
    const lock = JSON.parse(readFileSync(join(stage, 'package-lock.json'), 'utf8'));
    for (const [path, entry] of Object.entries(lock.packages ?? {}) as [string, { resolved?: string; integrity?: string; link?: boolean }][]) {
      if (!path) continue;
      if (entry.link || !entry.integrity || !entry.resolved?.startsWith('https://registry.npmjs.org/'))
        throw new Error(`Dependency source needs operator review: ${path}`);
    }
  }
  const flags = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org'];
  const env: NodeJS.ProcessEnv = { ...installEnv(), npm_config_userconfig: join(stage, '.unused-user-npmrc'),
    npm_config_globalconfig: join(stage, '.unused-global-npmrc') };
  const result = process.platform === 'win32'
    ? spawnSync(join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      ['/d', '/c', 'npm.cmd', ...flags], { cwd: stage, env, windowsHide: true, timeout: 180_000 })
    : spawnSync('npm', flags, { cwd: stage, env, timeout: 180_000 });
  if (result.status !== 0 || result.error) throw new Error('Clean dependency install failed in the isolated stage.');
}

export function loadBootstrap(file: string): Bootstrap {
  const p = JSON.parse(readFileSync(file, 'utf8')) as Bootstrap;
  for (const dir of [p.checkout, p.home, p.staging]) {
    if (!isAbsolute(dir)) throw new Error('Bootstrap directories must be absolute.');
    tree(dir);
  }
  if (!outside(p.checkout, p.staging) || !outside(p.home, p.staging) || !outside(p.staging, p.checkout)
    || !outside(p.staging, p.home) || statSync(p.checkout).dev !== statSync(p.staging).dev)
    throw new Error('Stage outside the checkout and company home, on the checkout volume.');
  if (!isAbsolute(p.preflight) || !outside(p.checkout, realpathSync(p.preflight))
    || !validHandle(p.manager) || !validHandle(p.operator) || !Number.isSafeInteger(p.port) || p.port < 1 || p.port > 65535
    || (p.max !== undefined && (!Number.isSafeInteger(p.max) || p.max < 0))
    || (p.companies !== undefined && !isAbsolute(p.companies))) throw new Error('Invalid operator invocation.');
  if (typeof p.operatorLauncher !== 'string' || !isAbsolute(p.operatorLauncher)
    || extname(p.operatorLauncher).toLowerCase() !== '.ps1')
    throw new Error('Configure the normal operator PowerShell launcher.');
  const launcher = realpathSync(p.operatorLauncher);
  if (!lstatSync(launcher).isFile() || [p.checkout, p.home, p.staging].some(dir => !outside(dir, launcher)))
    throw new Error('Keep the normal operator launcher outside the checkout, company home and stage.');
  return { ...p, operatorLauncher: launcher };
}

function validHandle(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(value);
}

function requireOperator(cfg: Bootstrap) {
  const db = openDb(join(cfg.home, 'harness.db'), true);
  try {
    if (!db.prepare("SELECT 1 FROM staff WHERE handle=? AND kind='human' AND status='active'").get(cfg.operator))
      throw new Error('The configured Serve operator must be an active local human.');
  } finally { db.close(); }
}

function invocation(cfg: Bootstrap) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^HARNESS_(USER|SESSION)$/i.test(key)));
  return { cwd: cfg.checkout, env: { ...env, HARNESS_HOME: cfg.home, HARNESS_FOLLOW_GITHUB: '1' }, windowsHide: true };
}

function requestRestart(cfg: Bootstrap, dryRun: boolean) {
  const request = spawnSync(process.execPath, [join(cfg.checkout, 'src', 'cli.ts'), 'restart', '--as', cfg.manager,
    ...(dryRun ? ['--dry-run'] : [])], { ...invocation(cfg), encoding: 'utf8', timeout: 20_000 });
  if (request.status !== 0 || request.error) throw new Error('The existing manager restart command failed.');
}

async function verifyPlan(cfg: Bootstrap, candidate: string, runtime: Runtime): Promise<Plan> {
  if (!OID.test(candidate)) throw new Error('Supply the full master commit SHA.');
  const base = localGit(cfg.checkout, 'rev-parse', 'HEAD');
  cleanTarget(cfg.checkout, base);
  const stage = mkdtempSync(join(cfg.staging, 'deployment-'));
  localGit(stage, 'clone', '--no-local', '--no-checkout', '--', runtime.source, '.');
  const tip = localGit(stage, 'rev-parse', 'refs/remotes/origin/master');
  if (candidate !== tip || candidate === base) throw new Error('Candidate must be the current upstream master and differ from the deployed base.');
  localGit(stage, 'merge-base', '--is-ancestor', base, candidate);
  if (localGit(stage, 'diff', '--name-only', base, candidate, '--', ...PINS))
    throw new Error('A pinned launcher or CI workflow changed. Update it through the operator path.');
  const ci = await runtime.verify(candidate);
  if (ci.status !== 'passed' || ci.sha !== candidate || !Number.isSafeInteger(ci.runId) || ci.runId < 1
    || !Number.isSafeInteger(ci.attempt) || ci.attempt < 1) throw new Error('The exact master push check is not verified.');
  localGit(stage, 'checkout', '--detach', candidate);
  const lock = sha256(join(stage, 'package-lock.json'));
  if (sha256(join(cfg.checkout, 'package-lock.json')) === lock) throw new Error('The candidate does not change the dependency lock.');
  return { base, candidate, lock, ci, stage };
}

function recheckStage(cfg: Bootstrap, plan: Plan, runtime: Runtime) {
  if (localGit(plan.stage, 'ls-remote', '--exit-code', '--refs', '--', runtime.source, 'refs/heads/master')
    !== `${plan.candidate}\trefs/heads/master`) throw new Error('Upstream master moved. Approve the new candidate separately.');
  cleanTarget(cfg.checkout, plan.base);
  if (localGit(plan.stage, 'rev-parse', 'HEAD') !== plan.candidate
    || sha256(join(plan.stage, 'package-lock.json')) !== plan.lock)
    throw new Error('The staged candidate changed.');
}

function journal(cfg: Bootstrap, plan: Plan, old: Heartbeat) {
  const db = openDb(deploymentJournal(cfg));
  try {
    db.exec('BEGIN IMMEDIATE');
    if (!db.prepare('SELECT 1 FROM github_follower WHERE singleton=1').get())
      throw new Error('The configured home is not running the GitHub follower.');
    const current = readServeHeartbeat(cfg);
    if (!restartable(current) || current.pid !== old.pid || current.requested || existsSync(join(cfg.home, 'host.restart')))
      throw new Error('The original Serve changed while staging.');
    const { lastInsertRowid } = db.prepare(`INSERT INTO github_deployments (base_id,candidate_id,run_id,run_attempt,state,detail)
      VALUES (?,?,?,?,'blocked',?)`).run(plan.base, plan.candidate, plan.ci.runId, plan.ci.attempt,
      `Dependency deployment awaiting clean drain. Manager @${cfg.manager}. Stage ${plan.stage}, lock ${plan.lock}.`);
    db.exec('COMMIT');
    return Number(lastInsertRowid);
  } finally { db.close(); }
}

function transition(cfg: Bootstrap, id: number, state: 'blocked' | 'restart_pending', detail: string) {
  const db = openDb(deploymentJournal(cfg));
  try {
    if (db.prepare("UPDATE github_deployments SET state=?,detail=? WHERE id=? AND state='blocked'").run(state, detail, id).changes !== 1)
      throw new Error('The dependency deployment journal changed.');
  } finally { db.close(); }
}

async function waitForDrain(cfg: Bootstrap, old: Heartbeat, log: string, offset: number, runtime: Runtime) {
  for (let until = Date.now() + 120_000; Date.now() < until; await delay(250)) {
    const marker = readServeHeartbeat(cfg);
    if (marker && marker.pid !== old.pid) throw new Error('A different Serve wrote the heartbeat during drain.');
    let lines = '';
    if (existsSync(log)) {
      const fd = openSync(log, 'r');
      try {
        const length = fstatSync(fd).size - offset;
        if (length < 0 || length > 1024 * 1024) throw new Error('The restart log no longer provides a bounded handoff window.');
        const append = Buffer.alloc(length);
        lines = append.toString('utf8', 0, readSync(fd, append, 0, length, offset));
      } finally { closeSync(fd); }
    }
    const refusal = lines.indexOf(BLOCKED);
    // The old waiter first attempts the ordinary restart. Its installed preflight
    // rejects the blocked row. Wait for the waiter to exit before touching files.
    if (!lines.includes(`Replacement waiter ready for old PID ${old.pid}`) || !lines.includes('Old PID exited. Starting replacement serve.')
      || refusal === -1 || !lines.slice(refusal).includes('Replacement serve exited: 1')
      || !marker?.clean || marker.running !== 0 || Date.parse(marker.at) <= Date.parse(old.at)) continue;
    const processes = runtime.processes();
    if (!processes.some(p => p.pid === old.pid || (p.parent === old.pid && p.command.includes('Replacement waiter ready for old PID'))))
      return;
  }
  throw new Error('A clean drain and retirement of the old restart waiter could not be verified.');
}

async function promote(cfg: Bootstrap, plan: Plan, id: number, runtime: Runtime) {
  const gitDir = commonGitDir(cfg.checkout);
  const held: DatabaseSync[] = [];
  const backup = join(plan.stage, 'previous-node_modules');
  try {
    for (const lock of new Set([join(gitDir, 'harness-serve-v1.sqlite'), join(serveHome(cfg), 'harness-serve-v1.sqlite'),
      join(cfg.home, 'harness-serve-v1.sqlite'), join(gitDir, 'harness-landing.sqlite')])) held.push(lease(lock));
    recheckStage(cfg, plan, runtime);
    const staged = tree(join(plan.stage, 'node_modules'));
    const installed = tree(join(cfg.checkout, 'node_modules'));
    protectUntracked(cfg.checkout, plan.base, plan.candidate);
    transition(cfg, id, 'blocked', `Promoting ${plan.candidate} from ${plan.base}. Previous modules: ${backup}. Staging: ${plan.stage}.`);
    localGit(cfg.checkout, 'fetch', '--no-tags', '--no-write-fetch-head', '--', plan.stage, plan.candidate);
    localGit(cfg.checkout, 'merge', '--ff-only', plan.candidate);
    cleanTarget(cfg.checkout, plan.candidate);
    renameSync(installed, backup);
    renameSync(staged, installed);
    if (sha256(join(cfg.checkout, 'package-lock.json')) !== plan.lock || (await checkDependencies(cfg.checkout)).length)
      throw new Error('The promoted source and dependencies did not verify.');
    transition(cfg, id, 'restart_pending', `Applied verified dependency tree at ${plan.candidate}. Previous modules: ${backup}.`);
  } finally {
    for (const db of held.reverse()) db.close();
  }
}

async function waitForSuccessor(cfg: Bootstrap, id: number, expectedPid: (pid: number) => boolean, exited: () => boolean) {
  for (let deadline = Date.now() + 60_000; Date.now() < deadline && !exited(); await delay(250)) {
    const marker = readServeHeartbeat(cfg);
    if (!restartable(marker) || !expectedPid(marker.pid)) continue;
    const db = openDb(deploymentJournal(cfg), true);
    let state;
    try { state = db.prepare('SELECT state FROM github_deployments WHERE id=?').get(id)?.state; }
    finally { db.close(); }
    if (state === 'succeeded' && await listenerReady(cfg.port) && readServeHeartbeat(cfg)?.pid === marker.pid)
      return true;
  }
  return false;
}

async function startSuccessor(cfg: Bootstrap, id: number, oldPid: number, log: string) {
  const fd = openSync(log, 'a');
  try {
    const options = { ...invocation(cfg), detached: true, stdio: ['ignore', fd, fd] as ['ignore', number, number] };
    const child = spawn(process.execPath, ['--import', pathToFileURL(cfg.preflight).href,
      join(cfg.checkout, 'src', 'cli.ts'), 'serve', '--as', cfg.operator, '--port', String(cfg.port),
      ...(cfg.max === undefined ? [] : ['--max', String(cfg.max)]),
      ...(cfg.companies === undefined ? [] : ['--companies', cfg.companies])], options);
    let startError: Error | undefined;
    child.on('error', error => { startError = error; });
    const exited = () => !!startError || child.exitCode !== null || child.signalCode !== null;
    child.unref();
    if (await waitForSuccessor(cfg, id, pid => pid === child.pid, exited)) return;
    // Let the ordinary Serve leases arbitrate launches. Hold if the child is
    // still alive or another listener has already appeared.
    if (!exited() || await listenerReady(cfg.port))
      throw new Error('Successor readiness is unresolved. Check the running process before relaunching.');
    console.warn('The bootstrap successor exited before readiness. Starting the normal operator launcher once.');
    // Windows PowerShell can exit without running -File when started detached.
    // The runner is already detached. Let the normal launcher start its child.
    const fallback = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-File', cfg.operatorLauncher], { ...options, detached: false });
    let fallbackError: Error | undefined;
    fallback.on('error', error => { fallbackError = error; });
    fallback.unref();
    // The operator launcher may exit after spawning its Serve process.
    if (await waitForSuccessor(cfg, id, pid => pid !== oldPid && pid !== child.pid,
      () => !!fallbackError || (fallback.exitCode !== null && fallback.exitCode !== 0))) return;
    throw new Error('The normal operator launcher did not produce a ready successor.', { cause: fallbackError });
  } finally { closeSync(fd); }
}

/** The runner's caller owns the Windows session and the installed bootstrap. */
export async function deployDependencies(cfg: Bootstrap, candidate: string, runtime: Runtime, apply: boolean) {
  const old = readServeHeartbeat(cfg);
  if (!restartable(old))
    throw new Error('A current restart-capable Serve heartbeat is required.');
  const entry = join(cfg.checkout, 'src', 'cli.ts').toLowerCase().replaceAll('\\', '/');
  if (!runtime.processes().some(p => p.pid === old.pid && p.command.toLowerCase().replaceAll('\\', '/').includes(entry)))
    throw new Error('The heartbeat is not from the expected Serve entry point.');
  requireOperator(cfg);
  requestRestart(cfg, true);
  const plan = await verifyPlan(cfg, candidate, runtime);
  console.log(JSON.stringify({ base: plan.base, candidate, lock: plan.lock, ci: plan.ci, stage: plan.stage, apply }));
  if (!apply) return;
  npmCi(plan.stage, runtime.source === SOURCE);
  const problems = await checkDependencies(plan.stage);
  if (problems.length) throw new Error(`Staged dependency verification failed: ${problems[0]}`);
  const ci = await runtime.verify(candidate);
  if (ci.status !== 'passed' || ci.sha !== candidate || ci.runId !== plan.ci.runId || ci.attempt !== plan.ci.attempt)
    throw new Error('The verified master run changed during staging.');
  requestRestart(cfg, true);
  requireOperator(cfg);
  recheckStage(cfg, plan, runtime);
  protectUntracked(cfg.checkout, plan.base, plan.candidate);
  const log = join(serveHome(cfg), 'logs', 'host-serve.out.log');
  const offset = existsSync(log) ? statSync(log).size : 0;
  const id = journal(cfg, plan, old);
  try {
    requestRestart(cfg, false);
    await waitForDrain(cfg, old, log, offset, runtime);
    await promote(cfg, plan, id, runtime);
    await startSuccessor(cfg, id, old.pid, log);
    console.log(`Serve is listening on deployment ${id} at ${candidate}.`);
  } catch (error) {
    throw new Error(`Deployment ${id} requires operator reconciliation. State and files retained in ${plan.stage}.`, { cause: error });
  }
  return id;
}

export function windowsProcesses(): ReturnType<Runtime['processes']> {
  const query = "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" -ErrorAction Stop | ForEach-Object { @{pid=$_.ProcessId;parent=$_.ParentProcessId;command=$_.CommandLine} } | ConvertTo-Json -Compress";
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query],
    { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (result.status !== 0 || result.error) throw new Error('Windows process inspection failed.');
  if (!result.stdout.trim()) return [];
  const rows = JSON.parse(result.stdout);
  return (Array.isArray(rows) ? rows : [rows]).map(p => ({ ...p, command: p.command ?? '' }));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [file, candidate, flag, ...extra] = process.argv.slice(2);
  if (process.platform !== 'win32' || !file || !candidate || !OID.test(candidate)
    || (flag && flag !== '--apply' && flag !== '--run') || extra.length)
    throw new Error('Usage on Windows: node dependency-deploy.ts <operator-config.json> <master-sha> [--apply]');
  const config = realpathSync(file);
  const cfg = loadBootstrap(config);
  if (!outside(cfg.checkout, config) || !outside(cfg.home, config) || !outside(cfg.checkout, import.meta.filename)
    || !outside(cfg.home, import.meta.filename)) throw new Error('Install this bootstrap and config outside live Serve state.');
  const workflowBlob = process.env.HARNESS_GITHUB_CI_WORKFLOW_BLOB;
  if (process.env.HARNESS_LAND_SOURCE !== SOURCE || !workflowBlob
    || localGit(cfg.checkout, 'rev-parse', `HEAD:${WORKFLOW}`) !== workflowBlob)
    throw new Error('Use the operator launcher’s pinned follower environment.');
  const preflightPin = [cfg.preflight, join(dirname(cfg.preflight), 'landing-worktree.ts')].map(sha256).join(',');
  if (preflightPin !== process.env.HARNESS_LAND_PREFLIGHT_SHA256)
    throw new Error('The operator preload files do not match the launcher pins.');
  if (flag === '--apply') {
    const log = join(cfg.staging, 'dependency-deploy.log'), fd = openSync(log, 'a');
    try {
      const runner = spawn(process.execPath, [import.meta.filename, config, candidate, '--run'],
        { cwd: cfg.staging, env: process.env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
      await new Promise<void>((ok, fail) => { runner.once('spawn', ok); runner.once('error', fail); });
      runner.unref();
      console.log(`Started the dependency deployment runner for ${candidate}. Output: ${log}`);
    } finally { closeSync(fd); }
  } else {
    const lock = join(cfg.staging, 'dependency-deploy.lock');
    const fd = openSync(lock, 'wx');
    try {
      await deployDependencies(cfg, candidate, {
        source: SOURCE,
        processes: windowsProcesses,
        verify: createGithubMasterCiVerifier({ repository: 'TurkeyMan/headcount', repositoryId: 1494069525,
          workflowId: 452088994, workflowPath: WORKFLOW, workflowBlob, jobName: 'Linux landing suite' }),
      }, flag === '--run');
    } finally { closeSync(fd); unlinkSync(lock); }
  }
}
