import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readlinkSync,
  readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { canonicalHomeKey, CompanyContext, companyRootKey } from '../src/company.ts';
import { checkCompany } from '../src/company-registration.ts';
import { validateMetadataHash } from '../src/finalisation-metadata-format.ts';
import { cleanTarget, commonGitDir, localGit, publicationLocked, targetHead } from '../src/landing-worktree.ts';
import { legacyFollower, ServeState } from '../src/serve-state.ts';
import { readStartupConfig } from '../src/startup-config.ts';
import { WebFiles } from '../src/web-files.ts';

const leaseName = 'harness-serve-v1.sqlite';
const databases = ['harness.db', 'auth.db', 'serve.db'];
const shared = ['auth.db', 'serve.db', 'github-credentials', 'forge.json', 'company-pilot-state', 'company-pilot-state.released'];
const configKeys = ['forgeConfigPath', 'forgeTokenStorePath', 'companyPilotPath'];
const checkout = realpathSync.native(join(import.meta.dirname, '..'));
const usage = 'Usage: node tools/migrate-serve-home.ts --serve-home <dir> [--from <dir>] [--company-home <dir>]\n'
  + '  [--web-dir <dir>] [--preflight <installed landing-preflight.ts>] [--port <port>] [--max <workers>] [--dry-run | --no-launch]';

function options() {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const args = process.argv.slice(2);
  while (args.length) {
    const arg = args.shift()!;
    if (values.has(arg) || flags.has(arg)) throw Error('Repeated option ' + arg);
    if (['--dry-run', '--no-launch'].includes(arg)) flags.add(arg);
    else if (['--from', '--serve-home', '--company-home', '--web-dir', '--preflight', '--port', '--max'].includes(arg)) {
      const value = args.shift();
      if (!value || value.startsWith('--')) throw Error('Supply a value for ' + arg);
      values.set(arg, value);
    } else throw Error('Unknown option ' + arg);
  }
  const home = values.get('--serve-home') ?? process.env.HARNESS_SERVE_HOME;
  if (!home?.trim()) throw Error(usage);
  const serve = resolve(home);
  const max = values.get('--max');
  const port = Number(values.get('--port') ?? process.env.PORT ?? 4780);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid Serve port');
  if (max !== undefined && (!/^\d+$/.test(max) || !Number.isSafeInteger(Number(max)))) throw Error('Invalid worker limit');
  return {
    from: resolve(values.get('--from') ?? join(checkout, 'data')), serve,
    company: resolve(values.get('--company-home') ?? join(serve, 'headcount')),
    web: values.get('--web-dir') ?? process.env.HARNESS_WEB_DIR, preflight: values.get('--preflight'),
    dry: flags.has('--dry-run'), launch: !flags.has('--no-launch'), port, max,
  };
}
type Options = ReturnType<typeof options>;

function stat(path: string) {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
function canonical(path: string) {
  if (stat(path)?.isSymbolicLink() || canonicalHomeKey(path) !== companyRootKey(path))
    throw Error('Use a canonical path without links: ' + path);
  return stat(path) ? realpathSync.native(path) : join(realpathParent(dirname(path)), basename(path));
}
function realpathParent(path: string): string {
  return stat(path) ? realpathSync.native(path) : join(realpathParent(dirname(path)), basename(path));
}
// A relative suffix exists only when the candidate is at or below the root.
function suffix(root: string, candidate: string) {
  const path = relative(root, candidate);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep) ? path : undefined;
}
function overlaps(a: string, b: string) { return suffix(a, b) !== undefined || suffix(b, a) !== undefined; }
function table(db: DatabaseSync, name: string) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}
function noLivePid(pid: unknown, where: string) {
  if (!Number.isSafeInteger(pid) || Number(pid) <= 0) throw Error('Invalid Serve PID in ' + where);
  try { process.kill(Number(pid), 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; }
  throw Error('Serve/Host PID ' + pid + ' is still active (' + where + '). Stop it before migrating.');
}
function checkMarker(home: string) {
  const path = join(home, 'host.alive');
  const marker = stat(path);
  if (!marker) return;
  if (!marker.isFile()) throw Error('Expected a regular Host marker: ' + path);
  noLivePid(JSON.parse(readFileSync(path, 'utf8')).pid, path);
}

async function freePort(port: number) {
  const server = createServer();
  await new Promise<void>((done, reject) => {
    server.once('error', error => reject(Error('Serve port ' + port + ' is unavailable', { cause: error })));
    server.listen(port, '127.0.0.1', () => server.close(error => error ? reject(error) : done()));
  });
}

function lock(path: string, create = false) {
  const file = stat(path);
  if (!file && !create) return;
  if (file && !file.isFile()) throw Error('Expected a regular SQLite file: ' + path);
  const db = new DatabaseSync(path);
  try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); return db; }
  catch (error) { db.close(); throw Error('Cannot lock SQLite file ' + path + '. Stop Serve and other writers.', { cause: error }); }
}
async function snapshot(source: string, target: string) {
  // SQLite backup opens the destination; precreate it with Serve's private file mode.
  writeFileSync(target, '', { mode: 0o600, flag: 'wx' });
  // A separate read connection can back up the committed view while the reservation blocks writers.
  const db = new DatabaseSync(source, { readOnly: true });
  try { await backup(db, target); } finally { db.close(); }
}

type Entry = { id: string; home: string; operator: string };
type Registry = { version: 2; revision: string; companies: Entry[] };
function readRegistry(path: string): Registry | undefined {
  const file = stat(path);
  if (!file) return;
  if (!file.isFile()) throw Error('Expected a regular registry file: ' + path);
  const registry = JSON.parse(readFileSync(path, 'utf8')) as Registry;
  const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
  if (!registry || Object.keys(registry).length !== 3 || registry.version !== 2 || typeof registry.revision !== 'string' || !identifier.test(registry.revision)
      || !Array.isArray(registry.companies) || !registry.companies.length
      || registry.companies.some(entry => !entry || Object.keys(entry).length !== 3 || typeof entry.id !== 'string' || !identifier.test(entry.id)
        || typeof entry.operator !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(entry.operator)
        || typeof entry.home !== 'string' || !isAbsolute(entry.home)))
    throw Error('Expected a version 2 company registry: ' + path);
  return registry;
}
function cutoverRegistry(registry: Registry, id: string, opts: Options) {
  const entry = registry.companies.find(entry => entry.id === id);
  if (!entry || companyRootKey(entry.home) !== companyRootKey(opts.from))
    throw Error('Registry must identify the registered legacy company at ' + opts.from);
  entry.home = opts.company;
  return registry;
}

function config(path: string) {
  if (stat(path) && !stat(path)!.isFile()) throw Error('Expected a regular configuration file: ' + path);
  const { value, error } = readStartupConfig(path);
  if (error) throw error;
  return { ...value };
}
function rebase(path: string, from: string, to: string) {
  const part = isAbsolute(path) ? suffix(from, path) : undefined;
  return part === undefined ? path : join(to, part);
}
function migratePaths(db: DatabaseSync, opts: Options, id: string) {
  const columns = {
    sessions: ['home_dir', 'launch_cwd'],
    managed_worktrees: ['home', 'path'],
    worktree_requests: ['path', 'requested_path'],
    worktree_prunes: ['repo', 'home'],
  };
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE company SET home=? WHERE id=?').run(opts.company, id);
    for (const [name, fields] of Object.entries(columns)) {
      if (!table(db, name)) continue;
      const present = db.prepare('SELECT name FROM pragma_table_info(?)').all(name).map(row => row.name);
      for (const field of fields.filter(field => present.includes(field))) {
        const update = db.prepare('UPDATE ' + name + ' SET ' + field + '=? WHERE rowid=?');
        const rows = db.prepare('SELECT rowid AS key, ' + field + ' AS path FROM ' + name + ' WHERE ' + field + ' IS NOT NULL').all();
        for (const row of rows) {
          const path = String(row.path);
          const moved = rebase(path, opts.from, opts.company);
          if (path !== moved) update.run(moved, row.key);
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function assertSettled(db: DatabaseSync) {
  for (const name of ['landings', 'github_deployments']) {
    if (table(db, name) && db.prepare("SELECT 1 FROM " + name + " WHERE state IN ('publishing','restart_pending','blocked')").get())
      throw Error('Finish the in-flight ' + name + ' journal before migrating');
  }
  if (table(db, 'serve_runtime')) {
    const row = db.prepare('SELECT pid FROM serve_runtime WHERE clean=0').get();
    if (row) noLivePid(row.pid, 'serve.db');
  }
}
function integrity(db: DatabaseSync, name: string) {
  if (db.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok'))
    throw Error('SQLite quick_check failed for ' + name);
  db.exec('PRAGMA journal_mode=DELETE');
}

type File = { source: string; name: string; type: 'dir' | 'file' | 'link'; link?: string; rewritten?: string };
function planFiles(source: string, name: string, opts: Options, files: File[]) {
  const info = lstatSync(source);
  if (info.isSymbolicLink()) {
    if (shared.includes(name.split(sep)[0]) || /(?:^|[\\/])(?:\.git|mirrors)(?:[\\/]|$)/.test(name))
      throw Error('Unexpected link in credentials, Serve state or Git metadata: ' + source);
    const raw = readlinkSync(source);
    const target = resolve(dirname(source), raw);
    const inside = suffix(opts.from, target);
    const link = inside === undefined ? target : join(opts.company, inside);
    if (inside !== undefined && shared.includes(inside.split(sep)[0]))
      throw Error('Link crosses into Serve-wide data: ' + source);
    files.push({ source, name, type: 'link', link });
  } else if (info.isDirectory()) {
    files.push({ source, name, type: 'dir' });
    for (const child of readdirSync(source)) planFiles(join(source, child), join(name, child), opts, files);
  } else if (info.isFile()) {
    // Linked Git worktrees have a .git pointer and a reverse worktrees/<name>/gitdir pointer.
    // Both must stay inside the copied tree so no external checkout needs to be modified.
    let rewritten: string | undefined;
    const forward = basename(name) === '.git';
    if (forward || /(?:^|[\\/])worktrees[\\/][^\\/]+[\\/]gitdir$/.test(name)) {
      const content = readFileSync(source, 'utf8').trim();
      if (forward && !content.startsWith('gitdir: ')) throw Error('Invalid Git worktree pointer: ' + source);
      const pointer = resolve(dirname(source), forward ? content.slice(8) : content);
      const part = suffix(opts.from, pointer);
      if (part === undefined || !stat(pointer) || canonicalHomeKey(pointer) !== companyRootKey(pointer))
        throw Error('Git worktree points outside the movable data tree or has invalid metadata: ' + source);
      const target = join(opts.company, part).split(sep).join('/');
      rewritten = (forward ? 'gitdir: ' : '') + target + '\n';
    }
    if (/(?:^|[\\/])objects[\\/]info[\\/](?:http-)?alternates$/.test(name)) {
      // Serve writes one absolute alternate from mirrors/<owner>/<name>.git (older: <id>.git) to its own staging object store.
      const managed = /^mirrors[\\/]((?:[a-z0-9-]+[\\/])?[\w.-]+\.git)[\\/]objects[\\/]info[\\/]alternates$/.exec(name);
      if (!managed) throw Error('Git alternates require operator reconciliation before migration: ' + source);
      const staging = join('mirrors', '.serve', managed[1], 'objects');
      const expected = join(opts.from, staging);
      if (!stat(expected)?.isDirectory() || realpathSync.native(expected) !== expected
          || readFileSync(source, 'utf8').replace(/\r?\n$/, '') !== expected)
        throw Error('Expected the mirror to borrow objects only from its canonical Serve staging repository: ' + source);
      rewritten = join(opts.company, staging) + '\n';
    }
    files.push({ source, name, type: 'file', rewritten });
  } else throw Error('Unsupported filesystem object: ' + source);
}
function copyFiles(files: File[], root: string) {
  for (const item of files) {
    const to = join(root, item.name);
    if (item.type === 'dir') mkdirSync(to, { mode: 0o700 });
    else if (item.type === 'link') {
      const target = item.link!;
      if (process.platform === 'win32') {
        // Recreate directory junctions without copying anything through the link.
        let directory = false;
        try { directory = statSync(item.source).isDirectory(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        symlinkSync(target, to, directory ? 'junction' : 'file');
      } else symlinkSync(target, to);
    } else if (item.rewritten !== undefined) writeFileSync(to, item.rewritten, { mode: 0o600 });
    else copyFileSync(item.source, to);
  }
}

function pin(opts: Options, gitDir?: string) {
  const configured = process.env.HARNESS_LAND_SOURCE || process.env.HARNESS_FOLLOW_GITHUB === '1';
  if (opts.launch && configured && (!process.env.HARNESS_LAND_SOURCE || !opts.preflight))
    throw Error('Configured landing/follower mode requires HARNESS_LAND_SOURCE and --preflight <installed v3 landing-preflight.ts>');
  const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const names = ['landing-preflight.ts', 'landing-worktree.ts'];
  const reviewed = names.map(name => digest(join(checkout, 'src', name))).join(',');
  if (!opts.preflight) {
    if (configured || process.env.HARNESS_LAND_PREFLIGHT_SHA256) console.log('Install the reviewed v3 pair and set HARNESS_LAND_PREFLIGHT_SHA256=' + reviewed);
    return;
  }
  const path = realpathSync.native(resolve(opts.preflight));
  const helper = realpathSync.native(join(dirname(path), names[1]));
  if (basename(path) !== names[0] || dirname(path) !== dirname(helper) || [path, helper].some(file =>
    [checkout, opts.from, opts.serve, opts.company, gitDir].some(root => root && suffix(root, file) !== undefined)))
    throw Error('Install the v3 preload pair together in an operator directory outside the checkout, Git directory and data homes');
  if ([path, helper].map(digest).join(',') !== reviewed) throw Error('Installed v3 preload pair differs from the reviewed checkout pair');
  console.log('Use --import ' + pathToFileURL(path).href);
  console.log('Set HARNESS_LAND_PREFLIGHT_SHA256=' + reviewed);
  if (process.env.HARNESS_FOLLOW_GITHUB === '1') {
    const workflow = process.env.HARNESS_GITHUB_CI_WORKFLOW_BLOB;
    if (process.env.HARNESS_LAND_SOURCE !== 'https://github.com/TurkeyMan/headcount.git'
        || process.env.HARNESS_LAND_SYNC_GITHUB === '1' || !workflow || !/^[0-9a-f]{40}$/.test(workflow))
      throw Error('Set the canonical follower source and reviewed CI workflow pin, and unset HARNESS_LAND_SYNC_GITHUB');
    const current = localGit(checkout, 'rev-parse', 'HEAD:.github/workflows/full-suite.yml');
    if (workflow !== current) console.warn('The existing CI workflow pin differs from HEAD (' + current + '). Follower deployment may wait for the operator to update the pin.');
  }
  return { path, reviewed };
}

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
}
async function launch(opts: Options, preload: ReturnType<typeof pin>) {
  const env = { ...process.env, HARNESS_SERVE_HOME: opts.serve, HARNESS_WEB_DIR: opts.web };
  for (const key of Object.keys(env)) {
    if (/^HARNESS_(HOME|COMPANY|USER|SESSION|TOKEN|LAND_PREFLIGHT_SHA256|WEB_DIR|SERVE_HOME)$/i.test(key))
      delete (env as NodeJS.ProcessEnv)[key];
  }
  env.HARNESS_SERVE_HOME = opts.serve;
  if (opts.web) env.HARNESS_WEB_DIR = opts.web;
  const args = ['--disable-warning=ExperimentalWarning'];
  if (preload) {
    (env as NodeJS.ProcessEnv).HARNESS_LAND_PREFLIGHT_SHA256 = preload.reviewed;
    args.push('--import', pathToFileURL(preload.path).href);
  }
  args.push(join(checkout, 'src', 'cli.ts'), 'serve', '--port', String(opts.port), '--companies', join(opts.serve, 'companies.json'));
  if (opts.max !== undefined) args.push('--max', opts.max);
  const logs = join(opts.serve, 'logs');
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const stdout = join(logs, 'host-serve.out.log'), stderr = join(logs, 'host-serve.err.log');
  for (const file of [stdout, stderr]) {
    if (stat(file) && !stat(file)!.isFile()) throw Error('Expected a regular launch log: ' + file);
  }
  const out = openSync(stdout, 'a', 0o600);
  const child = (() => {
    try {
      const err = openSync(stderr, 'a', 0o600);
      try {
        return spawn(process.execPath, args, { env, cwd: checkout, detached: true, windowsHide: true,
          stdio: ['ignore', out, err] });
      } finally { closeSync(err); }
    } finally { closeSync(out); }
  })();
  let failed: unknown;
  child.on('error', error => { failed = error; });
  const url = 'http://127.0.0.1:' + opts.port;
  for (let attempt = 0; attempt < 120 && !failed && child.exitCode === null && child.signalCode === null; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(500), redirect: 'manual' });
      await response.body?.cancel();
      if (response.ok) {
        const db = new DatabaseSync(join(opts.serve, 'serve.db'), { readOnly: true });
        try {
          const row = db.prepare('SELECT pid FROM serve_runtime WHERE clean=0').get();
          if (row?.pid === child.pid && child.pid !== undefined) {
            child.unref();
            console.log('Serve is healthy at ' + url + ' (PID ' + child.pid + '). Logs: ' + logs);
            return;
          }
        } finally { db.close(); }
      }
    } catch { /* Listener or heartbeat may still be starting. */ }
    await delay(250);
  }
  child.unref();
  throw Error('Migration published, but Serve readiness was not verified. Check PID ' + child.pid
    + ' and logs ' + stdout + ' and ' + stderr + ' before starting another Serve.', { cause: failed });
}

async function migrate(opts: Options) {
  for (const key of ['from', 'serve', 'company'] as const) opts[key] = canonical(opts[key]);
  for (const path of [opts.from, opts.serve, opts.company]) new CompanyContext(path);
  if (overlaps(opts.from, opts.serve) || overlaps(opts.from, opts.company)
      || suffix(opts.company, opts.serve) !== undefined || overlaps(checkout, opts.serve) || overlaps(checkout, opts.company))
    throw Error('Source and destination homes must be distinct, with destinations outside the checkout');
  if (!stat(opts.from)?.isDirectory() || !stat(join(opts.from, 'harness.db'))?.isFile())
    throw Error('Source must contain a regular harness.db: ' + opts.from);
  if (stat(opts.serve) && !stat(opts.serve)!.isDirectory()) throw Error('Serve home must be a directory');
  const checkCompanyDestination = () => {
    if (stat(opts.company) && (!stat(opts.company)!.isDirectory() || readdirSync(opts.company).length))
      throw Error('Refusing to overwrite a non-empty or non-directory company home: ' + opts.company);
  };
  checkCompanyDestination();
  for (const key of ['HARNESS_AUTH_DB', 'HARNESS_FORGE_CONFIG', 'HARNESS_FORGE_TOKEN_STORE', 'HARNESS_MIRROR_ROOT']) {
    if (process.env[key]) throw Error('Reconcile and unset ' + key + ' before moving to the default Serve layout');
  }
  if (opts.web) {
    opts.web = realpathSync.native(opts.web);
    new WebFiles(opts.web);
    if (suffix(opts.from, opts.web) !== undefined) throw Error('Web client directory must be outside the legacy home');
  }
  const migrationLock = join(opts.serve, '.migrate-serve-home.lock');
  if (stat(migrationLock)) throw Error('A migration is running or needs reconciliation: ' + migrationLock);
  const gitDir = opts.preflight || process.env.HARNESS_LAND_SOURCE ? commonGitDir(checkout) : undefined;
  const preload = pin(opts, gitDir);
  const checkOffline = () => { checkMarker(opts.from); checkMarker(opts.serve); };
  checkOffline();
  console.log('Check Host PID, loopback port ' + opts.port + ', destination collisions and source file/link types.');
  await freePort(opts.port);
  const registryPath = join(opts.serve, 'companies.json');
  const legacyConfig = config(join(opts.from, 'config.json'));
  const serveConfigPath = join(opts.serve, 'config.json');
  const serveConfig = config(serveConfigPath);
  const registry = readRegistry(registryPath) ?? readRegistry(join(opts.from, 'companies.json'))
    ?? (typeof legacyConfig.companyRegistryPath === 'string' ? readRegistry(resolve(opts.from, legacyConfig.companyRegistryPath)) : undefined);
  const registryBefore = stat(registryPath) ? readFileSync(registryPath, 'utf8') : undefined;
  const peers = new Map<string, string>();
  for (const entry of registry?.companies ?? []) {
    const home = canonical(entry.home);
    if (!stat(home)?.isDirectory() || peers.has(entry.id) || [...peers.values()].some(other => overlaps(other, home))
        || (home !== opts.from && (overlaps(home, opts.company) || overlaps(home, opts.from) || suffix(home, opts.serve) !== undefined)))
      throw Error('Conflicting, missing or aliased company registry home: ' + entry.home);
    if (home !== opts.from) checkMarker(home);
    peers.set(entry.id, home);
  }
  if (registry && ![...peers.values()].includes(opts.from)) throw Error('Registry has no entry for the legacy home');

  const sourceDbs = databases.filter(name => stat(join(opts.from, name)));
  for (const base of [opts.from, opts.serve]) for (const name of databases) {
    const file = stat(join(base, name));
    if (file && !file.isFile()) throw Error('Expected a regular SQLite file: ' + join(base, name));
    for (const sidecar of ['-wal', '-shm', '-journal']) {
      const path = join(base, name + sidecar);
      const info = stat(path);
      if (info && (!file || !info.isFile())) throw Error('Orphaned or linked SQLite sidecar: ' + path);
    }
  }
  const sharedFiles = shared.filter(name => stat(join(opts.from, name)));
  if ([...shared, 'config.json', 'companies.json', 'logs', leaseName, '.migrate-serve-home.lock'].some(name =>
    suffix(join(opts.serve, name), opts.company) !== undefined)) throw Error('Company destination overlaps a reserved Serve path');
  for (const name of new Set([...sharedFiles, 'serve.db'])) {
    if (stat(join(opts.serve, name))) throw Error('Refusing to overwrite existing Serve data: ' + join(opts.serve, name));
  }
  if (stat(join(opts.serve, 'harness.db'))) throw Error('Serve home already contains a company database');
  const files: File[] = [], serveFiles: File[] = [];
  const excluded = new Set([...shared, 'companies.json', 'config.json', 'host.alive', 'host.restart', leaseName,
    ...[...databases, leaseName].flatMap(name => [name, name + '-wal', name + '-shm', name + '-journal'])]);
  for (const name of readdirSync(opts.from)) {
    if (!excluded.has(process.platform === 'win32' ? name.toLowerCase() : name)) planFiles(join(opts.from, name), name, opts, files);
  }
  for (const name of sharedFiles.filter(name => !databases.includes(name))) planFiles(join(opts.from, name), name, opts, serveFiles);
  const settings: Record<string, unknown> = {};
  for (const key of configKeys) {
    const setting = legacyConfig[key];
    if (setting === undefined) continue;
    if (typeof setting !== 'string' || !setting.trim()) throw Error('Invalid legacy configuration ' + key);
    const path = resolve(opts.from, setting);
    const part = suffix(opts.from, path);
    settings[key] = part === undefined ? path : join(shared.includes(part.split(sep)[0]) ? opts.serve : opts.company, part);
    if (stat(serveConfigPath) && serveConfig[key] !== settings[key])
      throw Error('Reconcile ' + key + ' in existing Serve config before migrating');
    delete legacyConfig[key];
  }
  delete legacyConfig.companyRegistryPath;
  if (opts.launch) {
    const logs = join(opts.serve, 'logs');
    canonical(logs);
    if (stat(logs) && !stat(logs)!.isDirectory()) throw Error('Serve logs must be a directory');
  }
  console.log('Acquire migration lock and SQLite reservations, check journals and snapshot committed data including WAL.');
  for (const name of sourceDbs) console.log('Snapshot ' + join(opts.from, name) + ' -> ' + join(name === 'harness.db' ? opts.company : opts.serve, name));
  console.log('Stage company files and config in ' + opts.company + ' (' + files.length + ' filesystem entries).');
  for (const name of sharedFiles.filter(name => !databases.includes(name)))
    console.log('Stage Serve state: ' + join(opts.serve, name));
  console.log('Rebase company and workspace paths, import legacy Serve state, verify SQLite and publish ' + registryPath + ' with peer entries preserved.');
  console.log('Keep the source tree as an offline rollback copy.');
  console.log('Set HARNESS_SERVE_HOME=' + opts.serve + ' and unset HARNESS_HOME and HARNESS_COMPANY.');
  if (opts.web) console.log('Set HARNESS_WEB_DIR=' + opts.web);
  if (opts.launch) console.log('Launch Serve and verify HTTP readiness and its PID; logs in ' + join(opts.serve, 'logs'));
  if (opts.dry) {
    console.log('Dry run complete. SQLite locks, journals, registration and integrity are verified on apply; opening WAL databases can change sidecars.');
    return;
  }

  mkdirSync(opts.serve, { recursive: true, mode: 0o700 });
  writeFileSync(migrationLock, String(process.pid) + '\n', { flag: 'wx', mode: 0o600 });
  const locks: DatabaseSync[] = [], stages: string[] = [], installed: string[] = [];
  let published = false;
  let removedEmptyCompany = false;
  const reserve = (path: string, create = false) => { const db = lock(path, create); if (db) locks.push(db); return db; };
  try {
    if (gitDir) {
      reserve(join(gitDir, leaseName), true);
      reserve(join(gitDir, 'harness-landing.sqlite'), true);
      cleanTarget(checkout, targetHead(checkout));
      if (publicationLocked(checkout)) throw Error('Git publication is still locked');
    }
    reserve(join(opts.from, leaseName), !!gitDir);
    reserve(join(opts.serve, leaseName), !!gitDir);
    const source = new Map(sourceDbs.map(name => [name, reserve(join(opts.from, name))!]));
    for (const db of source.values()) assertSettled(db);
    checkOffline();
    await freePort(opts.port);
    const companyDb = source.get('harness.db')!;
    // Read identity from the reserved DB view, then verify with the normal read-only check.
    const id = companyDb.prepare('SELECT id FROM company WHERE singleton=1').get()?.id;
    if (typeof id !== 'string') throw Error('Register the legacy company before migrating');
    const record = checkCompany(new CompanyContext(opts.from, id));
    if (!record) throw Error('Register the legacy company before migrating');
    if (opts.launch && legacyFollower(companyDb) && process.env.HARNESS_FOLLOW_GITHUB !== '1')
      throw Error('The legacy company is a follower. Supply its original follower environment and v3 preload, or use --no-launch.');
    const manifest = registry ? cutoverRegistry(registry, id, opts) : {
      version: 2, revision: 'serve-home', companies: [{ id, home: opts.company, operator: record.owner_handle }],
    };
    for (const entry of manifest.companies) {
      const context = new CompanyContext(entry.id === id ? opts.from : entry.home, entry.id);
      if (entry.id !== id && !checkCompany(context)) throw Error('Peer company is not registered: ' + entry.id);
      const db = entry.id === id ? companyDb : new DatabaseSync(context.dbPath, { readOnly: true });
      try {
        if (!db.prepare("SELECT 1 FROM staff WHERE handle=? AND kind='human' AND status='active'").get(entry.operator))
          throw Error('Company ' + entry.id + ' needs an active local human operator');
      } finally { if (db !== companyDb) db.close(); }
    }
    mkdirSync(dirname(opts.company), { recursive: true, mode: 0o700 });
    const companyStage = mkdtempSync(join(dirname(opts.company), '.company-migration-'));
    stages.push(companyStage);
    const serveStage = mkdtempSync(join(opts.serve, '.serve-migration-'));
    stages.push(serveStage);
    copyFiles(files, companyStage);
    copyFiles(serveFiles, serveStage);
    for (const name of sourceDbs) await snapshot(join(opts.from, name), join(name === 'harness.db' ? companyStage : serveStage, name));
    if (stat(join(opts.from, 'config.json'))) writeJson(join(companyStage, 'config.json'), legacyConfig);
    if (Object.keys(settings).length && !stat(serveConfigPath)) writeJson(join(serveStage, 'config.json'), settings);
    const stagedCompany = join(companyStage, 'harness.db');
    const db = new DatabaseSync(stagedCompany);
    try {
      db.function('finalisation_hash_v1', { deterministic: true }, (kind, json) => {
        if (typeof kind !== 'string' || typeof json !== 'string') throw Error('Invalid metadata hash input');
        return validateMetadataHash(kind, json);
      });
      migratePaths(db, opts, id);
      integrity(db, 'harness.db');
    } finally { db.close(); }
    if (!sourceDbs.includes('serve.db')) writeFileSync(join(serveStage, 'serve.db'), '', { mode: 0o600, flag: 'wx' });
    const state = new ServeState(serveStage, stagedCompany);
    try {
      if (opts.launch && state.get('SELECT 1 FROM github_follower') && process.env.HARNESS_FOLLOW_GITHUB !== '1')
        throw Error('The Serve journal is a follower. Supply the original follower environment and v3 preload, or use --no-launch.');
      integrity(state.raw, 'serve.db');
    } finally { state.close(); }
    if (sourceDbs.includes('auth.db')) {
      const auth = new DatabaseSync(join(serveStage, 'auth.db'));
      try { integrity(auth, 'auth.db'); } finally { auth.close(); }
    }
    writeJson(join(serveStage, 'companies.json'), manifest);
    checkCompanyDestination();
    if (stat(opts.company)) {
      rmdirSync(opts.company);
      removedEmptyCompany = true;
    }
    renameSync(companyStage, opts.company);
    installed.push(opts.company);
    checkCompany(new CompanyContext(opts.company, id));
    for (const file of files.filter(item => basename(item.name) === '.git' && item.rewritten !== undefined))
      localGit(dirname(join(opts.company, file.name)), 'rev-parse', '--show-toplevel');
    for (const name of readdirSync(serveStage).filter(name => name !== 'companies.json')) {
      const dest = join(opts.serve, name);
      if (stat(dest)) throw Error('Destination appeared during migration: ' + dest);
      renameSync(join(serveStage, name), dest);
      installed.push(dest);
    }
    if ((stat(registryPath) ? readFileSync(registryPath, 'utf8') : undefined) !== registryBefore)
      throw Error('Serve registry changed during migration');
    renameSync(join(serveStage, 'companies.json'), registryPath);
    published = true;
  } finally {
    for (const db of locks.reverse()) db.close();
    if (!published) {
      for (const path of installed.reverse()) await rm(path, { recursive: true, force: true, maxRetries: 4 });
      if (removedEmptyCompany && !stat(opts.company)) mkdirSync(opts.company);
    }
    for (const path of stages) await rm(path, { recursive: true, force: true, maxRetries: 4 });
    rmSync(migrationLock);
  }
  console.log('Cutover published. Legacy data retained at ' + opts.from);
  if (opts.launch) await launch(opts, preload);
}

try {
  if (process.argv.slice(2).join(' ') === '--help') console.log(usage);
  else await migrate(options());
} catch (error) {
  console.error('Migration failed: ' + (error as Error).message);
  process.exitCode = 1;
}
