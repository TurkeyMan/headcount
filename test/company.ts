// Disposable homes only. No provider calls, host start/tick, or live data.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = mkdtempSync(join(tmpdir(), 'harness-company-'));
process.env.HARNESS_HOME = join(root, 'legacy');
delete process.env.HARNESS_COMPANY;
const { CompanyContext, DEFAULT_COMPANY } = await import('../src/company.ts');
const { DB, DATA_DIR } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { hostState } = await import('../src/host-control.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');
const { refreshAccount } = await import('../src/accounts.ts');
const { identify } = await import('../src/mcp.ts');
const homes = [new CompanyContext(join(root, 'a'), 'alpha'), new CompanyContext(join(root, 'b'), 'beta')];
const companies = homes.map(c => new Harness(new DB(c)));
const legacy = new Harness();
try {
  assert.equal(DATA_DIR, resolve(process.env.HARNESS_HOME));
  assert.equal(legacy.context, DEFAULT_COMPANY);
  assert.ok(existsSync(join(DATA_DIR, 'harness.db')));
  const memory = new DB(':memory:');
  assert.equal(memory.context, DEFAULT_COMPANY, 'legacy custom DB paths retain default file roots');
  memory.raw.close();
  assert.ok(Object.isFrozen(homes[0]));
  assert.equal(new CompanyContext(join(root, 'a', '..', 'a')).id, new CompanyContext(join(root, 'a')).id);
  if (process.platform === 'win32') assert.equal(new CompanyContext(root.toUpperCase()).id, new CompanyContext(root.toLowerCase()).id);
  const sessions: number[] = [];
  for (const [i, h] of companies.entries()) {
    seedModelCatalog(h, 'claude', 'claude-opus-5-5');
    h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
    h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', reports_to: 'principal' });
    h.hire({ handle: 'human', kind: 'human', position: 'principal' });
    h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
    const human = h.staff('human').id;
    const c = h.openConversation({ by: human, members: ['worker'], message: h.context.id });
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(10, i)]);
    h.post(c, human, 'image', false, [{ name: 'image.png', bytes: png }]);
    assert.deepEqual(readFileSync(h.attachment(1).file), png);
    const src = join(h.context.home, 'artifact.txt');
    writeFileSync(src, h.context.id);
    h.vaultStore({ by: human, src, title: 'artifact' });
    assert.equal(readFileSync(h.vaultPath(1), 'utf8'), h.context.id);
    assert.equal(h.defineAccount({ name: 'profile', kind: 'config_dir' }).value, join(h.context.accountsDir, 'profile'));
    const sid = h.queuePrompt(h.staff('worker').id, `fixture-${h.context.id}`);
    sessions.push(sid);
    const host = new Host(h, { log: () => {} });
    // Exercise home creation/transcript and session lifecycle without starting a runtime.
    (host as any).runClaude = async () => ({});
    (host as any).runCodex = async () => ({});
    await host.runTurn(sid);
    assert.equal(h.session(sid).home_dir, join(h.context.homesDir, `S-${sid}-worker`));
    assert.match(readFileSync(join(h.context.logsDir, `S-${sid}.log`), 'utf8'), new RegExp(`fixture-${h.context.id}`));
    h.db.run('UPDATE sessions SET token=? WHERE id=?', `token-${i}`, sid);
    const env = h.context.childEnv({ HARNESS_HOME: 'wrong', HARNESS_COMPANY: 'wrong', HARNESS_SESSION: String(sid), HARNESS_TOKEN: `token-${i}` });
    assert.equal(identify(h, env).sessionId, sid);
    assert.throws(() => identify(h, { ...env, HARNESS_COMPANY: 'wrong' }), /Company context mismatch/);
    assert.throws(() => identify(h, { ...env, HARNESS_HOME: companies[1 - i].context.home }), /Company context mismatch/);
    assert.equal(identify(h, { ...env, HARNESS_HOME: join(h.context.home, '..', h.context.home.split(/[\\/]/).at(-1)!) }).sessionId, sid);
    if (process.argv.includes('--children')) {
      const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
      "const {Harness}=await import('./src/harness.ts');const h=new Harness();console.log(JSON.stringify({id:h.context.id,home:h.context.home,staff:h.staff('human').id}));h.db.raw.close();"],
      { cwd: resolve(import.meta.dirname, '..'), env, encoding: 'utf8' });
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      assert.deepEqual(JSON.parse(child.stdout), { id: h.context.id, home: h.context.home, staff: human });
    }
    writeFileSync(h.context.hostAlivePath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    writeFileSync(h.context.hostRestartPath, JSON.stringify({ pid: process.pid }));
  }
  assert.equal(sessions[0], sessions[1], 'local session IDs collide intentionally');
  assert.throws(() => identify(companies[1], { HARNESS_SESSION: String(sessions[0]), HARNESS_TOKEN: 'token-0' }), /token rejected/);
  assert.notEqual(companies[0].context.id, companies[1].context.id);
  assert.equal(legacy.db.all('SELECT * FROM staff').length, 0);
  assert.notEqual(readFileSync(companies[0].vaultPath(1), 'utf8'), readFileSync(companies[1].vaultPath(1), 'utf8'));
  // T-283: only an owning Host writes the heartbeat and its clean handoff; the fixture's restart file has no nonce and is ignored.
  const owning = new Host(companies[0], { maxConcurrent: 0, log: () => {} });
  owning['usageDue'] = Infinity;
  owning.start(fixtureHostOwnership(companies[0].context));
  await owning.stop();
  assert.equal(hostState(homes[0]), null, 'T-66 clean marker is offline');
  assert.equal(JSON.parse(readFileSync(homes[0].hostAlivePath, 'utf8')).clean, true);
  assert.ok(hostState(homes[1]), 'stopping one fixture must not alter another heartbeat');
  // Missing API env takes the no-provider early-return path; simultaneous calls remain pending.
  const accounts = companies.map((h, i) => {
    const value = `HARNESS_COMPANY_TEST_MISSING_${i}`;
    delete process.env[value];
    return h.defineAccount({ name: 'probe', kind: 'api_key_env', value });
  });
  assert.equal(accounts[0].id, accounts[1].id);
  const first = refreshAccount(companies[0], accounts[0]);
  assert.equal(first, refreshAccount(companies[0], accounts[0]), 'same-owner refresh deduplicates');
  const second = refreshAccount(companies[1], accounts[1]);
  assert.notEqual(first, second, 'different owners with the same account ID must probe separately');
  await Promise.all([first, second]);
  companies.forEach((h, i) => assert.match(h.account(accounts[i].id).usage_json!, new RegExp(`HARNESS_COMPANY_TEST_MISSING_${i}`)));
  console.log('PASS company isolation: DB, attachments, vault, homes, logs, controls, child env construction, token auth and overlapping account IDs; legacy default');
  console.log(process.argv.includes('--children') ? 'PASS child process DB reconstruction' : 'NOT RUN child process DB reconstruction (use --children on an authorized execution surface)');
} finally {
  for (const h of [...companies, legacy]) h.db.raw.close();
  rmSync(root, { recursive: true, force: true });
}
