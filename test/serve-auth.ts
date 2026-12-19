// Exercise the normal HTTP entry points and the first-admin CLI with two disposable company databases.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CompanyContext } from '../src/company.ts';
import { registerCompany } from '../src/company-registration.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { browserCookie, ServeAuth } from '../src/serve-auth.ts';
import { startWeb } from '../src/web.ts';
import { fixtureWebFiles } from './fixtures/web-authenticated.ts';
import { openWebCompanies } from '../src/web-companies.ts';
import { publicOrigin } from '../src/web-auth.ts';
import { fixtureSession } from './fixtures/auth-client.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-serve-auth-'));
const authDb = join(root, 'serve-auth.db'), registryPath = join(root, 'companies.json');
const build = (id: string) => {
  const h = new Harness(new DB(new CompanyContext(join(root, id), id)));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  const operator = h.hire({ handle: 'operator', kind: 'human', position: 'manager' });
  h.hire({ handle: 'reader', kind: 'human', position: 'manager' });
  h.hire({ handle: 'worker', kind: 'agent', position: 'manager' });
  registerCompany(h.db, { name: `Fixture ${id}`, owner: operator.handle });
  return h;
};
const primary = build('primary'), secondary = build('secondary');
const registry = { version: 2, revision: 'auth-fixture', companies: [primary, secondary].map(h => ({
  id: h.context.id, home: h.context.home, operator: 'operator',
})) };
writeFileSync(registryPath, JSON.stringify(registry));
let web!: ReturnType<typeof startWeb>;
const streams: AbortController[] = [];
try {
  const companies = openWebCompanies(primary, 'operator', registry);
  await new Promise<void>(onListening => { web = startWeb(primary, { me: 'operator', companies, port: 0, authDb, publicOrigin: '', webFiles: fixtureWebFiles(), onListening }); });
  const call = (path: string, { cookie, body, origin, method }: { cookie?: string; body?: unknown; origin?: string; method?: string } = {}) =>
    fetch(web.url + path, { redirect: 'manual', method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const post = (cookie: string, path: string, body: unknown) => call(path, { cookie, body, origin: web.url });
  const root = await call('/');
  assert.equal(root.status, 200, 'existing successor probes expect a non-redirecting root');
  assert.match(await root.text(), /Sign in to Headcount/);
  assert.match(await (await call('/login')).text(), /auth-bootstrap/);
  for (const path of ['/api/state', '/api/companies', '/api/company/secondary/state', '/api/company/missing/state', '/api/events', '/api/attachment/1', '/api/nonexistent'])
    assert.equal((await call(path)).status, 401, path);
  assert.equal((await call('/api/tool/host_restart', { body: { dry_run: true } })).status, 401);

  // A separate non-browser process using normal HTTP gets the same denial as any unsigned caller.
  const unauthenticated = await new Promise<string>((ok, fail) => execFile(process.execPath,
    ['-e', `fetch(${JSON.stringify(web.url)}+'/api/state').then(r=>console.log(r.status))`],
    { timeout: 5_000 }, (error, stdout) => error ? fail(error) : ok(stdout.trim())));
  assert.equal(unauthenticated, '401');

  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
  const password = 'Disposable Serve fixture admin password!';
  // Keep the loopback server and fetch pool running while the bootstrap process works.
  const bootInto = (db: string, ...grants: string[]) => new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    let inputError: Error | undefined;
    const child = execFile(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'auth-bootstrap', '--as', 'operator',
      '--username', 'admin', '--email', 'admin@example.test', '--name', 'Fixture administrator', '--auth-db', db,
      '--companies', registryPath, ...grants], {
      env: { ...process.env, HARNESS_HOME: primary.context.home, HARNESS_COMPANY: primary.context.id },
      encoding: 'utf8', timeout: 10_000,
    }, (error, stdout, stderr) => {
      const status = error ? error.code : 0;
      if (typeof status !== 'number') return reject(error);
      if (!error && inputError) return reject(inputError);
      resolve({ status, stdout, stderr });
    });
    child.stdin!.on('error', error => { inputError = error; });
    child.stdin!.end(password + '\n');
  });
  // Every registered company is granted explicitly and the same way, the Serve's own database included.
  const none = await bootInto(authDb);
  assert.notEqual(none.status, 0, 'several companies need named grants');
  assert.match(none.stderr, /--grant <company>:<handle> or --grant-all <handle>/);
  assert.notEqual((await bootInto(authDb, '--grant-all', 'worker')).status, 0, 'grants name active local humans in every company');
  const everywhere = join(authDb, '..', 'grant-all.db');
  assert.equal((await bootInto(everywhere, '--grant-all', 'reader')).status, 0);
  const allGrants = new ServeAuth(everywhere);
  try {
    assert.deepEqual(allGrants.grants().map(g => g.company_id).sort(), ['primary', 'secondary']);
  } finally { allGrants.close(); }
  const onlySecondary = join(authDb, '..', 'secondary-only.db');
  assert.equal((await bootInto(onlySecondary, '--grant', 'secondary:reader')).status, 0, 'no company is granted implicitly');
  const secondaryGrants = new ServeAuth(onlySecondary);
  try {
    assert.deepEqual(secondaryGrants.grants().map(g => g.company_id), ['secondary']);
  } finally { secondaryGrants.close(); }
  const boot = () => bootInto(authDb, '--grant', 'primary:operator', '--grant', 'secondary:reader');
  const first = await boot();
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout + first.stderr, /Disposable Serve fixture admin password/);
  assert.notEqual((await boot()).status, 0, 'bootstrap is first-user only');
  const login = { login: 'admin@example.test', password };
  for (let attempt = 0; attempt < 12; attempt++) {
    const denied = await call('/api/auth/login', { body: login });
    assert.equal(denied.status, 403, 'login requires the trusted Origin');
    assert.deepEqual(await denied.json(), { ok: false, error: 'Cross-origin request refused' });
  }
  assert.equal((await call('/api/auth/login', { body: { ...login, password: 'incorrect' }, origin: web.url })).status, 401);
  const signedIn = await call('/api/auth/login', { body: login, origin: web.url });
  assert.equal(signedIn.status, 200);
  const set = signedIn.headers.get('set-cookie')!;
  assert.match(set, /HttpOnly; SameSite=Lax; Path=\//);
  assert.doesNotMatch(set, /; Secure/, 'ordinary loopback is HTTP');
  assert.match(browserCookie('fixture', true), /; Secure$/);
  assert.throws(() => publicOrigin('http://example.test'), /exact HTTPS/);
  const adminCookie = set.split(';')[0];
  assert.ok(!readFileSync(authDb).includes(password));
  assert.ok(!readFileSync(authDb).includes(adminCookie.split('=')[1]));

  const selected = await (await call('/api/company/secondary/state', { cookie: adminCookie })).json();
  assert.equal(selected.me, 'reader', 'use the granted local human rather than the registry operator');
  assert.equal((await post(adminCookie, '/api/tool/host_restart', { dry_run: true })).status, 403);
  assert.equal((await call('/api/serve/admin', { cookie: adminCookie, origin: web.url })).status, 200);
  assert.equal((await call('/api/serve/admin', { cookie: adminCookie })).status, 403);
  assert.equal((await call('/api/serve/admin', { cookie: adminCookie, origin: web.url + '/' })).status, 403);
  assert.equal((await call('/api/serve/admin', { origin: web.url })).status, 401);
  assert.equal((await post(adminCookie, '/api/auth/admin/users', {})).status, 404);
  assert.equal((await post(adminCookie, '/api/company/primary/serve/admin', {})).status, 404);
  for (const origin of [undefined, 'http://foreign.invalid'])
    assert.equal((await call('/api/inbox/read', { cookie: adminCookie, body: {}, origin })).status, 403);

  const memberLogin = { login: 'member', password: 'Disposable Serve fixture member password!' };
  const created = await post(adminCookie, '/api/serve/admin/users', { username: memberLogin.login, password: memberLogin.password, display_name: 'Member' });
  assert.equal(created.status, 201);
  const { id: member } = await created.json();
  const grant = { user_id: member, company_id: 'primary', staff_handle: 'reader' };
  assert.equal((await post(adminCookie, '/api/serve/admin/grants', { ...grant, staff_handle: 'worker' })).status, 400);
  assert.equal((await post(adminCookie, '/api/serve/admin/grants', grant)).status, 200);
  const memberCookie = await fixtureSession(web.url, memberLogin);
  const memberCompanies = (await (await call('/api/companies', { cookie: memberCookie })).json()).companies;
  assert.deepEqual(memberCompanies.map((c: { id: string }) => c.id), ['primary']);
  for (const path of ['/api/company/missing/state', '/api/company/secondary/state', '/api/company/secondary/events', '/c/secondary/'])
    assert.equal((await call(path, { cookie: memberCookie })).status, 404);
  assert.equal((await post(memberCookie, '/api/tool/host_restart', { dry_run: true })).status, 403, 'a company manager is not a Serve admin');
  assert.equal((await post(memberCookie, '/api/serve/admin/grants', grant)).status, 403);
  assert.equal((await call('/api/serve/admin', { cookie: memberCookie, origin: web.url })).status, 403);
  const stale = await fetch(web.url + '/api/state', { headers: { cookie: adminCookie, 'X-Headcount-User': String(member) } });
  assert.equal(stale.status, 401, 'a page from another login does not silently adopt the replacement cookie');

  async function subscribe(cookie: string, company: string) {
    const ctrl = new AbortController(); streams.push(ctrl);
    const response = await fetch(`${web.url}/api/company/${company}/events`, { headers: { cookie }, signal: ctrl.signal });
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    const reader = response.body!.getReader();
    assert.match(Buffer.from((await reader.read()).value!).toString(), /event: ready/);
    return reader;
  }
  const memberStream = await subscribe(memberCookie, 'primary');
  const { staff_handle: _staff, ...revokeGrant } = grant;
  assert.equal((await post(adminCookie, '/api/serve/admin/grants/revoke', revokeGrant)).status, 200);
  assert.equal((await memberStream.read()).done, true, 'grant revocation closes active SSE');
  assert.equal((await call('/api/state', { cookie: memberCookie })).status, 404);

  const adminStream = await subscribe(adminCookie, 'secondary');
  const logout = await post(adminCookie, '/api/auth/logout', {});
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/);
  assert.equal((await adminStream.read()).done, true, 'logout closes active SSE');
  assert.equal((await call('/api/auth/me', { cookie: adminCookie })).status, 401);

  const newCookie = await fixtureSession(web.url, login);
  const cliStream = await subscribe(newCookie, 'primary');
  const auth = new ServeAuth(authDb);
  try {
    const { id, session_id } = auth.principal(newCookie.split('=')[1])!;
    auth.revoke(id, session_id);
  } finally { auth.close(); }
  assert.equal((await cliStream.read()).done, true, 'external store revocation is picked up by heartbeat');
  assert.equal((await call('/api/state', { cookie: newCookie })).status, 401);
  const expiredCookie = await fixtureSession(web.url, login);
  const raw = new DatabaseSync(authDb);
  try { raw.exec("UPDATE browser_sessions SET expires_at='2000-01-01T00:00:00.000Z'"); } finally { raw.close(); }
  assert.equal((await call('/api/state', { cookie: expiredCookie })).status, 401, 'expired credential is refused');
  console.log('PASS Serve starts locked, CLI bootstraps live, and cookies, grants, CSRF, administrator checks and SSE revocation are enforced');
} finally {
  for (const ctrl of streams) ctrl.abort();
  await web?.close();
  primary.db.raw.close(); secondary.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
