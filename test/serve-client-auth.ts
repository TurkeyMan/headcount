import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CompanyContext } from '../src/company.ts';
import { registerCompany } from '../src/company-registration.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { ServeAuth } from '../src/serve-auth.ts';
import { allowedOrigins } from '../src/web-auth.ts';
import { openWebCompanies } from '../src/web-companies.ts';
import { startWeb } from '../src/web.ts';
import { fixtureSession, seedFixtureLogin } from './fixtures/auth-client.ts';
import { postWhileUploading } from './fixtures/paused-json-request.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-client-auth-'));
const authDb = join(root, 'auth.db');
const h = new Harness(new DB(new CompanyContext(join(root, 'company'), 'fixture')));
const operator = h.hire({ handle: 'operator', kind: 'human' });
h.hire({ handle: 'reader', kind: 'human' });
registerCompany(h.db, { name: 'Fixture', owner: operator.handle });
const external = 'https://client.example.test';
const denied = 'https://other.example.test';
const abort = new AbortController();
let web: ReturnType<typeof startWeb> | undefined;
const envBefore = { allowed: process.env.HARNESS_ALLOWED_ORIGINS, days: process.env.HARNESS_REMEMBER_DAYS };
const configure = (allowed?: string, days?: string) => {
  if (allowed === undefined) delete process.env.HARNESS_ALLOWED_ORIGINS;
  else process.env.HARNESS_ALLOWED_ORIGINS = allowed;
  if (days === undefined) delete process.env.HARNESS_REMEMBER_DAYS;
  else process.env.HARNESS_REMEMBER_DAYS = days;
};
async function start() {
  const companies = openWebCompanies(h, operator.handle, undefined);
  await new Promise<void>(onListening => { web = startWeb(h, { me: operator.handle, companies, authDb, port: 0, publicOrigin: '', onListening }); });
  return web!.url;
}
const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
const cross = (token: string) => ({ ...bearer(token), origin: external });
const call = (path: string, headers: Record<string, string> = {}, body?: object, method = body ? 'POST' : 'GET') =>
  fetch(web!.url + '/api/' + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: abort.signal, redirect: 'error' });
const preflight = (origin: string, method = 'POST', headers = 'Authorization, Content-Type, X-Headcount-User') =>
  call('auth/login', { origin, 'access-control-request-method': method, 'access-control-request-headers': headers }, undefined, 'OPTIONS');
const status = async (headers?: Record<string, string>) => (await call('auth/status', headers)).json();
const principal = async (token: string) => (await call('auth/me', cross(token))).json();
const refresh = (refresh_token: string, headers: Record<string, string> = { origin: external }) =>
  call('auth/refresh', headers, { refresh_token });
const credentialsResponse = async (response: Response, remembered: boolean) => {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const secrets = await response.json() as { token: string; expires_at: string; refresh_token?: string; refresh_expires_at?: string };
  assert.match(secrets.token, /^hc_sess_[\w-]{43}$/);
  if (remembered) assert.match(secrets.refresh_token ?? '', /^hc_ref_[\w-]{43}$/);
  else assert.equal(secrets.refresh_token, undefined);
  return { ...secrets, refresh_token: secrets.refresh_token! };
};
async function stream(token: string, path = 'events') {
  const response = await call(path, cross(token));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), external);
  const reader = response.body!.getReader();
  assert.match(Buffer.from((await reader.read()).value!).toString(), /event: ready/);
  return reader;
}
function editAuth(sql: string, ...args: (string | number)[]) {
  const db = new DatabaseSync(authDb);
  try { db.prepare(sql).run(...args); }
  finally { db.close(); }
}

try {
  configure();
  const defaultOrigin = await start();
  assert.deepEqual(await status(), { bootstrapped: false, remember_allowed: true });
  assert.equal((await preflight(external)).status, 403);
  const credentials = await seedFixtureLogin(authDb, [{ company_id: h.context.id, staff_id: operator.id }]);
  assert.deepEqual(await status(), { bootstrapped: true, remember_allowed: true });
  const legacy = await fixtureSession(defaultOrigin, credentials);
  await web!.close();
  web = undefined;
  editAuth('DROP TABLE session_refresh_credentials');
  editAuth('ALTER TABLE browser_sessions DROP COLUMN remembered_until');

  for (const invalid of ['*', 'null', 'https://client.example.test/', 'https://*.example.test', 'http://client.example.test', external + ','])
    assert.throws(() => allowedOrigins(invalid), /HARNESS_ALLOWED_ORIGINS/);
  configure(external + ', http://localhost:8080');
  const origin = await start();
  const legacyMe = await (await call('auth/me', { cookie: legacy })).json();
  assert.ok(legacyMe.session_id, 'pre-change sessions survive the migration');
  const pre = await preflight(external);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), external);
  assert.equal(pre.headers.get('access-control-allow-credentials'), null);
  assert.match(pre.headers.get('access-control-allow-headers')!, /Authorization, Content-Type, X-Headcount-User/);
  assert.match(pre.headers.get('vary')!, /Origin, Access-Control-Request-Method, Access-Control-Request-Headers/);
  assert.equal((await preflight('http://localhost:8080')).status, 204);
  assert.equal((await preflight(external, 'DELETE')).status, 403);
  assert.equal((await preflight(external, 'POST', 'X-Arbitrary')).status, 403);
  for (const source of [denied, 'null', external + '/', external + '.invalid']) {
    const refused = await preflight(source);
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.get('access-control-allow-origin'), null);
    assert.match(refused.headers.get('vary')!, /Origin/);
    assert.equal((await call('auth/login', { origin: source }, { ...credentials, mode: 'token' })).status, 403);
  }
  assert.deepEqual(await status({ origin: external }), { bootstrapped: true, remember_allowed: true });
  assert.equal((await call('auth/login', { origin: external, 'content-type': 'text/plain' }, { ...credentials, mode: 'token' })).status, 415);
  assert.equal((await call('auth/login', { origin: external }, credentials)).status, 403);
  assert.equal((await call('auth/login', { origin: external, cookie: legacy }, { ...credentials, mode: 'token' })).status, 403);
  assert.equal((await call('serve/admin', { origin: external, cookie: legacy })).status, 403);
  assert.equal((await call('state', { origin: external, cookie: legacy })).status, 403);
  const cookieLogin = await call('auth/login', { origin }, { ...credentials, remember: true });
  assert.equal(cookieLogin.status, 200);
  assert.match(cookieLogin.headers.get('set-cookie')!, /HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  const cookie = cookieLogin.headers.get('set-cookie')!.split(';')[0];

  const ordinary = await credentialsResponse(await call('auth/login', {}, { ...credentials, mode: 'token' }), false);
  assert.ok(Math.abs(Date.parse(ordinary.expires_at) - Date.now() - 12 * 3600_000) < 5000);
  assert.equal((await call('serve/admin', bearer(ordinary.token))).status, 200, 'native requests need no Origin');
  assert.equal((await call('serve/admin', cross(ordinary.token))).status, 200);
  assert.equal((await call('serve/admin', { ...bearer(ordinary.token), origin: denied })).status, 403);
  assert.equal((await call('auth/me', { cookie: 'headcount_session=' + ordinary.token })).status, 401);
  assert.equal((await call('auth/me', bearer(cookie.split('=')[1]))).status, 401);
  assert.equal((await call('auth/me?token=' + ordinary.token)).status, 401);
  const access = await call('auth/tokens', cross(ordinary.token), { label: 'Fixture automation', scope: 'read_write' });
  assert.equal(access.status, 201);
  const { token: pat } = await access.json();
  for (const path of ['serve/admin', 'auth/sessions', 'auth/tokens', 'forge/token/connect', 'claude-memories/folders'])
    assert.equal((await call(path, { ...cross(pat), cookie }, {})).status, 403, path);
  for (const path of ['forge/connect/begin', 'forge/github/callback'])
    assert.equal((await call(path, { ...cross(ordinary.token), cookie }, path.endsWith('/begin') ? {} : undefined)).status, 403);
  assert.equal((await call('company/unknown/state', cross(ordinary.token))).status, 404);
  assert.equal((await call('state', cross(ordinary.token))).status, 200);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const write = await call('tool/conv_open', cross(ordinary.token), { members: ['reader'], message: 'Attached',
    images: [{ name: 'fixture.png', data: png }] });
  assert.equal(write.status, 200);
  assert.equal((await write.json()).ok, true);
  const file = await call('attachment/A-1', cross(ordinary.token));
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('access-control-allow-origin'), external);
  assert.equal(Buffer.from(await file.arrayBuffer()).toString('base64'), png);

  const loginDevice = async () => credentialsResponse(await call('auth/login', { origin: external, 'user-agent': 'Fixture device' },
    { ...credentials, mode: 'token', remember: true }), true);
  const remembered = await loginDevice();
  assert.ok(Math.abs(Date.parse(remembered.expires_at) - Date.now() - 3600_000) < 5000);
  assert.ok(Math.abs(Date.parse(remembered.refresh_expires_at!) - Date.now() - 30 * 86400_000) < 5000);
  const device = (await principal(remembered.token)).session_id;
  assert.ok(device);
  for (const path of ['auth/status', 'auth/me', 'auth/sessions', 'auth/tokens', 'serve/admin', 'state', 'company/fixture/events',
    'attachment/A-1', 'forge/github/callback'])
    assert.equal((await call(path, { ...cross(remembered.refresh_token), cookie })).status, 401, path);
  for (const path of ['auth/login', 'auth/logout', 'auth/sessions/revoke', 'forge/token/connect', 'claude-memories/folders', 'tool/inbox_read'])
    assert.equal((await call(path, cross(remembered.refresh_token), {})).status, 401, path);
  assert.equal((await refresh(remembered.refresh_token, { origin: external, cookie })).status, 403);
  assert.equal((await refresh(remembered.refresh_token, { origin: denied })).status, 403);
  assert.equal((await refresh(remembered.refresh_token, { origin: external, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await refresh(ordinary.token)).status, 400);
  const firstStream = await stream(remembered.token);
  const rotated = await credentialsResponse(await refresh(remembered.refresh_token), true);
  assert.notEqual(rotated.token, remembered.token);
  assert.notEqual(rotated.refresh_token, remembered.refresh_token);
  assert.equal(rotated.refresh_expires_at, remembered.refresh_expires_at);
  assert.equal((await firstStream.read()).done, true, 'rotation closes streams using the retired bearer');
  assert.equal((await call('auth/me', cross(remembered.token))).status, 401);
  assert.equal((await principal(rotated.token)).session_id, device);
  const rows = (await (await call('auth/sessions', cross(ordinary.token))).json()).sessions;
  const metadata = rows.find((row: { id: number }) => row.id === device);
  assert.ok(metadata?.remembered && metadata.created_at && metadata.last_seen_at);
  assert.equal(metadata.expires_at, rotated.refresh_expires_at);
  assert.equal(metadata.device, 'Fixture device');
  assert.equal(rows.filter((row: { remembered: boolean }) => row.remembered).length, 2);
  const raw = readFileSync(authDb);
  for (const secret of [remembered.token, remembered.refresh_token, rotated.token, rotated.refresh_token])
    assert.ok(!raw.includes(secret), 'auth store does not contain raw client credentials');
  const rotatedStream = await stream(rotated.token, 'company/fixture/events');
  assert.equal((await refresh(remembered.refresh_token)).status, 401);
  assert.equal((await rotatedStream.read()).done, true, 'refresh reuse revokes the whole device and closes its streams');
  assert.equal((await refresh(rotated.refresh_token)).status, 401);
  assert.equal((await call('auth/me', cross(rotated.token))).status, 401);
  assert.equal((await call('auth/me', cross(ordinary.token))).status, 200, 'reuse does not affect another device');

  const revoked = await loginDevice();
  const revocationStream = await stream(revoked.token);
  const { id: adminId, session_id: revokedId } = await principal(revoked.token);
  assert.equal((await call('serve/admin', cross(revoked.token))).status, 200);
  const grant = { user_id: adminId, company_id: h.context.id, staff_handle: 'reader' };
  const blockedGrantChange = await postWhileUploading(origin + '/api/serve/admin/grants', cross(revoked.token), grant, async () => {
    const revoke = await call('auth/sessions/revoke', cross(ordinary.token), { session_id: revokedId });
    assert.equal(revoke.status, 200);
    assert.equal(revoke.headers.get('set-cookie'), null);
  });
  assert.deepEqual(blockedGrantChange, { status: 401, body: { ok: false, error: 'Sign in required' } });
  assert.equal((await (await call('state', cross(ordinary.token))).json()).me, 'operator', 'the stale device cannot change the live grant');
  assert.equal((await revocationStream.read()).done, true);
  assert.equal((await refresh(revoked.refresh_token)).status, 401);

  const signedOut = await loginDevice();
  const logoutStream = await stream(signedOut.token);
  const logout = await call('auth/logout', { ...cross(signedOut.token), cookie }, {});
  assert.equal(logout.status, 200);
  assert.equal(logout.headers.get('set-cookie'), null);
  assert.equal((await logoutStream.read()).done, true);
  assert.equal((await refresh(signedOut.refresh_token)).status, 401);
  assert.equal((await call('auth/me', { cookie })).status, 200);

  const expiring = await loginDevice();
  const expireId = (await principal(expiring.token)).session_id;
  editAuth('UPDATE browser_sessions SET expires_at=? WHERE id=?', '2000-01-01T00:00:00.000Z', expireId);
  assert.equal((await call('auth/me', cross(expiring.token))).status, 401);
  assert.ok((await (await call('auth/sessions', cross(ordinary.token))).json()).sessions.some((row: { id: number }) => row.id === expireId));
  const hardExpiry = new Date(Date.now() + 15 * 60_000).toISOString();
  editAuth('UPDATE browser_sessions SET remembered_until=? WHERE id=?', hardExpiry, expireId);
  const nearExpiry = await credentialsResponse(await refresh(expiring.refresh_token), true);
  assert.equal(nearExpiry.expires_at, hardExpiry);
  assert.equal(nearExpiry.refresh_expires_at, hardExpiry);
  editAuth('UPDATE browser_sessions SET remembered_until=?,expires_at=? WHERE id=?', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', expireId);
  assert.equal((await refresh(nearExpiry.refresh_token)).status, 401);

  // Concurrent refreshes after a restart admit only one rotation and revoke its replacement on reuse.
  const durable = await loginDevice();
  const beforeRestart = await credentialsResponse(await refresh(durable.refresh_token), true);
  const racing = await loginDevice();
  await web!.close();
  web = undefined;
  await start();
  assert.equal((await call('auth/me', cross(beforeRestart.token))).status, 200);
  assert.equal((await refresh(durable.refresh_token)).status, 401, 'spent refresh history survives a restart');
  assert.equal((await call('auth/me', cross(beforeRestart.token))).status, 401);
  const concurrent = await Promise.all([refresh(racing.refresh_token), refresh(racing.refresh_token)]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 401]);
  const winner = await credentialsResponse(concurrent.find(response => response.ok)!, true);
  assert.equal((await call('auth/me', cross(winner.token))).status, 401);
  assert.equal((await refresh(winner.refresh_token)).status, 401);

  // Failures in both transports share username and network-address budgets.
  for (let attempt = 0; attempt < 5; attempt++) {
    const tokenMode = attempt % 2 === 0;
    const response = await call('auth/login', { origin: tokenMode ? external : web!.url },
      { ...credentials, password: 'incorrect', mode: tokenMode ? 'token' : 'cookie' });
    assert.equal(response.status, 401);
  }
  for (const mode of ['token', 'cookie']) {
    const blocked = await call('auth/login', { origin: web!.url }, { ...credentials, mode });
    assert.equal(blocked.status, 429);
    assert.match(blocked.headers.get('retry-after') ?? '', /^[1-9]\d*$/);
  }
  for (let attempt = 0; attempt < 5; attempt++)
    assert.equal((await call('auth/login', { origin: external }, { login: 'missing-' + attempt, password: 'incorrect', mode: 'token' })).status, 401);
  const addressBlocked = await call('auth/login', { origin: external, 'x-forwarded-for': '192.0.2.6' },
    { login: 'another-login', password: 'incorrect', mode: 'token' });
  assert.equal(addressBlocked.status, 429, 'the remote address budget is independent of username and ignores forwarded addresses');

  const auth = new ServeAuth(authDb);
  const user = { username: 'disabled-fixture', display_name: 'Disabled fixture', password: credentials.password };
  const userId = await auth.createUser(user);
  auth.close();
  await web!.close();
  web = undefined;
  configure(external, '2');
  const shortenedOrigin = await start();
  const member = await credentialsResponse(await call('auth/login', { origin: external },
    { login: user.username, password: user.password, mode: 'token', remember: true }), true);
  assert.ok(Math.abs(Date.parse(member.refresh_expires_at!) - Date.now() - 2 * 86400_000) < 5000);
  assert.equal((await call('serve/admin', cross(member.token))).status, 403);
  assert.equal((await call('serve/admin/users/disabled', cross(ordinary.token), { user_id: userId, disabled: true })).status, 200);
  assert.equal((await refresh(member.refresh_token)).status, 401);
  const unremembered = await call('auth/login', { origin: shortenedOrigin }, credentials);
  assert.equal(unremembered.status, 200);
  assert.doesNotMatch(unremembered.headers.get('set-cookie')!, /Max-Age/);
  await web!.close();
  web = undefined;
  configure(external, '0');
  const disabledOrigin = await start();
  assert.deepEqual(await status(), { bootstrapped: true, remember_allowed: false });
  assert.equal((await call('auth/login', { origin: disabledOrigin }, { ...credentials, remember: true })).status, 403);
  assert.equal((await call('auth/login', { origin: external }, { ...credentials, mode: 'token', remember: true })).status, 403);
  assert.equal((await refresh(winner.refresh_token)).status, 403);
  await credentialsResponse(await call('auth/login', { origin: external }, { ...credentials, mode: 'token' }), false);
  console.log('PASS client sign-in, exact-origin CORS, remembered devices, refresh rotation and reuse, and credential isolation');
} finally {
  abort.abort();
  await web?.close();
  configure(envBefore.allowed, envBefore.days);
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
