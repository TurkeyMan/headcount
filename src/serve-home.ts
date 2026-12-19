import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CompanyContext, DEFAULT_COMPANY } from './company.ts';

export function resolveServeHome(flag?: string) {
  const explicit = flag ?? process.env.HARNESS_SERVE_HOME;
  if (explicit !== undefined && !explicit.trim()) throw new Error('Serve home must be a nonempty path.');
  const home = explicit === undefined ? DEFAULT_COMPANY.home : new CompanyContext(resolve(explicit)).home;
  const legacy = explicit === undefined || process.env.HARNESS_HOME !== undefined ? DEFAULT_COMPANY.home : home;
  return { home, explicit: explicit !== undefined, legacy, registry: join(home, 'companies.json'),
    legacyDb: join(legacy, 'harness.db'), hasRegistry: existsSync(join(home, 'companies.json')) };
}
