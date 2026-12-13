// Existing local Serve trust only. No Host, scheduler, admission or provider entry.
import { realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DB } from './db.ts';
import { Harness } from './harness.ts';
import { CompanyRegistry } from './company-registry.ts';
import { companyRootKey } from './company.ts';
import { CompanyGateway } from './company-gateway.ts';
import { createCompanyTransport } from './company-transport.ts';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const handle = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/);
const fields = ['slug', 'name', 'lead', 'status', 'health', 'now'] as const;
const configSchema = z.object({
  version: z.literal(1), revision: id, operator: handle,
  companies: z.array(z.object({
    id, label: z.string().trim().min(1), home: z.string().min(1), operator: handle,
    reads: z.array(z.enum(['state', 'positions', 'projects'])),
    writes: z.array(z.object({
      command: z.literal('project_define'), target: slug, intent: z.enum(['create', 'update']),
      fields: z.array(z.enum(fields)).min(1), relatedStaff: z.array(handle),
    }).strict()),
  }).strict()).min(1),
}).strict();
export type LocalCompanyConfig = z.infer<typeof configSchema>;
const send = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value));
};
const fileIdentity = (path: string) => {
  const canonical = realpathSync.native(path), stat = statSync(path);
  if (!stat.isFile() || companyRootKey(canonical) !== companyRootKey(path)) throw Error('Company DB must be a canonical existing file');
  return { path: companyRootKey(canonical), identity: `${stat.dev}:${stat.ino}` };
};
export function openLocalCompanyManagement(primary: Harness, operator: string, readConfig: () => unknown) {
  const owned = new Map<string, Harness>();
  let closed = false;
  const validate = (input: unknown) => {
    const config = configSchema.parse(input);
    if (config.operator !== operator) throw Error('Company operator must match the configured Serve operator');
    const person = primary.staff(operator);
    if (person.kind !== 'human' || person.status !== 'active') throw Error('Active local human operator required');
    // Including the primary in validation rejects its ID, aliases and nested roots too.
    const registry = new CompanyRegistry(config.revision, [
      { id: primary.context.id, label: 'Primary', home: primary.context.home, enabled: false, principals: [] },
      ...config.companies.map(c => ({ id: c.id, label: c.label, home: c.home, enabled: true, principals: [operator] })),
    ]);
    const files = [fileIdentity(primary.context.dbPath), ...config.companies.map(c =>
      fileIdentity(registry.authorize(c.id, operator).context.dbPath))];
    if (new Set(files.map(f => f.path)).size !== files.length || new Set(files.map(f => f.identity)).size !== files.length)
      throw Error('Company databases must be distinct from each other and primary');
    return { config, registry, files, key: JSON.stringify({ revision: config.revision, operator, primary: primary.context.id,
      companies: config.companies.map(c => ({ id: c.id, label: c.label, home: c.home, operator: c.operator })), files }) };
  };
  // All directory/file validation completes before opening any secondary handle.
  const initial = validate(readConfig());
  const current = () => {
    if (closed) throw Error('Company mount closed');
    const value = validate(readConfig());
    if (value.key !== initial.key) throw Error('Company registry changed; restart the opt-in mount');
    return value.config;
  };
  const credential = Object.freeze({});
  const authenticate = (value: unknown) => {
    if (value !== credential) return null;
    try { const config = current(); return { id: operator,
      staff: Object.fromEntries(config.companies.map(c => [c.id, c.operator])) }; } catch { return null; }
  };
  const close = () => {
    closed = true;
    const errors: unknown[] = [];
    for (const [id, h] of owned) { try { h.db.raw.close(); owned.delete(id); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, 'Company DB cleanup failed');
  };
  try {
    for (const [index, company] of initial.config.companies.entries()) {
      const db = new DB(initial.registry.authorize(company.id, operator).context);
      try {
        const h = new Harness(db); owned.set(company.id, h);
        const opened = db.get<{file:string}>("SELECT file FROM pragma_database_list WHERE name='main'")!;
        if (companyRootKey(realpathSync.native(opened.file)) !== initial.files[index+1].path
          || JSON.stringify(fileIdentity(h.context.dbPath)) !== JSON.stringify(initial.files[index+1]))
          throw Error('Company database identity changed during startup');
        const person = h.staff(company.operator);
        if (person.kind !== 'human' || person.status !== 'active') throw Error('Secondary operator mapping unavailable');
      } catch (error) { if (!owned.has(company.id)) db.raw.close(); throw error; }
    }
    const gateway = new CompanyGateway(initial.registry, owned, authenticate, async () => {
      throw Error('Legacy company writer unavailable');
    }, {
      authorizeManagement: g => {
        try { const config = current(), c = config.companies.find(c => c.id === g.company);
          return g.principal === operator && g.target === '*' && !!c?.reads.includes(g.resource as 'state'|'positions'|'projects');
        } catch { return false; }
      },
      managementWrites: { authorize: g => {
        try { const config = current(), c = config.companies.find(c => c.id === g.company);
          return g.principal === operator && !!c?.writes.some(w => w.command === g.command && w.target === g.target
            && w.intent === g.intent && g.fields.every(f => (w.fields as readonly string[]).includes(f))
            && g.related.every(r => r.kind === 'staff' && w.relatedStaff.includes(r.key)));
        } catch { return false; }
      } },
    });
    const transports = new Map<string, ReturnType<typeof createCompanyTransport>>();
    return {
      close,
      async handle(req: IncomingMessage, res: ServerResponse, origin: string): Promise<boolean> {
        const path = (req.url ?? '/').split('?')[0];
        if (path === '/api/company-management') {
          if (req.method !== 'GET') { send(res, 405, { ok: false, error: 'Method not allowed' }); return true; }
          if (req.url !== path) { send(res, 400, { ok: false, error: 'Unknown query' }); return true; }
          if (req.headers.origin !== undefined && req.headers.origin !== origin) { send(res, 403, { ok: false, error: 'Access denied' }); return true; }
          try { send(res, 200, { companies: gateway.companies(credential).map(c => ({ id: c.id, name: c.label })),
            readPaths: ['state', 'positions', 'projects'] }); }
          catch { send(res, 403, { ok: false, error: 'Access denied' }); }
          return true;
        }
        let transport = transports.get(origin);
        if (!transport) { transport = createCompanyTransport({ gateway, resolveCredential: () => credential,
          expectedOrigin: origin, managementReads: true }); transports.set(origin, transport); }
        return transport(req, res);
      },
    };
  } catch (error) { close(); throw error; }
}
export type LocalCompanyManagement = ReturnType<typeof openLocalCompanyManagement>;
