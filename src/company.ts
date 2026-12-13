// Company-local storage and child environment. This is not a scheduler or host lease.
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

export const companyRootKey = (home: string) => {
  const root = resolve(home);
  return process.platform === 'win32' ? root.toLowerCase() : root;
};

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
