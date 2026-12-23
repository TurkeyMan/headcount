// Agents' forge writes: the read/write opt-in, worktree_push against a local bare remote with real Git, and pr_create,
// pr_update, pr_comment, pr_thread_resolve and auto-ready through GithubForge against a simulated GitHub.
import './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { forgeConnectionView, projectForgeRepositories, setForgeAccountAccess, setForgeCiPolicy, setProjectForgeRepository, setVerifiedGithubToken } from '../src/forge-config.ts';
import { ForgeScheduler } from '../src/forge-host.ts';
import { forgeServiceTransport } from '../src/forge-service.ts';
import { ForgeWriter } from '../src/forge-writes.ts';
import { Harness } from '../src/harness.ts';
import { GithubForge } from '../src/github-forge.ts';
import { GithubTokenStore } from '../src/github-token-store.ts';
import { ManagedWorktrees, type GitRun } from '../src/managed-worktrees.ts';
import { callTool } from '../src/tools.ts';
import { disposableHome } from './fixtures/disposable-home.ts';

const root = realpathSync.native(disposableHome('forge-writes-'));
const context = new CompanyContext(join(root, 'company'), 'fixture');
const h = new Harness(new DB(context));
const TOKEN = 'github_pat_' + 'Fixture0Write0Token0Never0Persisted';
let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'init.defaultBranch=master', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
}
function commit(repo: string, file: string, text: string) {
  writeFileSync(join(repo, file), text);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', 'Change ' + file);
  return git(repo, 'rev-parse', 'HEAD');
}
function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name), entry = lstatSync(path);
    return entry.isSymbolicLink() ? [] : entry.isDirectory() ? files(path) : [path];
  });
}
const run: GitRun = (args, options) => new Promise((resolve, reject) => {
  const child = spawn('git', args, { cwd: options.cwd, env: options.env, windowsHide: true, signal: options.signal, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', status => resolve({ status, stdout, stderr }));
});

const SHA = (c: string) => c.repeat(40);
/** Enough of GitHub's REST and GraphQL write APIs for one repository, acme/app (101). */
class FakeGithub {
  pulls = new Map<number, any>();
  issues = new Map<number, { number: number; id: number; state: string; state_reason?: string; labels: string[]; html_url: string; updated_at: string }>();
  labels = new Set<string>();
  comments: { kind: string; pr: number; raw: any }[] = [];
  checks = new Map<string, any[]>();
  /** Check suites by head; by default one GitHub Actions suite holding that head's runs. */
  suites = new Map<string, any[]>();
  suiteReads = 0;
  /** Runs after GitHub lists a head's check runs, before the second suite read: a workflow moving on meanwhile. */
  afterRuns?: (head: string) => void;
  threads = new Map<string, { pr: number; resolved: boolean }>();
  writes: { method: string; path: string; body: any }[] = [];
  nextId = 500;
  /** Runs after GitHub marks a PR ready: a push racing the flip. */
  afterReady?: (pr: any) => void;
  /** Runs as GitHub receives a merge, before it checks the pinned head: a push racing the merge. */
  beforeMerge?: (pr: any) => void;
  /** Runs as GitHub receives a close, after Serve has read the PR. */
  beforeClose?: (pr: any) => void;
  /** Makes the merge on the Git remote and returns the commit the base branch now points at. */
  mergeCommit = (_pr: any, _method: string) => SHA('0');
  behind = 0;
  refuse?: { status: number; message: string };
  pullBody(pr: any) {
    return { ...pr, html_url: 'https://github.com/acme/app/pull/' + pr.number, base: { ref: pr.base, repo: { id: 101, default_branch: 'master' } },
      head: { sha: pr.head, ref: pr.ref, repo: { id: 101 } } };
  }
  private json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }); }
  fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + TOKEN);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== 'GET') this.writes.push({ method, path: url.pathname, body });
    if (this.refuse && method !== 'GET') return this.json({ message: this.refuse.message }, this.refuse.status);
    const p = url.pathname;
    if (p === '/repositories/101') return this.json({ id: 101, full_name: 'acme/app' });
    const label = /^\/repos\/acme\/app\/labels\/(.+)$/.exec(p)?.[1];
    if (label) return this.labels.has(decodeURIComponent(label)) ? this.json({ name: decodeURIComponent(label) }) : this.json({}, 404);
    if (p === '/repos/acme/app/labels' && method === 'POST') {
      if (this.labels.has(body.name)) return this.json({}, 422);
      this.labels.add(body.name);
      return this.json(body, 201);
    }
    const issuePath = /^\/repos\/acme\/app\/issues\/(\d+)(?:\/labels(?:\/(.+))?)?$/.exec(p);
    if (issuePath) {
      const number = Number(issuePath[1]), issue = this.issues.get(number);
      if (!issue && this.pulls.has(number)) return this.json({ pull_request: {} });
      if (!issue) return this.json({}, 404);
      if (method === 'PATCH') Object.assign(issue, body);
      if (method === 'DELETE') {
        const name = decodeURIComponent(issuePath[2]);
        if (!issue.labels.includes(name)) return this.json({}, 404);
        issue.labels = issue.labels.filter(value => value !== name);
      }
      if (method === 'POST') {
        assert.ok(body.labels.every((label: string) => this.labels.has(label)), 'create missing repository labels first');
        issue.labels.push(...body.labels);
      }
      return this.json(issue);
    }
    let m = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(p);
    if (m) {
      const pr = this.pulls.get(Number(m[1]));
      if (!pr) return this.json({ message: 'Not Found' }, 404);
      if (method === 'PATCH') {
        if (body.state === 'closed') this.beforeClose?.(pr);
        Object.assign(pr, body);
      }
      return this.json(this.pullBody(pr));
    }
    m = /^\/repos\/acme\/app\/pulls\/(\d+)\/merge$/.exec(p);
    if (m && method === 'PUT') {
      const pr = this.pulls.get(Number(m[1]));
      this.beforeMerge?.(pr);
      if (pr.state !== 'open' || pr.draft) return this.json({ message: 'Pull Request is not mergeable' }, 405);
      if (body.sha !== pr.head) return this.json({ message: 'Head branch was modified. Review and try the merge again.' }, 409);
      Object.assign(pr, { state: 'closed', merged: true });
      return this.json({ sha: this.mergeCommit(pr, body.merge_method), merged: true, message: 'Pull Request successfully merged' });
    }
    m = /^\/repos\/acme\/app\/git\/refs\/heads\/(.+)$/.exec(p);
    if (m && method === 'DELETE') return new Response(null, { status: 204 });
    m = /^\/repos\/acme\/app\/compare\/master\.\.\.([a-f0-9]{40})$/.exec(p);
    if (m) return this.json({ behind_by: this.behind, ahead_by: 1, files: [] });
    if (p === '/repos/acme/app/pulls' && method === 'POST') {
      if ([...this.pulls.values()].some(pr => pr.ref === body.head)) return this.json({ message: 'Validation Failed', errors: [{ message: 'A pull request already exists for acme:' + body.head + '.' }] }, 422);
      const number = this.pulls.size + 1;
      const pr = { number, node_id: 'PR_' + number, state: 'open', merged: false, draft: body.draft, title: body.title, body: body.body,
        ref: body.head, base: body.base, head: this.heads.get(body.head) };
      this.pulls.set(number, pr);
      return this.json(this.pullBody(pr), 201);
    }
    m = /^\/repos\/acme\/app\/(issues|pulls)\/(\d+)\/comments(?:\/(\d+)\/replies)?$/.exec(p);
    if (m && method === 'POST') {
      const pr = Number(m[2]), id = this.nextId++, kind = m[1] === 'issues' ? 'issue_comment' : 'review_comment';
      const raw = { id, node_id: 'C_' + id, user: { login: 'octo' }, author_association: 'OWNER', body: body.body,
        html_url: `https://github.com/acme/app/${this.issues.has(pr) ? 'issues' : 'pull'}/${pr}#c${id}`, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        ...(kind === 'issue_comment' ? { issue_url: 'https://api.github.com/repos/acme/app/issues/' + pr }
          : { pull_request_url: 'https://api.github.com/repos/acme/app/pulls/' + pr, path: body.path ?? 'src/a.ts', line: body.line ?? 3,
            commit_id: body.commit_id ?? SHA('a'), in_reply_to_id: m[3] ? Number(m[3]) : undefined, pull_request_review_id: 9000 + id }) };
      this.comments.push({ kind, pr, raw });
      return this.json(raw, 201);
    }
    m = /^\/repos\/acme\/app\/(issues|pulls)\/(\d+)\/(comments|reviews)$/.exec(p);
    if (m) {
      const kind = m[1] === 'issues' ? 'issue_comment' : m[3] === 'reviews' ? 'review' : 'review_comment';
      return this.json(this.comments.filter(c => c.kind === kind && c.pr === Number(m![2])).map(c => c.raw));
    }
    m = /^\/repos\/acme\/app\/commits\/([a-f0-9]{40})\/check-runs$/.exec(p);
    if (m) {
      const runs = (this.checks.get(m[1]) ?? []).map(({ suite, ...run }) => ({ ...run, head_sha: m![1], html_url: 'https://github.com/acme/app/runs/' + run.id,
        app: { slug: 'github-actions' }, check_suite: { id: suite ?? 70 } }));
      this.afterRuns?.(m[1]);
      return this.json({ total_count: runs.length, check_runs: runs });
    }
    m = /^\/repos\/acme\/app\/commits\/([a-f0-9]{40})\/check-suites$/.exec(p);
    if (m) {
      this.suiteReads++;
      const runs = this.checks.get(m[1]) ?? [];
      const suites = this.suites.get(m[1]) ?? (runs.length ? [{ id: 70, status: runs.every(run => run.status === 'completed') ? 'completed' : 'in_progress',
        latest_check_runs_count: new Set(runs.map(run => run.name)).size, app: { slug: 'github-actions' } }] : []);
      return this.json({ total_count: suites.length, check_suites: suites.map(suite => ({ ...suite, head_sha: m![1] })) });
    }
    if (p === '/graphql') {
      const { query, variables } = body;
      if (/reviewThreads/.test(query)) return this.json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
      const pr = [...this.pulls.values()].find(row => row.node_id === variables.id);
      if (/markPullRequestReadyForReview/.test(query)) {
        pr.draft = false;
        this.afterReady?.(pr);
        return this.json({ data: { markPullRequestReadyForReview: { pullRequest: { id: pr.node_id, isDraft: false } } } });
      }
      if (/convertPullRequestToDraft/.test(query)) {
        pr.draft = true;
        return this.json({ data: { convertPullRequestToDraft: { pullRequest: { id: pr.node_id, isDraft: true } } } });
      }
      const thread = this.threads.get(variables.id);
      if (/node\(id:/.test(query)) return this.json({ data: { node: thread
        ? { id: variables.id, pullRequest: { number: thread.pr, repository: { databaseId: 101 } } } : null } });
      const field = /unresolveReviewThread/.test(query) ? 'unresolveReviewThread' : 'resolveReviewThread';
      thread!.resolved = field === 'resolveReviewThread';
      return this.json({ data: { [field]: { thread: { id: variables.id, isResolved: thread!.resolved } } } });
    }
    return this.json({ message: 'Not Found' }, 404);
  };
  heads = new Map<string, string>();
}

try {
  // Upgrade the historical queues, including the immediately preceding schema with issue writes.
  for (const version of ['comments', 'merges', 'issues']) {
    const legacy = new CompanyContext(join(root, 'legacy-' + version), 'legacy');
    const old = new Harness(new DB(legacy));
    const by = old.hire({ handle: 'owner', kind: 'human' }).id;
    const project = old.defineProject({ by, slug: 'app', name: 'App' }).id;
    const sql = old.db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='forge_write_ops'")!.sql;
    const existing = ['pr_comment'];
    const insert = "INSERT INTO forge_write_ops (op,staff_id,project_id,account_id,repo_id,created_at) VALUES (?,?,?,1,'101',datetime('now'))";
    let legacySql = sql.replace(",'pr_close'", '');
    if (version === 'comments') legacySql = legacySql.replace(",'pr_merge'", '');
    else existing.push('pr_merge');
    if (version !== 'issues') legacySql = legacySql.replace(",'issue_comment','issue_close'", '');
    else existing.push('issue_comment', 'issue_close');
    old.db.raw.exec('DROP TABLE forge_write_ops; ' + legacySql);
    for (const op of existing) old.db.run(insert, op, by, project);
    assert.throws(() => old.db.run(insert, 'pr_close', by, project), /CHECK/);
    old.db.raw.close();

    const reopened = new DB(legacy);
    assert.deepEqual(reopened.all<{ op: string; state: string }>('SELECT op,state FROM forge_write_ops ORDER BY id')
      .map(row => ({ ...row })), existing.map(op => ({ op, state: 'pending' })));
    for (const op of ['pr_merge', 'issue_comment', 'issue_close', 'pr_close']) reopened.run(insert, op, by, project);
    assert.ok(reopened.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name='forge_write_ops_pending'"));
    reopened.raw.close();
  }
  ok('upgrading old forge queues preserves pending operations and accepts PR closure');

  // Links made before per-link access keep writing.
  const linksHome = new CompanyContext(join(root, 'legacy-links'), 'legacy-links');
  const before = new Harness(new DB(linksHome));
  const linker = before.hire({ handle: 'owner', kind: 'human' }).id;
  const linked = before.defineProject({ by: linker, slug: 'app', name: 'App' }).id;
  before.db.raw.exec(`DROP TABLE forge_project_repositories; CREATE TABLE forge_project_repositories (
    project_id INTEGER NOT NULL, account_id INTEGER NOT NULL, repo_id TEXT NOT NULL, base TEXT NOT NULL, PRIMARY KEY (project_id, repo_id));`);
  before.db.run("INSERT INTO forge_project_repositories VALUES (?,1,'101','master')", linked);
  before.db.raw.close();
  const after = new DB(linksHome);
  assert.equal(after.get<{ access: string }>('SELECT access FROM forge_project_repositories')!.access, 'read_write');
  assert.throws(() => after.run("UPDATE forge_project_repositories SET access='admin'"), /CHECK/);
  after.raw.close();
  ok('existing project repository links upgrade to read-write access');

  // ── a GitHub stand-in for Git: a bare remote seeded with master ──
  const remote = join(root, 'remote.git'), seed = join(root, 'seed');
  git(root, 'init', '-q', '--bare', remote);
  git(root, 'clone', '-q', remote, seed);
  commit(seed, 'readme', 'base');
  git(seed, 'push', '-q', 'origin', 'HEAD:master');

  const owner = h.hire({ handle: 'owner', kind: 'human' }).id;
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  const robot = h.hire({ handle: 'robot', kind: 'agent' }).id;
  h.seat(robot, 'manager');
  h.defineProject({ by: owner, slug: 'app', name: 'App' });
  h.defineProject({ by: owner, slug: 'web', name: 'Web' });
  h.definePosition({ slug: 'app-coder', title: 'App coder', project: 'app' });
  h.definePosition({ slug: 'web-coder', title: 'Web coder', project: 'web' });
  h.definePosition({ slug: 'lead', title: 'Lead', project: '' });
  const coder = h.hire({ handle: 'coder', kind: 'agent' }).id;
  const peer = h.hire({ handle: 'peer', kind: 'agent' }).id;
  const webby = h.hire({ handle: 'webby', kind: 'agent' }).id;
  const lead = h.hire({ handle: 'lead', kind: 'agent' }).id;
  h.seat(coder, 'app-coder');
  h.seat(peer, 'app-coder');
  h.seat(webby, 'web-coder');
  h.seat(lead, 'lead');
  const ref = 'github-pat:' + randomUUID();
  const store = new GithubTokenStore(join(root, 'tokens'));
  store.write(h.context.id, ref, TOKEN);
  const account = setVerifiedGithubToken(h, owner, { installation_id: randomUUID(), credential_ref: ref,
    repositories: [{ name: 'acme/app', id: '101', base: 'master' }] }, { id: '5', login: 'octo', label: null }).accounts[0];
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: '101', base: 'master' });
  const app = h.db.get<{ id: number }>("SELECT id FROM projects WHERE slug='app'")!.id;

  const session = (staff: number, handle: string) => {
    const home = join(context.homesDir, `S-${staff}-${handle}`);
    mkdirSync(home, { recursive: true });
    const id = h.db.insert("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,'idle',?,datetime('now'),datetime('now'))", staff, home);
    return { id, home, staff, call: (name: string, args: unknown) => JSON.parse(callTool({ h, staffId: staff, sessionId: id }, name, args)) };
  };
  const me = session(coder, 'coder'), other = session(peer, 'peer'), web = session(webby, 'webby'), boss = session(lead, 'lead');

  // ── the read/write opt-in ──
  assert.equal(forgeConnectionView(h).accounts[0].access, 'read_only', 'accounts start read-only');
  const generation = () => forgeConnectionView(h).accounts.find(row => row.id === account.id)!.generation;
  const access = (value: string) => setForgeAccountAccess(h, owner, { account_id: account.id, expected_generation: generation(), access: value });
  const target = { account_id: account.id, expected_generation: account.generation };
  assert.throws(() => setForgeAccountAccess(h, robot, { ...target, access: 'read_write' }), /human company manager/);
  assert.throws(() => setForgeAccountAccess(h, coder, { ...target, access: 'read_write' }), /human company manager/);
  assert.throws(() => setForgeAccountAccess(h, owner, { ...target, expected_generation: 99, access: 'read_write' }), /changed/);
  assert.throws(() => setForgeAccountAccess(h, owner, { ...target, access: 'admin' }), /read_only or read_write/);
  assert.throws(() => callTool({ h, staffId: owner }, 'forge_account_access', {}), /No such tool/, 'no tool route: Company Settings only');
  h.db.run("INSERT INTO forge_accounts (provider,authority,installation_id,owner_id,credential_ref,generation,state,updated_at) VALUES ('github','https://api.github.com','77','9','github-app:1:x',1,'ok',datetime('now'))");
  const appAccount = h.db.get<{ id: number }>("SELECT id FROM forge_accounts WHERE installation_id='77'")!.id;
  assert.throws(() => setForgeAccountAccess(h, owner, { account_id: appAccount, expected_generation: 1, access: 'read_write' }), /GitHub App accounts are read-only/);
  ok('a GitHub token account is read-only until an active human manager opts it in; App accounts and agents cannot');

  // ── worktree_push ──
  const credentials: { write: boolean | undefined }[] = [];
  const managed = new ManagedWorktrees(h, { mirrorRoot: join(context.home, 'mirrors'), remoteUrl: () => remote, protocols: ['file'], run,
    credentials: async (_h, _account, _repo, write) => { credentials.push({ write }); return TOKEN; }, log: () => {} });
  const drain = async () => {
    for (let i = 0; i < 20 && h.db.get("SELECT 1 FROM managed_worktree_ops WHERE state='pending' UNION ALL SELECT 1 FROM forge_write_ops WHERE state='pending' AND op='push'"); i++)
      await managed.tick();
  };
  const settle = async (s: typeof me, queued: { operation: number; status: string }) => {
    assert.equal(queued.status, 'pending');
    await drain();
    return s.call('forge_op_status', { operation: queued.operation });
  };
  const ticket = h.createTicket({ by: owner, owner: 'owner', title: 'Ship it', project: 'app', assignee: 'coder' });
  h.updateTicket(ticket, coder, { status: 'in_progress' });
  me.call('worktree_create', { ticket, name: 'app' });
  me.call('worktree_create', { name: 'spare' });
  boss.call('worktree_create', { project: 'app', name: 'review' });
  await drain();
  const path = join(me.home, 'app'), branch = 'ticket/T-' + ticket;
  const first = commit(path, 'feature', 'one');
  assert.throws(() => me.call('worktree_push', { name: 'app' }), /read-only/);
  access('read_write');
  assert.equal(forgeConnectionView(h).accounts[0].access, 'read_write');
  assert.throws(() => callTool({ h, staffId: coder }, 'worktree_push', { name: 'app' }), /active session/);
  assert.throws(() => web.call('worktree_push', { name: 'app' }), /no managed worktree named app/);
  assert.throws(() => other.call('worktree_push', { name: 'app' }), /no managed worktree named app/);
  const pushed = await settle(me, me.call('worktree_push', { name: 'app' }));
  assert.equal(pushed.status, 'ready', pushed.error);
  assert.equal(pushed.branch, branch);
  assert.equal(pushed.head, first);
  assert.equal(pushed.previous, null);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/' + branch), first, 'GitHub has the topic branch');
  assert.equal(git(remote, 'rev-parse', 'refs/heads/master'), git(seed, 'rev-parse', 'HEAD'), 'the base is untouched');
  const mirror = join(context.home, 'mirrors', 'acme', 'app.git');
  assert.equal(git(mirror, 'rev-parse', 'refs/remotes/origin/' + branch), first, 'the mirror shows the pushed branch as origin/*');
  assert.ok(credentials.some(c => c.write === true) && credentials.some(c => !c.write), 'the push alone asks for the write credential');
  const encoded = Buffer.from('x-access-token:' + TOKEN).toString('base64');
  for (const file of [...files(mirror), ...files(path), ...files(managed.stagingPath('101'))]) {
    const text = readFileSync(file).toString('latin1');
    assert.ok(!text.includes(TOKEN) && !text.includes(encoded), 'token persisted in ' + file);
  }
  ok('worktree_push publishes the caller\'s own checked-out topic branch through staging, leaving no token on disk');

  // A plain push must fast-forward; force_with_lease replaces only what Serve just fetched.
  git(seed, 'fetch', '-q', 'origin');
  git(seed, 'checkout', '-q', '-b', 'theirs', 'origin/' + branch);
  commit(seed, 'theirs', 'someone else');
  git(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/' + branch);
  git(path, 'commit', '-q', '--amend', '-m', 'Rewritten');
  const rewritten = git(path, 'rev-parse', 'HEAD');
  const rejected = await settle(me, me.call('worktree_push', { name: 'app' }));
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.error, /worktree_fetch, rebase/);
  const forced = await settle(me, me.call('worktree_push', { name: 'app', force_with_lease: true }));
  assert.equal(forced.status, 'ready', forced.error);
  assert.equal(forced.forced, true);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/' + branch), rewritten);
  ok('a plain push never drops GitHub commits; force_with_lease replaces the branch as last fetched');

  // Base branches, detached HEADs and other workers' branches are refused.
  git(path, 'checkout', '-q', '--detach');
  assert.match((await settle(me, me.call('worktree_push', { name: 'app' }))).error, /detached HEAD/);
  for (const base of ['master', 'main']) {
    git(path, 'checkout', '-q', '-b', base);
    assert.match((await settle(me, me.call('worktree_push', { name: 'app' }))).error, /never pushes a base branch/);
    git(path, 'checkout', '-q', branch);
    git(path, 'branch', '-q', '-D', base);
  }
  git(path, 'checkout', '-q', '-b', 'lead/review-copy');
  h.db.run('UPDATE managed_worktrees SET branch=? WHERE staff_id=?', 'lead/review-copy', lead);
  assert.match((await settle(me, me.call('worktree_push', { name: 'app' }))).error, /another worker/);
  git(path, 'checkout', '-q', branch);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/master'), git(seed, 'rev-parse', 'origin/master'));
  assert.throws(() => git(remote, 'rev-parse', '--verify', '--quiet', 'refs/heads/main'));
  ok('worktree_push refuses detached HEADs, master, main and the project base, and branches of another worker\'s worktree');

  // ── PR tools through the forge account ──
  const github = new FakeGithub();
  github.heads.set(branch, rewritten);
  let clock = Date.parse('2026-06-01T00:00:00Z');
  const forge = new GithubForge(h, undefined, github.fetch as typeof fetch, () => clock, store);
  const writer = new ForgeWriter(h, forge, () => clock);
  const scheduler = new ForgeScheduler(h, forgeServiceTransport(h, forge), () => clock);
  scheduler.writer = writer;
  const cycle = async () => { await scheduler.tick(); await scheduler.settled(); };
  const result = async (s: typeof me, queued: { operation: number; status: string }) => {
    assert.equal(queued.status, 'pending');
    await cycle();
    return s.call('forge_op_status', { operation: queued.operation });
  };

  assert.throws(() => me.call('pr_create', { name: 'spare', title: 'Nothing pushed' }), /Push the worktree first/);
  assert.throws(() => me.call('pr_create', { name: 'app', title: '  ' }), /title/);
  const created = await result(me, me.call('pr_create', { name: 'app', title: 'Ship it', body: 'Details.' }));
  assert.equal(created.status, 'ready', created.error);
  const pr = 'https://github.com/acme/app/pull/1';
  assert.equal(created.pr, pr);
  assert.equal(created.draft, true, 'draft by default');
  assert.equal(created.base, 'master');
  assert.equal(created.branch, branch);
  assert.equal(created.linked_ticket, 'T-' + ticket);
  assert.ok(h.codeRefs(ticket).some(r => r.pr_url === pr), 'the PR is linked to the worktree\'s ticket');
  assert.deepEqual(github.writes[0], { method: 'POST', path: '/repos/acme/app/pulls',
    body: { title: 'Ship it', body: 'Details.', head: branch, base: 'master', draft: true, maintainer_can_modify: false } });
  const duplicate = await result(me, me.call('pr_create', { name: 'app', title: 'Again' }));
  assert.match(duplicate.error, /already exists/);
  ok('pr_create opens a draft PR for the pushed branch against the project base and links it to the ticket');

  // pr_update: author, linked ticket people and managers; others in the project may comment but not edit.
  assert.throws(() => web.call('pr_update', { pr, title: 'x' }), /do not cover a project/);
  assert.throws(() => other.call('pr_update', { pr, title: 'x' }), /Only the PR's author/);
  assert.throws(() => me.call('pr_update', { pr }), /title, body or draft/);
  assert.throws(() => me.call('pr_update', { pr: 'https://github.com/acme/elsewhere/pull/1', title: 'x' }), /not linked to an active project/);
  const renamed = await result(me, me.call('pr_update', { pr, title: 'Ship it now', body: 'More.' }));
  assert.equal(renamed.title, 'Ship it now');
  const ready = await result(me, me.call('pr_update', { pr, draft: false }));
  assert.equal(ready.status, 'ready', ready.error);
  assert.equal(ready.draft, false, 'without a CI gate the author marks it ready directly');
  assert.throws(() => boss.call('pr_update', { pr, title: 'x' }), /Only the PR's author/, 'a company-wide role may comment but not edit');
  const managerCall = (name: string, args: unknown) => JSON.parse(callTool({ h, staffId: robot }, name, args));
  const back = managerCall('pr_update', { pr, draft: true });
  await cycle();
  assert.equal(managerCall('forge_op_status', { operation: back.operation }).draft, true, 'a manager may return it to draft');
  ok('pr_update changes title, body and draft state for the author and refuses other agents and unlinked repositories');

  // Under a CI gate with no named checks, GitHub's check-run rollup on the exact current head decides ready.
  setForgeCiPolicy(h, owner, { project: 'app', gate: true });
  const rollupReady = async () => (await result(me, me.call('pr_update', { pr, draft: false })));
  assert.match((await rollupReady()).error, /every GitHub check run to pass on head \w{12} before the PR is ready: any check run \(none reported\)/);
  const build = { id: 1, name: 'build', status: 'completed', conclusion: 'success' };
  github.checks.set(rewritten, [build, { id: 2, name: 'lint', status: 'in_progress', conclusion: null }]);
  assert.match((await rollupReady()).error, /: lint \(running\), github-actions check suite \(running\)\.$/);
  github.checks.set(rewritten, [build, { id: 2, name: 'lint', status: 'completed', conclusion: 'cancelled' }]);
  assert.match((await rollupReady()).error, /: lint \(failure\)\.$/);
  const suite = (status: string, runs: number, id = 70, slug = 'github-actions', updated_at = 't1') =>
    ({ id, status, latest_check_runs_count: runs, app: { slug }, updated_at });
  github.checks.set(rewritten, [build, { id: 2, name: 'lint', status: 'completed', conclusion: 'cancelled' }, { id: 3, name: 'lint', status: 'completed', conclusion: 'skipped' }]);
  github.suites.set(rewritten, [suite('in_progress', 2)]);
  assert.match((await rollupReady()).error, /: github-actions check suite \(running\)\.$/, 'green runs wait for their workflow to finish adding jobs');
  github.suites.set(rewritten, [suite('completed', 3)]);
  assert.match((await rollupReady()).error, /: check runs and suites \(inconsistent\)\.$/, 'a suite counting a run the list lacks is not green');
  github.suites.set(rewritten, [suite('completed', 2)]);
  github.afterRuns = head => github.suites.set(head, [suite('completed', 3, 70, 'github-actions', 't2')]);
  assert.match((await rollupReady()).error, /: check suites \(unread or changing\)\.$/, 'a suite that moved on between reads is not green');
  github.afterRuns = undefined;
  github.checks.set(rewritten, [build, { id: 9, name: 'test', status: 'completed', conclusion: 'success' }, { id: 4, name: 'test', status: 'completed', conclusion: 'failure', suite: 71 }]);
  github.suites.set(rewritten, [suite('completed', 2), suite('completed', 1, 71)]);
  assert.match((await rollupReady()).error, /: test \(failure\)\.$/, 'a green job never hides a same-named red job in another suite');
  assert.equal(github.pulls.get(1).draft, true);
  github.checks.set(rewritten, [build, { id: 2, name: 'lint', status: 'completed', conclusion: 'cancelled' }, { id: 3, name: 'lint', status: 'completed', conclusion: 'skipped' }]);
  github.suites.set(rewritten, [suite('completed', 2), suite('queued', 0, 72, 'idle-app')]);
  const rolledUp = await rollupReady();
  assert.equal(rolledUp.draft, false, rolledUp.error);
  assert.equal(github.pulls.get(1).draft, false, 'a rerun that skips replaces the cancelled attempt, and a suite with no runs is ignored');
  assert.equal((await result(me, me.call('pr_update', { pr, draft: true }))).draft, true);
  github.checks.delete(rewritten);
  github.suites.delete(rewritten);
  ok('under the CI gate with no named checks, ready needs a completed, green check-run rollup on the current head');

  // Named checks replace the rollup: ready needs every required check passing on the exact current head.
  setForgeCiPolicy(h, owner, { account_id: account.id, repository: 'acme/app', checks: [{ name: 'test', publisher: 'github-actions' }] });
  const suiteReads = github.suiteReads;
  assert.match((await result(me, me.call('pr_update', { pr, draft: false }))).error, /test \(not run\)/);
  github.checks.set(rewritten, [{ id: 1, name: 'test', status: 'completed', conclusion: 'failure' }]);
  assert.match((await result(me, me.call('pr_update', { pr, draft: false }))).error, /test \(failure\)/);
  github.checks.set(rewritten, [{ id: 1, name: 'test', status: 'completed', conclusion: 'failure' }, { id: 2, name: 'test', status: 'completed', conclusion: 'success' }]);
  github.afterReady = row => { row.head = SHA('d'); };
  const raced = await result(me, me.call('pr_update', { pr, draft: false }));
  assert.match(raced.error, /head moved/);
  assert.equal(github.pulls.get(1).draft, true, 'a push during the flip returns it to draft');
  github.afterReady = undefined;
  github.pulls.get(1).head = rewritten;
  const gatedReady = await result(me, me.call('pr_update', { pr, draft: false }));
  assert.equal(gatedReady.draft, false, gatedReady.error);
  assert.equal(github.pulls.get(1).draft, false);
  assert.equal(github.suiteReads, suiteReads, 'named checks never read check suites');
  ok('under the CI gate, ready needs green required checks on the current head and is undone if the head moves');

  // Under the gate a PR is never created ready: it starts as a draft and stays one until its checks pass.
  const spareHead = commit(join(me.home, 'spare'), 'spare', 'two');
  assert.equal((await settle(me, me.call('worktree_push', { name: 'spare' }))).status, 'ready');
  github.heads.set('coder/spare', spareHead);
  const direct = await result(me, me.call('pr_create', { name: 'spare', title: 'Ready at once', draft: false }));
  assert.equal(direct.status, 'ready', direct.error);
  assert.equal(direct.draft, true);
  assert.match(direct.ready_held, /^Created as a draft\. .*test \(not run\)/);
  assert.equal(github.writes.find(w => w.path === '/repos/acme/app/pulls' && w.body.head === 'coder/spare')!.body.draft, true);
  assert.equal(github.pulls.get(direct.number).draft, true);
  ok('under the CI gate, pr_create with draft:false creates a draft and leaves it one while required checks are missing');

  // Comments, inline comments and replies are recorded as Headcount's own, so the observer never notifies about them.
  h.updateTicket(ticket, coder, { result: 'Draft at ' + pr });
  await cycle();   // the observer baselines the PR
  assert.throws(() => me.call('pr_comment', { pr, body: 'x', in_reply_to: 1, path: 'a' }), /reply takes only/);
  assert.throws(() => me.call('pr_comment', { pr, body: 'x', path: 'src/a.ts' }), /both path and line/);
  assert.throws(() => me.call('pr_comment', { pr, body: 'x', path: '../etc/passwd', line: 1 }), /relative to the repository root/);
  const general = await result(other, other.call('pr_comment', { pr, body: 'Looks good.' }));
  assert.equal(general.kind, 'issue_comment', general.error);
  const inline = await result(me, me.call('pr_comment', { pr, body: 'Fixed here.', path: 'feature', line: 1 }));
  assert.equal(inline.kind, 'review_comment');
  assert.equal(inline.commit_id, rewritten, 'inline comments anchor to the PR head');
  assert.deepEqual(github.writes.at(-1)!.body, { body: 'Fixed here.', commit_id: rewritten, path: 'feature', line: 1, side: 'RIGHT' });
  const reply = await result(me, me.call('pr_comment', { pr, body: 'Done.', in_reply_to: inline.comment_id }));
  assert.equal(github.writes.at(-1)!.path, `/repos/acme/app/pulls/1/comments/${inline.comment_id}/replies`);
  assert.equal(reply.kind, 'review_comment');
  const own = h.db.all<{ self_authored: number }>('SELECT self_authored FROM forge_pr_feedback WHERE repo_id=? AND pr_number=1', '101');
  assert.equal(own.length, 3);
  assert.ok(own.every(row => row.self_authored === 1));
  clock += 31_000;
  github.comments.push({ kind: 'issue_comment', pr: 1, raw: { id: 999, node_id: 'C_999', user: { login: 'reviewer' }, author_association: 'MEMBER',
    body: 'One question.', html_url: pr + '#c999', issue_url: 'https://api.github.com/repos/acme/app/issues/1', created_at: new Date(clock).toISOString() } });
  await cycle();
  const notices = h.db.all<{ body: string }>(`SELECT n.body FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND e.type='ticket.pr_feedback'`, coder);
  assert.equal(notices.length, 1, 'a reviewer\'s comment notifies');
  assert.match(notices[0].body, /One question/);
  assert.doesNotMatch(notices[0].body, /Looks good|Fixed here|Done\./, 'Headcount\'s own posts never notify');
  ok('pr_comment posts conversation comments, inline comments on the head and replies, and never self-notifies');

  // Review threads resolve and reopen only on their own PR.
  github.threads.set('PRRT_1', { pr: 1, resolved: false });
  github.threads.set('PRRT_9', { pr: 2, resolved: false });
  assert.throws(() => me.call('pr_thread_resolve', { pr, thread: 'bad id!' }), /node_id/);
  assert.match((await result(me, me.call('pr_thread_resolve', { pr, thread: 'PRRT_9' }))).error, /not on this pull request/);
  assert.equal((await result(me, me.call('pr_thread_resolve', { pr, thread: 'PRRT_1' }))).resolved, true);
  assert.equal(github.threads.get('PRRT_1')!.resolved, true);
  assert.equal((await result(other, other.call('pr_thread_resolve', { pr, thread: 'PRRT_1', resolved: false }))).resolved, false);
  ok('pr_thread_resolve resolves and reopens threads of the named PR only');

  // Authority is derived again when Serve runs a queued write: a binding or role revoked after queueing refuses it.
  const writesBefore = github.writes.length, remoteBefore = git(remote, 'rev-parse', 'refs/heads/' + branch);
  commit(path, 'later', 'three');
  const staleComment = other.call('pr_comment', { pr, body: 'Queued before the unlink.' });
  const stalePush = me.call('worktree_push', { name: 'app' });
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: '101', base: null });
  assert.match((await result(other, staleComment)).error, /not linked to an active project/);
  await drain();
  assert.match(me.call('forge_op_status', { operation: stalePush.operation }).error, /no longer links its repository/);
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: '101', base: 'master' });
  const roleComment = other.call('pr_comment', { pr, body: 'Queued before the role moved.' });
  const moveRole = (slug: string) => h.db.run("UPDATE positions SET project_id=(SELECT id FROM projects WHERE slug=?) WHERE slug='app-coder'", slug);
  moveRole('web');
  assert.match((await result(other, roleComment)).error, /do not cover a project/);
  moveRole('app');
  assert.equal(github.writes.length, writesBefore, 'no stale write reached GitHub');
  assert.equal(git(remote, 'rev-parse', 'refs/heads/' + branch), remoteBefore, 'no stale push reached GitHub');
  git(path, 'reset', '-q', '--hard', 'HEAD~1');
  ok('a queued write whose project link or role was revoked before it ran is refused before anything changes');

  // A project may link the repository read-only while another links it read-write through the same write-enabled account.
  const linkApp = (access?: 'read_write' | 'read_only') =>
    setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: '101', base: 'master', access });
  setProjectForgeRepository(h, owner, { project: 'web', account_id: account.id, repository_id: '101', base: 'master', access: 'read_only' });
  assert.deepEqual(forgeConnectionView(h).accounts.find(row => row.id === account.id)!.repositories[0].projects.map(row => ({ ...row })),
    [{ project: 'P:app', base: 'master', access: 'read_write' }, { project: 'P:web', base: 'master', access: 'read_only' }]);
  assert.throws(() => callTool({ h, staffId: owner }, 'forge_project_repository_set',
    { project: 'web', account_id: account.id, repository_id: '101', base: 'master', access: 'admin' }), /read_write|read_only/);
  const opState = (queued: { operation: number }) =>
    h.db.get<{ state: string; error: string | null }>('SELECT state, error FROM managed_worktree_ops WHERE id=?', queued.operation)!;
  const webCreate = web.call('worktree_create', { project: 'web', name: 'backend' });
  await drain();
  assert.equal(opState(webCreate).state, 'ready', opState(webCreate).error ?? '');
  const webPath = join(web.home, 'backend');
  assert.equal(git(webPath, 'rev-parse', 'origin/master'), git(remote, 'rev-parse', 'refs/heads/master'));
  const webFetch = web.call('worktree_fetch', { name: 'backend' });
  await drain();
  assert.equal(opState(webFetch).state, 'ready', opState(webFetch).error ?? '');
  assert.ok(Array.isArray(web.call('forge_issues', { repo: 'acme/app' }).issues), 'issue reads work on a read-only link');
  assert.match(callTool({ h, staffId: webby, sessionId: web.id }, 'subscribe', { target_type: 'forge_repo', target: 'acme/app' }), /Subscribed/);
  commit(webPath, 'web-change', 'nope');
  const webWrites = h.db.get<{ n: number }>('SELECT count(*) n FROM forge_write_ops')!.n;
  for (const [name, args] of [['worktree_push', { name: 'backend' }], ['pr_create', { name: 'backend', title: 'x' }],
    ['pr_update', { pr, title: 'x' }], ['pr_comment', { pr, body: 'x' }], ['pr_thread_resolve', { pr, thread: 'PRRT_1' }],
    ['forge_issue_comment', { issue: 'https://github.com/acme/app/issues/1', body: 'x' }],
    ['forge_issue_close', { issue: 'https://github.com/acme/app/issues/1' }]] as const)
    assert.throws(() => web.call(name, args), /link acme\/app read-only|links this repository read-only/, name);
  assert.equal(h.db.get<{ n: number }>('SELECT count(*) n FROM forge_write_ops')!.n, webWrites, 'nothing was queued');
  const webRemove = web.call('worktree_remove', { name: 'backend', force: true });
  await drain();
  assert.equal(opState(webRemove).state, 'ready', opState(webRemove).error ?? '');
  ok('a read-only project link allows worktree_create, worktree_fetch, worktree_remove and reads, and refuses every write');

  // A link downgraded after a write was queued refuses it when Serve runs it; an update without access keeps the access.
  commit(path, 'later', 'four');
  const downgradedComment = me.call('pr_comment', { pr, body: 'Queued before the downgrade.' });
  const downgradedPush = me.call('worktree_push', { name: 'app' });
  linkApp('read_only');
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: '101', base: 'release' });
  assert.equal(projectForgeRepositories(h, 'app')[0].access, 'read_only', 'an update without access keeps the link read-only');
  linkApp();
  assert.match((await result(me, downgradedComment)).error, /read-only/);
  await drain();
  assert.match(me.call('forge_op_status', { operation: downgradedPush.operation }).error, /read-only/);
  assert.equal(github.writes.length, writesBefore, 'no write reached GitHub');
  assert.equal(git(remote, 'rev-parse', 'refs/heads/' + branch), remoteBefore, 'no push reached GitHub');
  assert.throws(() => boss.call('pr_comment', { pr, body: 'x' }), /read-only/, 'with every link read-only, nobody writes');
  linkApp('read_write');
  const mixed = await result(boss, boss.call('pr_comment', { pr, body: 'Through the read-write link.' }));
  assert.equal(mixed.status, 'ready', mixed.error);
  // A write queued through one project stays bound to that project's link, even when another linked project still writes.
  setProjectForgeRepository(h, owner, { project: 'web', account_id: account.id, repository_id: '101', base: 'master', access: 'read_write' });
  const boundComment = boss.call('pr_comment', { pr, body: 'Queued through the app project.' });
  assert.equal(h.db.get<{ project_id: number }>('SELECT project_id FROM forge_write_ops WHERE id=?', boundComment.operation)!.project_id, app);
  const boundWrites = github.writes.length;
  linkApp('read_only');
  assert.match((await result(boss, boundComment)).error, /P:app links this repository read-only/);
  assert.equal(github.writes.length, boundWrites, 'the other project\'s read-write link never carries the queued write');
  linkApp('read_write');
  const dual = h.hire({ handle: 'dual', kind: 'agent' }).id;
  h.seat(dual, 'app-coder');
  h.seat(dual, 'web-coder');
  const dualCall = (name: string, args: object) => JSON.parse(callTool({ h, staffId: dual }, name, args));
  const lostScope = dualCall('pr_comment', { pr, body: 'Queued before project coverage changed.' });
  assert.equal(h.db.get<{ project_id: number }>('SELECT project_id FROM forge_write_ops WHERE id=?', lostScope.operation)!.project_id, app);
  h.unseat(dual, 'app-coder');
  const writesBeforeLostScope = github.writes.length;
  await cycle();
  const lostScopeResult = dualCall('forge_op_status', { operation: lostScope.operation });
  assert.equal(lostScopeResult.status, 'failed');
  assert.match(lostScopeResult.error, /no longer cover the project used for this write/);
  assert.equal(github.writes.length, writesBeforeLostScope, 'coverage of a different project cannot carry the queued write');
  const allowed = dualCall('pr_comment', { pr, body: 'Queued through the remaining project.' });
  await cycle();
  assert.equal(dualCall('forge_op_status', { operation: allowed.operation }).status, 'ready');
  ok('queued writes still need coverage of the original project when another project links the repository');
  setProjectForgeRepository(h, owner, { project: 'web', account_id: account.id, repository_id: '101', base: null });
  git(path, 'reset', '-q', '--hard', 'HEAD~1');
  ok('a link downgraded to read-only after queueing refuses the write when Serve runs it; a mixed-access caller writes through its read-write link');

  // GitHub refusals carry its reason and the permission hint; read-only accounts refuse before anything is queued.
  github.refuse = { status: 403, message: 'Resource not accessible by personal access token' };
  const denied = await result(me, me.call('pr_comment', { pr, body: 'Denied.' }));
  assert.match(denied.error, /403: Resource not accessible.*Pull requests: Read and write/);
  assert.ok(!denied.error.includes(TOKEN));
  github.refuse = undefined;
  assert.throws(() => web.call('forge_op_status', { operation: denied.operation }), /Only the requester/);
  access('read_only');
  for (const [name, args] of [['pr_update', { pr, title: 'x' }], ['pr_comment', { pr, body: 'x' }],
    ['pr_thread_resolve', { pr, thread: 'PRRT_1' }], ['worktree_push', { name: 'app' }], ['pr_create', { name: 'app', title: 'x' }]] as const)
    assert.throws(() => me.call(name, args), /read-only/, name);
  const queuedBefore = h.db.get<{ n: number }>("SELECT count(*) n FROM forge_write_ops WHERE state='pending'")!.n;
  assert.equal(queuedBefore, 0);
  ok('GitHub refusals report its reason without the token; read-only accounts refuse every write tool');

  // Auto-ready: a signed-off draft becomes ready once, on the signed-off head, through the forge account.
  access('read_write');
  setForgeCiPolicy(h, owner, { project: 'app', gate: false });
  github.pulls.get(1).draft = true;
  h.prHeadReader = () => ({ head: rewritten, state: 'OPEN' });
  // No artifact runner here; the head comes from the stub above, as for a repository with no forge link.
  h.forgeHeadReader = () => undefined;
  h.signOffTicket(coder, ticket, 'Verified', [pr]);
  assert.equal(h.ticket(ticket).status, 'signed_off');
  await cycle();
  assert.equal(github.pulls.get(1).draft, false, 'signed-off draft marked ready');
  assert.ok(h.db.get("SELECT 1 FROM events WHERE type='pr.ready' AND entity_id=?", ticket));
  const flips = github.writes.filter(w => /markPullRequestReadyForReview/.test(w.body?.query ?? '')).length;
  await cycle();
  assert.equal(github.writes.filter(w => /markPullRequestReadyForReview/.test(w.body?.query ?? '')).length, flips, 'once per signed-off head');

  const moved = h.createTicket({ by: owner, owner: 'owner', title: 'Moved', project: 'app', assignee: 'coder' });
  h.updateTicket(moved, coder, { status: 'in_progress' });
  github.pulls.set(2, { number: 2, node_id: 'PR_2', state: 'open', merged: false, draft: true, title: 'Moved', ref: 'other', base: 'master', head: SHA('e') });
  h.signOffTicket(coder, moved, 'Verified', ['https://github.com/acme/app/pull/2']);
  github.pulls.get(2).head = SHA('f');
  await cycle();
  assert.equal(github.pulls.get(2).draft, true, 'a moved head is not marked ready');
  assert.match(h.db.get<{ summary: string }>("SELECT summary FROM events WHERE type='pr.ready_held' AND entity_id=?", moved)!.summary, /moved since sign-off/);
  ok('a signed-off draft is marked ready once through the forge account, and held when its head moved');

  const heldReady = h.createTicket({ by: owner, owner: 'owner', title: 'Held by a read-only link', project: 'app', assignee: 'coder' });
  h.updateTicket(heldReady, coder, { status: 'in_progress' });
  github.pulls.set(5, { number: 5, node_id: 'PR_5', state: 'open', merged: false, draft: true, title: 'Held', ref: 'held', base: 'master', head: rewritten });
  linkApp('read_only');
  h.signOffTicket(coder, heldReady, 'Verified', ['https://github.com/acme/app/pull/5']);
  await cycle();
  assert.equal(github.pulls.get(5).draft, true, 'a read-only link never marks a PR ready');
  linkApp('read_write');
  await cycle();
  assert.equal(github.pulls.get(5).draft, false);
  ok('a signed-off draft waits while its project links the repository read-only');

  // Links, managed labels and explicit issue changes all go through their normal entry points.
  const issue = (number: number) => {
    const row = { number, id: 2000 + number, state: 'open', state_reason: '', labels: ['bug', 'enhancement'],
      html_url: 'https://github.com/acme/app/issues/' + number, updated_at: new Date(clock).toISOString() };
    github.issues.set(number, row);
    return row;
  };
  const doneIssue = issue(19), cancelledIssue = issue(20), deniedIssue = issue(21);
  const ticketFor = (title: string, issue_url: string) => h.createTicket({ by: owner, title, issue_url, project: 'app', assignee: 'coder' });
  const doneTicket = ticketFor('Linked for landing', doneIssue.html_url + '/');
  const cancelledTicket = ticketFor('Linked for cancellation', cancelledIssue.html_url);
  const deniedTicket = ticketFor('Missing permissions', deniedIssue.html_url);
  assert.match(callTool({ h, staffId: coder }, 'ticket_get', { ticket: doneTicket }), /GitHub issue: https:\/\/github\.com\/acme\/app\/issues\/19$/);
  assert.throws(() => ticketFor('Duplicate', doneIssue.html_url), /already links/);
  assert.throws(() => ticketFor('PR', pr), /GitHub issue URL/);
  assert.throws(() => h.updateTicket(doneTicket, peer, { issue_url: '' }), /assignee, owner or a manager/);
  assert.throws(() => h.updateTicket(doneTicket, owner, { project: 'web' }), /new ticket project/);
  h.updateTicket(doneTicket, coder, { status: 'in_progress' });
  h.updateTicket(cancelledTicket, coder, { status: 'blocked' });
  await cycle();
  assert.deepEqual(doneIssue.labels, ['bug', 'enhancement', 'status:in-progress']);
  assert.deepEqual(cancelledIssue.labels, ['bug', 'enhancement', 'status:blocked']);
  h.updateTicket(doneTicket, coder, { status: 'review' });
  await cycle();
  assert.deepEqual(doneIssue.labels, ['bug', 'enhancement', 'status:in-review']);
  h.updateTicket(doneTicket, owner, { status: 'done' });
  h.updateTicket(cancelledTicket, owner, { status: 'cancelled' });
  assert.equal(doneIssue.state, 'open', 'local completion does no GitHub work');
  await cycle();
  assert.equal(doneIssue.state, 'closed');
  assert.equal(doneIssue.state_reason, 'completed');
  assert.equal(cancelledIssue.state, 'open');
  for (const item of [doneIssue, cancelledIssue]) assert.deepEqual(item.labels, ['bug', 'enhancement']);
  doneIssue.state = 'open';
  await cycle();
  assert.equal(doneIssue.state, 'open', 'a manual reopen is respected after completion');
  assert.ok(!github.writes.some(w => w.method === 'PUT'), 'label reconciliation never replaces the remote label set');
  ok('ticket links control only managed labels and close once on done, while cancellation leaves the issue open');

  // Verified merge completion updates the same durable desired state as a manual completion.
  const mergedIssue = issue(22), mergedTicket = ticketFor('Close after merge', mergedIssue.html_url);
  const issuePr = 'https://github.com/acme/app/pull/4';
  github.pulls.set(4, { number: 4, node_id: 'PR_4', state: 'open', merged: false, draft: false, title: 'Fix linked issue',
    ref: 'issue-fix', base: 'master', head: rewritten });
  h.updateTicket(mergedTicket, coder, { status: 'in_progress' });
  h.signOffTicket(coder, mergedTicket, 'Verified', [issuePr]);
  Object.assign(github.pulls.get(4), { merged: true, state: 'closed', merged_at: new Date(clock).toISOString(), merge_commit_sha: SHA('b') });
  clock += 6_000;
  await cycle();
  assert.equal(h.ticket(mergedTicket).status, 'done');
  await cycle();
  assert.equal(mergedIssue.state, 'closed');
  assert.equal(mergedIssue.state_reason, 'completed');
  ok('the scheduler closes the issue after a verified merge completes the ticket');

  const closePr = 'https://github.com/acme/app/pull/30';
  const closeBranch = 'close-fixture';
  git(remote, 'update-ref', 'refs/heads/' + closeBranch, rewritten);
  github.pulls.set(30, { number: 30, node_id: 'PR_30', state: 'open', merged: false, draft: false,
    title: 'Close fixture', ref: closeBranch, base: 'master', head: rewritten });
  const closeTicket = h.createTicket({ by: owner, owner: 'owner', title: 'Keep after close', project: 'app', assignee: 'coder' });
  h.saveCodeRef(closeTicket, coder, { repo_url: 'https://github.com/acme/app', branch: 'refs/heads/' + closeBranch, pr_url: closePr });
  h.updateTicket(closeTicket, coder, { status: 'in_progress' });
  h.signOffTicket(coder, closeTicket, 'Verified fixture', [closePr]);
  const baseBeforeClose = git(remote, 'rev-parse', 'refs/heads/master');
  assert.throws(() => web.call('pr_close', { pr: closePr }), /do not cover a project/);
  assert.throws(() => other.call('pr_close', { pr: closePr }), /Only the PR's author/);
  access('read_only');
  assert.throws(() => me.call('pr_close', { pr: closePr }), /read-only/);
  access('read_write');
  const revokeClose = me.call('pr_close', { pr: closePr });
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: '101', base: 'master', access: 'read_only' });
  assert.throws(() => me.call('pr_close', { pr: closePr }), /read-only/);
  assert.match((await result(me, revokeClose)).error, /read-only/);
  assert.equal(github.pulls.get(30).state, 'open');
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: '101', base: 'master', access: 'read_write' });
  const queuedClose = me.call('pr_close', { pr: closePr });
  assert.equal(me.call('pr_close', { pr: closePr + '/' }).operation, queuedClose.operation, 'pending retries reuse the operation');
  const writesBeforeClose = github.writes.length;
  const closed = await result(me, queuedClose);
  assert.deepEqual([closed.status, closed.state, closed.merged, closed.changed], ['ready', 'closed', false, true], closed.error);
  const retriedClose = await result(me, me.call('pr_close', { pr: closePr }));
  assert.deepEqual([retriedClose.status, retriedClose.state, retriedClose.merged, retriedClose.changed], ['ready', 'closed', false, false]);
  const mergedClose = managerCall('pr_close', { pr: issuePr });
  await cycle();
  assert.match(managerCall('forge_op_status', { operation: mergedClose.operation }).error, /already merged/);
  assert.deepEqual(github.writes.slice(writesBeforeClose), [
    { method: 'PATCH', path: '/repos/acme/app/pulls/30', body: { state: 'closed' } },
  ]);
  clock += 6_000;
  await cycle();
  assert.equal(git(remote, 'rev-parse', 'refs/heads/' + closeBranch), rewritten);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/master'), baseBeforeClose);
  assert.equal(h.ticket(closeTicket).status, 'signed_off');
  assert.equal(h.codeRefs(closeTicket)[0].pr_url, closePr);
  assert.equal(h.db.get("SELECT 1 FROM events WHERE entity_type='ticket' AND entity_id=? AND type='ticket.landed'", closeTicket), undefined);
  ok('pr_close enforces project and PR authority, closes once and preserves the branch and signed-off ticket');

  github.pulls.set(31, { ...github.pulls.get(30), number: 31, node_id: 'PR_31', state: 'open', merged: false });
  github.beforeClose = pull => {
    assert.equal(pull.state, 'open');
    Object.assign(pull, { state: 'closed', merged: true });
  };
  const race = managerCall('pr_close', { pr: 'https://github.com/acme/app/pull/31' });
  const writesBeforeRace = github.writes.length;
  await cycle();
  github.beforeClose = undefined;
  assert.deepEqual(github.writes.slice(writesBeforeRace), [
    { method: 'PATCH', path: '/repos/acme/app/pulls/31', body: { state: 'closed' } },
  ]);
  const racedClose = managerCall('forge_op_status', { operation: race.operation });
  assert.equal(racedClose.status, 'failed');
  assert.match(racedClose.error, /merged before it could be closed/);
  assert.equal(h.db.get<{ result: string | null }>('SELECT result FROM forge_write_ops WHERE id=?', race.operation)?.result, null);
  ok('a merge racing pr_close fails and stores no successful close result');

  const issueUrl = deniedIssue.html_url;
  assert.throws(() => web.call('forge_issue_comment', { issue: issueUrl, body: 'Outside project' }), /outside the active project/);
  const comment = await result(boss, boss.call('forge_issue_comment', { issue: issueUrl, body: 'Follow-up' }));
  assert.equal(comment.status, 'ready', comment.error);
  assert.equal(h.db.get<{ self_authored: number }>('SELECT self_authored FROM forge_issue_comments WHERE repo_id=? AND comment_id=?',
    '101', String(comment.comment_id))?.self_authored, 1);
  const closing = await result(me, me.call('forge_issue_close', { issue: issueUrl, reason: 'not_planned', body: 'Closing note' }));
  assert.equal(closing.status, 'ready', closing.error);
  assert.equal(deniedIssue.state_reason, 'not_planned');
  assert.ok(closing.comment_id);
  const reopened = await result(me, me.call('forge_issue_close', { issue: issueUrl, reopen: true }));
  assert.equal(reopened.state, 'open');
  const mistakenPr = await result(me, me.call('forge_issue_close', { issue: pr.replace('/pull/', '/issues/') }));
  assert.match(mistakenPr.error, /does not identify a GitHub issue/);
  const staleIssue = me.call('forge_issue_comment', { issue: issueUrl, body: 'Before the role moved' });
  moveRole('web');
  assert.match((await result(me, staleIssue)).error, /outside the active project/);
  moveRole('app');
  assert.equal(github.comments.filter(c => c.pr === deniedIssue.number).length, 2);
  ok('explicit issue tools enforce project authorization, reject pull requests, and register their comments as self-authored');

  const failures = () => h.db.all<{ summary: string }>("SELECT summary FROM events WHERE type='forge.issue.sync_failed' AND entity_id=?", deniedTicket);
  access('read_only');
  assert.throws(() => me.call('forge_issue_comment', { issue: issueUrl, body: 'Read only' }), /read-only/);
  assert.throws(() => me.call('forge_issue_close', { issue: issueUrl }), /read-only/);
  h.updateTicket(deniedTicket, coder, { status: 'blocked' });
  await cycle();
  assert.equal(h.ticket(deniedTicket).status, 'blocked');
  assert.deepEqual(deniedIssue.labels, ['bug', 'enhancement']);
  assert.equal(failures().length, 1);
  assert.match(failures()[0].summary, /read-only/);
  clock += 61_000;
  await cycle();
  assert.equal(failures().length, 1, 'read-only failure does not repeat');
  access('read_write');
  github.refuse = { status: 403, message: TOKEN };
  clock += 61_000;
  await cycle();
  assert.equal(failures().length, 2);
  assert.match(failures()[1].summary, /Issues: Read and write/);
  assert.ok(!failures()[1].summary.includes(TOKEN));
  assert.match((await result(me, me.call('forge_issue_close', { issue: issueUrl }))).error, /Issues: Read and write/);
  github.refuse = { status: 503, message: 'Unavailable' };
  h.updateTicket(deniedTicket, owner, { status: 'done' });
  await cycle();
  assert.equal(h.ticket(deniedTicket).status, 'done');
  assert.equal(deniedIssue.state, 'open');
  clock += 61_000;
  github.refuse = undefined;
  scheduler.writer = new ForgeWriter(h, forge, () => clock);
  await cycle();
  assert.equal(deniedIssue.state, 'closed', 'restart retries pending completion');
  assert.deepEqual(deniedIssue.labels, ['bug', 'enhancement']);
  scheduler.writer = writer;
  ok('read-only and missing permission errors are recorded, and a retry after restart completes the pending sync');

  const readOnlyIssue = issue(23), readOnlyTicket = ticketFor('Read-only link', readOnlyIssue.html_url);
  linkApp('read_only');
  h.updateTicket(readOnlyTicket, coder, { status: 'in_progress' });
  clock += 61_000;
  await cycle();
  assert.deepEqual(readOnlyIssue.labels, ['bug', 'enhancement'], 'a read-only link never changes the issue');
  assert.match(h.db.get<{ summary: string }>("SELECT summary FROM events WHERE type='forge.issue.sync_failed' AND entity_id=?", readOnlyTicket)!.summary,
    /links this GitHub repository read-only/);
  linkApp('read_write');
  clock += 61_000;
  await cycle();
  assert.deepEqual(readOnlyIssue.labels, ['bug', 'enhancement', 'status:in-progress']);
  ok('managed issue labels wait while the ticket project links the repository read-only');

  // ── pr_merge: managers only, ready PRs only, the CI gate on the exact head, and that head pinned on GitHub's merge ──
  writer.onMerged = (accountId, repoId) => managed.advance(accountId, repoId);
  const merged = async (queued: { operation: number; status: string }) => {
    assert.equal(queued.status, 'pending');
    await cycle();
    return managerCall('forge_op_status', { operation: queued.operation });
  };
  assert.throws(() => me.call('pr_merge', { pr }), /Only a manager/);
  assert.throws(() => boss.call('pr_merge', { pr }), /Only a manager/, 'a company-wide role is not a manager');
  assert.throws(() => managerCall('pr_merge', {}), /Name the pull request/);
  assert.throws(() => managerCall('pr_merge', { pr, head: 'abc' }), /40-character/);
  assert.match((await merged(managerCall('pr_merge', { pr: 'https://github.com/acme/app/pull/2' }))).error, /is a draft/);
  assert.match((await merged(managerCall('pr_merge', { pr, head: SHA('9') }))).error, /not the expected 999999999999/);
  setForgeCiPolicy(h, owner, { project: 'app', gate: true });
  github.checks.set(rewritten, [{ id: 3, name: 'test', status: 'completed', conclusion: 'failure' }]);
  assert.match((await merged(managerCall('pr_merge', { pr }))).error, /every required check to pass on head \w{12} before the PR is merged: test \(failure\)/);
  setForgeCiPolicy(h, owner, { account_id: account.id, repository: 'acme/app', checks: [] });
  assert.match((await merged(managerCall('pr_merge', { pr }))).error, /every GitHub check run to pass on head \w{12} before the PR is merged: test \(failure\)/);
  github.checks.set(rewritten, [{ id: 3, name: 'test', status: 'completed', conclusion: 'failure' }, { id: 5, name: 'test', status: 'queued', conclusion: null }]);
  assert.match((await merged(managerCall('pr_merge', { pr }))).error, /: test \(queued\), github-actions check suite \(running\)\.$/);
  github.checks.set(rewritten, [{ id: 5, name: 'test', status: 'completed', conclusion: 'success' }, { id: 6, name: 'other', status: 'completed', conclusion: 'stale' }]);
  assert.match((await merged(managerCall('pr_merge', { pr }))).error, /: other \(other\)\.$/, 'a stale run never passes the rollup');
  assert.equal(github.pulls.get(1).state, 'open');
  setForgeCiPolicy(h, owner, { account_id: account.id, repository: 'acme/app', checks: [{ name: 'test', publisher: 'github-actions' }] });
  github.checks.set(rewritten, [{ id: 4, name: 'test', status: 'completed', conclusion: 'success' }]);
  github.beforeMerge = row => { row.head = SHA('d'); };
  assert.match((await merged(managerCall('pr_merge', { pr }))).error, /head is no longer/);
  assert.equal(github.writes.at(-1)!.body.sha, rewritten, 'the merge names the head whose checks passed');
  assert.equal(github.pulls.get(1).state, 'open', 'a push racing the merge is never merged');
  github.beforeMerge = undefined;
  github.pulls.get(1).head = rewritten;
  access('read_only');
  assert.throws(() => managerCall('pr_merge', { pr }), /read-only/);
  access('read_write');
  const demoted = managerCall('pr_merge', { pr });
  h.db.run("UPDATE positions SET can_manage=0 WHERE slug='manager'");
  assert.match((await merged(demoted)).error, /Only a manager/, 'authority is checked again when Serve runs the merge');
  h.db.run("UPDATE positions SET can_manage=1 WHERE slug='manager'");
  assert.equal(github.pulls.get(1).state, 'open');
  ok('pr_merge refuses non-managers, drafts, red, pending or missing CI on the head by named checks or the rollup, a moved head, read-only accounts and revoked authority');

  // A green, ready PR merges at exactly its head; the mirror advances at once and the ticket records who merged what.
  github.mergeCommit = (row, method) => {
    assert.equal(method, 'squash');
    git(seed, 'fetch', '-q', 'origin');
    git(seed, 'checkout', '-q', '-B', 'master', 'origin/master');
    git(seed, 'merge', '-q', '--squash', 'origin/' + row.ref);
    git(seed, 'commit', '-q', '-m', 'Squash ' + row.ref);
    git(seed, 'push', '-q', 'origin', 'HEAD:master');
    return git(seed, 'rev-parse', 'HEAD');
  };
  const done = await merged(managerCall('pr_merge', { ticket: 'T-' + ticket, method: 'squash', delete_branch: true }));
  assert.equal(done.status, 'ready', done.error);
  const tip = git(remote, 'rev-parse', 'refs/heads/master');
  assert.equal(done.commit, tip);
  assert.equal(done.head, rewritten);
  assert.equal(done.branch_deleted, true);
  assert.ok(github.writes.some(w => w.method === 'DELETE' && w.path === '/repos/acme/app/git/refs/heads/' + branch));
  assert.notEqual(git(mirror, 'rev-parse', 'refs/remotes/origin/master'), tip);
  await managed.tick();
  assert.equal(git(mirror, 'rev-parse', 'refs/remotes/origin/master'), tip, 'the next worktree tick advances the mirror first');
  const event = h.db.get<{ actor_id: number; summary: string; payload: string }>("SELECT actor_id, summary, payload FROM events WHERE type='pr.merged' AND entity_id=?", ticket)!;
  assert.equal(event.actor_id, robot);
  assert.match(event.summary, /@robot merged .*pull\/1 at head \w{12} \(squash\).*every required check green/);
  assert.equal(JSON.parse(event.payload).commit, tip);
  const mergeNotices = h.db.all<{ staff_id: number }>(`SELECT n.staff_id FROM notices n JOIN events e ON e.id=n.event_id
    WHERE e.type='pr.merged' AND e.entity_id=?`, ticket).map(row => row.staff_id);
  assert.deepEqual(mergeNotices.sort(), [owner, h.staff('coder').id].sort(), 'the ticket owner and assignee are told of the merge');
  assert.match((await merged(managerCall('pr_merge', { pr }))).error, /already merged/);
  ok('a manager merges a green ready PR at its pinned head, deletes its branch, advances the mirror and records the merge');

  // The branch of a PR from a base branch is never deleted.
  setForgeCiPolicy(h, owner, { project: 'app', gate: false });
  github.mergeCommit = () => SHA('8');
  github.pulls.set(3, { number: 3, node_id: 'PR_3', state: 'open', merged: false, draft: false, title: 'From master', ref: 'master', base: 'release', head: SHA('7') });
  const kept = await merged(managerCall('pr_merge', { pr: 'https://github.com/acme/app/pull/3', delete_branch: true }));
  assert.equal(kept.branch_deleted, false, kept.error);
  assert.match(kept.branch_note, /never deletes a base branch/);
  assert.ok(!github.writes.some(w => w.method === 'DELETE' && w.path.endsWith('/heads/master')));
  ok('pr_merge never deletes a base branch');

  // ── PR lifecycle reads and draft changes through the account the ticket's project links ──
  const { forgePrApi, ForgeUnavailable, PrLifecycle } = await import('../src/pr-lifecycle.ts');
  const prApi = forgePrApi(h, forge), signal = new AbortController().signal, second = 'https://github.com/acme/app/pull/2';
  access('read_only');
  assert.deepEqual(await prApi.view(second, moved, signal), { state: 'OPEN', isDraft: true, head: SHA('f') });
  github.behind = 7;
  assert.deepEqual(await prApi.behind(second, moved, signal), { open: true, head: SHA('f'), branch: 'master', behind: 7 });
  const flipsBefore = github.writes.length;
  await assert.rejects(prApi.setDraft(second, moved, false, signal), (error: Error) => error instanceof ForgeUnavailable && /links acme\/app through a read-only forge account/.test(error.message));
  assert.equal(github.writes.length, flipsBefore, 'a read-only account never changes the PR');
  await assert.rejects(prApi.view('https://github.com/acme/elsewhere/pull/1', moved, signal), /does not link acme\/elsewhere/);
  access('read_write');
  linkApp('read_only');
  await assert.rejects(prApi.setDraft(second, moved, false, signal), (error: Error) => error instanceof ForgeUnavailable && /links acme\/app read-only/.test(error.message));
  assert.equal((await prApi.view(second, moved, signal)).head, SHA('f'), 'reads still work on a read-only link');
  assert.equal(github.writes.length, flipsBefore);
  linkApp('read_write');
  await prApi.setDraft(second, moved, false, signal);
  assert.equal(github.pulls.get(2).draft, false);
  await prApi.setDraft(second, moved, true, signal);
  assert.equal(github.pulls.get(2).draft, true);

  // Another project links the same repository through its own read-only account: its tickets never borrow the writer.
  const otherRef = 'github-pat:' + randomUUID();
  store.write(h.context.id, otherRef, TOKEN);
  const readOnly = setVerifiedGithubToken(h, owner, { installation_id: randomUUID(), credential_ref: otherRef,
    repositories: [{ name: 'acme/app', id: '101', base: 'master' }] }, { id: '6', login: 'reader', label: null }).accounts
    .find(row => row.id !== account.id && row.id !== appAccount)!;
  assert.equal(readOnly.access, 'read_only');
  setProjectForgeRepository(h, owner, { project: 'web', account_id: readOnly.id, repository_id: '101', base: 'master' });
  const webTicket = h.createTicket({ by: owner, owner: 'owner', title: 'Web side', project: 'web', assignee: 'webby' });
  assert.equal((await prApi.view(second, webTicket, signal)).head, SHA('f'), 'reads go through the web project\'s own account');
  const beforeWeb = github.writes.length;
  await assert.rejects(prApi.setDraft(second, webTicket, false, signal), /read-only forge account/);
  assert.equal(github.writes.length, beforeWeb, 'the app project\'s write-enabled account is never used for a web ticket');
  const unlinked = h.createTicket({ by: owner, owner: 'owner', title: 'No project' });
  await assert.rejects(prApi.view(second, unlinked, signal), ForgeUnavailable);

  h.db.run("UPDATE tickets SET status='in_progress', result=? WHERE id=?", 'PR ' + second, moved);
  await new PrLifecycle(h, prApi, { log: () => {}, behindEveryMs: 0 }).tick();
  const nudge = h.db.get<{ summary: string }>("SELECT summary FROM events WHERE type='pr.behind' AND entity_id=?", moved);
  assert.match(nudge!.summary, /pull\/2 is 7 commits behind master \(limit 5\)/);
  ok('the PR lifecycle uses only the account the ticket\'s project links, and changes draft state only if that account may write');
  console.log(`forge writes: ${count} checks passed`);
} finally {
  h.db.raw.close();
}
