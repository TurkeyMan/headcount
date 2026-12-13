// T-215: Serve must not hand over to a replacement that cannot load its dependencies.
// The running process keeps its modules in memory, so a damaged node_modules only
// shows when the replacement starts. Check (and repair) before the old Serve stops.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type LockEntry = { version?: string; link?: boolean; optional?: boolean; devOptional?: boolean; os?: string[]; cpu?: string[] };
type Runner = (file: string, args: string[], cwd: string, timeout: number) => Promise<{ code: number | null; output: string }>;

const IMPORT_TIMEOUT = 60_000;
const REPAIR_TIMEOUT = 300_000;
const REPAIR_BACKOFF = 10 * 60_000;

export class ServeDependencyHold extends Error {
  readonly problems: string[];
  constructor(message: string, problems: string[]) {
    super(message);
    this.problems = problems;
  }
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));

// npm skips an entry whose os/cpu list excludes this platform (a leading ! negates).
function platformMatches(list: string[] | undefined, value: string) {
  if (!list?.length) return true;
  if (list.includes(`!${value}`)) return false;
  const allowed = list.filter(entry => !entry.startsWith('!'));
  return !allowed.length || allowed.includes(value);
}

/** Every package package-lock.json installs that is absent or at another version on disk. */
export function lockedPackageProblems(checkout: string): string[] {
  const lockPath = join(checkout, 'package-lock.json');
  if (!existsSync(lockPath)) return [];
  const packages = (readJson(lockPath).packages ?? {}) as Record<string, LockEntry>;
  const problems: string[] = [];
  for (const [path, entry] of Object.entries(packages)) {
    if (!path.startsWith('node_modules/') || entry.link) continue;
    if (!platformMatches(entry.os, process.platform) || !platformMatches(entry.cpu, process.arch)) continue;
    const manifest = join(checkout, path, 'package.json');
    let version: string | undefined;
    try { version = readJson(manifest).version; }
    catch {
      // An optional package npm could not install here is not a defect.
      if (!entry.optional) problems.push(`${path.slice('node_modules/'.length)} is missing`);
      continue;
    }
    if (entry.version && version !== entry.version)
      problems.push(`${path.slice('node_modules/'.length)} is ${version}, lock has ${entry.version}`);
  }
  return problems;
}

const run: Runner = (file, args, cwd, timeout) => new Promise(done => {
  const child = spawn(file, args, { cwd, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const collect = (data: Buffer) => { output = (output + data.toString()).slice(-4000); };
  child.stdout!.on('data', collect);
  child.stderr!.on('data', collect);
  const timer = setTimeout(() => {
    if (process.platform === 'win32' && child.pid !== undefined)
      spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 5000 });
    child.kill('SIGKILL');
    output += `\n(timed out after ${timeout}ms)`;
  }, timeout);
  child.once('error', error => { clearTimeout(timer); done({ code: null, output: `${output}\n${error.message}` }); });
  child.once('close', code => { clearTimeout(timer); done({ code, output }); });
});

// Runs in a fresh Node process, so it sees the files on disk rather than this process's module cache.
const importProbe = `
  const failed = [];
  for (const specifier of JSON.parse(process.argv[1])) {
    try { await import(specifier); }
    catch (error) { failed.push(specifier + ': ' + (error.code ?? error.message ?? error)); }
  }
  if (failed.length) { console.error(failed.join('\\n')); process.exit(1); }
`;

/** Import each runtime dependency of the checkout in a child Node process. */
export async function importProblems(checkout: string, runner: Runner = run): Promise<string[]> {
  const manifest = join(checkout, 'package.json');
  if (!existsSync(manifest)) return [];
  const specifiers = Object.keys(readJson(manifest).dependencies ?? {});
  if (!specifiers.length) return [];
  const { code, output } = await runner(process.execPath,
    ['--input-type=module', '-e', importProbe, JSON.stringify(specifiers)], checkout, IMPORT_TIMEOUT);
  if (code === 0) return [];
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length ? lines.map(line => `import ${line}`) : [`import probe failed (${code})`];
}

export async function dependencyProblems(checkout: string, runner: Runner = run) {
  const problems = lockedPackageProblems(checkout);
  // A missing locked package already decides the outcome; skip the slower probe.
  return problems.length ? problems : importProblems(checkout, runner);
}

/**
 * Restore packages from package-lock.json in place. `npm ci` would delete node_modules first,
 * which breaks the running Serve's lazy loads and anything linked into it; `npm install`
 * only adds, replaces or prunes individual packages. --no-save keeps tracked files untouched.
 */
export async function repairDependencies(checkout: string, runner: Runner = run) {
  const args = ['install', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund'];
  const result = process.platform === 'win32'
    ? await runner(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'npm.cmd', ...args], checkout, REPAIR_TIMEOUT)
    : await runner('npm', args, checkout, REPAIR_TIMEOUT);
  return result;
}

export type DependencyGateOptions = { log: (line: string) => void; runner?: Runner; now?: () => number };

/** Checks a checkout before Serve restarts into it; repairs once, then holds. Concurrent calls share one run. */
export class ServeDependencyGate {
  private pending?: Promise<{ repaired: boolean }>;
  private lastRepair = -Infinity;
  private readonly checkout: string;
  private readonly options: DependencyGateOptions;

  constructor(checkout: string, options: DependencyGateOptions) {
    this.checkout = checkout;
    this.options = options;
  }

  ensure(): Promise<{ repaired: boolean }> {
    this.pending ??= this.run().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async run() {
    const { log, runner = run, now = Date.now } = this.options;
    const problems = await dependencyProblems(this.checkout, runner);
    if (!problems.length) return { repaired: false };
    log(`[deps] Restart check found ${problems.length} dependency problem(s) in ${this.checkout}: ${problems.slice(0, 5).join('; ')}`);
    // Avoid rerunning npm on every follower poll after a repair that did not help.
    if (now() - this.lastRepair < REPAIR_BACKOFF)
      throw new ServeDependencyHold('Dependencies are still broken after a recent repair attempt. Restart held; the current Serve keeps running.', problems);
    this.lastRepair = now();
    log('[deps] Repairing with npm install --ignore-scripts --no-save. The current Serve keeps running.');
    const repair = await repairDependencies(this.checkout, runner);
    const remaining = await dependencyProblems(this.checkout, runner);
    if (remaining.length) {
      const npm = repair.code === 0 ? '' : ` npm install failed (${repair.code}): ${repair.output.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')}`;
      throw new ServeDependencyHold(`Dependency repair did not fix ${remaining.length} problem(s). Restart held; the current Serve keeps running.${npm}`, remaining);
    }
    this.lastRepair = -Infinity;
    log('[deps] Dependencies repaired and verified. Continuing the restart.');
    return { repaired: true };
  }
}
