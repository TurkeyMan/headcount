import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { companyRootKey } from './company.ts';
import type { Harness } from './harness.ts';
import { pilotOccupancy, readPilotBinding, SecondaryPilot } from './pilot.ts';
import type { PilotOptions } from './pilot.ts';
import type { StartupConfig } from './startup-config.ts';
import type { WebCompanies } from './web-companies.ts';

const companyId = 'beautifulcode';
const locatorSchema = z.strictObject({ dir: z.string(), home: z.string() });

/**
 * Ordinary scheduling replaces the one-turn pilot for its company once the pilot is off and holds no turn. A configured
 * pilot directory without its disabled marker keeps the pilot in charge. So does retained custody that fails the pilot's own
 * checks or occupancy rule: an occupancy record the operator has not released, a running or claimed session in the company,
 * or custody that cannot be read or has moved.
 */
export function pilotCustodyClear(primary: Harness, companies: WebCompanies, config: StartupConfig): { clear: boolean; reason?: string } {
  const company = companies.get(companyId);
  if (!company || company.primary) return { clear: true };
  const setting = config.value.companyPilotPath;
  if (setting !== undefined && !(typeof setting === 'string' && existsSync(join(setting, 'disabled'))))
    return { clear: false, reason: 'the one-turn pilot is enabled (companyPilotPath without its disabled marker)' };
  let raw: string;
  try { raw = readFileSync(join(primary.context.home, 'company-pilot-state'), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { clear: true };
    return { clear: false, reason: `pilot custody unreadable: ${(error as Error).message}` };
  }
  try {
    const state = locatorSchema.parse(JSON.parse(raw));
    if (!isAbsolute(state.dir) || !isAbsolute(state.home)) return { clear: false, reason: 'pilot custody paths are not absolute' };
    if (companyRootKey(state.home) !== companyRootKey(company.h.context.home)) return { clear: false, reason: 'pilot custody names another home' };
    if (companyRootKey(realpathSync.native(state.dir)) !== companyRootKey(state.dir)) return { clear: false, reason: 'pilot custody directory has moved' };
    if (pilotOccupancy(state.dir, company.h)) {
      const occupied = readdirSync(join(state.dir, 'occupied'));
      return { clear: false, reason: occupied.length ? `pilot custody holds ${occupied.join(', ')}` : `${companyId} has a running or claimed session` };
    }
    return { clear: true };
  } catch (error) { return { clear: false, reason: `pilot custody unreadable: ${(error as Error).message}` }; }
}

/**
 * After a verified release, ordinary scheduling owns the company: the retained custody locator is kept beside it as a record
 * and no longer read, so a later unclean stop under ordinary scheduling is recovered by that company's Host, not the pilot.
 */
export function retirePilotCustody(primary: Harness): void {
  const locator = join(primary.context.home, 'company-pilot-state');
  if (existsSync(locator)) renameSync(locator, `${locator}.released`);
}

/** Keep custody discoverable after disable or a bad rebind, before the primary Host takes its first slot. */
export function openServePilot(primary: Harness, config: StartupConfig, opts: Omit<PilotOptions, 'dir' | 'serveBinding'>) {
  const locator = join(primary.context.home, 'company-pilot-state');
  const setting = config.value.companyPilotPath;
  const log = opts.log ?? console.error;
  let retained: z.infer<typeof locatorSchema> | undefined, pilot: SecondaryPilot | undefined;
  const company = opts.companies.get(companyId);
  const sameHome = () => company && !company.primary && retained &&
    companyRootKey(company.h.context.home) === companyRootKey(retained.home);
  const load = () => {
    if (pilot) return pilot.load();
    if (!sameHome()) return 1;
    const { dir } = retained!;
    try {
      if (companyRootKey(realpathSync.native(dir)) !== companyRootKey(dir)) return 1;
      return pilotOccupancy(dir, company!.h);
    } catch { return 1; }
  };
  const readLocator = () => {
    try { return readFileSync(locator, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  };
  try {
    const raw = readLocator();
    if (raw === undefined && setting === undefined) return;
    if (raw === undefined) {
      if (!company || company.primary) throw Error(`${companyId} must be a registered secondary company`);
      if (typeof setting !== 'string' || !isAbsolute(setting)) throw Error('companyPilotPath must be an absolute directory path');
      // Persist before opening the pilot. A restart or config rollback must still account for this directory.
      const state = { dir: realpathSync.native(setting), home: company.h.context.home };
      writeFileSync(locator, JSON.stringify(state), { flag: 'wx', flush: true });
      retained = state;
    } else {
      const state = locatorSchema.parse(JSON.parse(raw));
      if (!isAbsolute(state.dir) || !isAbsolute(state.home)) throw Error('company pilot state paths must be absolute');
      retained = state;
    }
    const { dir } = retained;
    if (config.error) throw config.error;
    if (setting === undefined) {
      log(`[pilot] ${companyId} disabled (no companyPilotPath); reserved slots: ${load()}`);
    } else {
      if (typeof setting !== 'string' || !isAbsolute(setting) ||
          companyRootKey(realpathSync.native(setting)) !== companyRootKey(dir) ||
          companyRootKey(realpathSync.native(dir)) !== companyRootKey(dir))
        throw Error('companyPilotPath differs from retained pilot custody');
      if (!sameHome()) throw Error(`${companyId} must match the retained secondary home`);
      if (!Number.isSafeInteger(opts.maxConcurrent) || opts.maxConcurrent < 0) throw Error('invalid primary worker cap');
      readdirSync(join(dir, 'occupied'));
      readdirSync(join(dir, 'enrollments'));
      if (existsSync(join(dir, 'disabled'))) {
        log(`[pilot] ${companyId} disabled (control marker); reserved slots: ${load()}`);
      } else {
        const binding = readPilotBinding(dir);
        if (binding.company !== companyId || !binding.provider || !binding.home ||
            !isAbsolute(binding.home) || companyRootKey(binding.home) !== companyRootKey(retained.home))
          throw Error(`pilot.json must name ${companyId}, its registered home and an exact provider`);
        pilot = new SecondaryPilot({ ...opts, dir, serveBinding: binding });
      }
    }
  } catch (error) {
    log(`[pilot] ${companyId} activation refused; reserved slots: ${load()}; ${(error as Error).message}`);
  }
  return {
    load,
    start: () => pilot?.start(),
    async stop() {
      if (!pilot) return;
      try { await pilot.stop(); } finally { pilot.close(); }
    },
  };
}
