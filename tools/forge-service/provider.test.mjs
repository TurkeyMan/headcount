import assert from 'node:assert/strict';
import { createHash, createVerify, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callbackServer, diskStore, ForgeProvider } from './provider.mjs';

const publicApp = { company: 'fixture', appId: '30', appSlug: 'forge-fixture', clientId: 'abc',
  clientSecret: 'dummy-client-secret', adminIds: ['5'], ownerIds: ['10', '11'] };
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const head = 'a'.repeat(40);
const permissions = { pull_requests: 'read', checks: 'read', metadata: 'read' };
const repository = { id: 40, full_name: 'fixture/core', default_branch: 'main' };
const installation = { id: 20, app_id: 30, account: { id: 10 }, repository_selection: 'selected', permissions };
const otherInstallation = { ...installation, id: 21, account: { id: 11 } };
const ok = body => Response.json(body);

async function unusedPort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

// The disposable pipe uses the actual test user on both ends. SCM and private-directory
// ACLs belong to the separate administrator qualification on Windows.
async function connectFixture(directory, receive) {
  const path = process.platform === 'win32'
    ? '\\\\.\\pipe\\HeadcountForge.fixture.' + randomUUID()
    : join(directory, 'provider.sock');
  async function line(socket) {
    socket.setEncoding('utf8');
    let frame = '';
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      frame += chunk;
      if (frame.length > 8192) throw Error('Fixture frame exceeded its limit');
      if (frame.includes('\n')) {
        assert.match(frame, /^[^\r\n]+\n$/);
        return JSON.parse(frame);
      }
    }
    throw Error('Incomplete fixture frame');
  }
  const server = createServer(async socket => {
    socket.setTimeout(4000, () => socket.destroy());
    socket.on('error', () => {});
    try {
      const request = await line(socket);
      socket.end(JSON.stringify(await receive(request)) + '\n');
    } catch (error) { socket.destroy(error); }
  }).listen(path);
  await once(server, 'listening');
  return {
    async invoke(method, params = {}) {
      const id = randomUUID();
      const socket = createConnection({ path, signal: AbortSignal.timeout(5000) });
      try {
        const response = line(socket);
        socket.write(JSON.stringify({ version: 1, id, method, params: { company: 'fixture', ...params } }) + '\n');
        const reply = await response;
        assert.equal(reply.version, 1);
        assert.equal(reply.id, id);
        return reply;
      } finally { socket.destroy(); }
    },
    async close() { await new Promise(resolve => server.close(resolve)); },
  };
}

test('protected callback, repository-scoped reads and an untrusted direct caller', async () => {
  const port = await unusedPort();
  const config = { ...publicApp, privateKey, callback: 'http://127.0.0.1:' + port + '/github/callback' };
  const directory = await mkdtemp(join(tmpdir(), 'headcount-forge-provider-'));
  const stateFile = join(directory, 'installations.json');
  const store = await diskStore(stateFile);
  async function saved() {
    try { return await readFile(stateFile, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return '{}'; throw error; }
  }
  const requests = [];
  let challenge, actor = 5, install = installation, mintCalls = 0, merged = true;
  function verifyJwt(value) {
    const jwt = value.replace(/^Bearer /, '');
    const [header, payload, signature] = jwt.split('.');
    assert.ok(createVerify('RSA-SHA256').update(header + '.' + payload).verify(publicKey, signature, 'base64url'));
    assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, '30');
  }
  const request = async (url, options) => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    assert.equal(options.redirect, 'error');
    if (pathname === '/login/oauth/access_token') {
      assert.equal(options.body.get('client_secret'), 'dummy-client-secret');
      assert.equal(options.body.get('redirect_uri'), config.callback);
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), challenge);
      return ok({ access_token: 'dummy-user-token' });
    }
    const auth = options.headers.authorization;
    if (pathname === '/user') { assert.equal(auth, 'Bearer dummy-user-token'); return ok({ id: actor }); }
    if (pathname === '/user/installations') return ok({ total_count: 2, installations: [installation, otherInstallation] });
    if (pathname === '/app/installations/20') { verifyJwt(auth); return ok(install); }
    if (pathname === '/user/installations/20/repositories')
      return ok({ total_count: 1, repositories: [repository] });
    if (pathname === '/app/installations/20/access_tokens') {
      verifyJwt(auth);
      assert.deepEqual(JSON.parse(options.body), { repository_ids: [40], permissions: { checks: 'read', pull_requests: 'read' } });
      mintCalls++;
      return ok({ repositories: [repository], permissions, token: 'dummy-installation-token',
        expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    assert.equal(auth, 'Bearer dummy-installation-token');
    if (pathname === '/repositories/40') return ok({ ...repository, full_name: 'fixture/renamed' });
    if (pathname === '/repos/fixture/renamed/pulls/7') {
      if (options.headers['if-none-match']) return new Response(null, { status: 304 });
      return ok({ number: 7, merged, merged_at: merged ? '2026-12-17T01:00:00Z' : null, merge_commit_sha: merged ? 'b'.repeat(40) : null,
        head: { sha: head }, base: { ref: 'main', repo: { id: 40 } }, irrelevant: 'not exported' });
    }
    if (pathname === '/repos/fixture/renamed/commits/' + head + '/check-runs')
      return ok({ total_count: 1, check_runs: [{ id: 50, name: 'CI', status: 'completed', conclusion: 'success',
        head_sha: head, app: { slug: 'github-actions' }, html_url: 'https://github.com/fixture/renamed/actions/runs/51' }] });
    throw Error('Unexpected request ' + pathname);
  };
  let provider = new ForgeProvider(config, store, request);
  const pipe = await connectFixture(directory, envelope => provider.handle(envelope));
  const { invoke } = pipe;
  const server = callbackServer(provider).listen(port, '127.0.0.1');
  await once(server, 'listening');
  const begin = async params => {
    const response = await invoke('beginConnect', params);
    const browser = new URL(response.result.url);
    challenge = browser.searchParams.get('code_challenge');
    const callback = new URL(config.callback);
    callback.search = new URLSearchParams({ code: 'dummy', state: browser.searchParams.get('state'), installation_id: '999' });
    return { attempt: response.result.attempt, callback };
  };
  const browser = async (url, status) => {
    const response = await fetch(url);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    await response.text();
  };
  try {
    for (const method of ['enroll', 'resolveApp', 'getToken', 'sign', 'fetch', 'push'])
      assert.equal((await invoke(method)).error.code, 'unsupported_method');
    assert.equal((await invoke('beginConnect', { company: 'other' })).error.code, 'invalid_request');
    assert.equal((await invoke('listRepositories', { installationRef: 'x'.repeat(32) })).error.code, 'installation_scope');
    assert.equal(requests.length, 0);
    await browser(config.callback + '?installation_id=20', 400);
    assert.equal(requests.length, 0);
    actor = 6;
    const wrongActor = await begin({ installationId: '20' });
    await browser(wrongActor.callback, 400);
    assert.equal(await saved(), '{}');
    actor = 5;
    const ambiguous = await begin();
    await browser(ambiguous.callback, 400);
    assert.deepEqual((await invoke('connectionStatus', { attempt: ambiguous.attempt })).result, { state: 'denied' });
    assert.equal(await saved(), '{}');
    install = { ...installation, repository_selection: 'all' };
    const wrongScope = await begin({ installationId: '20' });
    await browser(wrongScope.callback, 400);
    assert.equal(await saved(), '{}');
    install = installation;
    const valid = await begin({ installationId: '20' });
    assert.deepEqual((await invoke('connectionStatus', { attempt: valid.attempt })).result, { state: 'pending' });
    await browser(valid.callback, 200);
    await browser(valid.callback, 400);
    const verified = (await invoke('connectionStatus', { attempt: valid.attempt })).result;
    assert.equal(verified.state, 'verified');
    assert.equal(verified.installationId, '20');
    assert.equal(verified.ownerId, '10');
    assert.equal(Object.keys(JSON.parse(await saved())).length, 1);
    assert.doesNotMatch(await saved(), /dummy|private/i);
    assert.doesNotMatch(JSON.stringify(verified), /dummy|private/i);
    const params = { installationRef: verified.installationRef, repositoryId: '40', generation: 1 };
    assert.deepEqual((await invoke('listRepositories', params)).result, [{ id: '40', name: 'fixture/core', base: 'main' }]);
    const before = requests.length;
    assert.equal((await invoke('readPull', { ...params, company: 'another', pullNumber: '7' })).error.code, 'invalid_request');
    assert.equal((await invoke('readPull', { ...params, repositoryId: '401', pullNumber: '7' })).error.code, 'repository_scope');
    assert.equal((await invoke('readPull', { ...params, pullNumber: '7/../../user' })).error.code, 'invalid_request');
    assert.equal(requests.length, before);
    const pull = (await invoke('readPull', { ...params, pullNumber: '7' })).result;
    assert.equal(pull.body.head.sha, head);
    assert.equal(pull.body.base.repo.id, 40);
    assert.equal(pull.body.irrelevant, undefined);
    assert.equal((await invoke('readPull', { ...params, pullNumber: '7', etag: 'W/"old"' })).result.status, 304);
    const checks = (await invoke('readChecks', { ...params, head, base: 'main' })).result;
    assert.equal(checks.testedSha, head);
    assert.equal(checks.checks[0].publisher, 'github-actions');
    assert.equal(mintCalls, 1);
    provider = new ForgeProvider(config, await diskStore(stateFile), request);
    assert.deepEqual((await invoke('connectionStatus', { attempt: valid.attempt })).result, { state: 'expired' });
    merged = false;
    const reopened = (await invoke('readPull', { ...params, pullNumber: '7' })).result;
    assert.equal(reopened.status, 200);
    assert.equal(reopened.body.merged, false);
    assert.equal(Object.hasOwn(reopened.body, 'merged_at'), false);
    assert.equal(Object.hasOwn(reopened.body, 'merge_commit_sha'), false);
    assert.equal(mintCalls, 2);
  } finally {
    await pipe.close();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
