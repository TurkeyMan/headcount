import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const home = disposableHome('harness-forge-host-');
process.env.HARNESS_HOME = home;
const otherHome = disposableHome('harness-forge-host-other-');
const legacyHome = disposableHome('harness-forge-legacy-');
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { CompanyContext } = await import('../src/company.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { ForgeScheduler, ForgeTransportError } = await import('../src/forge-host.ts');
const { setForgeConnection } = await import('../src/forge-config.ts');
type Company = InstanceType<typeof Harness>;
type Transport = ConstructorParameters<typeof ForgeScheduler>[1];
type PullReply = Awaited<ReturnType<Transport['pull']>>;

const head = 'a'.repeat(40);
const pr = (n: number) => `https://github.com/example/project/pull/${n}`;
const link = 'https://github.com/example/project/actions/runs/7';
const connectionArgs = {
  installation_id: '99', credential_ref: 'broker:example',
  repositories: [{ name: 'Example/Project', id: '42', base: 'main' }],
};

function seed(company: Company) {
  seedModelCatalog(company, 'claude', 'claude-opus-5-5');
  company.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  company.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  company.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  company.hire({ handle: 'owner', kind: 'human', position: 'manager' });
  company.hire({ handle: 'author', kind: 'agent', position: 'coder', manager: 'owner' });
  company.prHeadReader = () => ({ head, state: 'OPEN' });
  // These fixtures run no artifact runner; the head comes from the stub above, as for a repository with no forge link.
  company.forgeHeadReader = () => undefined;
  const owner = company.staff('owner').id, author = company.staff('author').id;
  const call = (staffId: number, name: string, args: Record<string, unknown> = {}) =>
    callTool({ h: company, staffId, home: company.context.home }, name, args);
  company.defineProject({ by: owner, slug: 'gated', name: 'Gated' });
  const ticket = (n: number | (number | string)[], reviewed = false) => {
    const prs = [n].flat().map(value => typeof value === 'number' ? pr(value) : value);
    const id = company.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Change', project: 'gated' });
    company.updateTicket(id, author, { status: 'in_progress' });
    if (reviewed) {
      call(author, 'review_request', { ticket: id, packet: { prs } });
      const round = company.getReview(id);
      call(company.staff(round.reviewer).id, 'review_submit', { ticket: id, round: round.round, source_id: round.source_id,
        verdict: 'pass', summary: 'Passed', report: 'Reviewed.', findings: [] });
    } else call(author, 'ticket_sign_off', { ticket: id, reason: 'Small change', prs });
    return id;
  };
  return { owner, author, call, ticket };
}

const pullBody = (n: number, merged = false): PullReply => ({ status: 200, etag: `"${n}"`, body: {
  number: n, head: { sha: head }, base: { ref: 'main', repo: { id: 42 } }, merged,
  ...(merged ? { merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: 'b'.repeat(40) } : {}),
} });

const staged = new Harness();
const active = new Harness(new DB(new CompanyContext(otherHome)));
try {
  // A previously saved project setting and staged connection leave sign-off ungated.
  const s = seed(staged);
  assert.throws(() => s.call(s.author, 'forge_connection_set', connectionArgs), /Only a manager/);
  assert.throws(() => s.call(s.author, 'forge_ci_policy_set', { project: 'gated', gate: true }), /Only a manager/);
  assert.throws(() => s.call(s.owner, 'forge_connection_set', { ...connectionArgs, credential_ref: 'ghs_abcdef' }), /Never pass the credential/);
  assert.throws(() => setForgeConnection(staged, s.owner, { ...connectionArgs, authority: 'https://evil.example' }), /Only GitHub/);
  assert.throws(() => s.call(s.owner, 'forge_connection_set', { ...connectionArgs, repositories: [{ name: 'a/b', id: 'x', base: 'main' }] }), /numeric/);
  s.call(s.owner, 'forge_connection_set', connectionArgs);
  s.call(s.owner, 'forge_ci_policy_set', { repository: 'example/project', checks: [{ name: 'Tests', publisher: 'actions' }] });
  staged.db.run("INSERT INTO forge_ci_projects (project_id) SELECT id FROM projects WHERE slug='gated'");
  const view = JSON.parse(s.call(s.author, 'forge_connection_get'));
  assert.equal(JSON.stringify(view).includes('broker:example'), false, 'reads never show the credential reference');
  assert.equal(view.connection.state, 'staged');
  assert.deepEqual(view.ci_gate.projects, []);
  assert.deepEqual(view.ci_gate.awaiting_confirmation, ['P:gated']);
  assert.deepEqual(view.repositories[0].required_checks, [{ name: 'Tests', publisher: 'actions' }]);
  const inert = s.ticket(1);
  assert.equal(staged.ticket(inert).status, 'signed_off', 'staged policy does not gate normal sign-off');
  const quiet = new Host(staged, { maxConcurrent: 0, accountProbes: false, log: () => {} });
  quiet.tick();
  await quiet.stop();

  // Activated fixture instance in a second company DB whose local IDs collide with the first.
  const a = seed(active);
  a.call(a.owner, 'forge_connection_set', connectionArgs);
  const bind = (account_id: number, repository_id: string, base: string | null = 'main') =>
    a.call(a.owner, 'forge_project_repository_set', { project: 'gated', account_id, repository_id, base });
  bind(1, '42');
  a.call(a.owner, 'forge_ci_policy_set', { repository: 'example/project', checks: [{ name: 'Tests', publisher: 'actions' }] });
  a.call(a.owner, 'forge_ci_policy_set', { project: 'gated', gate: true });
  const pending = a.ticket(1, true);
  assert.equal(pending, inert, 'two companies have overlapping ticket IDs');
  assert.equal(active.ticket(pending).status, 'review', 'an activated gate holds the PASS for CI');

  let clock = Date.parse('2026-01-02T00:00:00Z');
  const reads: string[] = [];
  let pull: Transport['pull'] = async ({ key }) => pullBody(Number(key.change));
  let checks: Transport['checks'] = async target => ({ key: target.key, testedSha: target.head, base: target.base,
    checks: [{ name: 'Tests', publisher: 'actions', attempt: 1, state: 'running', url: link }] });
  const transport: Transport = {
    pull: request => { reads.push(`pull:${request.key.company}`); assert.equal(request.credentialRef, 'broker:example'); return pull(request); },
    checks: (target, ref, rollup) => { reads.push(`checks:${target.key.company}`); return checks(target, ref, rollup); },
  };
  assert.throws(() => new Host(active, { maxConcurrent: 0, accountProbes: false, log: () => {}, forge: new ForgeScheduler(staged, transport) }), /host company/);
  const scheduler = new ForgeScheduler(active, transport, () => clock);
  const host = new Host(active, { maxConcurrent: 0, accountProbes: false, log: () => {}, forge: scheduler });
  host.tick();
  host.tick();
  await scheduler.settled();
  assert.equal(reads.filter(read => read.startsWith('checks')).length, 1, 'one cycle at a time');
  assert.ok(reads.length > 0 && reads.every(read => read.endsWith(active.context.id)), 'only the host company is read');
  assert.equal(staged.ticket(inert).status, 'signed_off');
  const health = () => JSON.parse(a.call(a.owner, 'forge_connection_get')).connection;
  assert.equal(health().state, 'ok', 'a successful broker read verifies the staged connection');
  assert.equal(active.ticket(pending).status, 'review');

  // Disconnect keeps the gate: the ticket waits and nothing is read.
  a.call(a.owner, 'forge_connection_clear');
  reads.length = 0;
  assert.equal(scheduler.tick(), undefined);
  assert.equal(reads.length, 0);
  assert.equal(active.ticket(pending).status, 'review', 'losing the connection never skips required CI');
  assert.equal(health().state, 'disconnected');
  // Only an explicit gate disable resumes the ungated lifecycle.
  const released = JSON.parse(a.call(a.owner, 'forge_ci_policy_set', { project: 'gated', gate: false }));
  assert.deepEqual(released.released, [`T-${pending}`]);
  assert.equal(active.ticket(pending).status, 'signed_off');
  a.call(a.owner, 'forge_ci_policy_set', { project: 'gated', gate: true });

  // A health write from a read that started before a replacement is ignored.
  a.call(a.owner, 'forge_connection_set', connectionArgs);
  const replaced = a.ticket(2);
  checks = async () => { throw new Error('Fixture isolates the stale pull response.'); };
  pull = async () => {
    a.call(a.owner, 'forge_connection_set', { ...connectionArgs, credential_ref: 'broker:rotated' });
    return { status: 401 };
  };
  await scheduler.tick();
  assert.equal(health().state, 'staged', 'a stale denial does not mark the replacement denied');
  assert.equal(active.ticket(replaced).status, 'in_progress');

  // Denied and rate-limited reads are recorded on the current generation, and a cooldown survives restart.
  pull = async () => ({ status: 401 });
  transport.pull = request => pull(request);
  await scheduler.tick();
  assert.equal(health().state, 'denied');
  clock += 61_000;
  pull = async () => ({ status: 429, retryAt: clock + 30_000 });
  checks = async () => { throw new ForgeTransportError(429, clock + 30_000); };
  await scheduler.tick();
  assert.equal(health().state, 'rate_limited');
  const restarted = new ForgeScheduler(active, transport, () => clock);
  assert.equal(restarted.tick(), undefined, 'a restart respects the persisted cooldown');
  clock += 31_000;
  pull = async ({ key }) => pullBody(Number(key.change));
  checks = async target => ({ key: target.key, testedSha: target.head, base: target.base,
    checks: [{ name: 'Tests', publisher: 'actions', attempt: 1, state: 'success', url: link }] });
  await restarted.tick();
  assert.equal(health().state, 'ok');
  assert.equal(active.ticket(replaced).status, 'signed_off', 'all required checks passing on the current head signs off');

  // CI reads are spaced by the poll interval however often the host ticks, and resume once it has passed.
  const ciReads = () => reads.filter(read => read.startsWith('checks')).length;
  checks = async target => ({ key: target.key, testedSha: target.head, base: target.base,
    checks: [{ name: 'Tests', publisher: 'actions', attempt: 1, state: 'running', url: link }] });
  const waiting = a.ticket(7);
  reads.length = 0;
  for (let second = 0; second < 5; second++) {
    host.tick();
    await scheduler.settled();
    clock += 1_000;
  }
  assert.equal(ciReads(), 1, 'no repeated CI read within the interval');
  host.tick();
  await scheduler.settled();
  assert.equal(ciReads(), 2, 'CI polling resumes after the interval');
  checks = async target => ({ key: target.key, testedSha: target.head, base: target.base,
    checks: [{ name: 'Tests', publisher: 'actions', attempt: 1, state: 'success', url: link }] });
  clock += 5_000;
  host.tick();
  await scheduler.settled();
  assert.equal(active.ticket(waiting).status, 'signed_off');

  // Merge completion does not depend on the CI gate. More three-PR tickets than one bounded read batch, whose PRs are read
  // across different cycles, all complete.
  a.call(a.owner, 'forge_ci_policy_set', { project: 'gated', gate: false });
  const many = Array.from({ length: 20 }, (_, i) => a.ticket([100 + 3 * i, 101 + 3 * i, 102 + 3 * i]));
  pull = async ({ key }) => pullBody(Number(key.change), true);
  let pulls = 0;
  transport.pull = request => { if (Number(request.key.change) >= 100) pulls++; return pull(request); };
  // 60 new PRs at 16 reads per cycle: four cycles, each PR read once, when no observation is discarded between batches.
  for (let cycle = 0; cycle < 4; cycle++) {
    host.tick();
    await scheduler.settled();
    clock += 1_000;
  }
  assert.deepEqual(many.filter(id => active.ticket(id).status !== 'done'), [], 'every merged multi-PR ticket completes');
  assert.equal(pulls, 60, 'each new PR is read once');
  // A ticket with more PRs than one read batch keeps its observations while another ticket is served.
  const narrow = new ForgeScheduler(active, transport, () => clock, 1);
  const wide = a.ticket(Array.from({ length: 20 }, (_, i) => 300 + i), true);
  const single = a.ticket(400);
  pulls = 0;
  for (let cycle = 0; cycle < 2; cycle++) {
    await narrow.tick();
    clock += 1_000;
  }
  assert.equal(active.ticket(wide).status, 'done', 'a 20-PR ticket completes across two cycles');
  assert.equal(active.ticket(single).status, 'done');
  assert.equal(pulls, 21, 'no observation is discarded and read again');
  for (const id of [replaced, pending, waiting]) assert.equal(active.ticket(id).status, 'done');
  // Both installations may see repo 42. One project selects one account per immutable repository.
  const second = { installation_id: '100', enrollment_alias: 'other', expected_generation: 0, repositories: [
    { name: 'example/project', id: '42', base: 'main' }, { name: 'other/second', id: '43', base: 'main' },
  ] };
  assert.throws(() => a.call(a.author, 'forge_account_stage', second), /Only a manager/);
  a.call(a.owner, 'forge_account_stage', second);
  bind(2, '43');
  assert.throws(() => bind(1, '43'), /approved repository/);
  a.call(a.owner, 'forge_ci_policy_set', { account_id: 2, repository: 'other/second', checks: [{ name: 'Other', publisher: 'broker' }] });
  a.call(a.owner, 'forge_ci_policy_set', { project: 'gated', gate: true });
  const cross = a.ticket([500, 'https://github.com/other/second/pull/501'], true);
  const secondOnly = a.ticket(['https://github.com/other/second/pull/502'], true);
  const observedAccounts = new Map<string, string>();
  let rebind = false, throttled = true;
  checks = async (target, ref) => {
    observedAccounts.set(target.key.change, ref);
    if (target.key.connection === '1' && throttled) throw new ForgeTransportError(429, clock + 30_000);
    if (target.key.change === '501' && rebind) {
      bind(2, '42');
      bind(1, '42');
    }
    const identity = target.key.repository === '42' ? { name: 'Tests', publisher: 'actions' } : { name: 'Other', publisher: 'broker' };
    return { key: target.key, testedSha: target.head, base: target.base,
      checks: [{ ...identity, attempt: 1, state: 'success', url: link }] };
  };
  transport.pull = async ({ key }) => {
    const response = pullBody(Number(key.change), true);
    response.body!.base!.repo!.id = Number(key.repository);
    return response;
  };
  const multi = new ForgeScheduler(active, transport, () => clock);
  await multi.tick();
  assert.equal(active.ticket(secondOnly).status, 'signed_off', 'the other account passes while one is rate-limited');
  assert.equal(active.ticket(cross).status, 'review', 'every account on the ticket must pass');
  assert.equal(observedAccounts.get('500'), 'broker:rotated');
  assert.equal(observedAccounts.get('501'), 'enrollment:other');
  let accounts = JSON.parse(a.call(a.owner, 'forge_connection_get')).accounts;
  assert.deepEqual(accounts.map((row: { state: string }) => row.state), ['rate_limited', 'ok']);

  clock += 31_000;
  throttled = false;
  rebind = true;
  await multi.tick();
  assert.equal(active.ticket(cross).status, 'review', 'rebind and restore during a read invalidates the binding snapshot');
  rebind = false;
  clock += 5_000;
  await multi.tick();
  assert.equal(active.ticket(cross).status, 'signed_off');
  clock += 5_000;
  await multi.tick();
  assert.equal(active.ticket(cross).status, 'done', 'merge completion also requires both selected accounts');
  a.call(a.owner, 'forge_connection_clear', { account_id: 1 });
  accounts = JSON.parse(a.call(a.owner, 'forge_connection_get')).accounts;
  assert.deepEqual(accounts.map((row: { state: string }) => row.state), ['disconnected', 'ok']);
  assert.deepEqual(accounts[1].repositories[1].required_checks, [{ name: 'Other', publisher: 'broker' }]);

  await host.stop();
  reads.length = 0;
  host.tick();
  assert.equal(scheduler.tick(), undefined);
  assert.equal(reads.length, 0);
  const legacyContext = new CompanyContext(legacyHome);
  const legacy = new Harness(new DB(legacyContext));
  const l = seed(legacy);
  legacy.db.raw.exec(`ALTER TABLE forge_ci_projects DROP COLUMN enforced;
    CREATE TABLE forge_connections (id,provider,authority,installation_id,credential_ref,generation,state,detail,paused_until,updated_by,updated_at);
    CREATE TABLE forge_repositories (repo_id,name,base);
    CREATE TABLE forge_ci_requirements (repo_id,name,publisher);
    INSERT INTO forge_connections VALUES (1,'github','https://api.github.com','77','broker:legacy',9,'ok',NULL,NULL,NULL,'2026-01-01');
    INSERT INTO forge_repositories VALUES ('42','example/project','main');
    INSERT INTO forge_ci_requirements VALUES ('42','Legacy CI','actions');
    INSERT INTO forge_ci_projects SELECT id FROM projects WHERE slug='gated';`);
  legacy.db.raw.close();
  for (let restart = 0; restart < 2; restart++) {
    const migrated = new Harness(new DB(legacyContext));
    try {
      const result = JSON.parse(callTool({ h: migrated, staffId: l.owner }, 'forge_connection_get', {}));
      assert.equal(result.accounts[0].generation, 10, 'migration runs once across restart');
      assert.equal(result.accounts[0].state, 'staged');
      assert.deepEqual(result.accounts[0].repositories[0].required_checks, [{ name: 'Legacy CI', publisher: 'actions' }]);
      assert.deepEqual(result.ci_gate.projects, []);
      assert.deepEqual(result.ci_gate.awaiting_confirmation, ['P:gated']);
      assert.equal(migrated.db.get('SELECT 1 FROM forge_project_repositories'), undefined, 'migration never guesses project ownership');
    } finally { migrated.db.raw.close(); }
  }
  console.log('Forge host fixtures passed');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  staged.db.raw.close();
  active.db.raw.close();
  for (const dir of [home, otherHome, legacyHome]) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
