// Workspace path handling and backend policy mapping.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export function containsPath(root: string, target: string): boolean {
  const r = relative(resolve(root), resolve(target));
  return r !== '..' && !r.startsWith('../') && !r.startsWith('..\\') && !isAbsolute(r);
}

export function sharedWorkerWorkdirs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error('Worker workdirs must be an array of at most 64 absolute directory paths.');
  const roots: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const p = value[i];
    if (!Object.hasOwn(value, i) || typeof p !== 'string' || !isAbsolute(p) || /[\x00-\x1f]/.test(p))
      throw new Error('Worker workdirs must contain absolute directory paths.');
    try {
      const actual = realpathSync.native(p);
      if (!statSync(actual).isDirectory()) throw new Error('not a directory');
      roots.push(actual);
    } catch { throw new Error(`Configured worker directory is unavailable: ${p}`); }
  }
  return [...new Set(roots)];
}

export function workerWorkdirsFromEnv(raw = process.env.HARNESS_WORKER_WORKDIRS): string[] {
  if (raw === undefined) return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('HARNESS_WORKER_WORKDIRS must be a JSON array of absolute directory paths.'); }
  return sharedWorkerWorkdirs(value);
}

export function canonicalIfAvailable(p: string): string | undefined {
  let current = resolve(p);
  const missing: string[] = [];
  for (;;) {
    try { return join(realpathSync.native(current), ...missing); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(current) === current) return undefined;
      missing.unshift(basename(current)); current = dirname(current);
    }
  }
}

/** A stored role grant is bound to its canonical directory name. Skip it when
 * it disappears or a symlink/junction redirects that name elsewhere. */
export function availableRoleWorkdirs(roots: readonly string[]): string[] {
  return roots.filter(root => {
    try { return realpathSync.native(root) === root && statSync(root).isDirectory(); }
    catch { return false; }
  });
}

/** A grant must not overlap a known company home. The direct database-file check
 * also catches an unmounted company when its directory (or a descendant) is selected. */
export function isProtectedWorkdir(path: string, companyHomes: readonly string[]): boolean {
  if (dirname(path) === path || companyHomes.some(home => containsPath(home, path) || containsPath(path, home))) return true;
  for (let current = path; dirname(current) !== current; current = dirname(current)) {
    if (existsSync(join(current, 'harness.db'))) return true;
  }
  return false;
}

/** Home is implicit cwd in both runtimes. Do not ask sandbox setup to apply another ACL to
 * a redundant home descendant. Preserve other ticket roots even when currently unavailable. */
export function workerWorkspace(home: string, shared: readonly string[], tickets: readonly string[], role: readonly string[] = []) {
  const canonicalHome = canonicalIfAvailable(home), cwd = canonicalHome ?? resolve(home);
  const additional: string[] = [];
  for (const p of [...shared, ...tickets]) {
    const actual = canonicalIfAvailable(p);
    if (canonicalHome && actual && containsPath(canonicalHome, actual)) continue;
    additional.push(actual ?? resolve(p));
  }
  for (const root of role) if (!containsPath(cwd, root)) additional.push(root);
  const additionalDirectories = [...new Set(additional)];
  return { cwd, additionalDirectories, writableDirectories: [cwd, ...additionalDirectories] };
}

export function codexWorkspacePolicy(additional: readonly string[], networkAccess: boolean) {
  return { type: 'workspaceWrite' as const, writableRoots: [...additional], networkAccess };
}
