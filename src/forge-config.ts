import { HarnessError, type Harness } from './harness.ts';
import { now } from './db.ts';
import type { ForgeConnection } from './forge-merge.ts';

/** Company forge configuration. Managers stage it; nothing here holds a credential or turns the CI gate on. */

export const GITHUB_API = 'https://api.github.com';
export type ForgeState = 'staged' | 'ok' | 'denied' | 'rate_limited' | 'disconnected';

interface ConnectionRow {
  provider: string | null; authority: string | null; installation_id: string | null; credential_ref: string | null;
  generation: number; state: ForgeState; detail: string | null; paused_until: number | null;
}
export interface RepositoryInput { name: string; id: string; base: string }
export interface RequiredCheck { name: string; publisher: string }
export interface CiPolicy { connection: ForgeConnection; requirements: ReadonlyMap<string, RequiredCheck[]> }

const REPO = /^[A-Za-z0-9-]+\/[\w.-]+$/;
const ID = /^[1-9]\d{0,18}$/;
const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[\w./-]{1,200}$/;
const CREDENTIAL_REF = /^[A-Za-z0-9][\w.:/-]{0,199}$/;
// Shapes of real GitHub secrets: a reference that looks like one is refused so a secret never lands in the company DB.
const SECRET = /^(gh[pousr]_|github_pat_)|-----BEGIN/;

const fail = (message: string): never => { throw new HarnessError(message); };

function requireManager(h: Harness, by: number) {
  if (!h.canManage(h.staff(by))) fail('Only a manager or human can change the forge connection or CI policy.');
}

function row(h: Harness) {
  return h.db.get<ConnectionRow>('SELECT * FROM forge_connections WHERE id=1');
}

/** Every effective change bumps the generation in the caller's transaction, so in-flight observations become stale. */
function bump(h: Harness, by: number, fields: Partial<ConnectionRow> = {}) {
  const current = row(h);
  const next = { provider: null, authority: null, installation_id: null, credential_ref: null, state: 'disconnected' as ForgeState,
    detail: null, paused_until: null, ...current, ...fields, generation: (current?.generation ?? 0) + 1 };
  h.db.run(`INSERT INTO forge_connections (id,provider,authority,installation_id,credential_ref,generation,state,detail,paused_until,updated_by,updated_at)
    VALUES (1,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider=excluded.provider, authority=excluded.authority,
    installation_id=excluded.installation_id, credential_ref=excluded.credential_ref, generation=excluded.generation, state=excluded.state,
    detail=excluded.detail, paused_until=excluded.paused_until, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
  next.provider, next.authority, next.installation_id, next.credential_ref, next.generation, next.state, next.detail,
  next.paused_until, by, now());
  return next.generation;
}

function validRepositories(repositories: RepositoryInput[]) {
  const names = new Set<string>(), ids = new Set<string>();
  return repositories.map(repo => {
    const name = repo.name.trim().toLowerCase();
    if (!REPO.test(name) || name.endsWith('/.') || name.endsWith('/..')) fail(`Repository ${repo.name} must be owner/name.`);
    if (!ID.test(repo.id)) fail(`Repository ${repo.name} needs GitHub's numeric repository ID.`);
    if (!REF.test(repo.base)) fail(`Repository ${repo.name} needs a valid base branch.`);
    if (names.has(name) || ids.has(repo.id)) fail(`Repository ${repo.name} is listed twice.`);
    names.add(name);
    ids.add(repo.id);
    return { name, id: repo.id, base: repo.base };
  });
}

/** Stage a connection. It stays unverified until a read through the operator's broker succeeds. */
export function setForgeConnection(h: Harness, by: number, input: {
  installation_id: string; credential_ref: string; repositories: RepositoryInput[]; authority?: string;
}) {
  requireManager(h, by);
  const authority = input.authority ?? GITHUB_API;
  if (authority !== GITHUB_API) fail(`Only GitHub's API (${GITHUB_API}) is supported.`);
  if (!ID.test(input.installation_id)) fail('installation_id is the numeric GitHub App installation ID.');
  if (!CREDENTIAL_REF.test(input.credential_ref) || SECRET.test(input.credential_ref))
    fail('credential_ref names a credential the operator broker holds. Never pass the credential itself.');
  const repositories = validRepositories(input.repositories);
  if (!repositories.length) fail('Approve at least one repository.');
  return h.db.tx(() => {
    const current = row(h);
    // A different installation is a replacement: nothing approved for the old one carries over.
    if (current?.installation_id !== input.installation_id) h.db.run('DELETE FROM forge_repositories');
    const keep = new Set(repositories.map(repo => repo.id));
    for (const old of h.db.all<{ repo_id: string; name: string }>('SELECT repo_id,name FROM forge_repositories')) {
      // A name now mapped to another repository ID is a different repository, so its CI rules are dropped with it.
      if (!keep.has(old.repo_id)) h.db.run('DELETE FROM forge_repositories WHERE repo_id=?', old.repo_id);
    }
    for (const repo of repositories) {
      h.db.run(`INSERT INTO forge_repositories (repo_id,name,base) VALUES (?,?,?)
        ON CONFLICT(repo_id) DO UPDATE SET name=excluded.name, base=excluded.base`, repo.id, repo.name, repo.base);
    }
    bump(h, by, { provider: 'github', authority, installation_id: input.installation_id, credential_ref: input.credential_ref,
      state: 'staged', detail: 'Not yet verified through the broker.', paused_until: null });
    return forgeConnectionView(h);
  });
}

/** Disconnect. The row and its generation remain, so outstanding observations from the old connection stay invalid. */
export function clearForgeConnection(h: Harness, by: number) {
  requireManager(h, by);
  return h.db.tx(() => {
    bump(h, by, { credential_ref: null, state: 'disconnected', detail: 'Disconnected by a manager.', paused_until: null });
    return forgeConnectionView(h);
  });
}

/** Required checks for one approved repository, and/or the CI gate for one project. */
export function setForgeCiPolicy(h: Harness, by: number, input: {
  repository?: string; checks?: RequiredCheck[]; project?: string; gate?: boolean;
}) {
  requireManager(h, by);
  if ((input.repository === undefined) !== (input.checks === undefined)) fail('Give repository and checks together.');
  if ((input.project === undefined) !== (input.gate === undefined)) fail('Give project and gate together.');
  if (input.repository === undefined && input.project === undefined) fail('Nothing to change.');
  return h.db.tx(() => {
    let released: number[] = [];
    if (input.repository !== undefined) {
      const name = input.repository.trim().toLowerCase();
      const repo = h.db.get<{ repo_id: string }>('SELECT repo_id FROM forge_repositories WHERE name=?', name)
        ?? fail(`${input.repository} is not an approved repository on the connection.`);
      const checks = input.checks!.map(check => ({ name: check.name.trim(), publisher: check.publisher.trim() }));
      if (checks.some(check => !check.name || !check.publisher || check.name.length > 200 || check.publisher.length > 200))
        fail('Each check needs a name and a trusted publisher.');
      h.db.run('DELETE FROM forge_ci_requirements WHERE repo_id=?', repo.repo_id);
      for (const check of checks) {
        h.db.run('INSERT OR IGNORE INTO forge_ci_requirements (repo_id,name,publisher) VALUES (?,?,?)', repo.repo_id, check.name, check.publisher);
      }
    }
    if (input.project !== undefined) {
      const project = h.db.get<{ id: number }>('SELECT id FROM projects WHERE slug=?', input.project.replace(/^P:/i, ''))
        ?? fail(`No project ${input.project}.`);
      if (input.gate) h.db.run('INSERT OR IGNORE INTO forge_ci_projects (project_id) VALUES (?)', project.id);
      else if (h.db.run('DELETE FROM forge_ci_projects WHERE project_id=?', project.id).changes) released = h.releaseCiCandidates(project.id);
    }
    bump(h, by);
    return { ...forgeConnectionView(h), ...(released.length ? { released: released.map(id => `T-${id}`) } : {}) };
  });
}

/** What any member may read: health, mapping and policy. Never the credential reference or raw provider errors. */
export function forgeConnectionView(h: Harness) {
  const current = row(h);
  const repositories = h.db.all<{ repo_id: string; name: string; base: string }>('SELECT repo_id,name,base FROM forge_repositories ORDER BY name')
    .map(repo => ({ name: repo.name, id: repo.repo_id, base: repo.base,
      required_checks: h.db.all<RequiredCheck>('SELECT name,publisher FROM forge_ci_requirements WHERE repo_id=? ORDER BY name,publisher', repo.repo_id) }));
  const gated = h.db.all<{ slug: string }>('SELECT p.slug FROM forge_ci_projects g JOIN projects p ON p.id=g.project_id ORDER BY p.slug')
    .map(project => `P:${project.slug}`);
  return {
    connection: current ? { provider: current.provider, authority: current.authority, installation_id: current.installation_id,
      state: current.state, detail: current.detail, paused_until: current.paused_until && new Date(current.paused_until).toISOString(),
      generation: current.generation } : { state: 'disconnected' as const },
    repositories,
    ci_gate: { projects: gated, active: h.ciActivated,
      note: h.ciActivated ? 'Gated projects hold sign-off until required checks pass.' : 'Staged only: sign-off is not gated until activation.' },
  };
}

/** The usable connection for pollers, or nothing when disconnected. */
export function forgeConnection(h: Harness): ForgeConnection | undefined {
  const current = row(h);
  if (!current || current.state === 'disconnected' || !current.credential_ref || !current.installation_id) return;
  const repositories = new Map(h.db.all<{ repo_id: string; name: string; base: string }>('SELECT repo_id,name,base FROM forge_repositories')
    .map(repo => [repo.name, { id: repo.repo_id, base: repo.base }]));
  return { company: h.context.id, id: `github:${current.installation_id}`, generation: current.generation,
    credentialRef: current.credential_ref, repositories };
}

export function forgeCiPolicy(h: Harness): CiPolicy | undefined {
  const connection = forgeConnection(h);
  if (!connection) return;
  const requirements = new Map<string, RequiredCheck[]>();
  for (const rule of h.db.all<RequiredCheck & { repo_id: string }>('SELECT repo_id,name,publisher FROM forge_ci_requirements ORDER BY name,publisher')) {
    requirements.set(rule.repo_id, [...requirements.get(rule.repo_id) ?? [], { name: rule.name, publisher: rule.publisher }]);
  }
  return { connection, requirements };
}

export function forgePausedUntil(h: Harness) {
  return row(h)?.paused_until ?? 0;
}

/** Health from a read made under `generation`. Ignored once the connection has changed, and never bumps the generation. */
export function recordForgeHealth(h: Harness, generation: number, state: Exclude<ForgeState, 'staged' | 'disconnected'>,
  detail: string | null, pausedUntil: number | null = null) {
  return h.db.run(`UPDATE forge_connections SET state=?, detail=?, paused_until=? WHERE id=1 AND generation=? AND state<>'disconnected'
    AND (state<>? OR detail IS NOT ? OR paused_until IS NOT ?)`,
  state, detail, pausedUntil, generation, state, detail, pausedUntil).changes > 0;
}
