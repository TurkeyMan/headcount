import { disposableHome } from './disposable-home.ts';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedFixtureLogin } from './auth-client.ts';

export const HEAD = 'a'.repeat(40);
export const REPO = { id: 42, full_name: 'example/repository', default_branch: 'main' };
export const AUTH_CODE = 'fixture-oauth-code';

export async function inServeForgeFixture(configured = true) {
  const root = realpathSync.native(disposableHome('harness-github-app-'));
  process.env.HARNESS_HOME = join(root, 'company');
  const [{ Harness }, { DB }, { CompanyContext }, { registerCompany }, { openWebCompanies }, { GithubForge, openGithubForge },
    { startWeb }] = await Promise.all([
    import('../../src/harness.ts'), import('../../src/db.ts'), import('../../src/company.ts'), import('../../src/company-registration.ts'),
    import('../../src/web-companies.ts'), import('../../src/github-forge.ts'), import('../../src/web.ts'),
  ]);
  const h = new Harness(new DB(new CompanyContext(process.env.HARNESS_HOME, 'fixture-forge')));
  const operator = h.hire({ handle: 'operator', kind: 'human' });
  registerCompany(h.db, { name: 'Forge fixture', owner: 'operator' });
  h.setStartupGuidance(operator.id, { company: { name: 'Forge fixture', text: '' } });
  h.defineProject({ by: operator.id, slug: 'repo', name: 'Repository project' });
  h.prHeadReader = () => ({ head: HEAD, state: 'OPEN' });
  const companies = openWebCompanies(h, 'operator', undefined);
  const authDb = join(root, 'auth.db');
  const credentials = await seedFixtureLogin(authDb, [{ company_id: h.context.id, staff_id: operator.id }]);
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const config = { appId: '100', clientId: 'fixtureclient', clientSecret: 'fixture-secret', privateKey: key,
    githubAdminIds: ['20'], githubOwnerIds: ['30'] };
  const configPath = join(root, 'github-app.json');
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  assert.ok(openGithubForge(h, { value: { forgeConfigPath: configPath } }, {}), 'ordinary startup accepts a valid local config on this OS');
  const messages: string[] = [];
  const malformed = join(root, 'malformed.json');
  writeFileSync(malformed, JSON.stringify({ clientSecret: config.clientSecret }), { mode: 0o600 });
  assert.equal(openGithubForge(h, { value: { forgeConfigPath: configPath } }, { HARNESS_FORGE_CONFIG: malformed }, message => messages.push(String(message))), undefined);
  assert.equal(messages.length, 1);
  assert.doesNotMatch(messages[0], /fixture-secret|malformed\.json/);
  const installation = { id: 40, app_id: 100, account: { id: 30 }, repository_selection: 'selected',
    permissions: { checks: 'read', pull_requests: 'read', metadata: 'read' } };
  const calls: { path: string; method: string; etag?: string }[] = [];
  let challenge = '';
  // GitHub reports one fixed merge time. Restamping it per response would sit in Serve's future whenever the child's clock
  // reads a few ms behind this process, as Windows runners do, and the merge would never verify.
  let mergedAt: string | undefined;
  const mock = async (input: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(input)), path = url.pathname;
    const method = options?.method ?? 'GET';
    const headers = new Headers(options?.headers);
    calls.push({ path, method, etag: headers.get('if-none-match') ?? undefined });
    assert.equal(options?.redirect, 'error');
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
    if (path === '/user') return json({ id: 20 });
    if (path === '/user/installations') return json({ total_count: 1, installations: [installation] });
    if (path === '/user/installations/40/repositories') return json({ total_count: 1, repositories: [REPO] });
    if (path === '/app/installations/40') return json(installation);
    if (path === '/app/installations/40/access_tokens') {
      assert.equal(method, 'POST');
      assert.deepEqual(JSON.parse(String(options!.body)), { repository_ids: [42], permissions: { pull_requests: 'read', checks: 'read' } });
      return json({ token: 'fixture-installation-token', expires_at: new Date(Date.now() + 1_800_000).toISOString(),
        repositories: [REPO], permissions: installation.permissions });
    }
    assert.equal(headers.get('authorization'), 'Bearer fixture-installation-token');
    if (path === '/repositories/42') return json(REPO);
    if (path === '/repos/example/repository/pulls/7') {
      const merged = mergedAt !== undefined;
      if (headers.has('if-none-match') && !merged) return new Response(null, { status: 304 });
      return Response.json({ number: 7, merged, merged_at: mergedAt ?? null, merge_commit_sha: merged ? 'b'.repeat(40) : null,
        head: { sha: HEAD }, base: { ref: 'main', repo: { id: 42 } } }, { headers: { etag: '"fixture"' } });
    }
    if (path === '/repos/example/repository/commits/' + HEAD + '/check-runs') return json({ total_count: 1, check_runs: [{
      id: 50, head_sha: HEAD, name: 'Build', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success',
      html_url: 'https://github.com/example/repository/actions/runs/50',
    }] });
    throw new Error('Unexpected GitHub fixture call ' + method + ' ' + path);
  };
  const forge = configured ? new GithubForge(h, config, mock as typeof fetch) : undefined;
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: operator.handle, port: 0, companies, authDb,
    publicOrigin: '', githubForge: forge, onListening }); });
  return { h, web, operator, credentials, authDb, forge, calls, root, config, configPath, mock: mock as typeof fetch,
    challenge(url: URL) { challenge = url.searchParams.get('code_challenge') ?? ''; },
    merged() { mergedAt = new Date().toISOString(); },
    async close() { await web.close(); h.db.raw.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); },
  };
}
