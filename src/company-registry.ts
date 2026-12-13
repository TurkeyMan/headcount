// Explicit operator input. Authentication and HTTP routing are separate adapters.
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { CompanyContext, companyRootKey } from './company.ts';

export type CompanyRegistration = {
  id: string; label: string; home: string; enabled: boolean; principals: readonly string[];
};
export type RegisteredCompany = Readonly<CompanyRegistration & { context: CompanyContext }>;
const identifier = (s: string) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s);
const contains = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`));
};

export class CompanyRegistry {
  readonly revision: string;
  #companies = new Map<string, RegisteredCompany>();
  constructor(revision: string, entries: readonly CompanyRegistration[]) {
    if (!identifier(revision) || !Array.isArray(entries) || !entries.length) throw Error('invalid registry');
    this.revision = revision;
    for (const entry of entries) {
      if (!identifier(entry.id) || this.#companies.has(entry.id) || typeof entry.label !== 'string' || !entry.label.trim()
        || typeof entry.enabled !== 'boolean' || !Array.isArray(entry.principals) || !entry.principals.every(identifier)) throw Error('invalid company registration');
      if (!isAbsolute(entry.home) || !statSync(entry.home).isDirectory()) throw Error('company root must be an existing absolute directory');
      const canonical = realpathSync.native(entry.home);
      if (companyRootKey(canonical) !== companyRootKey(resolve(entry.home))) throw Error('company root must be canonical');
      const home = companyRootKey(canonical);
      for (const prior of this.#companies.values()) {
        const other = companyRootKey(prior.home);
        if (contains(other, home) || contains(home, other)) throw Error('overlapping company roots');
      }
      this.#companies.set(entry.id, Object.freeze({ ...entry, home: canonical,
        principals: Object.freeze([...entry.principals]), context: new CompanyContext(canonical, entry.id) }));
    }
    Object.freeze(this);
  }
  // principalId must come from the injected trusted authenticator, never the company selector.
  authorize(id: string, principalId: string): RegisteredCompany {
    const company = this.#companies.get(id);
    if (!identifier(principalId) || !company?.enabled || !company.principals.includes(principalId)) throw Error('company access denied');
    return company;
  }
  visible(principalId: string): readonly { id: string; label: string }[] {
    return [...this.#companies.values()].filter(c => c.enabled && c.principals.includes(principalId)).map(c => ({ id: c.id, label: c.label }));
  }
}
