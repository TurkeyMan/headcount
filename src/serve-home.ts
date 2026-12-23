import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CompanyContext, DEFAULT_COMPANY } from './company.ts';
import { companyMigrationJournal } from './serve-state.ts';

export function resolveServeHome(flag?: string) {
  const explicit = flag ?? process.env.HARNESS_SERVE_HOME;
  if (explicit !== undefined && !explicit.trim()) throw new Error('Serve home must be a nonempty path.');
  const home = explicit === undefined ? DEFAULT_COMPANY.home : new CompanyContext(resolve(explicit)).home;
  if (existsSync(companyMigrationJournal(home)))
    throw new Error(`A company ID migration in ${home} is unfinished. Complete it or roll it back with tools/migrate-company-id.ts before starting Serve.`);
  const legacy = explicit === undefined || process.env.HARNESS_HOME !== undefined ? DEFAULT_COMPANY.home : home;
  return { home, explicit: explicit !== undefined, legacy, registry: join(home, 'companies.json'),
    legacyDb: join(legacy, 'harness.db'), hasRegistry: existsSync(join(home, 'companies.json')) };
}
