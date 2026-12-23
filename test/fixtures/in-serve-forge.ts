import { disposableHome } from './disposable-home.ts';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedFixtureLogin } from './auth-client.ts';

export const HEAD = 'a'.repeat(40);
export const REPO = { id: 42, full_name: 'example/repository', default_branch: 'main' };
export const AUTH_CODE = 'fixture-oauth-code';
export const GITHUB_PAT = 'github_pat_fixture_credential';
export const CLASSIC_PAT = 'ghp_fixtureClassicCredential';
export const INVALID_PAT = 'ghp_fixtureInvalidCredential';

/** peer: a second registered company in the same Serve, with the same local handles and project, granted to the same login. */
export async function inServeForgeFixture(configured = true, { peer: withPeer = false } = {}) {
  const root = realpathSync.native(disposableHome('harness-github-app-'));
  process.env.HARNESS_HOME = join(root, 'company');
  const [{ Harness }, { DB }, { CompanyContext }, { registerCompany }, { openWebCompanies }, { GithubForge, openGithubForge },
    { startWeb }, { GithubTokenStore }] = await Promise.all([
    import('../../src/harness.ts'), import('../../src/db.ts'), import('../../src/company.ts'), import('../../src/company-registration.ts'),
    import('../../src/web-companies.ts'), import('../../src/github-forge.ts'), import('../../src/web.ts'), import('../../src/github-token-store.ts'),
  ]);
  const company = (home: string, id: string, name: string) => {
    const ch = new Harness(new DB(new CompanyContext(home, id)));
    const person = ch.hire({ handle: 'operator', kind: 'human' });
    registerCompany(ch.db, { name, owner: 'operator' });
    ch.setStartupGuidance(person.id, { company: { name, text: '' } });
    ch.defineProject({ by: person.id, slug: 'repo', name: 'Repository project' });
    ch.forgeHeadReader = () => undefined; // Direct fixture setup has no Host. The Serve child uses the real queue.
    ch.prHeadReader = () => ({ head: HEAD, state: 'OPEN' });
    return { ch, person };
  };
  const { ch: h, person: operator } = company(process.env.HARNESS_HOME, 'fixture-forge', 'Forge fixture');
  const peer = withPeer ? company(join(root, 'peer'), 'peer-forge', 'Peer forge fixture') : undefined;
  const registryPath = peer ? join(root, 'companies.json') : undefined;
  if (registryPath) writeFileSync(registryPath, JSON.stringify({ version: 2, revision: 'forge-fixture',
    companies: [h, peer!.ch].map(c => ({ id: c.context.id, home: c.context.home, operator: 'operator' })) }));
  const companies = openWebCompanies(h, 'operator', registryPath ? JSON.parse(readFileSync(registryPath, 'utf8')) : undefined);
  const authDb = join(root, 'auth.db');
  const credentials = await seedFixtureLogin(authDb, [{ company_id: h.context.id, staff_id: operator.id },
    ...(peer ? [{ company_id: peer.ch.context.id, staff_id: peer.person.id }] : [])], configured);
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const config = { appId: '100', clientId: 'fixtureclient', clientSecret: 'fixture-secret', privateKey: key,
    githubAdminIds: ['20'], githubOwnerIds: ['30'] };
  const configPath = join(root, 'github-app.json');
  if (configured) {
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    assert.ok(openGithubForge(h, { value: { forgeConfigPath: configPath } }, {}).oauthAvailable, 'ordinary startup accepts a valid local config on this OS');
    const messages: string[] = [];
    const malformed = join(root, 'malformed.json');
    writeFileSync(malformed, JSON.stringify({ clientSecret: config.clientSecret }), { mode: 0o600 });
    const fallback = openGithubForge(h, { value: { forgeConfigPath: configPath } }, { HARNESS_FORGE_CONFIG: malformed }, message => messages.push(String(message)));
    assert.equal(fallback.oauthAvailable, false);
    assert.equal(fallback.tokenAvailable, true);
    assert.equal(messages.length, 1);
    assert.doesNotMatch(messages[0], /fixture-secret|malformed\.json/);
  }
  const installation = { id: 40, app_id: 100, account: { id: 30 }, repository_selection: 'selected',
    permissions: { checks: 'read', pull_requests: 'read', metadata: 'read' } };
  const calls: { path: string; method: string; etag?: string; token?: 'GITHUB_PAT' | 'CLASSIC_PAT' }[] = [];
  /** GitHub writes, with which fixture token made each. */
  const writes: { path: string; token: 'GITHUB_PAT' | 'CLASSIC_PAT'; body: Record<string, unknown> }[] = [];
  let challenge = '', conclusion: 'success' | 'failure' | null = 'success';
  // GitHub reports one fixed merge time with second precision.
  let mergedAt: string | undefined;
  let tokenRepos = [REPO];
  // Pull request 8, once a peer creates it; mergeInto makes its merge on the Git remote and returns the new base commit.
  let created: { draft: boolean; state: 'open' | 'closed'; merged: boolean; ref: string; title: string } | undefined;
  let mergeInto: ((branch: string) => string) | undefined;
  const pull = (number: number, pr: { draft: boolean; state: string; merged: boolean; ref: string; title: string }) => ({
    number, node_id: 'PR_' + number, html_url: 'https://github.com/example/repository/pull/' + number, state: pr.state, merged: pr.merged,
    draft: pr.draft, title: pr.title, head: { sha: HEAD, ref: pr.ref, repo: { id: 42 } }, base: { ref: 'main', repo: { id: 42, default_branch: 'main' } } });
  /** Pull request 9 stays open, nine commits behind main. */
  const behindPull = { draft: false, state: 'open', merged: false, ref: 'coder/behind', title: 'Behind' };
  const mock = async (input: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(input)), path = url.pathname;
    const method = options?.method ?? 'GET';
    const headers = new Headers(options?.headers);
    const bearer = headers.get('authorization');
    calls.push({ path, method, etag: headers.get('if-none-match') ?? undefined,
      ...(bearer === 'Bearer ' + GITHUB_PAT ? { token: 'GITHUB_PAT' as const } : bearer === 'Bearer ' + CLASSIC_PAT ? { token: 'CLASSIC_PAT' as const } : {}) });
    // Artifact and review head reads resolve redirects themselves and refuse them otherwise; every other read treats a
    // redirect as an error.
    if (method === 'GET' && /^\/repos\/example\/repository\/pulls\/\d+$/.test(path)) assert.ok(['manual', 'error'].includes(String(options?.redirect)));
    else assert.equal(options?.redirect, path.includes('/actions/') ? 'manual' : 'error');
    assert.ok(options?.signal);
    const json = (data: unknown) => Response.json(data);
    if (url.origin === 'https://github.com') {
      assert.equal(path, '/login/oauth/access_token'); assert.equal(method, 'POST');
      const form = new URLSearchParams(String(options?.body));
      assert.equal(form.get('code'), AUTH_CODE);
      assert.equal(form.get('client_secret'), config.clientSecret);
      assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), challenge);
      assert.equal(form.get('redirect_uri'), web.url + '/api/forge/github/callback');
      return json({ access_token: 'fixture-user-token' });
    }
    assert.equal(url.origin, 'https://api.github.com');
    const authorization = headers.get('authorization');
    if (authorization === 'Bearer ' + INVALID_PAT) return Response.json({ message: INVALID_PAT }, { status: 401 });
    const pat = authorization === 'Bearer ' + GITHUB_PAT || authorization === 'Bearer ' + CLASSIC_PAT;
    if (path === '/repos/example/repository/pulls' && method === 'POST') {
      assert.ok(pat, 'pull requests are created with a token account');
      const body = JSON.parse(String(options!.body));
      writes.push({ path, token: authorization === 'Bearer ' + GITHUB_PAT ? 'GITHUB_PAT' : 'CLASSIC_PAT', body });
      created = { draft: body.draft, state: 'open', merged: false, ref: body.head, title: body.title };
      return Response.json(pull(8, created), { status: 201 });
    }
    if (path === '/graphql' && method === 'POST' && created) {
      const body = JSON.parse(String(options!.body));
      if (/markPullRequestReadyForReview/.test(body.query)) {
        assert.equal(body.variables.id, 'PR_8');
        writes.push({ path, token: authorization === 'Bearer ' + GITHUB_PAT ? 'GITHUB_PAT' : 'CLASSIC_PAT', body: { ready: 'PR_8' } });
        created.draft = false;
        return json({ data: { markPullRequestReadyForReview: { pullRequest: { id: 'PR_8', isDraft: false } } } });
      }
    }
    if (path === '/repos/example/repository/pulls/8/merge' && method === 'PUT' && created) {
      const body = JSON.parse(String(options!.body));
      writes.push({ path, token: authorization === 'Bearer ' + GITHUB_PAT ? 'GITHUB_PAT' : 'CLASSIC_PAT', body });
      if (body.sha !== HEAD) return Response.json({ message: 'Head branch was modified.' }, { status: 409 });
      Object.assign(created, { state: 'closed', merged: true });
      return json({ sha: mergeInto!(created.ref), merged: true, message: 'Pull Request successfully merged' });
    }
    if (pat) assert.equal(method, 'GET');
    if (path === '/user') return json({ id: 20, login: 'fixture-user' });
    if (path === '/user/repos') {
      assert.ok(pat);
      if (url.searchParams.get('page') === '1') return Response.json(tokenRepos.slice(0, 1), {
        headers: { link: '<https://api.github.com/user/repos?page=2>; rel="next"' },
      });
      assert.equal(url.searchParams.get('page'), '2');
      return json(tokenRepos.slice(1));
    }
    if (path === '/user/installations') return json({ total_count: 1, installations: [installation] });
    if (path === '/user/installations/40/repositories') return json({ total_count: 1, repositories: [REPO] });
    if (path === '/app/installations/40') return json(installation);
    if (path === '/app/installations/40/access_tokens') {
      assert.equal(method, 'POST');
      assert.deepEqual(JSON.parse(String(options!.body)), { repository_ids: [42], permissions: { pull_requests: 'read', checks: 'read' } });
      return json({ token: 'fixture-installation-token', expires_at: new Date(Date.now() + 1_800_000).toISOString(),
        repositories: [REPO], permissions: installation.permissions });
    }
    if (!pat) assert.equal(authorization, 'Bearer fixture-installation-token');
    if (path === '/repositories/42') return json(REPO);
    if (path === '/repos/example/repository/pulls/7') {
      const merged = mergedAt !== undefined;
      const etag = merged ? '"fixture-merged"' : '"fixture"';
      if (headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { etag } });
      return Response.json({ number: 7, ...(options?.redirect === 'manual' && { state: merged ? 'closed' : 'open' }), merged, merged_at: mergedAt ?? null, merge_commit_sha: merged ? 'b'.repeat(40) : null,
        head: { sha: HEAD }, base: { ref: 'main', repo: { id: 42 } } }, { headers: { etag } });
    }
    if (path === '/repos/example/repository/pulls/8' && created) return json(pull(8, created));
    if (path === '/repos/example/repository/pulls/404') return Response.json({ message: 'Not Found' }, { status: 404 });
    if (path === '/repos/example/repository/pulls/9') return json(pull(9, behindPull));
    if (/^\/repos\/example\/repository\/(issues|pulls)\/9\/(comments|reviews)$/.test(path)) return json([]);
    if (path === '/repos/example/repository/compare/main...' + HEAD) return json({ behind_by: 9, ahead_by: 1, files: [] });
    if (path === '/repos/example/repository/actions/runs') {
      assert.equal(url.searchParams.get('head_sha'), HEAD);
      return json({ total_count: 1, workflow_runs: [{ id: 51, name: 'Build', path: '.github/workflows/build.yml', event: 'push', status: 'completed',
        conclusion: 'success', head_sha: HEAD, head_branch: 'main', run_attempt: 1, html_url: 'https://github.com/example/repository/actions/runs/51',
        repository: { id: 42 } }] });
    }
    if (path === '/repos/example/repository/commits/' + HEAD + '/check-runs') return json({ total_count: 1, check_runs: [{
      id: 50, head_sha: HEAD, name: 'Build', app: { slug: 'github-actions' }, check_suite: { id: 60 }, status: conclusion === null ? 'in_progress' : 'completed', conclusion,
      html_url: 'https://github.com/example/repository/actions/runs/50',
    }] });
    if (path === '/repos/example/repository/commits/' + HEAD + '/check-suites') return json({ total_count: 2, check_suites: [
      { id: 60, head_sha: HEAD, app: { slug: 'github-actions' }, status: conclusion === null ? 'in_progress' : 'completed', latest_check_runs_count: 1 },
      { id: 61, head_sha: HEAD, app: { slug: 'idle-app' }, status: 'queued', latest_check_runs_count: 0 },
    ] });
    throw new Error('Unexpected GitHub fixture call ' + method + ' ' + path);
  };
  const tokenPath = join(root, 'github-credentials');
  const store = new GithubTokenStore(tokenPath);
  const forge = new GithubForge(h, configured ? config : undefined, mock as typeof fetch, Date.now, store);
  // In this process the peer is scheduled as Serve schedules it: its unfenced handle and its own forge over the shared store.
  const peerForge = peer && new GithubForge(peer.ch, configured ? config : undefined, mock as typeof fetch, Date.now, store);
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: operator.handle, port: 0, companies, authDb,
    publicOrigin: '', githubForge: forge, onListening,
    ...(peer ? { scheduled: (id: string) => id === peer.ch.context.id ? peer.ch : undefined,
      githubForgeOf: (id: string) => id === peer.ch.context.id ? peerForge : undefined } : {}) }); });
  return { h, web, operator, credentials, authDb, forge, calls, writes, root, config, configPath, tokenPath, mock: mock as typeof fetch,
    peer: peer && { h: peer.ch, operator: peer.person, forge: peerForge! }, registryPath,
    /** Set remote to a local repository to let Serve's managed mirrors fetch it; credential use is logged to log. */
    git: { remote: undefined as string | undefined, log: join(root, 'git-credentials.log') },
    tokenInventory(repos: typeof tokenRepos) { tokenRepos = repos; },
    challenge(url: URL) { challenge = url.searchParams.get('code_challenge') ?? ''; },
    checksPending() { conclusion = null; },
    checksEnd(as: 'success' | 'failure') { conclusion = as; },
    merged() { mergedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(); },
    /** How a pr_merge of pull request 8 is made on the Git remote; returns the commit the base branch then points at. */
    onPullMerge(merge: (branch: string) => string) { mergeInto = merge; },
    async close() {
      await web.close(); h.db.raw.close(); peer?.ch.db.raw.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}
