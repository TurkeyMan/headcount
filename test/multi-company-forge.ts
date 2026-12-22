// Two registered companies in one real Serve: each connects its own GitHub token, links its own repository, fetches its own
// managed mirror with that token and has its merges observed by its own Host, which advances only its own mirror. Write
// access is set per company, and a peer's pushes and pull requests go through its own Host and writer. Both
// keep the same browser sign-in, Origin, grant and manager checks. A peer's manager merges through the peer's account and
// advances only the peer's mirror, and the peer's PR lifecycle reads through its own account. Restarts keep every
// company's credentials and retire only each company's own orphans.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runForgeServe } from './fixtures/run-forge-serve.ts';
import { fixtureSession } from './fixtures/auth-client.ts';
import { CLASSIC_PAT, GITHUB_PAT, HEAD, inServeForgeFixture } from './fixtures/in-serve-forge.ts';
import { ServeAuth } from '../src/serve-auth.ts';
import { GithubTokenStore } from '../src/github-token-store.ts';
import { openGithubForges } from '../src/github-forge.ts';
import { callTool } from '../src/tools.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const fixture = await inServeForgeFixture(false, { peer: true });
let passed = 0;
const pass = (name: string) => console.log(`PASS ${++passed} ${name}`);
try {
  const { h, operator, tokenPath, credentials } = fixture;
  const peer = fixture.peer!;
  const home = h.context.id, other = peer.h.context.id;
  // A second login granted only the Serve's own company, and a Headcount access token for the first login.
  const auth = new ServeAuth(fixture.authDb);
  const homeOnly = { login: 'home-only', password: 'fixture-password-for-one-company' };
  let bearer: string;
  try {
    const id = await auth.createUser({ username: homeOnly.login, display_name: 'Home only', password: homeOnly.password });
    auth.setGrant(id, home, operator.id);
    bearer = auth.createPat(1, { label: 'Fixture', scope: 'read_write' }).token;
  } finally { auth.close(); }
  const fileCompany = (file: string) => JSON.parse(readFileSync(join(tokenPath, file), 'utf8')).company as string;
  const tokenFiles = () => readdirSync(tokenPath).sort();
  const accountRows = (company: typeof h) => company.db.all<{ id: number; generation: number; credential_ref: string | null }>(
    'SELECT id,generation,credential_ref FROM forge_accounts ORDER BY id');
  const signedOff = (company: typeof h, by: typeof operator, title: string) => {
    const ticket = company.createTicket({ by: by.id, owner: by.handle, assignee: by.handle, title, project: 'repo' });
    company.updateTicket(ticket, by.id, { status: 'in_progress' });
    company.signOffTicket(by.id, ticket, 'Verified fixture', ['https://github.com/example/repository/pull/7']);
    return ticket;
  };
  let peerTicket = 0;

  // A local stand-in for github.com/example/repository that Serve's managed mirrors fetch.
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = join(fixture.root, 'remote.git'), seed = join(fixture.root, 'seed');
  git(fixture.root, 'init', '-q', '--bare', remote);
  git(fixture.root, 'clone', '-q', remote, seed);
  const pushCommit = (message: string) => {
    writeFileSync(join(seed, 'readme'), message);
    git(seed, 'add', 'readme');
    git(seed, 'commit', '-q', '-m', message);
    git(seed, 'push', '-q', 'origin', 'HEAD:main');
    return git(seed, 'rev-parse', 'HEAD');
  };
  const base = pushCommit('Base');
  fixture.git.remote = remote;
  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
  const credentialUses = () => existsSync(fixture.git.log)
    ? readFileSync(fixture.git.log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const mirrorHead = (company: typeof h) =>
    git(fixture.root, '--git-dir=' + join(company.context.home, 'mirrors', 'example', 'repository.git'), 'rev-parse', 'refs/remotes/origin/main');
  /** An agent with an idle session home in the company's repository project, calling tools as its session would. */
  const worker = (company: typeof h) => {
    company.definePosition({ slug: 'coder', title: 'Coder', project: 'repo' });
    const id = company.hire({ handle: 'coder', kind: 'agent', position: 'coder' }).id;
    const home = join(company.context.homesDir, `S-${id}-coder`);
    mkdirSync(home, { recursive: true });
    const session = company.db.insert("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,'idle',?,datetime('now'),datetime('now'))", id, home);
    return Object.assign((name: string, args: unknown) => JSON.parse(callTool({ h: company, staffId: id, sessionId: session }, name, args)), { session });
  };
  /** A tool call through the stdio MCP server that Codex and Gemini sessions use, as the worker's session. */
  const overMcp = async (company: typeof h, call: ReturnType<typeof worker>, name: string, args: Record<string, unknown>) => {
    const token = randomUUID();
    company.db.run('UPDATE sessions SET token=? WHERE id=?', token, call.session);
    const client = new Client({ name: 'forge-artifacts-fixture', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, stderr: 'pipe',
      args: ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../src/cli.ts'), 'mcp'],
      env: company.context.childEnv({ ...process.env, HARNESS_SESSION: String(call.session), HARNESS_TOKEN: token }) as Record<string, string> }));
    try {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { type: string; text?: string }[]).map(part => part.text ?? '').join('\n');
      assert.ok(!result.isError, text);
      return JSON.parse(text);
    } finally { await client.close(); }
  };

  await runForgeServe(fixture, false, async ({ origin, until }) => {
    const cookie = await fixtureSession(origin, credentials);
    const homeOnlyCookie = await fixtureSession(origin, homeOnly);
    const api = (company: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(origin + '/api/company/' + company + route, body === undefined ? { headers: { cookie, ...headers } } : {
        method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const json = async (response: Response, status = 200) => {
      const text = await response.text();
      assert.equal(response.status, status, text);
      for (const secret of [GITHUB_PAT, CLASSIC_PAT, 'credential_ref']) assert.ok(!text.includes(secret), 'no credential in responses');
      return JSON.parse(text);
    };

    // The peer company offers the same token connection as the Serve's own company.
    for (const company of [home, other])
      assert.deepEqual(await json(await api(company, '/forge/accounts')), { accounts: [], can_connect: false, can_use_token: true, callback_url: null });
    const input = { token: GITHUB_PAT, label: 'Peer reads' };
    assert.equal((await fetch(origin + '/api/company/' + other + '/forge/token/connect', { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(input) })).status, 401);
    assert.equal((await api(other, '/forge/token/connect', input, { cookie: homeOnlyCookie })).status, 404, 'no grant, no company');
    assert.equal((await api(other, '/forge/token/connect', input, { origin: 'https://other.invalid' })).status, 403);
    assert.equal((await api(other, '/forge/token/connect', input, { authorization: 'Bearer ' + bearer })).status, 403);
    assert.equal(fixture.calls.length, 0, 'refused requests never reach GitHub');
    pass('a peer company refuses token changes without its browser sign-in, exact Origin and grant, and refuses Bearer tokens');

    const connected = (await json(await api(other, '/forge/token/connect', input))).connection;
    assert.equal(connected.github_login, 'fixture-user');
    assert.deepEqual(tokenFiles().map(fileCompany), [other]);
    assert.deepEqual(accountRows(h), [], 'the Serve company has no account of the peer');
    assert.deepEqual((await json(await api(home, '/forge/accounts'))).accounts, []);
    const refreshed = (await json(await api(other, '/forge/token/refresh', {
      account_id: connected.id, expected_generation: connected.generation }))).connection;
    assert.equal(refreshed.state, 'ok');
    await json(await api(other, '/tool/forge_project_repository_set', {
      project: 'repo', account_id: connected.id, repository_id: '42', base: 'main' }));
    assert.deepEqual((await json(await api(other, '/project/repo/forge'))).repositories.map((r: { name: string }) => r.name), ['example/repository']);
    assert.deepEqual((await json(await api(home, '/project/repo/forge'))).repositories, []);
    const homeConnected = (await json(await api(home, '/forge/token/connect', { token: CLASSIC_PAT }))).connection;
    await json(await api(home, '/tool/forge_project_repository_set', {
      project: 'repo', account_id: homeConnected.id, repository_id: '42', base: 'main' }));
    assert.deepEqual(tokenFiles().map(fileCompany).sort(), [home, other].sort());
    pass('each company connects, refreshes and links its own repository; accounts and links stay in their own company');

    // Each company's managed mirror is fetched with that company's own forge account and token.
    const homeWorker = worker(h), peerWorker = worker(peer.h);
    const created = async (call: typeof homeWorker, label: string) => {
      const { operation } = call('worktree_create', { name: 'repository' });
      let status: { status: string; base?: string; path?: string; error?: string } = { status: 'pending' };
      await until(label, () => (status = call('worktree_status', { operation })).status !== 'pending');
      assert.equal(status.status, 'ready', JSON.stringify(status));
      return status;
    };
    const peerTree = await created(peerWorker, 'the peer Host creates its managed worktree');
    assert.equal(peerTree.base, base);
    assert.equal((await created(homeWorker, 'the Serve company creates its managed worktree')).base, base);
    for (const company of [h, peer.h]) await until('each company clones its linked repository', () =>
      !!company.db.get("SELECT 1 FROM forge_repository_clones WHERE repo_id='42' AND state='ready'"));
    const peerRead = { forge: other, company: other, account: connected.id, repo: '42', write: false, token: sha256(GITHUB_PAT) };
    const homeRead = { forge: home, company: home, account: homeConnected.id, repo: '42', write: false, token: sha256(CLASSIC_PAT) };
    // Each company reads twice, for the clone on link and for the worktree. The two Hosts run in no fixed order.
    const reads = credentialUses();
    assert.deepEqual(reads.filter(use => use.company === other), [peerRead, peerRead]);
    assert.deepEqual(reads.filter(use => use.company !== other), [homeRead, homeRead]);
    assert.equal(mirrorHead(peer.h), base);
    assert.equal(mirrorHead(h), base);
    pass('a peer company\'s managed worktree is fetched through its own forge account and token');

    // Each company's own Host runs a CI run read queued through the real MCP entry point, and the call returns its answer.
    for (const [company, call, token] of [[peer.h, peerWorker, 'GITHUB_PAT'], [h, homeWorker, 'CLASSIC_PAT']] as const) {
      const start: number = fixture.calls.length;
      const runs: { status: string; repository: string; runs: { run_id: number; head_sha: string }[] } = await overMcp(company, call, 'forge_ci_runs', { sha: HEAD });
      assert.equal(runs.status, 'ready', JSON.stringify(runs));
      assert.equal(runs.repository, 'example/repository');
      assert.deepEqual(runs.runs.map(run => [run.run_id, run.head_sha]), [[51, HEAD]]);
      const runReads: { path: string; token?: string }[] = fixture.calls.slice(start).filter((c: { path: string }) => c.path === '/repos/example/repository/actions/runs');
      assert.deepEqual(runReads.map(c => c.token), [token], 'read with that company\'s own token');
    }
    pass('each company\'s Host completes artifact reads queued through the stdio MCP server, with its own account');

    // The peer's own Host observes the merge, completes only the peer's ticket and advances only the peer's mirror.
    const next = pushCommit('Merged change');
    peerTicket = signedOff(peer.h, peer.operator, 'Peer ticket');
    await until('the peer Host reads its linked pull request', () => fixture.calls.some(c => c.path.endsWith('/pulls/7')));
    fixture.merged();
    await until('the peer merge completes its ticket', () => peer.h.ticket(peerTicket).status === 'done');
    await until('the peer merge advances the peer mirror', () => mirrorHead(peer.h) === next);
    assert.deepEqual(credentialUses().slice(reads.length), [peerRead]);
    assert.equal(mirrorHead(h), base, 'the other company\'s mirror does not advance');
    pass('a peer company has its own ForgeScheduler on its own Host, and its merges advance only its own mirror');

    // Write access is chosen per company. Both accounts have the same id, each in its own company's database.
    const accessOf = (company: typeof h) => company.db.all<{ id: number; access: string }>('SELECT id,access FROM forge_accounts ORDER BY id')
      .map(({ id, access }) => ({ id, access }));
    const readOnly = (company: typeof h) => accessOf(company).map(({ id }) => ({ id, access: 'read_only' }));
    assert.deepEqual([accessOf(h), accessOf(peer.h)], [readOnly(h), readOnly(peer.h)]);
    const [peerAccount] = accountRows(peer.h);
    const allowWrites = { account_id: peerAccount.id, expected_generation: peerAccount.generation, access: 'read_write' };
    assert.equal((await api(other, '/forge/token/access', allowWrites, { cookie: homeOnlyCookie })).status, 404, 'no grant, no company');
    assert.equal((await api(other, '/forge/token/access', allowWrites, { origin: 'https://other.invalid' })).status, 403);
    assert.equal((await api(other, '/forge/token/access', allowWrites, { authorization: 'Bearer ' + bearer })).status, 403);
    assert.deepEqual(accessOf(peer.h), readOnly(peer.h), 'refused requests change nothing');
    await json(await api(other, '/forge/token/access', allowWrites));
    assert.deepEqual(accessOf(peer.h), [{ id: connected.id, access: 'read_write' }]);
    assert.deepEqual(accessOf(h), [{ id: homeConnected.id, access: 'read_only' }], 'the Serve company\'s account stays read-only');
    assert.throws(() => homeWorker('worktree_push', { name: 'repository' }), /read-only/, 'the Serve company still refuses pushes');

    // The peer pushes its worktree through its own Host, and its own writer creates the pull request, both with the peer's
    // write-enabled token.
    const done = async (call: (name: string, args: unknown) => any, operation: number, label: string) => {
      let status: { status: string; error?: string; [key: string]: unknown } = { status: 'pending' };
      await until(label, () => (status = call('forge_op_status', { operation })).status !== 'pending');
      assert.equal(status.status, 'ready', JSON.stringify(status));
      return status;
    };
    const used = credentialUses().length;
    const tree = peerTree.path!;
    git(tree, 'checkout', '-q', '-b', 'coder/peer-change');
    writeFileSync(join(tree, 'change'), 'Peer change');
    git(tree, 'add', 'change');
    git(tree, 'commit', '-q', '-m', 'Peer change');
    const change = git(tree, 'rev-parse', 'HEAD');
    const pushed = await done(peerWorker, peerWorker('worktree_push', { name: 'repository' }).operation, 'the peer Host pushes its worktree');
    assert.equal(pushed.head, change);
    assert.equal(git(fixture.root, '--git-dir=' + remote, 'rev-parse', 'refs/heads/coder/peer-change'), change);
    const pull = await done(peerWorker, peerWorker('pr_create', { name: 'repository', title: 'Peer change' }).operation,
      'the peer writer creates its pull request');
    assert.equal(pull.pr, 'https://github.com/example/repository/pull/8');
    assert.deepEqual(fixture.writes, [{ path: '/repos/example/repository/pulls', token: 'GITHUB_PAT',
      body: { title: 'Peer change', body: '', head: 'coder/peer-change', base: 'main', draft: true, maintainer_can_modify: false } }]);
    const since = credentialUses().slice(used);
    assert.ok(since.every(use => use.forge === other && use.company === other && use.account === connected.id && use.token === sha256(GITHUB_PAT)),
      JSON.stringify(since));
    assert.equal(since.filter(use => use.write).length, 2, 'one write credential for the push and one for the pull request');
    assert.equal(mirrorHead(h), base, 'the other company\'s mirror is untouched');
    pass('write access is set per company, and a peer\'s push and pull request use its own Host, writer and write-enabled token');

    // The peer's manager merges that pull request through the peer's account, and only the peer's mirror advances.
    const pr8 = 'https://github.com/example/repository/pull/8';
    await done(peerWorker, peerWorker('pr_update', { pr: pr8, draft: false }).operation, 'the peer author marks its pull request ready');
    fixture.onPullMerge(branch => {
      git(seed, 'fetch', '-q', 'origin');
      git(seed, 'merge', '-q', '--no-ff', '-m', 'Merge ' + branch, 'origin/' + branch);
      git(seed, 'push', '-q', 'origin', 'HEAD:main');
      return git(seed, 'rev-parse', 'HEAD');
    });
    const manager = (name: string, args: unknown) => JSON.parse(callTool({ h: peer.h, staffId: peer.operator.id }, name, args));
    assert.throws(() => peerWorker('pr_merge', { pr: pr8 }), /Only a manager/);
    const before = mirrorHead(peer.h);
    const merge = await done(manager, manager('pr_merge', { pr: pr8 }).operation, 'the peer writer merges the pull request');
    assert.equal(merge.commit, git(fixture.root, '--git-dir=' + remote, 'rev-parse', 'refs/heads/main'));
    assert.deepEqual(fixture.writes.slice(-2).map(w => [w.path, w.token]), [['/graphql', 'GITHUB_PAT'],
      ['/repos/example/repository/pulls/8/merge', 'GITHUB_PAT']]);
    assert.deepEqual(fixture.writes.at(-1)!.body, { sha: HEAD, merge_method: 'merge' }, 'the merge is pinned to the head Serve read');
    await until('the merge advances the peer mirror', () => mirrorHead(peer.h) === merge.commit);
    assert.notEqual(before, merge.commit);
    assert.equal(mirrorHead(h), base, 'the other company\'s mirror does not advance');
    assert.ok(peer.h.db.get("SELECT 1 FROM events WHERE type='pr.merged' AND actor_id=?", peer.operator.id));
    assert.ok(!h.db.get("SELECT 1 FROM events WHERE type='pr.merged'"), 'the merge is recorded in the peer company only');
    pass('a peer manager merges through the peer\'s own writer and account, and only the peer\'s mirror advances');
  });

  // The peer's PR lifecycle reads through the peer's own account: at startup its behind check nudges the peer's assignee.
  const behindTicket = peer.h.createTicket({ by: peer.operator.id, owner: peer.operator.handle, assignee: peer.operator.handle,
    title: 'Behind ticket', project: 'repo' });
  peer.h.updateTicket(behindTicket, peer.operator.id, { status: 'in_progress', result: 'https://github.com/example/repository/pull/9' });
  const callsBefore = fixture.calls.length;

  // Restart: every live credential survives. Orphans are retired by their own company only; a company Serve does not run
  // keeps its files.
  const store = new GithubTokenStore(tokenPath);
  const orphan = (company: string) => { const id = randomUUID(); store.write(company, 'github-pat:' + id, GITHUB_PAT); return id + '.json'; };
  const live = tokenFiles();
  const homeOrphan = orphan(home), peerOrphan = orphan(other), elsewhere = orphan('not-run-here');
  await runForgeServe(fixture, false, async ({ origin, until }) => {
    await until('the peer lifecycle nudges its assignee', () => !!peer.h.db.get("SELECT 1 FROM events WHERE type='pr.behind' AND entity_id=?", behindTicket));
    assert.match(peer.h.db.get<{ summary: string }>("SELECT summary FROM events WHERE type='pr.behind'")!.summary, /pull\/9 is 9 commits behind main/);
    const compares = fixture.calls.slice(callsBefore).filter(call => call.path.includes('/compare/'));
    assert.ok(compares.length && compares.every(call => call.token === 'GITHUB_PAT'), 'the peer reads with its own token');
    assert.ok(!h.db.get("SELECT 1 FROM events WHERE type='pr.behind'"), 'the other company is not nudged');
    pass('a peer\'s PR lifecycle reads through the peer\'s own account and nudges only the peer\'s assignee');
    assert.deepEqual(tokenFiles(), [...live, elsewhere].sort());
    assert.ok(!tokenFiles().includes(homeOrphan) && !tokenFiles().includes(peerOrphan));
    const cookie = await fixtureSession(origin, credentials);
    const [account] = accountRows(peer.h);
    const refreshed = await fetch(origin + '/api/company/' + other + '/forge/token/refresh', { method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ account_id: account.id, expected_generation: account.generation }) });
    assert.equal(refreshed.status, 200, 'the peer credential is usable after restart');
  }, undefined, { lifecycle: true });
  pass('restart keeps every company\'s live credentials and retires each company\'s own orphans only');

  // The same companies from a dedicated Serve home, where no company is Serve's own. Pull request links show their state.
  const pr = (number: number, repository = 'example/repository') => `https://github.com/${repository}/pull/${number}`;
  const linking = (company: typeof h, by: typeof operator, urls: string[]) => {
    const ticket = company.createTicket({ by: by.id, owner: by.handle, assignee: 'coder', title: 'Linked pull requests', project: 'repo' });
    for (const url of urls) company.saveCodeRef(ticket, by.id, { repo_url: url.replace(/\/pull\/.*/, ''), pr_url: url });
    company.db.run('UPDATE sessions SET ticket_id=? WHERE staff_id=?', ticket, company.staff('coder').id);
  };
  linking(peer.h, peer.operator, [pr(8), pr(9), pr(5, 'example/not-linked')]);
  linking(h, operator, [pr(9)]);
  fixture.checksEnd('failure');
  const beforeStatuses = fixture.calls.length;
  await runForgeServe(fixture, false, async ({ origin, until }) => {
    const cookie = await fixtureSession(origin, credentials);
    const states = async (company: string) => {
      const response = await fetch(origin + '/api/company/' + company + '/state', { headers: { cookie } });
      const { staff } = await response.json() as { staff: { handle: string; pr_links: { url: string; state: string; stale: boolean }[] }[] };
      return Object.fromEntries(staff.find(s => s.handle === 'coder')!.pr_links.map(link => [link.url, link.state]));
    };
    await until('both companies read their pull requests', async () =>
      ![...Object.entries(await states(home)), ...Object.entries(await states(other))].some(([url, state]) => state === 'unknown' && url !== pr(5, 'example/not-linked')));
    assert.deepEqual(await states(other), { [pr(8)]: 'merged', [pr(9)]: 'failed', [pr(5, 'example/not-linked')]: 'unknown' });
    assert.deepEqual(await states(home), { [pr(9)]: 'failed' });
    const tokens = fixture.calls.slice(beforeStatuses).filter(call => call.path.endsWith('/check-runs')).map(call => call.token).sort();
    assert.deepEqual([...new Set(tokens)], ['CLASSIC_PAT', 'GITHUB_PAT'], 'each company reads with its own token');
    assert.ok(!fixture.calls.some(call => call.path.includes('not-linked')), 'an unlinked repository is never read');
  }, undefined, { dedicated: true });
  pass('from a dedicated Serve home, each company\'s pull request links show their state through its own account');

  // One company's startup reconciliation cannot touch another company's files, even with no account rows of its own.
  const forges = openGithubForges(h.context.home, { value: { forgeTokenStorePath: tokenPath } }, {}, () => {});
  forges.open(h);
  assert.deepEqual(tokenFiles().map(fileCompany).sort(), [home, other, 'not-run-here'].sort());
  assert.equal(peer.h.ticket(peerTicket).status, 'done');
  pass('opening one company\'s forge reconciles that company\'s credentials only');
} finally { await fixture.close(); }
console.log(`multi-company-forge: ${passed} passed`);
