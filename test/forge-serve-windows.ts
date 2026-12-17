import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (process.platform !== 'win32') {
  console.log('SKIP: the Serve integration runs in the Windows CI job.');
  process.exit(0);
}
const root = disposableHome('harness-forge-serve-');
const home = join(root, 'home');
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { CompanyContext } = await import('../src/company.ts');
const { setForgeConnection, setProjectForgeRepository, setVerifiedForgeConnection } = await import('../src/forge-config.ts');
const context = new CompanyContext(home);
const h = new Harness(new DB(context));
const programFiles = join(root, 'Program Files');
const helper = join(programFiles, 'HeadcountForge');
const requests = join(helper, 'requests.ndjson');
const systemRoot = process.env.SystemRoot;
assert.ok(systemRoot);

try {
  mkdirSync(helper, { recursive: true });
  // Write only below the fixture root. Serve uses its real Program Files discovery and execFile client.
  execFileSync(join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
    '/nologo', '/target:exe', '/warnaserror+', '/reference:System.Web.Extensions.dll',
    '/out:' + join(helper, 'HeadcountForge.exe'), join(import.meta.dirname, 'fixtures', 'forge-serve-helper.cs'),
  ], { windowsHide: true });

  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'owner', kind: 'human', position: 'manager' });
  const owner = h.staff('owner').id;
  h.setStartupGuidance(owner, { company: { name: 'Fixture', text: 'Fixture guidance' } });
  h.prHeadReader = () => ({ head: 'a'.repeat(40), state: 'OPEN' });
  function ticket(project: string, pr: string) {
    h.defineProject({ by: owner, slug: project, name: project });
    const id = h.createTicket({ by: owner, owner: 'owner', assignee: 'owner', title: 'Fixture work', project });
    h.updateTicket(id, owner, { status: 'in_progress' });
    h.signOffTicket(owner, id, 'Fixture sign-off', [pr]);
    assert.equal(h.ticket(id).status, 'signed_off');
    return id;
  }
  const staged = ticket('staged', 'https://github.com/example/staged/pull/8');
  const unlinked = ticket('unlinked', 'https://github.com/example/verified/pull/9');
  const observed = ticket('observed', 'https://github.com/example/verified/pull/7');
  setForgeConnection(h, owner, { installation_id: '1', credential_ref: 'fixture:staged',
    repositories: [{ name: 'example/staged', id: '41', base: 'main' }] });
  setVerifiedForgeConnection(h, owner, { installation_id: '2', credential_ref: 'fixture:verified',
    repositories: [{ name: 'example/verified', id: '42', base: 'main' }] }, '55');
  const accountIds = new Map(h.db.all<{ id: number; installation_id: string }>(
    'SELECT id,installation_id FROM forge_accounts').map(row => [row.installation_id, row.id]));
  setProjectForgeRepository(h, owner, { project: 'staged', account_id: accountIds.get('1')!, repository_id: '41', base: 'main' });

  // Use a clean environment. Neither legacy forge flag is present and account credentials stay outside the fixture.
  const env = {
    SystemRoot: systemRoot, WINDIR: systemRoot, PATH: dirname(process.execPath),
    TEMP: root, TMP: root, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, HOME: home,
    HARNESS_HOME: home, HARNESS_FIXTURE_HOME_ONLY: '1', HARNESS_PR_LIFECYCLE: 'off',
    ProgramW6432: programFiles,
  };
  const serve = spawn(process.execPath, [
    '--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'src', 'cli.ts'),
    'serve', '--as', 'owner', '--max', '0', '--port', '0',
  ], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(serve, 'close');
  let output = '';
  serve.stdout.on('data', data => { output += data; });
  serve.stderr.on('data', data => { output += data; });
  async function until(label: string, ready: () => boolean) {
    const deadline = Date.now() + 20_000;
    while (!ready()) {
      assert.equal(serve.exitCode, null, 'Serve exited while waiting for ' + label + '\n' + output);
      assert.ok(Date.now() < deadline, 'Timed out waiting for ' + label + '\n' + output);
      await delay(50);
    }
  }
  function heartbeat() {
    try {
      const value = JSON.parse(readFileSync(context.hostAlivePath, 'utf8'));
      return value.pid === serve.pid ? value.at as string : undefined;
    } catch { return undefined; }
  }
  try {
    await until('ordinary Serve web startup and host heartbeat', () => output.includes('[web] http://127.0.0.1:') && !!heartbeat());
    const started = heartbeat();
    await until('a later host tick without an eligible link', () => !!heartbeat() && heartbeat() !== started);
    assert.equal(existsSync(requests), false, 'no request for an unverified linked or verified unlinked account');

    setProjectForgeRepository(h, owner, { project: 'observed', account_id: accountIds.get('2')!, repository_id: '42', base: 'main' });
    await until('the fixture merge to complete the newly linked ticket', () => h.ticket(observed).status === 'done');
    const completed = heartbeat();
    await until('a later host tick with the negative controls still present', () => !!heartbeat() && heartbeat() !== completed);
    const calls = readFileSync(requests, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(calls.map(({ method, params }) => ({ method, params })), [{
      method: 'readPull',
      params: { company: context.id, installationRef: 'fixture:verified', generation: 1, repositoryId: '42', pullNumber: '7' },
    }]);
    assert.equal(h.ticket(staged).status, 'signed_off');
    assert.equal(h.ticket(unlinked).status, 'signed_off');
    console.log('Ordinary Windows Serve observed one verified linked PR without startup flags and ignored both negative controls.');
  } finally {
    if (serve.exitCode === null && serve.signalCode === null) serve.kill();
    await exited;
  }
} finally {
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
