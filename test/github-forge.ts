import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { runForgeServe } from './fixtures/run-forge-serve.ts';
import { fixtureSession } from './fixtures/auth-client.ts';
import { postWhileUploading } from './fixtures/paused-json-request.ts';
import { AUTH_CODE, CLASSIC_PAT, GITHUB_PAT, HEAD, INVALID_PAT, REPO, inServeForgeFixture } from './fixtures/in-serve-forge.ts';
import { ServeAuth } from '../src/serve-auth.ts';

const fixture = await inServeForgeFixture();
try {
  const { h, operator, credentials, web, forge, calls, config } = fixture;
  const [{ setForgeConnection, setProjectForgeRepository }, { GithubForge }] = await Promise.all([
    import('../src/forge-config.ts'), import('../src/github-forge.ts'),
  ]);
  const path = '/api/company/' + h.context.id;
  const cookie = await fixtureSession(web.url, credentials);
  const otherCookie = await fixtureSession(web.url, credentials);
  const read = (route: string, session = cookie) => fetch(web.url + route, { headers: { cookie: session } });
  const post = (route: string, data: unknown, session = cookie, origin = web.url) => fetch(web.url + path + route, {
    method: 'POST', headers: { cookie: session, origin, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const beginPath = '/forge/connect/begin';
  assert.equal((await post(beginPath, { expected_generation: 0 }, cookie, 'https://example.invalid')).status, 403);
  assert.equal((await post(beginPath, { expected_generation: 0 }, '')).status, 401);
  const begin = await post(beginPath, { expected_generation: 0, installation_id: '40' });
  assert.equal(begin.status, 200);
  const { url, attempt } = await begin.json();
  const authorize = new URL(url);
  fixture.challenge(authorize);
  const state = authorize.searchParams.get('state')!;
  assert.ok(state);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('redirect_uri'), web.url + '/api/forge/github/callback');
  const callback = '/api/forge/github/callback?state=' + state + '&code=' + AUTH_CODE;
  assert.equal((await read(callback, '')).status, 401);
  assert.equal((await read(callback, otherCookie)).status, 400);
  assert.equal(calls.length, 0, 'callback requires the initiating cookie');
  assert.equal((await read(callback)).status, 200);
  const authorizedCalls = calls.length;
  assert.equal((await read(callback)).status, 400, 'the state is reserved for one callback');
  assert.equal(calls.length, authorizedCalls);
  assert.equal((await post('/forge/connect/finish', { attempt }, otherCookie)).status, 400);
  const finish = await post('/forge/connect/finish', { attempt });
  assert.equal(finish.status, 200);
  const connected = await finish.json();
  assert.equal(connected.state, 'connected');
  const [account] = connected.accounts;
  assert.equal(account.verified, true);
  assert.doesNotMatch(JSON.stringify(connected), /fixture-secret|fixture-user-token|BEGIN PRIVATE KEY|credential_ref/);
  const { credential_ref: ref } = h.db.get<{ credential_ref: string }>('SELECT credential_ref FROM forge_accounts')!;
  assert.match(ref, /^github-app:100:/);
  assert.ok(!ref.includes(config.clientSecret));

  function candidate(project: string, pull: string, expected = 'signed_off') {
    const ticket = h.createTicket({ by: operator.id, owner: operator.handle, assignee: operator.handle, title: 'Signed-off fixture', project });
    h.updateTicket(ticket, operator.id, { status: 'in_progress' });
    h.signOffTicket(operator.id, ticket, 'Verified fixture', [pull]);
    assert.equal(h.ticket(ticket).status, expected);
    return ticket;
  }
  h.defineProject({ by: operator.id, slug: 'unlinked', name: 'Unlinked' });
  h.defineProject({ by: operator.id, slug: 'staged', name: 'Staged' });
  h.db.run("INSERT INTO forge_ci_projects (project_id) SELECT id FROM projects WHERE slug='repo'");
  const ticket = candidate('repo', 'https://github.com/example/repository/pull/7');
  const unlinked = candidate('unlinked', 'https://github.com/example/repository/pull/9');
  const staged = candidate('staged', 'https://github.com/example/staged/pull/8');
  setForgeConnection(h, operator.id, { installation_id: '41', credential_ref: 'fixture:staged',
    repositories: [{ name: 'example/staged', id: '43', base: 'main' }] });
  const stagedId = h.db.get<{ id: number }>("SELECT id FROM forge_accounts WHERE installation_id='41'")!.id;
  setProjectForgeRepository(h, operator.id, { project: 'staged', account_id: stagedId, repository_id: '43', base: 'main' });

  await runForgeServe(fixture, true, async ({ origin, until, heartbeat }) => {
    const childCookie = await fixtureSession(origin, credentials);
    const beforeLink = heartbeat();
    await until('a later Host tick without eligible links', () => !!heartbeat() && heartbeat() !== beforeLink);
    assert.equal(calls.length, authorizedCalls, 'no observation for staged or unlinked repositories');
    const linked = await fetch(origin + path + '/tool/forge_project_repository_set', {
      method: 'POST', headers: { cookie: childCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'repo', account_id: account.id, repository_id: '42', base: 'main' }),
    });
    assert.equal(linked.status, 200);
    await until('ordinary Host pull request poll', () => calls.some(c => c.path.endsWith('/pulls/7')));
    await until('ordinary Host conditional poll', () => calls.some(c => c.etag === '"fixture"'));
    fixture.merged();
    await until('automatic merge completion', () => h.ticket(ticket).status === 'done');
    assert.equal(h.ticket(unlinked).status, 'signed_off');
    assert.equal(h.ticket(staged).status, 'signed_off');
    assert.deepEqual([...new Set(calls.slice(authorizedCalls).map(c => c.path))], [
      '/app/installations/40/access_tokens', '/repositories/42', '/repos/example/repository/pulls/7',
    ]);
    console.log('PASS configured ordinary Serve polled its verified link and completed the merge, ignoring staged and unlinked tickets');

    const forgeSettings = await fetch(origin + path + '/project/repo/forge', { headers: { cookie: childCookie } });
    assert.equal(forgeSettings.status, 200);
    assert.deepEqual((await forgeSettings.json()).ci_gate, { enabled: false, active: true });
    const activate = await fetch(origin + path + '/tool/forge_ci_policy_set', {
      method: 'POST', headers: { cookie: childCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'repo', gate: true, account_id: account.id,
        repository: 'example/repository', checks: [{ name: 'Build', publisher: 'github-actions' }] }),
    });
    assert.equal(activate.status, 200);
    assert.equal(h.db.get<{ enforced: number }>("SELECT enforced FROM forge_ci_projects WHERE project_id=(SELECT id FROM projects WHERE slug='repo')")?.enforced, 1);
    fixture.checksPending();
    const gated = candidate('repo', 'https://github.com/example/repository/pull/9', 'in_progress');
    await until('ordinary Host polling exact-head CI', () => calls.some(c => c.path.endsWith('/commits/' + HEAD + '/check-runs')));
    assert.equal(h.ticket(gated).status, 'in_progress', 'a running check holds sign-off');
    fixture.checksEnd('success');
    await until('CI-gated sign-off after checks pass', () => h.ticket(gated).status === 'signed_off');
    assert.deepEqual(h.ticketSignOff(gated)?.heads, [{ pr: 'https://github.com/example/repository/pull/9', head: HEAD }]);
    assert.equal(h.db.get<{ state: string }>(`SELECT json_extract(payload,'$.ci.state') AS state FROM events
      WHERE entity_type='ticket' AND entity_id=? AND type='ticket.signed_off'`, gated)?.state, 'pass');
    console.log('PASS ordinary Serve leaves saved gates dormant and enforces a manager-confirmed gate on the exact PR head');

    const unnamed = await fetch(origin + path + '/tool/forge_ci_policy_set', {
      method: 'POST', headers: { cookie: childCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ account_id: account.id, repository: 'example/repository', checks: [] }),
    });
    assert.equal(unnamed.status, 200);
    fixture.checksPending();
    const rollup = candidate('repo', 'https://github.com/example/repository/pull/9', 'in_progress');
    const suitesRead = () => calls.filter(c => c.path.endsWith('/commits/' + HEAD + '/check-suites')).length;
    await until('ordinary Host polling the check-run rollup', () => suitesRead() >= 2);
    assert.equal(h.ticket(rollup).status, 'in_progress', 'a running workflow holds sign-off without named checks');
    fixture.checksEnd('success');
    await until('rollup sign-off after the workflow passes', () => h.ticket(rollup).status === 'signed_off');
    console.log('PASS ordinary Serve signs off on a green check-run rollup when no checks are named');
  });

  const freshProvider = new GithubForge(h, config, fixture.mock);
  const { generation } = h.db.get<{ generation: number }>('SELECT generation FROM forge_accounts WHERE id=?', account.id)!;
  const checks = await freshProvider.readChecks({ company: h.context.id, installationRef: ref, generation, repositoryId: '42', head: HEAD, base: 'main' });
  assert.equal(checks.testedSha, HEAD);
  assert.equal(checks.checks[0].state, 'success');
  assert.equal(checks.suites, undefined, 'named checks read no suites');
  const rolled = await freshProvider.readChecks({ company: h.context.id, installationRef: ref, generation, repositoryId: '42', head: HEAD, base: 'main', rollup: true });
  assert.deepEqual(rolled.suites, [{ id: 60, app: 'github-actions', completed: true, runs: 1 }, { id: 61, app: 'idle-app', completed: false, runs: 0 }]);
  assert.equal(rolled.checks[0].suite, 60, 'each run carries its suite');
  const commitPath = '/repos/example/repository/commits/' + HEAD;
  for (const rollup of [false, true]) {
    const paths = ['/app/installations/40/access_tokens', '/repositories/42', ...(rollup
      ? [commitPath + '/check-suites', commitPath + '/check-runs', commitPath + '/check-suites']
      : [commitPath + '/check-runs'])];
    for (const expires of [false, true]) {
      const deadline = new AbortController();
      const timeout = mock.method(AbortSignal, 'timeout', () => deadline.signal);
      const seen: string[] = [];
      const provider = new GithubForge(h, config, async (input, options) => {
        const url = new URL(input instanceof Request ? input.url : input);
        seen.push(url.pathname);
        assert.equal(options?.signal, deadline.signal, 'all requests share the read deadline');
        if (expires && seen.length === paths.length) deadline.abort(new DOMException('Timed out', 'TimeoutError'));
        options.signal.throwIfAborted();
        return fixture.mock(input, options);
      });
      try {
        const result = provider.readChecks({ company: h.context.id, installationRef: ref, generation,
          repositoryId: '42', head: HEAD, base: 'main', rollup });
        if (expires) await assert.rejects(result, { name: 'TimeoutError' });
        else assert.deepEqual(await result, rollup ? rolled : checks);
        assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[30_000]], 'one budget for the entire read');
        assert.deepEqual(seen, paths);
      } finally { timeout.mock.restore(); }
    }
  }
  await assert.rejects(forge!.readChecks({ company: h.context.id, installationRef: ref, generation, repositoryId: '99', head: HEAD, base: 'main' }), /403/);
} finally { await fixture.close(); }

const unconfigured = await inServeForgeFixture(false);
try {
  const { h, operator, tokenPath } = unconfigured;
  const auth = new ServeAuth(unconfigured.authDb);
  const ungranted = { login: 'ungranted-fixture', password: 'fixture-password-without-company-access' };
  const admin = { login: 'fixture-admin', password: 'fixture-password-for-serve-administration' };
  const bearer = await (async () => {
    try {
      await auth.createUser({ username: ungranted.login, display_name: 'Ungranted fixture', password: ungranted.password });
      await auth.createUser({ username: admin.login, display_name: 'Serve administrator', password: admin.password, is_server_admin: true });
      return auth.createPat(1, { label: 'Fixture', scope: 'read_write' }).token;
    }
    finally { auth.close(); }
  })();
  let ticket: number;
  let target: { account_id: number; expected_generation: number };
  const tokenRoute = '/forge/token/';
  const clientOrigin = 'https://forge-client.example.test';
  const path = '/api/company/' + h.context.id;
  const post = (origin: string, cookie: string, route: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path + route, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body) });
  const safeJson = async (response: Response, status = 200) => {
    assert.equal(response.status, status);
    const text = await response.text();
    for (const secret of [GITHUB_PAT, CLASSIC_PAT, INVALID_PAT, 'credential_ref']) assert.ok(!text.includes(secret));
    return JSON.parse(text);
  };
  await runForgeServe(unconfigured, false, async ({ origin }) => {
    const cookie = await fixtureSession(origin, unconfigured.credentials);
    const ungrantedCookie = await fixtureSession(origin, ungranted);
    const login = await fetch(origin + '/api/auth/login', { method: 'POST',
      headers: { origin: clientOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ ...unconfigured.credentials, mode: 'token' }) });
    assert.equal(login.status, 200);
    assert.equal(login.headers.get('access-control-allow-origin'), clientOrigin);
    const { token: client } = await login.json();
    const clientHeaders = { origin: clientOrigin, authorization: 'Bearer ' + client };
    const clientPost = (route: string, body: unknown) => fetch(origin + path + route, { method: 'POST',
      headers: { ...clientHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(body) });
    const list = () => fetch(origin + path + '/forge/accounts', { headers: { cookie } });
    assert.deepEqual(await safeJson(await list()), { accounts: [], can_connect: false, can_use_token: true, callback_url: null });
    const connect = tokenRoute + 'connect';
    const input = { token: GITHUB_PAT, label: 'Read-only fixture' };
    assert.equal((await post(origin, '', connect, input)).status, 401);
    assert.equal((await post(origin, ungrantedCookie, connect, input)).status, 404);
    assert.equal((await post(origin, cookie, connect, input, { origin: 'https://other.invalid' })).status, 403);
    assert.equal((await post(origin, cookie, connect, input, { authorization: 'Bearer ' + bearer })).status, 403);
    const { id: user_id } = await safeJson(await fetch(origin + '/api/auth/me', { headers: clientHeaders }));
    assert.equal((await safeJson(await fetch(origin + path + '/forge/accounts', { headers: clientHeaders }))).can_use_token, true);
    const adminCookie = await fixtureSession(origin, admin);
    const setGrant = (route: string, grant: object) => fetch(origin + '/api/serve/admin/grants' + route, { method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(grant) });
    const grant = { user_id, company_id: h.context.id };
    const blockedConnect = await postWhileUploading(origin + path + connect, clientHeaders, input, async () => {
      await safeJson(await setGrant('/revoke', grant));
    });
    assert.deepEqual(blockedConnect, { status: 404, body: { ok: false, error: 'Unknown company' } });
    assert.equal(existsSync(tokenPath), false, 'a stale grant cannot store a GitHub credential');
    assert.equal(unconfigured.calls.length, 0);
    await safeJson(await setGrant('', { ...grant, staff_handle: operator.handle }));
    assert.deepEqual((await safeJson(await list())).accounts, [], 'a stale grant cannot create a forge account');
    const invalid = await safeJson(await post(origin, cookie, connect, { token: INVALID_PAT }), 400);
    assert.match(invalid.error, /GitHub rejected the token/);
    assert.equal(existsSync(tokenPath), false);
    const extraRepo = { ...REPO, id: 43, full_name: 'example/extra' };
    unconfigured.tokenInventory([REPO, extraRepo]);
    const connected = (await safeJson(await clientPost(connect, input))).connection;
    assert.deepEqual(connected.repositories.map((repo: { id: string }) => repo.id), ['43', '42']);
    assert.equal(connected.github_login, 'fixture-user');
    assert.equal(connected.label, 'Read-only fixture');
    assert.equal(connected.verified, true);
    assert.equal(readdirSync(tokenPath).length, 1);
    if (process.platform !== 'win32') assert.equal(statSync(join(tokenPath, readdirSync(tokenPath)[0])).mode & 0o777, 0o600);
    const second = (await safeJson(await post(origin, cookie, connect, { token: CLASSIC_PAT }))).connection;
    assert.notEqual(second.id, connected.id);
    assert.equal(readdirSync(tokenPath).length, 2);
    unconfigured.tokenInventory([REPO]);
    const refreshed = (await safeJson(await clientPost(tokenRoute + 'refresh', {
      account_id: connected.id, expected_generation: connected.generation,
    }))).connection;
    assert.deepEqual(refreshed.repositories.map((repo: { id: string }) => repo.id), ['42']);
    target = { account_id: refreshed.id, expected_generation: refreshed.generation };
    await safeJson(await post(origin, cookie, '/tool/forge_project_repository_set', {
      project: 'repo', account_id: target.account_id, repository_id: '42', base: 'main',
    }));
    const previousRef = h.db.get('SELECT credential_ref FROM forge_accounts WHERE id=?', target.account_id).credential_ref;
    const replaced = (await safeJson(await post(origin, cookie, connect, { ...target, ...input }))).connection;
    assert.equal(replaced.id, target.account_id);
    assert.equal(replaced.generation, target.expected_generation + 1);
    assert.ok(!readdirSync(tokenPath).some(file => file.startsWith(previousRef.slice('github-pat:'.length))));
    assert.equal(readdirSync(tokenPath).length, 2);
    target.expected_generation = replaced.generation;
    ticket = h.createTicket({ by: operator.id, owner: operator.handle, assignee: operator.handle, title: 'Observe the token-backed repository', project: 'repo' });
    h.updateTicket(ticket, operator.id, { status: 'in_progress' });
    h.signOffTicket(operator.id, ticket, 'Verified fixture', ['https://github.com/example/repository/pull/7']);
    const { credential_ref: ref } = h.db.get('SELECT credential_ref FROM forge_accounts WHERE id=?', target.account_id);
    const check = await unconfigured.forge.readChecks({ company: h.context.id, installationRef: ref,
      generation: target.expected_generation, repositoryId: '42', head: HEAD, base: 'main' });
    assert.equal(check.testedSha, HEAD);
    assert.equal(check.checks[0].state, 'success');
    await assert.rejects(unconfigured.forge.readChecks({ company: 'someone-else', installationRef: ref,
      generation: target.expected_generation, repositoryId: '42', head: HEAD, base: 'main' }), /company mismatch/);
    // A raw open/read/close in this process would release SQLite's POSIX locks on the open company DB.
    // Run the byte check in a separate process and keep the database contents out of its output.
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { existsSync, readFileSync } from 'node:fs';
      const secrets = JSON.parse(readFileSync(0, 'utf8'));
      for (const db of process.argv.slice(1)) {
        for (const file of [db, db + '-wal']) {
          if (!existsSync(file)) continue;
          const bytes = readFileSync(file);
          assert.ok(secrets.every(secret => !bytes.includes(secret)), 'GitHub token leaked into a SQLite file');
        }
      }
    `, h.context.dbPath, unconfigured.authDb], { input: JSON.stringify([GITHUB_PAT, CLASSIC_PAT, INVALID_PAT]) });
    await safeJson(await clientPost(tokenRoute + 'disconnect', {
      account_id: second.id, expected_generation: second.generation,
    }));
    assert.equal(readdirSync(tokenPath).length, 1);
  }, undefined, { allowedOrigin: clientOrigin });
  const beforeRestart = unconfigured.calls.length;
  await runForgeServe(unconfigured, false, async ({ origin, until }) => {
    const cookie = await fixtureSession(origin, unconfigured.credentials);
    await until('conditional polling after restart without an App', () => unconfigured.calls.slice(beforeRestart).some(call => call.etag === '"fixture"'));
    unconfigured.merged();
    await until('automatic merge completion using the token', () => h.ticket(ticket).status === 'done');
    const disconnected = await safeJson(await post(origin, cookie, tokenRoute + 'disconnect', target!));
    assert.equal(disconnected.connection.state, 'disconnected');
    assert.deepEqual(readdirSync(tokenPath), []);
  });

  const activeTokens = () => h.db.all<{ id: number; generation: number; credential_ref: string }>(
    'SELECT id,generation,credential_ref FROM forge_accounts WHERE credential_ref IS NOT NULL');
  const crashRequest = async (origin: string, action: string, body: unknown, interrupt: () => Promise<void>) => {
    const cookie = await fixtureSession(origin, unconfigured.credentials);
    await Promise.all([assert.rejects(post(origin, cookie, tokenRoute + action, body), /fetch failed/), interrupt()]);
  };

  await runForgeServe(unconfigured, false, ({ origin, interrupt }) =>
    crashRequest(origin, 'connect', { token: GITHUB_PAT }, interrupt), 'publish');
  assert.deepEqual(activeTokens(), [], 'an interrupted connect rolls back the company row');
  assert.equal(readdirSync(tokenPath).length, 1, 'the newly published credential survived the exit');

  await runForgeServe(unconfigured, false, async ({ origin }) => {
    assert.deepEqual(readdirSync(tokenPath), [], 'restart removes the interrupted connect credential');
    const cookie = await fixtureSession(origin, unconfigured.credentials);
    await safeJson(await post(origin, cookie, tokenRoute + 'connect', { token: GITHUB_PAT }));
  });
  const [beforeRotation] = activeTokens();
  await runForgeServe(unconfigured, false, ({ origin, interrupt }) => crashRequest(origin, 'connect', {
    token: CLASSIC_PAT, account_id: beforeRotation.id, expected_generation: beforeRotation.generation,
  }, interrupt), 'retire');
  const [afterRotation] = activeTokens();
  assert.equal(afterRotation.id, beforeRotation.id);
  assert.notEqual(afterRotation.credential_ref, beforeRotation.credential_ref, 'rotation committed before retiring the old file');
  assert.equal(readdirSync(tokenPath).length, 2);

  await runForgeServe(unconfigured, false, async ({ origin, interrupt }) => {
    assert.deepEqual(readdirSync(tokenPath), [afterRotation.credential_ref.slice('github-pat:'.length) + '.json']);
    const cookie = await fixtureSession(origin, unconfigured.credentials);
    const refreshed = (await safeJson(await post(origin, cookie, tokenRoute + 'refresh', {
      account_id: afterRotation.id, expected_generation: afterRotation.generation,
    }))).connection;
    assert.equal(refreshed.state, 'ok', 'the committed replacement credential is usable after restart');
    await crashRequest(origin, 'disconnect', { account_id: refreshed.id, expected_generation: refreshed.generation }, interrupt);
  }, 'retire');
  assert.deepEqual(activeTokens(), [], 'disconnect committed before retiring the token');
  assert.equal(readdirSync(tokenPath).length, 1);
  const { GithubTokenStore } = await import('../src/github-token-store.ts');
  const store = new GithubTokenStore(tokenPath);
  const otherId = randomUUID();
  store.write('other-company', 'github-pat:' + otherId, GITHUB_PAT);
  await runForgeServe(unconfigured, false, async () => {
    assert.deepEqual(readdirSync(tokenPath), [otherId + '.json'], 'restart removes the disconnected credential and preserves other companies');
  });
} finally { await unconfigured.close(); }
console.log('PASS optional OAuth and zero-config tokens, browser binding, durable repository scope, conditional observation and process-exit recovery');
