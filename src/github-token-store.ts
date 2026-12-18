import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { HarnessError } from './harness.ts';

const REF = /^github-pat:([a-f0-9-]{36})$/;
const FILE = /^([a-f0-9-]{36})\.json$/;
const TEMP = /^([a-f0-9]{64})-[a-f0-9-]{36}\.tmp$/;
export const GITHUB_TOKEN = /^(?:github_pat_[A-Za-z0-9_]{1,500}|ghp_[A-Za-z0-9]{1,500}|[a-f0-9]{40})$/;

function absent(error: unknown) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
function companyKey(company: string) { return createHash('sha256').update(company).digest('hex'); }

/** Each private file belongs to one Serve company and one opaque account reference. */
export class GithubTokenStore {
  private readonly directory: string;
  constructor(directory: string) { this.directory = directory; }

  private file(ref: string) {
    const id = REF.exec(ref)?.[1];
    if (!id || !isAbsolute(this.directory)) throw new Error('Invalid GitHub token store path');
    return join(this.directory, id + '.json');
  }

  private checkDirectory() {
    if (!isAbsolute(this.directory)) throw new Error('Invalid GitHub token store path');
    const stat = lstatSync(this.directory);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
      throw new Error('GitHub token directory must be private');
  }

  private entry(file: string): { company: string; token: string } {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 2048 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
      throw new Error('GitHub token file must be private');
    const row = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof row?.company !== 'string' || typeof row.token !== 'string' || !GITHUB_TOKEN.test(row.token))
      throw new Error('Invalid GitHub token entry');
    return row;
  }

  read(company: string, ref: string): string | undefined {
    try {
      const file = this.file(ref);
      this.checkDirectory();
      const row = this.entry(file);
      if (row.company !== company)
        throw new Error('Invalid GitHub token entry');
      return row.token;
    } catch (error) {
      if (absent(error)) return undefined;
      throw new HarnessError('Serve could not read the GitHub credential store.');
    }
  }

  write(company: string, ref: string, token: string) {
    try {
      const file = this.file(ref);
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.checkDirectory();
      const temporary = join(this.directory, companyKey(company) + '-' + randomUUID() + '.tmp');
      try {
        writeFileSync(temporary, JSON.stringify({ company, token }), { mode: 0o600, flag: 'wx', flush: true });
        renameSync(temporary, file);
      } finally { rmSync(temporary, { force: true }); }
    } catch {
      throw new HarnessError('Serve could not save the GitHub credential.');
    }
  }

  remove(company: string, ref: string) {
    if (!this.read(company, ref)) return;
    try { rmSync(this.file(ref), { force: true }); }
    catch { throw new HarnessError('Serve could not remove the GitHub credential. Serve will retry on restart.'); }
  }

  /** The caller holds the company database write lock while calculating references and cleaning files. */
  reconcile(company: string, live: ReadonlySet<string>) {
    try { this.checkDirectory(); }
    catch (error) { if (absent(error)) return; throw error; }
    const key = companyKey(company);
    let incomplete = false;
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(this.directory, entry.name);
      try {
        if (TEMP.exec(entry.name)?.[1] === key) {
          rmSync(file, { force: true });
          continue;
        }
        const id = FILE.exec(entry.name)?.[1];
        if (id && !live.has('github-pat:' + id) && this.entry(file).company === company) rmSync(file, { force: true });
      } catch (error) {
        // Another company's Serve may just have retired this file.
        if (!absent(error)) incomplete = true;
      }
    }
    if (incomplete) throw new Error('Could not check every GitHub credential file');
  }
}
