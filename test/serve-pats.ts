import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CompanyContext } from '../src/company.ts';
import { registerCompany } from '../src/company-registration.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { openWebCompanies } from '../src/web-companies.ts';
import { startWeb } from '../src/web.ts';
import { fixtureSession, seedFixtureLogin } from './fixtures/auth-client.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-pats-'));
const authDb = join(root, 'auth.db');
function company(id: string) {
  const h = new Harness(new DB(new CompanyContext(join(root, id), id)));
  h.hire({ handle: 'operator', kind: 'human' });
  h.hire({ handle: 'reader', kind: 'human' });
  registerCompany(h.db, { name: id, owner: 'operator' });
  return h;
}
const primary = company('primary'), secondary = company('secondary');
const reader = primary.staff('reader');
const conv = primary.openConversation({ by: primary.staff('operator').id, title: 'Fixture', members: ['reader'], message: 'Unread message' });
const credentials = await seedFixtureLogin(authDb, [primary, secondary].map(h => ({ company_id: h.context.id, staff_id: h.staff('operator').id })));
// Recreate the pre-token schema around an existing user and grants to exercise the additive startup migration.
const older = new DatabaseSync(authDb);
older.exec('DROP TABLE pat_audit; DROP TABLE personal_access_tokens');
older.close();
const mount = openWebCompanies(primary, 'operator', { version: 2, revision: 'pat-test', companies: [primary, secondary]
  .map(h => ({ home: h.context.home, id: h.context.id, operator: 'operator' })) });
let web!: ReturnType<typeof startWeb>;
const streams = new AbortController();
try {
  await new Promise<void>(onListening => { web = startWeb(primary, { me: 'operator', companies: mount, authDb, publicOrigin: '', port: 0, onListening }); });
  const admin = await fixtureSession(web.url, credentials);
  const call = (path: string, headers: Record<string, string> = {}, body?: object, method?: string) =>
    fetch(web.url + '/api/' + path, { method: method ?? (body ? 'POST' : 'GET'),
      headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const browser = (cookie: string, path: string, body?: object) => call(path, { cookie, origin: web.url }, body);
  const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
  const grant = (user_id: number, id: string) => browser(admin, 'serve/admin/grants', { user_id, company_id: id, staff_handle: 'reader' });
  const user = { username: 'limited', display_name: 'Limited', password: 'Synthetic example password!' };
  const result = await browser(admin, 'serve/admin/users', user);
  assert.equal(result.status, 201);
  const { id: userId } = await result.json();
  assert.equal((await grant(userId, 'primary')).status, 200);
  const session = await fixtureSession(web.url, { login: user.username, password: user.password });
  const input = { label: 'Automation', scope: 'read' };
  for (const bad of [{ company_ids: [] }, { company_ids: ['secondary'] }, { expires_at: '2000-01-01T00:00:00Z' }])
    assert.ok(!(await browser(session, 'auth/tokens', { ...input, ...bad })).ok);
  assert.equal((await call('auth/tokens', { cookie: session }, input)).status, 403);
  const create = async (cookie: string, details: object) => {
    const response = await browser(cookie, 'auth/tokens', details);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return await response.json() as { id: number; token: string };
  };
  const limited = await create(session, { ...input, company_ids: ['primary'] });
  const writer = await create(session, { label: 'Writing', scope: 'read_write' });
  const elevated = await create(admin, { label: 'Admin owner', scope: 'read_write' });
  assert.match(limited.token, /^hc_pat_[A-Za-z0-9_-]{43}$/);
  assert.equal((await call('state', { cookie: admin, authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await call('auth/tokens', { cookie: session, ...bearer(writer.token) }, input)).status, 403);
  assert.equal((await call('tool/host_restart', bearer(elevated.token), { dry_run: true })).status, 403);
  for (const path of ['serve/admin', 'serve/status', 'serve/settings', 'serve/pause', 'serve/restart']) {
    assert.equal((await call(path, { ...bearer(elevated.token), origin: web.url }, {})).status, 403);
    assert.equal((await call(path, { ...bearer(elevated.token), cookie: admin, origin: web.url }, {})).status, 403);
  }
  assert.equal((await call('inbox/read', bearer(limited.token), {})).status, 403);
  assert.equal((await call('inbox/read', bearer(writer.token), {})).status, 200);
  const state = await (await call('state', bearer(limited.token))).json();
  assert.equal(state.me, 'reader');
  assert.equal((await call('state', bearer(limited.token), undefined, 'HEAD')).status, 200);
  const marker = () => primary.db.get('SELECT last_read_id FROM conversation_members WHERE conversation_id=? AND staff_id=?', conv, reader.id);
  const before = marker();
  assert.equal((await call(`conversation/${conv}`, bearer(limited.token))).status, 200);
  assert.deepEqual(marker(), before, 'read-only tokens leave conversation read markers untouched');
  assert.equal((await grant(userId, 'secondary')).status, 200);
  const visible = async (token: string) => (await (await call('companies', bearer(token))).json()).companies.map((c: { id: string }) => c.id);
  assert.deepEqual(await visible(limited.token), ['primary']);
  assert.deepEqual(await visible(writer.token), ['primary', 'secondary']);
  for (const id of ['secondary', 'unknown']) assert.equal((await call(`company/${id}/state`, bearer(limited.token))).status, 404);
  const stream = await fetch(web.url + '/api/company/primary/events', { headers: bearer(limited.token), signal: streams.signal });
  assert.equal(stream.status, 200);
  const readerStream = stream.body!.getReader();
  assert.match(Buffer.from((await readerStream.read()).value!).toString(), /event: ready/);
  assert.equal((await browser(admin, 'serve/admin/grants/revoke', { user_id: userId, company_id: 'primary' })).status, 200);
  assert.equal((await readerStream.read()).done, true);
  assert.equal((await call('state', bearer(limited.token))).status, 404);
  assert.equal((await browser(admin, 'serve/admin/tokens/revoke', { user_id: userId, token_id: writer.id })).status, 200);
  assert.equal((await call('company/secondary/state', bearer(writer.token))).status, 401);
  const expired = await create(session, { ...input, expires_at: '2099-01-01T00:00:00Z' });
  const auth = new DatabaseSync(authDb);
  try {
    auth.prepare("UPDATE personal_access_tokens SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(expired.id);
    assert.equal((await call('companies', bearer(expired.token))).status, 401);
    const row = auth.prepare('SELECT token_hash,last_used_at FROM personal_access_tokens WHERE id=?').get(limited.id)!;
    assert.match(String(row.token_hash), /^[0-9a-f]{64}$/);
    assert.ok(row.last_used_at);
    assert.ok(auth.prepare("SELECT 1 FROM pat_audit WHERE pat_id=? AND action='write'").get(writer.id));
    assert.ok(auth.prepare("SELECT 1 FROM pat_audit WHERE pat_id=? AND action='revoked' AND actor_user_id<>?").get(writer.id, userId));
  } finally { auth.close(); }
  for (const token of [limited, writer, elevated, expired]) assert.ok(!readFileSync(authDb).includes(token.token));
  const metadata = await (await browser(admin, `serve/admin/users/${userId}/tokens`)).text();
  assert.ok(metadata.includes('Automation') && !metadata.includes(limited.token) && !metadata.includes(writer.token));
  assert.equal((await browser(session, 'auth/tokens/revoke', {})).status, 200);
  assert.equal((await call('companies', bearer(limited.token))).status, 401);
  const finalToken = await create(session, input);
  assert.equal((await browser(admin, 'serve/admin/users/disabled', { user_id: userId, disabled: true })).status, 200);
  assert.equal((await call('companies', bearer(finalToken.token))).status, 401);
  assert.equal((await browser(admin, 'serve/admin/users/disabled', { user_id: userId, disabled: false })).status, 200);
  assert.equal((await call('companies', bearer(finalToken.token))).status, 401);
  console.log('PASS Bearer API scope and precedence, additive storage, hash-only secrets, current grants, expiry, audit, and immediate revocation');
} finally {
  streams.abort();
  await web?.close();
  primary.db.raw.close(); secondary.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
