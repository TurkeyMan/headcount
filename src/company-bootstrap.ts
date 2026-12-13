// Read-only preparation. No DB open, mutation, account/provider or host entry point.
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { CompanyRegistry } from './company-registry.ts';
import { companyRootKey } from './company.ts';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const text = z.string().trim().min(1);
const line = text.max(160).refine(s => !/[\r\n]/.test(s));
const ticket = z.strictObject({ key: id, title: line, brief: text, owner: id, assignee: id,
  milestone: id.optional(), dependsOn: z.array(id), workdirs: z.array(text), checks: z.array(line).min(1) });
const project = z.strictObject({ slug, name: line, description: text, lead: id,
  milestones: z.array(z.strictObject({ key: id, title: line })), tickets: z.array(ticket).min(1) });
export const BootstrapManifest = z.strictObject({ version: z.literal(1), synthetic: z.literal(true),
  revision: id, companies: z.array(z.strictObject({ registration: z.strictObject({ id, label: text,
    home: text, enabled: z.boolean(), principals: z.array(id).min(1) }),
    principalId: id, actor: id, workload: text, projects: z.array(project).min(1) })).min(1) });
export type Manifest = z.infer<typeof BootstrapManifest>;

// This input must be delivered by a trusted operator, separately from the manifest.
export const AuthorizedOrigins = z.array(z.strictObject({ companyId: id, projectSlug: slug,
  ticketKey: id, path: text, authorizationRef: text }));
export type Origins = z.infer<typeof AuthorizedOrigins>;
export type Snapshot = { companyId: string; home: string;
  staff: { id: number; handle: string; status: string }[];
  projects: { id: number; slug: string; name: string; description: string; lead_id: number | null; status: string }[];
  milestones: { id: number; project_id: number; title: string; status: string; due_at: string | null }[];
  tickets: { id: number; project_id: number | null; milestone_id: number | null; title: string;
    brief: string; owner_id: number | null; assignee_id: number | null; workdirs: string;
    kind: string; status: string; checks: string[]; dependsOn: number[] }[] };
type Action = { action: 'create' | 'keep'; existingId?: number };
export type PlannedProject = Omit<Manifest['companies'][number]['projects'][number], 'milestones' | 'tickets'> & Action & {
  milestones: (Manifest['companies'][number]['projects'][number]['milestones'][number] & Action)[];
  tickets: (z.infer<typeof ticket> & Action & { authorizations: string[] })[];
};
export type Plan = { version: 1; mode: 'dry-run'; synthetic: true; revision: string;
  productionBlockers: string[]; companies: { companyId: string; home: string; principalId: string;
    actor: string; workload: string; projects: PlannedProject[] }[] };
const fail = (message: string): never => { throw Error(`bootstrap: ${message}`); };
const sorted = <T>(values: readonly T[], key: (v: T) => string) => [...values].sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
const unique = <T>(values: readonly T[], key: (v: T) => string, label: string) => {
  if (new Set(values.map(key)).size !== values.length) fail(`duplicate ${label}`);
};
const inside = (parent: string, child: string) => {
  const p = relative(companyRootKey(parent), companyRootKey(child));
  return p === '' || (!isAbsolute(p) && p !== '..' && !p.startsWith(`..${sep}`));
};
function canonical(path: string) {
  if (!isAbsolute(path) || !statSync(path).isDirectory()) fail('path must be an existing absolute directory');
  const actual = realpathSync.native(path);
  if (companyRootKey(actual) !== companyRootKey(resolve(path))) fail('aliased path');
  return actual;
}
const same = (a: unknown, b: unknown, label: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) fail(`existing ${label} differs; explicit resolution required`);
};
function one<T>(rows: T[], label: string): T | undefined {
  if (rows.length > 1) fail(`ambiguous ${label}`);
  return rows[0];
}

/** Snapshots and authorizations are trusted, explicit inputs, never authority derived from a manifest.
 * Filesystem checks are observations only; no guarantee survives a subsequent path/record change. */
export function planBootstrap(input: unknown, snapshots: readonly Snapshot[], approved: unknown): Plan {
  const manifest = BootstrapManifest.parse(input), origins = AuthorizedOrigins.parse(approved);
  unique(snapshots, s => s.companyId, 'snapshot company');
  const registry = new CompanyRegistry(manifest.revision, manifest.companies.map(c => c.registration));
  const companies = sorted(manifest.companies, c => c.registration.id);
  const homes = companies.map(c => ({ id: c.registration.id, path: canonical(c.registration.home) }));
  const grants = origins.map(o => ({ ...o, path: canonical(o.path) }));
  for (const o of grants) {
    const c = companies.find(c => c.registration.id === o.companyId);
    const p = c?.projects.find(p => p.slug === o.projectSlug);
    if (!p?.tickets.some(t => t.key === o.ticketKey)) fail('authorization has no company/project/ticket target');
    // A workdir must not contain company-private storage, including its own home.
    for (const h of homes) if (inside(o.path, h.path) || inside(h.path, o.path)) fail('grant overlaps company home');
    for (const other of grants) if (o.companyId !== other.companyId &&
      (inside(o.path, other.path) || inside(other.path, o.path))) fail('cross-company authorized root overlap');
  }
  unique(grants, o => `${o.companyId}/${o.projectSlug}/${o.ticketKey}/${companyRootKey(o.path)}`, 'authorization origin');
  return { version: 1, mode: 'dry-run', synthetic: true, revision: manifest.revision,
    productionBlockers: ['Actual company identity, workload and staffing await owner input.',
      'Production roots, principal mapping and workdir authorization require explicit approval.',
      'No application writer is supplied; snapshots and paths must be revalidated before any authorized write.',
      'Title matching is a disposable-fixture heuristic; renames and concurrent changes require explicit resolution.'],
    companies: companies.map(c => {
      const registered = registry.authorize(c.registration.id, c.principalId);
      const s = snapshots.find(s => s.companyId === registered.id) ?? fail('missing company snapshot');
      if (companyRootKey(canonical(s.home)) !== companyRootKey(registered.home)) fail('snapshot home mismatch');
      unique(s.staff, x => x.handle, 'snapshot staff handle');
      unique(s.staff, x => String(x.id), 'snapshot staff ID');
      const staff = (handle: string) => s.staff.find(x => x.handle === handle && x.status === 'active') ?? fail(`missing active staff ${registered.id}/${handle}`);
      staff(c.actor);
      unique(c.projects, p => p.slug, 'project slug');
      return { companyId: registered.id, home: registered.home, principalId: c.principalId,
        actor: c.actor, workload: c.workload, projects: sorted(c.projects, p => p.slug).map(p => {
          const lead = staff(p.lead), existing = one(s.projects.filter(x => x.slug === p.slug), 'project');
          if (existing) same([existing.name, existing.description, existing.lead_id, existing.status], [p.name, p.description, lead.id, 'active'], 'project');
          unique(p.milestones, m => m.key, 'milestone key'); unique(p.milestones, m => m.title, 'milestone title');
          unique(p.tickets, t => t.key, 'ticket key'); unique(p.tickets, t => t.title, 'ticket title');
          const milestones = sorted(p.milestones, m => m.key).map(m => {
            const old = one(s.milestones.filter(x => x.project_id === existing?.id && x.title === m.title), 'milestone');
            if (old) same([old.status, old.due_at], ['open', null], 'milestone');
            return { ...m, action: old ? 'keep' as const : 'create' as const, ...(old ? { existingId: old.id } : {}) };
          });
          const ordered: z.infer<typeof ticket>[] = [], visiting = new Set<string>(), visited = new Set<string>();
          const visit = (t: z.infer<typeof ticket>) => {
            if (visiting.has(t.key)) fail('ticket dependency cycle');
            if (visited.has(t.key)) return;
            visiting.add(t.key); unique(t.dependsOn, x => x, 'dependency');
            for (const key of [...t.dependsOn].sort()) visit(p.tickets.find(x => x.key === key) ?? fail(`missing dependency ${key}`));
            visiting.delete(t.key); visited.add(t.key); ordered.push(t);
          };
          for (const t of sorted(p.tickets, t => t.key)) visit(t);
          const resolved = new Map<string, number | undefined>();
          const tickets = ordered.map(t => {
            const owner = staff(t.owner), assignee = staff(t.assignee);
            const milestone = t.milestone === undefined ? undefined : milestones.find(m => m.key === t.milestone) ?? fail('missing ticket milestone');
            unique(t.checks, x => x, 'acceptance check');
            const workdirs = t.workdirs.map(canonical).sort(); unique(workdirs, companyRootKey, 'workdir');
            const authorizations = workdirs.map(path => {
              const origin = one(grants.filter(o => o.companyId === registered.id && o.projectSlug === p.slug && o.ticketKey === t.key && inside(o.path, path)), 'grant origin')
                ?? fail(`unauthorized workdir ${registered.id}/${p.slug}/${t.key}`);
              return origin.authorizationRef;
            });
            const old = one(s.tickets.filter(x => x.project_id === existing?.id && x.title === t.title), 'ticket');
            if (old) {
              const dependencyIds = t.dependsOn.map(key => resolved.get(key));
              if (dependencyIds.includes(undefined) || (milestone && milestone.existingId === undefined)) fail('existing ticket references an uncreated dependency');
              same([old.kind, old.status, old.brief, old.owner_id, old.assignee_id, old.milestone_id,
                JSON.parse(old.workdirs).map(canonical).sort(), [...old.checks].sort(), [...old.dependsOn].sort((a,b) => a-b)],
              ['task', 'open', t.brief, owner.id, assignee.id, milestone?.existingId ?? null,
                workdirs, [...t.checks].sort(), (dependencyIds as number[]).sort((a,b) => a-b)], 'ticket');
            }
            resolved.set(t.key, old?.id);
            return { ...t, workdirs, dependsOn: [...t.dependsOn].sort(), checks: [...t.checks].sort(), authorizations,
              action: old ? 'keep' as const : 'create' as const, ...(old ? { existingId: old.id } : {}) };
          });
          return { ...p, milestones, tickets, action: existing ? 'keep' as const : 'create' as const,
            ...(existing ? { existingId: existing.id } : {}) };
        }) };
    }) };
}

export const renderBootstrapPlan = (plan: Plan) => JSON.stringify(plan, null, 2) + '\n';
