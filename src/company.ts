// Company-local storage and child environment. This is not a scheduler or host lease.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

export const companyRootKey = (home: string) => {
  const root = resolve(home);
  return process.platform === 'win32' ? root.toLowerCase() : root;
};

/** Set by test fixtures (test/fixtures/disposable-home.ts). While set, only homes inside the OS temp directory resolve. */
export const FIXTURE_MARKER = 'HARNESS_FIXTURE_HOME_ONLY';
const refuse = (home: string, why: string) =>
  new Error(`Test fixture refused company home ${home}: ${FIXTURE_MARKER} is set, so the home must be a disposable directory inside ${tmpdir()} (${why}).`);
/**
 * Where a home would really be written: the nearest existing ancestor resolved through links, plus the
 * not-yet-created suffix. Fails closed on anything other than a plainly missing component, including a
 * dangling link (its target, not its name, would receive writes).
 */
export function canonicalHomeKey(path: string, home = path): string {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return companyRootKey(join(realpathSync.native(current), ...missing));
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw refuse(home, `cannot resolve ${current}: ${error?.code ?? error}`);
      let dangling = false;
      try { lstatSync(current); dangling = true; } catch (inner: any) {
        if (inner?.code !== 'ENOENT') throw refuse(home, `cannot inspect ${current}: ${inner?.code ?? inner}`);
      }
      if (dangling) throw refuse(home, `${current} is a link whose target does not exist`);
      const parent = dirname(current);
      if (parent === current) throw refuse(home, 'no existing ancestor');
      missing.unshift(basename(current));
      current = parent;
    }
  }
}
/** True when home resolves strictly inside the canonical OS temp directory. */
export function insideTemp(home: string): boolean {
  let temp: string;
  try { temp = companyRootKey(realpathSync.native(tmpdir())); } catch (error: any) {
    throw refuse(home, `cannot resolve temp directory: ${error?.code ?? error}`);
  }
  const key = canonicalHomeKey(home);
  // Equality first: a filesystem-root temp (TMPDIR=/, C:\) already ends with sep, so prefixing alone would accept it.
  if (key === temp || key + sep === temp) return false;
  return key.startsWith(temp.endsWith(sep) ? temp : temp + sep);
}
function assertFixtureHome(home: string) {
  if (!process.env[FIXTURE_MARKER]) return;
  if (!insideTemp(home)) throw refuse(home, 'it resolves outside the temp directory');
}

export class CompanyContext {
  readonly id: string;
  readonly home: string;
  readonly dbPath: string;
  readonly homesDir: string;
  readonly logsDir: string;
  readonly attachmentsDir: string;
  readonly vaultDir: string;
  readonly recordsDir: string;
  readonly accountsDir: string;
  readonly configPath: string;
  readonly hostAlivePath: string;
  readonly hostRestartPath: string;

  constructor(home: string, id?: string) {
    this.home = resolve(home);
    assertFixtureHome(this.home);
    // Windows roots differing only by case identify the same fixture company.
    const identityRoot = companyRootKey(this.home);
    this.id = id ?? `home-${createHash('sha256').update(identityRoot).digest('hex').slice(0, 24)}`;
    if (!this.id.trim()) throw new Error('Company identity must not be empty.');
    this.dbPath = join(this.home, 'harness.db');
    this.homesDir = join(this.home, 'homes');
    this.logsDir = join(this.home, 'logs');
    this.attachmentsDir = join(this.home, 'attachments');
    this.vaultDir = join(this.home, 'vault');
    this.recordsDir = join(this.home, 'records');
    this.accountsDir = join(this.home, 'accounts');
    this.configPath = join(this.home, 'config.json');
    this.hostAlivePath = join(this.home, 'host.alive');
    this.hostRestartPath = join(this.home, 'host.restart');
    Object.freeze(this);
  }

  /** Override inherited company selection after account environment resolution. */
  childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...env, HARNESS_HOME: this.home, HARNESS_COMPANY: this.id };
  }
}

// Preserve the legacy import-time HARNESS_HOME/default-data selection.
export const DEFAULT_COMPANY = new CompanyContext(
  process.env.HARNESS_HOME ?? join(import.meta.dirname, '..', 'data'), process.env.HARNESS_COMPANY);
