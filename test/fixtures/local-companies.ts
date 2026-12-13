import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { CompanyContext } from '../../src/company.ts';
import { openLocalCompanyManagement } from '../../src/local-company-management.ts';
import type { LocalCompanyConfig } from '../../src/local-company-management.ts';
import { startWeb } from '../../src/web.ts';

export function localCompaniesFixture() {
  const root = mkdtempSync(join(tmpdir(), 'headcount-local-companies-'));
  const contexts = new Map<string, CompanyContext>();
  let primary!: Harness;
  for (const id of ['primary', 'openwatt', 'beautifulcode']) {
    const home = join(root, id); mkdirSync(home); const context = new CompanyContext(home, id); contexts.set(id, context);
    const h = new Harness(new DB(context));
    h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
    h.hire({ handle: 'operator', name: 'Local fixture operator', kind: 'human', position: 'manager' });
    h.defineProject({ slug: 'same', name: id + ' project', by: h.staff('operator').id });
    if (id === 'primary') primary = h; else h.db.raw.close();
  }
  const config: LocalCompanyConfig = { version: 1, revision: 'fixture-v1', operator: 'operator',
    companies: ['openwatt', 'beautifulcode'].map(id => ({ id, label: id === 'openwatt' ? 'OpenWatt' : 'BeautifulCode',
      home: contexts.get(id)!.home, operator: 'operator', reads: ['state', 'positions', 'projects'],
      writes: ['same', 'new-project'].flatMap(target => (['create', 'update'] as const).map(intent => ({
        command: 'project_define' as const, target, intent, fields: ['slug','name','lead','status','health','now'] as const,
        relatedStaff: ['operator'],
      }))).map(w => ({ ...w, fields: [...w.fields] })),
    })) };
  const configPath = join(root, 'companies.json');
  const save = () => writeFileSync(configPath, JSON.stringify(config, null, 2)); save();
  const readConfig = () => JSON.parse(readFileSync(configPath, 'utf8'));
  const inspect = <T>(id: string, fn: (db: DB) => T): T => { const db = new DB(contexts.get(id)!); try { return fn(db); } finally { db.raw.close(); } };
  const start = async (enabled = true) => {
    const mount = enabled ? openLocalCompanyManagement(primary, 'operator', readConfig) : undefined;
    let web!: ReturnType<typeof startWeb>;
    try { await new Promise<void>(onListening => { web = startWeb(primary, { me: 'operator', port: 0, companyManagement: mount, onListening }); }); }
    catch (error) { mount?.close(); throw error; }
    return Object.assign(web, { mount });
  };
  return { root, contexts, primary, config, configPath, save, readConfig, inspect, start };
}
