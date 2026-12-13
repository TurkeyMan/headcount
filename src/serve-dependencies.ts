// T-215: Serve must not hand over to a replacement that cannot load its dependencies.
// The running process keeps its modules in memory, so a damaged node_modules only
// shows when the replacement starts. Check (and repair) before the old Serve stops.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

type LockEntry = { version?: string; link?: boolean; optional?: boolean; devOptional?: boolean; os?: string[]; cpu?: string[] };
type Runner = (file: string, args: string[], cwd: string, timeout: number) => Promise<{ code: number | null; output: string }>;
/** problems: what is wrong, for logs and alerts. damaged: installed package directories (lock paths) whose files are incomplete. */
export type DependencyReport = { problems: string[]; damaged: string[] };

const IMPORT_TIMEOUT = 60_000;
const REPAIR_TIMEOUT = 300_000;
const REPAIR_BACKOFF = 10 * 60_000;
// Inside node_modules (ignored by git, so the checkout stays clean) and dot-named, so npm does not treat it as a package.
const QUARANTINE = join('node_modules', '.serve-repair');

export class ServeDependencyHold extends Error {
  readonly problems: string[];
  constructor(message: string, problems: string[]) {
    super(message);
    this.problems = problems;
  }
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
const packageName = (lockPath: string) => lockPath.slice(lockPath.lastIndexOf('node_modules/') + 'node_modules/'.length);

// npm skips an entry whose os/cpu list excludes this platform (a leading ! negates).
function platformMatches(list: string[] | undefined, value: string) {
  if (!list?.length) return true;
  if (list.includes(`!${value}`)) return false;
  const allowed = list.filter(entry => !entry.startsWith('!'));
  return !allowed.length || allowed.includes(value);
}

/**
 * A package whose manifest survived but whose files did not passes the version check, and npm
 * install treats it as up to date. Flag it when its declared main resolves to nothing, or when
 * none of its runtime exports targets exist. Published packages do ship some dangling export
 * targets (@modelcontextprotocol/sdk 1.32 declares a root export it does not include), so one
 * missing target is not evidence of damage; the import probe catches what this misses.
 */
function missingEntry(dir: string, manifest: { main?: unknown; exports?: unknown }): string | undefined {
  if (typeof manifest.main === 'string' && manifest.main) {
    const main = join(dir, manifest.main);
    if (!['', '.js', '.json', '.cjs', '.mjs', '.node', `${sep}index.js`, `${sep}index.json`].some(suffix => existsSync(main + suffix)))
      return manifest.main;
  }
  const targets: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === 'string') { if (value.startsWith('./') && !value.includes('*')) targets.push(value); }
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object')
      for (const [key, inner] of Object.entries(value)) if (!key.startsWith('types') && !key.includes('*')) visit(inner);
  };
  visit(manifest.exports);
  const runtime = targets.filter(target => !target.endsWith('.json') && !target.endsWith('.d.ts'));
  if (runtime.length && !runtime.some(target => existsSync(join(dir, target)))) return runtime[0];
  return undefined;
}

/** Every package package-lock.json installs that is absent, at another version, or missing its entry files on disk. */
export function lockedPackageReport(checkout: string): DependencyReport {
  const lockPath = join(checkout, 'package-lock.json');
  // Without a readable lock the checkout cannot be shown to match what it claims: fail closed.
  let lock;
  try { lock = readJson(lockPath); }
  catch (error) {
    return { problems: [existsSync(lockPath) ? `package-lock.json is unreadable: ${(error as Error).message}` : 'package-lock.json is missing'], damaged: [] };
  }
  if (!lock || typeof lock.packages !== 'object' || lock.packages === null)
    return { problems: ['package-lock.json has no packages map (lockfileVersion 2 or later is required)'], damaged: [] };
  const problems: string[] = [], damaged: string[] = [];
  for (const [path, entry] of Object.entries(lock.packages as Record<string, LockEntry>)) {
    if (!path.startsWith('node_modules/') || entry.link) continue;
    if (!platformMatches(entry.os, process.platform) || !platformMatches(entry.cpu, process.arch)) continue;
    const dir = join(checkout, path);
    let manifest;
    try { manifest = readJson(join(dir, 'package.json')); }
    catch {
      // An optional package npm could not install here is not a defect.
      if (!entry.optional && !existsSync(dir)) problems.push(`${packageName(path)} is missing`);
      else if (!entry.optional) { problems.push(`${packageName(path)} has no readable package.json`); damaged.push(path); }
      continue;
    }
    if (entry.version && manifest.version !== entry.version) {
      problems.push(`${packageName(path)} is ${manifest.version}, lock has ${entry.version}`);
      continue;
    }
    const missing = missingEntry(dir, manifest);
    if (missing) { problems.push(`${packageName(path)} is missing ${missing}`); damaged.push(path); }
  }
  return { problems, damaged };
}

export const lockedPackageProblems = (checkout: string) => lockedPackageReport(checkout).problems;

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
    catch (error) { failed.push(specifier + ': ' + (error.code ?? 'ERROR') + ' ' + String(error.message ?? error).split('\\n')[0]); }
  }
  if (failed.length) { console.error(failed.join('\\n')); process.exit(1); }
`;

/** The installed package (as a lock path) that holds a file a module error names, if any. */
function packageOf(checkout: string, line: string): string | undefined {
  const root = join(checkout, 'node_modules') + sep;
  for (const match of line.matchAll(/'([^']+)'/g)) {
    const file = match[1].replace(/^file:\/\/\/?/, '').replace(/[\\/]/g, sep);
    if (!file.toLowerCase().startsWith(root.toLowerCase())) continue;
    const parts = file.slice(root.length).split(sep);
    const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (name && !name.startsWith('.')) return `node_modules/${name}`;
  }
  return undefined;
}

/** Import each runtime dependency of the checkout in a child Node process. */
export async function importReport(checkout: string, runner: Runner = run): Promise<DependencyReport> {
  const manifestPath = join(checkout, 'package.json');
  let manifest;
  try { manifest = readJson(manifestPath); }
  catch (error) {
    return { problems: [existsSync(manifestPath) ? `package.json is unreadable: ${(error as Error).message}` : 'package.json is missing'], damaged: [] };
  }
  const specifiers = Object.keys(manifest?.dependencies ?? {});
  if (!specifiers.length) return { problems: [], damaged: [] };
  const { code, output } = await runner(process.execPath,
    ['--input-type=module', '-e', importProbe, JSON.stringify(specifiers)], checkout, IMPORT_TIMEOUT);
  if (code === 0) return { problems: [], damaged: [] };
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const damaged = [...new Set(lines.map(line => packageOf(checkout, line)).filter((path): path is string => !!path))];
  return { problems: lines.length ? lines.map(line => `import ${line}`) : [`import probe failed (${code})`], damaged };
}

export const importProblems = async (checkout: string, runner: Runner = run) => (await importReport(checkout, runner)).problems;

export async function dependencyReport(checkout: string, runner: Runner = run): Promise<DependencyReport> {
  const locked = lockedPackageReport(checkout);
  // A lock problem already decides the outcome; skip the slower probe.
  return locked.problems.length ? locked : importReport(checkout, runner);
}

export const dependencyProblems = async (checkout: string, runner: Runner = run) => (await dependencyReport(checkout, runner)).problems;

/**
 * Restore packages from package-lock.json in place. `npm ci` would delete node_modules first,
 * which breaks the running Serve's lazy loads and anything linked into it; `npm install`
 * only adds, replaces or prunes individual packages. --no-save keeps tracked files untouched.
 *
 * npm install leaves a package whose manifest and version survived alone, even when its files
 * did not. Each damaged package is moved aside first so npm sees it as missing and reinstalls it.
 * The originals stay in quarantine until settleQuarantine decides, after the re-check, whether
 * npm's copies are verified or the originals go back.
 */
export async function repairDependencies(checkout: string, runner: Runner = run, damaged: string[] = []) {
  const quarantine = join(checkout, QUARANTINE, `${process.pid}-${Date.now()}`);
  const moved: Quarantined[] = [];
  for (const [index, path] of damaged.entries()) {
    const from = join(checkout, path), to = join(quarantine, String(index));
    try {
      mkdirSync(quarantine, { recursive: true });
      renameSync(from, to);
      moved.push({ from, to });
    } catch { /* missing already, or locked (a loaded native addon): npm gets the chance anyway */ }
  }
  const args = ['install', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund'];
  let result: { code: number | null; output: string };
  try {
    result = process.platform === 'win32'
      ? await runner(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'npm.cmd', ...args], checkout, REPAIR_TIMEOUT)
      : await runner('npm', args, checkout, REPAIR_TIMEOUT);
  } catch (error) { result = { code: null, output: String((error as Error)?.message ?? error) }; }
  return { ...result, quarantine, moved };
}

type Quarantined = { from: string; to: string };

/**
 * Finishes a repair. verified (the re-check passed): npm's copies stay and the originals are deleted.
 * Otherwise every original goes back where it was, so the live Serve keeps exactly the files it had;
 * whatever npm left in its place is moved aside first and deleted only once the original is back.
 * Returns the quarantine paths of originals that could not be restored. They are never deleted.
 */
export function settleQuarantine(repair: { quarantine: string; moved: Quarantined[] }, verified: boolean): string[] {
  const retained: string[] = [];
  for (const { from, to } of repair.moved) {
    if (verified) { try { rmSync(to, { recursive: true, force: true, maxRetries: 3 }); } catch { /* harmless leftover */ } continue; }
    const replaced = `${to}.npm`;
    try {
      if (existsSync(from)) renameSync(from, replaced);
      mkdirSync(dirname(from), { recursive: true });
      renameSync(to, from);
    } catch {
      // The original stays in quarantine. Put npm's copy back if it was moved, so nothing else changes.
      if (!existsSync(from) && existsSync(replaced)) try { renameSync(replaced, from); } catch { /* both kept in quarantine */ }
      retained.push(to);
      continue;
    }
    try { rmSync(replaced, { recursive: true, force: true, maxRetries: 3 }); } catch { /* harmless leftover */ }
  }
  // Non-recursive: a quarantine still holding an original (or another repair's) is left alone.
  for (const dir of [repair.quarantine, dirname(repair.quarantine)]) try { rmdirSync(dir); } catch { /* not empty or absent */ }
  return retained;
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
    const found = await dependencyReport(this.checkout, runner);
    if (!found.problems.length) return { repaired: false };
    log(`[deps] Restart check found ${found.problems.length} dependency problem(s) in ${this.checkout}: ${found.problems.slice(0, 5).join('; ')}`);
    // Avoid rerunning npm on every follower poll after a repair that did not help.
    if (now() - this.lastRepair < REPAIR_BACKOFF)
      throw new ServeDependencyHold('Dependencies are still broken after a recent repair attempt. Restart held; the current Serve keeps running.', found.problems);
    this.lastRepair = now();
    const reinstall = found.damaged.length ? `, reinstalling damaged ${found.damaged.map(packageName).join(', ')}` : '';
    log(`[deps] Repairing with npm install --ignore-scripts --no-save${reinstall}. The current Serve keeps running.`);
    const repair = await repairDependencies(this.checkout, runner, found.damaged);
    let remaining: DependencyReport;
    try { remaining = await dependencyReport(this.checkout, runner); }
    catch (error) { remaining = { problems: [`re-check failed: ${(error as Error)?.message ?? error}`], damaged: [] }; }
    // A partial fix is not kept: unless everything verifies, the originals go back as they were.
    const retained = settleQuarantine(repair, !remaining.problems.length);
    if (retained.length) log(`[deps] Could not restore ${retained.length} original package(s); kept at ${retained.join(', ')}`);
    if (remaining.problems.length) {
      const npm = repair.code === 0 ? '' : ` npm install failed (${repair.code}): ${repair.output.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')}`;
      const kept = retained.length ? ` Original package(s) that could not be put back are kept at: ${retained.join(', ')}.` : '';
      throw new ServeDependencyHold(`Dependency repair did not fix ${remaining.problems.length} problem(s). Restart held; the current Serve keeps running.${npm}${kept}`, remaining.problems);
    }
    this.lastRepair = -Infinity;
    log('[deps] Dependencies repaired and verified. Continuing the restart.');
    return { repaired: true };
  }
}
