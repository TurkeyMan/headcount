import { HarnessError, type Harness } from './harness.ts';
import { now } from './db.ts';
import type { ForgeConnection, PullKey } from './forge-merge.ts';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_PAT = 'github_pat';
export type ForgeState = 'staged' | 'ok' | 'denied' | 'rate_limited' | 'disconnected';
export type ForgeAccess = 'read_only' | 'read_write';
interface AccountRow {
  id: number; provider: string; authority: string; installation_id: string; owner_id: string | null;
  credential_ref: string | null; generation: number; state: ForgeState; detail: string | null; paused_until: number | null;
  github_login: string | null; label: string | null; access: ForgeAccess;
}
interface RepositoryRow { account_id: number; repo_id: string; name: string; base: string }
interface ProjectRepositoryRow extends RepositoryRow {
  access: ForgeAccess; clone_state: 'pending' | 'cloning' | 'ready' | 'failed'; clone_error: string | null;
}
export interface RepositoryInput { name: string; id: string; base: string }
export interface RequiredCheck { name: string; publisher: string }

const REPO = /^[A-Za-z0-9-]+\/[\w.-]+$/;
const ID = /^[1-9]\d{0,18}$/;
const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[\w./-]{1,200}$/;
const CREDENTIAL_REF = /^[A-Za-z0-9][\w.:/-]{0,199}$/;
const SECRET = /^(gh[pousr]_|github_pat_)|-----BEGIN/;

const fail = (message: string): never => { throw new HarnessError(message); };

function requireManager(h: Harness, by: number) {
  if (!h.canManage(h.staff(by))) fail('Only a manager or human can change forge configuration.');
}

function account(h: Harness, id: number) {
  return h.db.get<AccountRow>('SELECT * FROM forge_accounts WHERE id=?', id);
}

function projectId(h: Harness, project: string) {
  return h.db.get<{ id: number }>('SELECT id FROM projects WHERE slug=?', project.replace(/^P:/i, ''))?.id
    ?? fail('No such project.');
}

function repositories(h: Harness, id: number) {
  return h.db.all<RepositoryRow>('SELECT * FROM forge_account_repositories WHERE account_id=? ORDER BY name', id);
}

function requirements(h: Harness, id: number, repoId: string) {
  return h.db.all<RequiredCheck>('SELECT name,publisher FROM forge_account_ci_requirements WHERE account_id=? AND repo_id=? ORDER BY name,publisher', id, repoId);
}

function validRepositories(repos: RepositoryInput[]) {
  const names = new Set<string>(), ids = new Set<string>();
  return repos.map(repo => {
    const name = repo.name.trim().toLowerCase();
    if (!REPO.test(name) || name.endsWith('/.') || name.endsWith('/..')) fail('Repository names must be owner/name.');
    if (!ID.test(repo.id)) fail('Repositories need a numeric GitHub repository ID.');
    if (!REF.test(repo.base)) fail('Repositories need a valid base branch.');
    if (names.has(name) || ids.has(repo.id)) fail('A repository is listed twice.');
    names.add(name);
    ids.add(repo.id);
    return { name, id: repo.id, base: repo.base };
  });
}

function bumpProject(h: Harness, id: number) {
  h.db.run('INSERT INTO forge_project_revisions VALUES (?,1) ON CONFLICT(project_id) DO UPDATE SET revision=revision+1', id);
}

/** Stage account identity and inventory with an operator-provided reference. Ordinary Serve leaves them unverified. */
interface SetConnectionInput {
  account_id?: number; expected_generation?: number; installation_id: string; credential_ref: string;
  repositories: RepositoryInput[]; authority?: string;
}

export function setForgeConnection(h: Harness, by: number, input: SetConnectionInput) {
  return writeForgeConnection(h, by, input, null);
}

export function setVerifiedForgeConnection(h: Harness, by: number, input: SetConnectionInput, ownerId: string) {
  if (!ID.test(ownerId)) fail('The forge service did not verify the GitHub owner.');
  return writeForgeConnection(h, by, input, ownerId);
}

export function setVerifiedGithubToken(h: Harness, by: number, input: SetConnectionInput, identity: {
  id: string; login: string; label: string | null;
}) {
  return writeForgeConnection(h, by, input, identity.id, identity);
}

function writeForgeConnection(h: Harness, by: number, input: SetConnectionInput, ownerId: string | null,
  identity?: { login: string; label: string | null }) {
  requireManager(h, by);
  const authority = input.authority ?? GITHUB_API;
  const provider = identity ? GITHUB_PAT : 'github';
  if (authority !== GITHUB_API) fail('Only GitHub is supported.');
  if (!identity && !ID.test(input.installation_id)) fail('installation_id is the numeric GitHub App installation ID.');
  if (!CREDENTIAL_REF.test(input.credential_ref) || SECRET.test(input.credential_ref))
    fail('credential_ref names a credential the operator broker holds. Never pass the credential itself.');
  const repos = validRepositories(input.repositories);
  if (!identity && !repos.length) fail('Approve at least one repository.');
  return h.db.tx(() => {
    const matching = h.db.get<AccountRow>('SELECT * FROM forge_accounts WHERE provider=? AND authority=? AND installation_id=?',
      provider, authority, input.installation_id);
    const current = input.account_id === undefined ? matching : account(h, input.account_id) ?? fail('No such forge account.');
    if (current && current.provider !== provider) fail('Choose an account with the same GitHub connection method.');
    if (identity && current && current.owner_id !== ownerId) fail('Use a token for the GitHub user who owns this account.');
    if (current?.owner_id && !ownerId) fail('Reconnect a verified account through Connect GitHub.');
    if (matching && matching.id !== current?.id) fail('This installation already has a company forge account.');
    if (input.expected_generation !== undefined && input.expected_generation !== (current?.generation ?? 0))
      fail('The forge account changed. Reload and try again.');

    const id = current?.id ?? Number(h.db.run(
      "INSERT INTO forge_accounts (provider,authority,installation_id,generation,state,updated_at) VALUES (?,?,?,0,'staged',?)",
      provider, authority, input.installation_id, now()).lastInsertRowid);
    const sameIdentity = current?.installation_id === input.installation_id && current.owner_id === ownerId;
    const keep = new Set(sameIdentity ? repos.map(repo => repo.id) : []);
    for (const old of repositories(h, id)) {
      if (keep.has(old.repo_id)) continue;
      for (const project of h.db.all<{ project_id: number }>('SELECT project_id FROM forge_project_repositories WHERE account_id=? AND repo_id=?',
        id, old.repo_id)) bumpProject(h, project.project_id);
      h.db.run('DELETE FROM forge_account_repositories WHERE account_id=? AND repo_id=?', id, old.repo_id);
    }
    // Safe even when two approved repository IDs exchange display names.
    h.db.run("UPDATE forge_account_repositories SET name=':' || repo_id WHERE account_id=?", id);
    for (const repo of repos) {
      h.db.run(`INSERT INTO forge_account_repositories (account_id,repo_id,name,base) VALUES (?,?,?,?)
        ON CONFLICT(account_id,repo_id) DO UPDATE SET name=excluded.name,base=excluded.base`, id, repo.id, repo.name, repo.base);
    }
    h.db.run(`UPDATE forge_accounts SET installation_id=?, owner_id=?, credential_ref=?, github_login=?, label=?, generation=generation+1,
      state=?, detail=?, paused_until=NULL, updated_by=?, updated_at=? WHERE id=?`,
    input.installation_id, ownerId, input.credential_ref, identity?.login ?? null, identity?.label ?? null, ownerId ? 'ok' : 'staged',
    ownerId ? null : 'Awaiting broker verification.', by, now(), id);
    return forgeConnectionView(h, id);
  });
}

export function stageForgeAccount(h: Harness, by: number, input: {
  account_id?: number; expected_generation: number; installation_id: string; enrollment_alias: string; repositories: RepositoryInput[];
}) {
  requireManager(h, by);
  if (!/^[A-Za-z0-9][\w-]{0,79}$/.test(input.enrollment_alias) || SECRET.test(input.enrollment_alias))
    fail('Use the non-secret enrollment alias issued by the operator.');
  return setForgeConnection(h, by, { ...input, credential_ref: 'enrollment:' + input.enrollment_alias });
}

export function clearForgeConnection(h: Harness, by: number, id = 1, expectedGeneration?: number, allowGithubToken = false) {
  requireManager(h, by);
  return h.db.tx(() => {
    const current = account(h, id);
    if (!current) {
      if (expectedGeneration !== undefined) fail('No such forge account.');
      return forgeConnectionView(h, id);
    }
    if (expectedGeneration !== undefined && expectedGeneration !== current.generation)
      fail('The forge account changed. Reload and try again.');
    if (current.provider === GITHUB_PAT && !allowGithubToken) return fail('Disconnect GitHub token accounts in Company Settings.');
    h.db.run(`UPDATE forge_accounts SET credential_ref=NULL, generation=generation+1,
      state='disconnected', detail='Disconnected by a manager.', paused_until=NULL, updated_by=?, updated_at=? WHERE id=?`, by, now(), id);
    return forgeConnectionView(h, id);
  });
}

/**
 * Opt a GitHub token account into pushes and PR changes, or back to read-only. Only an active human manager decides this,
 * through Company Settings. GitHub App installations stay read-only: their connection requires read-only permissions.
 */
export function setForgeAccountAccess(h: Harness, by: number, body: unknown) {
  const actor = h.staff(by);
  if (actor.kind !== 'human' || actor.status !== 'active' || !h.canManage(actor)) fail('Only a human company manager can change forge write access.');
  const input = body as { account_id?: unknown; expected_generation?: unknown; access?: unknown } | null;
  const id = input?.account_id, generation = input?.expected_generation, access = input?.access;
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(generation) || (access !== 'read_only' && access !== 'read_write'))
    fail('Choose a current forge account and read_only or read_write access.');
  return h.db.tx(() => {
    const row = account(h, id as number);
    if (!row || row.generation !== generation) return fail('The forge account changed. Reload and try again.');
    if (row.provider !== GITHUB_PAT && access === 'read_write')
      fail('GitHub App accounts are read-only. Connect a GitHub token to allow pushes and PR changes.');
    if (row.access !== access) h.db.run('UPDATE forge_accounts SET access=?, updated_by=?, updated_at=? WHERE id=?', access as ForgeAccess, by, now(), row.id);
    return forgeConnectionView(h, row.id);
  });
}

/** A write-enabled, connected account, or a refusal that says what a manager must change. */
export function requireWritableForgeAccount(h: Harness, accountId: number) {
  const row = account(h, accountId);
  if (!row?.credential_ref || !row.owner_id || row.state === 'disconnected')
    return fail('The forge account for this repository is not connected. A manager reconnects it in Company Settings.');
  if (row.access !== 'read_write')
    fail('The forge account for this repository is read-only. A human manager allows writes in Company Settings → Forge accounts.');
  return row;
}

/**
 * A project's link to a repository allows writes: pushes, PR changes and issue changes. A read-only link still lets the
 * project's workers check out, fetch and read the repository. Writes also need a write-enabled account.
 */
export function requireWritableProjectLink(h: Harness, projectId: number, repoId: string) {
  const link = h.db.get<{ access: ForgeAccess; slug: string }>(`SELECT p.access, j.slug FROM forge_project_repositories p
    JOIN projects j ON j.id=p.project_id WHERE p.project_id=? AND p.repo_id=?`, projectId, repoId);
  if (!link) return fail('The project no longer links this repository.');
  if (link.access !== 'read_write')
    fail('P:' + link.slug + ' links this repository read-only. A manager allows writes under Projects → Forge repositories.');
}

/** A project may opt in regardless of account or repository connectivity. */
export function setForgeCiPolicy(h: Harness, by: number, input: {
  account_id?: number; repository?: string; checks?: RequiredCheck[]; project?: string; gate?: boolean;
}) {
  requireManager(h, by);
  if ((input.repository === undefined) !== (input.checks === undefined)) fail('Give repository and checks together.');
  if ((input.project === undefined) !== (input.gate === undefined)) fail('Give project and gate together.');
  if (input.repository === undefined && input.project === undefined) fail('Nothing to change.');
  const id = input.account_id ?? 1;
  return h.db.tx(() => {
    let released: number[] = [];
    if (input.repository !== undefined) {
      const repo = h.db.get<RepositoryRow>('SELECT * FROM forge_account_repositories WHERE account_id=? AND name=?',
        id, input.repository.trim().toLowerCase()) ?? fail('Select an approved repository on this account.');
      const checks = input.checks!.map(check => ({ name: check.name.trim(), publisher: check.publisher.trim() }));
      if (checks.some(check => !check.name || !check.publisher || check.name.length > 200 || check.publisher.length > 200))
        fail('Each check needs a name and a trusted publisher.');
      h.db.run('DELETE FROM forge_account_ci_requirements WHERE account_id=? AND repo_id=?', id, repo.repo_id);
      for (const check of checks) {
        h.db.run('INSERT OR IGNORE INTO forge_account_ci_requirements VALUES (?,?,?,?)', id, repo.repo_id, check.name, check.publisher);
      }
      h.db.run('UPDATE forge_accounts SET generation=generation+1, updated_by=?, updated_at=? WHERE id=?', by, now(), id);
    }
    if (input.project !== undefined) {
      const project = projectId(h, input.project);
      if (input.gate) h.db.run(`INSERT INTO forge_ci_projects (project_id,enforced) VALUES (?,1)
        ON CONFLICT(project_id) DO UPDATE SET enforced=1`, project);
      else if (h.db.run('DELETE FROM forge_ci_projects WHERE project_id=?', project).changes) released = h.releaseCiCandidates(project);
    }
    return { ...forgeConnectionView(h, id), ...(released.length ? { released: released.map(ticket => 'T-' + ticket) } : {}) };
  });
}

/** Link a repository to a project, or unlink it with a null base. An update without access keeps the link's current access. */
export function setProjectForgeRepository(h: Harness, by: number, input: {
  project: string; account_id: number; repository_id: string; base: string | null; access?: ForgeAccess;
}) {
  requireManager(h, by);
  if (input.base !== null && !REF.test(input.base)) fail('Enter a valid base branch.');
  if (input.access !== undefined && input.access !== 'read_write' && input.access !== 'read_only') fail('Choose read_write or read_only access.');
  return h.db.tx(() => {
    const project = projectId(h, input.project);
    const current = h.db.get<{ account_id: number; base: string; access: ForgeAccess }>(
      'SELECT account_id,base,access FROM forge_project_repositories WHERE project_id=? AND repo_id=?', project, input.repository_id);
    if (input.base === null) {
      if (current?.account_id !== input.account_id) fail('The project repository has changed. Reload and try again.');
      h.db.run('DELETE FROM forge_project_repositories WHERE project_id=? AND repo_id=?', project, input.repository_id);
    } else {
      if (!h.db.get('SELECT 1 FROM forge_account_repositories WHERE account_id=? AND repo_id=?', input.account_id, input.repository_id))
        fail('Select an approved repository on this account.');
      // Linking starts the clone, and saving the link again retries a failed one now. Its error stays, so its recovery is reported.
      h.db.run("UPDATE forge_repository_clones SET state='cloning' WHERE repo_id=? AND state='failed'", input.repository_id);
      const access = input.access ?? current?.access ?? 'read_write';
      if (current?.account_id === input.account_id && current.base === input.base && current.access === access)
        return projectForgeRepositories(h, project);
      h.db.run(`INSERT INTO forge_project_repositories (project_id,account_id,repo_id,base,access) VALUES (?,?,?,?,?)
        ON CONFLICT(project_id,repo_id) DO UPDATE SET account_id=excluded.account_id,base=excluded.base,access=excluded.access`,
      project, input.account_id, input.repository_id, input.base, access);
    }
    bumpProject(h, project);
    return projectForgeRepositories(h, project);
  });
}

export function projectForgeRepositories(h: Harness, project: number | string) {
  const id = typeof project === 'string' ? projectId(h, project) : project;
  return h.db.all<ProjectRepositoryRow>(`SELECT p.account_id,p.repo_id,r.name,p.base,p.access,
    COALESCE(c.state,'pending') AS clone_state, c.error AS clone_error FROM forge_project_repositories p
    JOIN forge_account_repositories r USING (account_id,repo_id) LEFT JOIN forge_repository_clones c ON c.repo_id=p.repo_id
    WHERE p.project_id=? ORDER BY r.name,p.repo_id`, id);
}

function projectLinks(h: Harness, id: number, repoId: string) {
  return h.db.all<{ project: string; base: string; access: ForgeAccess }>(`SELECT 'P:' || j.slug project, p.base, p.access
    FROM forge_project_repositories p JOIN projects j ON j.id=p.project_id WHERE p.account_id=? AND p.repo_id=? ORDER BY j.slug`, id, repoId);
}

export function forgeConnectionView(h: Harness, id = 1) {
  const accounts = h.db.all<AccountRow>('SELECT * FROM forge_accounts ORDER BY id').map(row => ({
    id: row.id, provider: row.provider, authority: row.authority, installation_id: row.installation_id, verified: row.owner_id !== null,
    ...(row.provider === GITHUB_PAT ? { github_login: row.github_login, label: row.label } : {}),
    access: row.access, state: row.state, detail: row.detail, paused_until: row.paused_until === null ? null : new Date(row.paused_until).toISOString(),
    generation: row.generation,
    repositories: repositories(h, row.id).map(repo => ({ name: repo.name, id: repo.repo_id, base: repo.base,
      required_checks: requirements(h, row.id, repo.repo_id), projects: projectLinks(h, row.id, repo.repo_id) })),
  }));
  const selected = accounts.find(row => row.id === id);
  const gated = h.db.all<{ slug: string; enforced: number }>(
    'SELECT p.slug,g.enforced FROM forge_ci_projects g JOIN projects p ON p.id=g.project_id ORDER BY p.slug');
  return { accounts, connection: selected ?? { state: 'disconnected' as const }, repositories: selected?.repositories ?? [],
    ci_gate: { active: true, projects: gated.filter(project => project.enforced).map(project => 'P:' + project.slug),
      awaiting_confirmation: gated.filter(project => !project.enforced).map(project => 'P:' + project.slug) } };
}

export function forgeProjectConnections(h: Harness, project: number | null): ForgeConnection[] {
  if (project === null) return [];
  const revision = h.db.get<{ revision: number }>('SELECT revision FROM forge_project_revisions WHERE project_id=?', project)?.revision ?? 0;
  const bindings = projectForgeRepositories(h, project);
  const counts = new Map<string, number>();
  for (const binding of bindings) counts.set(binding.name, (counts.get(binding.name) ?? 0) + 1);
  return [...new Set(bindings.map(binding => binding.account_id))].flatMap(id => {
    const row = account(h, id);
    if (!row?.credential_ref || row.state === 'disconnected') return [];
    const repos = bindings.filter(repo => repo.account_id === id && counts.get(repo.name) === 1);
    return [{ company: h.context.id, id: String(id), generation: row.generation, credentialRef: row.credential_ref,
      bindingRevision: revision, repositories: new Map(repos.map(repo => [repo.name, { id: repo.repo_id, base: repo.base }])) }];
  });
}

export function forgeCiRules(h: Harness, key: PullKey) {
  return requirements(h, Number(key.connection), key.repository);
}

export function verifiedForgeInstallation(h: Harness, key: PullKey, reference: string) {
  if (key.company !== h.context.id) return;
  const row = account(h, Number(key.connection));
  if (!row?.owner_id || row.credential_ref !== reference || row.generation !== key.generation || row.state === 'disconnected') return;
  if (!h.db.get('SELECT 1 FROM forge_account_repositories WHERE account_id=? AND repo_id=?', row.id, key.repository)) return;
  return reference;
}

export function hasReadyForgeAccount(h: Harness, at: number) {
  return !!h.db.get("SELECT 1 FROM forge_accounts WHERE state<>'disconnected' AND credential_ref IS NOT NULL AND coalesce(paused_until,0)<=? LIMIT 1", at);
}

export function canReadForgeAccount(h: Harness, key: PullKey, at: number) {
  if (key.company !== h.context.id) return false;
  const row = account(h, Number(key.connection));
  return !!row?.credential_ref && row.state !== 'disconnected' && row.generation === key.generation && (row.paused_until ?? 0) <= at;
}

/** Health belongs to the specific account and generation that made the read. */
export function recordForgeHealth(h: Harness, key: PullKey, state: Exclude<ForgeState, 'staged' | 'disconnected'>,
  detail: string | null, pausedUntil: number | null = null) {
  if (key.company !== h.context.id) return;
  h.db.run(`UPDATE forge_accounts SET state=?, detail=?, paused_until=? WHERE id=? AND generation=? AND state<>'disconnected'
    AND (state<>? OR detail IS NOT ? OR paused_until IS NOT ?)`,
  state, detail, pausedUntil, Number(key.connection), key.generation, state, detail, pausedUntil);
}
