import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { fixtureSession, seedFixtureLogin } from './fixtures/auth-client.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-web-static-'));
const repo = join(import.meta.dirname, '..');
const src = join(repo, 'src');
const cli = join(src, 'cli.ts');
// Keep backend-only source beneath the checkout so Node can find its installed dependencies.
const apiOnly = mkdtempSync(join(repo, '.web-static-'));
const home = join(root, 'company');
const id = 'static-fixture';
const env = {
  ...process.env, HARNESS_HOME: home, HARNESS_COMPANY: id, HARNESS_SERVE_HOME: undefined,
  HARNESS_AUTH_DB: undefined, HARNESS_PUBLIC_ORIGIN: '', HARNESS_LAND_SOURCE: undefined,
  HARNESS_FOLLOW_GITHUB: undefined, HARNESS_PR_LIFECYCLE: 'off',
};
const dir = join(root, 'external UI');
const envDir = join(root, 'env UI');
const outside = join(root, 'external UI sibling');

async function withServe(entry: string, webDir: string | undefined, extra: string[],
  check: (url: string) => Promise<void>) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const port = address.port;
  const url = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [entry, 'serve', '--as', 'operator', '--max', '0', '--port', String(port), ...extra],
    { env: { ...env, HARNESS_WEB_DIR: webDir }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  try {
    for (let attempt = 0; ; attempt++) {
      assert.ok(attempt < 150 && child.exitCode === null, 'Serve did not start\n' + output);
      const ready = await fetch(url, { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (ready?.ok) { await ready.body?.cancel(); break; }
      await delay(100);
    }
    await check(url);
  } finally {
    child.kill();
    await closed;
  }
}

function rawStatus(url: string, path: string, cookie: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const req = request({ hostname, port, path, headers: { cookie } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

try {
  const h = new Harness(new DB(new CompanyContext(home, id)));
  h.hire({ handle: 'operator', kind: 'human' });
  h.db.run("INSERT INTO startup_guidance (singleton,company_name,company_text) VALUES (1,'Static fixture','')");
  const grants = [{ company_id: id, staff_id: h.staff('operator').id }];
  h.db.raw.close();
  const credentials = await seedFixtureLogin(join(home, 'auth.db'), grants);

  mkdirSync(join(dir, 'assets', 'nested'), { recursive: true });
  mkdirSync(envDir);
  mkdirSync(outside);
  writeFileSync(join(dir, 'index.html'), '<h1>Flag app</h1>');
  writeFileSync(join(dir, 'login.html'), '<h1>Flag login</h1>');
  writeFileSync(join(dir, 'serve-users.html'), '<h1>Flag account</h1>');
  writeFileSync(join(dir, 'knowledge-base.mjs'), 'export {};');
  writeFileSync(join(dir, 'asset.js'), 'flat');
  writeFileSync(join(dir, 'assets', 'asset.js'), 'nested');
  writeFileSync(join(dir, 'assets', 'nested', 'space icon.png'), Buffer.from([0, 255]));
  writeFileSync(join(dir, 'assets', '.private.js'), 'private');
  writeFileSync(join(envDir, 'index.html'), '<h1>Env app</h1>');
  writeFileSync(join(outside, 'secret.js'), 'outside');
  symlinkSync(outside, join(dir, 'assets', 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  // A refused nested path must not be retried through the flat layout.
  mkdirSync(join(dir, 'escape'));
  writeFileSync(join(dir, 'escape', 'secret.js'), 'flat escape');

  await withServe(cli, envDir, ['--web-dir', dir], async url => {
    assert.equal(await (await fetch(url)).text(), '<h1>Flag login</h1>');
    const cookie = await fixtureSession(url, credentials);
    const get = (path: string) => fetch(url + path, { headers: { cookie }, redirect: 'manual' });
    assert.equal(await (await get('/')).text(), '<h1>Flag app</h1>');
    assert.equal(await (await get('/a/client/route')).text(), '<h1>Flag app</h1>');
    const account = await get('/account');
    assert.equal(await account.text(), '<h1>Flag account</h1>');
    assert.match(account.headers.get('content-security-policy')!, /form-action 'none'/);
    assert.match((await get('/knowledge-base.mjs')).headers.get('content-type')!, /text\/javascript/);
    const asset = await get('/assets/asset.js');
    assert.equal(await asset.text(), 'nested');
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
    rmSync(join(dir, 'assets', 'asset.js'));
    assert.equal(await (await get('/assets/asset.js')).text(), 'flat');
    const binary = await get('/assets/nested/space%20icon.png');
    assert.equal(binary.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await binary.arrayBuffer()), Buffer.from([0, 255]));
    for (const path of ['/assets/', '/assets/missing.js', '/assets/.private.js', '/assets/escape/secret.js',
      '/assets/nested/../asset.js', '/assets/nested/%2e%2e/asset.js', '/assets/..%2fasset.js',
      '/assets/nested%5c..%5casset.js', '/assets/C:%5casset.js', '/assets/%00.js']) {
      assert.equal(await rawStatus(url, path, cookie), 404, path);
    }
    assert.equal((await get('/api/unknown')).status, 404);
    assert.equal((await get('/c/unknown/')).status, 404);
  });
  await withServe(cli, envDir, [], async url => {
    const cookie = await fixtureSession(url, credentials);
    assert.equal(await (await fetch(url, { headers: { cookie } })).text(), '<h1>Env app</h1>');
  });
  const invalid = spawnSync(process.execPath, [cli, 'serve', '--web-dir', outside], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /Web directory must contain a readable index\.html/);

  cpSync(src, apiOnly, { recursive: true, filter: path => basename(path) !== 'web' });
  await withServe(join(apiOnly, 'cli.ts'), undefined, [], async url => {
    const ready = await fetch(url);
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).web_ui, false);
    const cookie = await fixtureSession(url, credentials);
    for (const path of ['/', '/login', '/account', '/assets/asset.js']) {
      const response = await fetch(url + path, { headers: { cookie }, redirect: 'manual' });
      assert.equal(response.status, 404, path);
      assert.match((await response.json()).error, /Web page or asset unavailable/);
    }
    assert.equal((await fetch(url + '/api/state', { headers: { cookie } })).status, 200);
  });
  console.log('PASS Serve web directory flag, environment, file containment, and API-only startup');
} finally {
  rmSync(apiOnly, { recursive: true, force: true, maxRetries: 3 });
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
