import assert from 'node:assert/strict';
import { runForgeServe } from './fixtures/run-forge-serve.ts';
import { fixtureSession } from './fixtures/auth-client.ts';
import { AUTH_CODE, HEAD, inServeForgeFixture } from './fixtures/in-serve-forge.ts';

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

  function candidate(project: string, pull: string) {
    const ticket = h.createTicket({ by: operator.id, owner: operator.handle, assignee: operator.handle, title: 'Signed-off fixture', project });
    h.updateTicket(ticket, operator.id, { status: 'in_progress' });
    h.signOffTicket(operator.id, ticket, 'Verified fixture', [pull]);
    assert.equal(h.ticket(ticket).status, 'signed_off');
    return ticket;
  }
  h.defineProject({ by: operator.id, slug: 'unlinked', name: 'Unlinked' });
  h.defineProject({ by: operator.id, slug: 'staged', name: 'Staged' });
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
  });

  const freshProvider = new GithubForge(h, config, fixture.mock);
  const checks = await freshProvider.readChecks({ company: h.context.id, installationRef: ref, generation: account.generation, repositoryId: '42', head: HEAD, base: 'main' });
  assert.equal(checks.testedSha, HEAD);
  assert.equal(checks.checks[0].state, 'success');
  await assert.rejects(forge!.readChecks({ company: h.context.id, installationRef: ref, generation: account.generation, repositoryId: '99', head: HEAD, base: 'main' }), /403/);
} finally { await fixture.close(); }

const unconfigured = await inServeForgeFixture(false);
try {
  const cookie = await fixtureSession(unconfigured.web.url, unconfigured.credentials);
  const response = await fetch(unconfigured.web.url + '/api/forge/accounts', { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accounts: [], can_connect: false, setup_required: true,
    callback_url: unconfigured.web.url + '/api/forge/github/callback' });
  await runForgeServe(unconfigured, false, async ({ origin }) => {
    const cookie = await fixtureSession(origin, unconfigured.credentials);
    const response = await fetch(origin + '/api/forge/accounts', { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).callback_url, origin + '/api/forge/github/callback');
  });
} finally { await unconfigured.close(); }
console.log('PASS single-listener OAuth, browser binding, durable repository scope, conditional observation and setup state');
