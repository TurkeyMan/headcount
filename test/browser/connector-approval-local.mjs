import assert from 'node:assert/strict';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { fixtureSession, seedFixtureLogin } from '../fixtures/auth-client.ts';
import { ConnectorApprovals } from '../../src/connector-approvals.ts';
import { ConnectorGrants } from '../../src/connector-grants.ts';

const home = mkdtempSync(join(tmpdir(), 'harness-local-connector-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../../src/db.ts');
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('../../src/web.ts');

const db = new DB(join(home, 'test.db'));
const grantDb = new DatabaseSync(join(home, 'fixture-operator.db'));
const h = new Harness(db);
const operator = h.hire({ handle: 'operator', kind: 'human' });
const authDb = join(home, 'serve-auth.db');
const login = await seedFixtureLogin(authDb, [{ company_id: h.context.id, staff_id: operator.id }]);
const { ServeAuth } = await import('../../src/serve-auth.ts');
const auth = new ServeAuth(authDb);
const admin = auth.users().find(user => user.username === login.login);
assert.ok(admin?.is_server_admin);
const pat = auth.createPat(admin.id, { label: 'Connector exclusion', scope: 'read_write' });
const member = { login: 'member', password: randomBytes(20).toString('hex') };
try {
  const id = await auth.createUser({ username: member.login, display_name: 'Member', password: member.password });
  auth.setGrant(id, h.context.id, operator.id);
} finally { auth.close(); }
const grants = new ConnectorGrants(grantDb);
const broker = new ConnectorApprovals(15_000, grants);
const token = randomBytes(32).toString('base64url');
let enabled = true;
let onCapabilityCheck;
const verifyCapability = supplied => {
  const candidate = Buffer.from(supplied);
  const expected = Buffer.from(token);
  const valid = enabled && candidate.length === expected.length && timingSafeEqual(candidate, expected);
  if (valid) onCapabilityCheck?.();
  return valid;
};
const start = async options => {
  let listening;
  const ready = new Promise(resolve => { listening = resolve; });
  const web = startWeb(h, { me: 'operator', port: 0, onListening: listening, authDb, publicOrigin: '', ...options });
  await ready;
  return web;
};

const base = '/api/connector-approvals';
const disabled = await start();
let web, browser;
const active = new AbortController();
try {
  assert.equal((await fetch(disabled.url + base)).status, 404);
  assert.equal((await fetch(disabled.url + '/connector-approvals')).status, 404);
  web = await start({ connectorApprovalAccess: { broker, grants, verifyCapability } });
  const cookie = await fixtureSession(web.url, login);
  const memberCookie = await fixtureSession(web.url, member);
  const input = {
    company: h.context.id, session: 1, role: 2, project: 3, agent: 'worker', ticket: 306,
    thread: 'fixture-thread', turn: 'fixture-turn', providerRequest: 1, item: 'fixture-item', reason: 'Fixture connector request',
    action: { connectorId: 'fixture-github', linkId: 'fixture-link', tool: 'github_create_pull_request', arguments: {
      repository_full_name: 'fixture/example', head: 'ticket/fixture', base: 'master', title: 'Fixture draft', draft: true,
    } },
  };
  const request = broker.request(input, active.signal, () => {});
  const [pending] = broker.list(h.context.id);
  const endpoint = web.url + base;
  const body = JSON.stringify({ id: pending.id, decision: 'allow', scope: 'project' });
  const headers = { 'content-type': 'application/json', Origin: web.url, cookie };
  const post = (extra = {}, target = endpoint + '/decision', json = body) =>
    fetch(target, { method: 'POST', headers: { ...headers, ...extra }, body: json });
  const authorization = { 'X-Headcount-Connector-Capability': token };
  assert.equal((await post({ ...authorization, Authorization: 'Bearer ' + pat.token })).status, 403, 'a PAT cannot decide even with a browser cookie and the capability');
  assert.equal((await fetch(endpoint, { headers: authorization })).status, 401, 'capability alone does not replace sign-in');
  assert.equal((await post({ ...authorization, cookie: memberCookie })).status, 403, 'a company member cannot decide even with the capability');
  assert.equal((await fetch(endpoint, { headers: { ...authorization, cookie: memberCookie } })).status, 403);
  assert.equal((await fetch(web.url + '/api/company/unknown/connector-approvals', { headers: { ...authorization, cookie } })).status, 404);
  assert.equal((await fetch(endpoint, { headers: { cookie } })).status, 403, 'administrator without capability cannot view pending approvals');
  assert.equal((await post()).status, 403, 'ordinary loopback caller cannot act on a known approval ID');
  assert.equal((await post({ ...authorization, Origin: 'http://invalid.test' })).status, 403);
  assert.equal((await post({ ...authorization, Origin: web.url + '.invalid' })).status, 403);
  assert.equal((await post(authorization, endpoint + '/decision', JSON.stringify({ ...JSON.parse(body), company: 'foreign' }))).status, 400);
  assert.equal((await post({}, web.url + '/api/tool/connector_approval_answer')).status, 400);
  assert.equal(broker.list(h.context.id).length, 1);

  // Start a decision with valid authority, then finish the body after revoking the grant.
  const brokerBefore = broker.list(h.context.id);
  const grantsBefore = grants.list(h.context.id);
  const auditRows = () => grantDb.prepare('SELECT * FROM connector_grant_audit ORDER BY id').all();
  const auditBefore = auditRows();
  const admitted = new Promise(resolve => { onCapabilityCheck = resolve; });
  const upload = httpRequest(endpoint + '/decision', {
    method: 'POST',
    headers: { ...headers, ...authorization, 'content-length': Buffer.byteLength(body) },
  });
  const response = new Promise((resolve, reject) => {
    upload.once('error', reject);
    upload.once('response', res => {
      res.once('error', reject);
      res.once('end', () => resolve(res.statusCode));
      res.resume();
    });
    upload.setTimeout(5_000, () => upload.destroy(new Error('Decision upload timed out')));
  });
  const changeGrant = staffId => {
    const store = new ServeAuth(authDb);
    try { store.setGrant(admin.id, h.context.id, staffId); }
    finally { store.close(); }
  };
  try {
    upload.write(body[0]);
    await Promise.race([admitted, response.then(status => {
      assert.fail('Decision responded before upload completed: ' + status);
    })]);
    onCapabilityCheck = undefined;
    changeGrant(null);
    upload.end(body.slice(1));
    assert.equal(await response, 403, 'authority is checked again after upload');
    assert.equal((await fetch(web.url + '/api/auth/me', { headers: { cookie } })).status, 200, 'the administrator is still signed in');
    assert.equal((await fetch(endpoint, { headers: { ...authorization, cookie } })).status, 403, 'administrator needs a primary-company grant to read');
    assert.equal((await post(authorization)).status, 403, 'administrator needs a primary-company grant to decide');
    assert.deepEqual(broker.list(h.context.id), brokerBefore);
    assert.deepEqual(grants.list(h.context.id), grantsBefore);
    assert.deepEqual(auditRows(), auditBefore);
  } finally {
    onCapabilityCheck = undefined;
    upload.destroy();
    changeGrant(operator.id);
  }

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const [cookieName, cookieValue] = cookie.split('=');
  await page.context().addCookies([{ name: cookieName, value: cookieValue, url: web.url }]);
  await page.goto(web.url + '/connector-approvals');
  assert.match(await page.locator('body').innerText(), /Loopback does not identify/);
  await page.getByLabel('Operator capability').fill(token);
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.getByRole('button', { name: 'Review action' }).click();
  await page.getByLabel('Approval scope').selectOption('project');
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  assert.equal(await request, 'allow');
  await page.getByRole('heading', { name: 'Project 3 · fixture/example' }).waitFor();
  const [grant] = grants.list(h.context.id);
  assert.equal(grant.scope, 'project');
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.equal(await page.getByLabel('Operator capability').inputValue(), '');
  assert.equal((await post(authorization)).status, 409, 'the same approval ID cannot be reused');
  assert.equal((await post({}, endpoint + '/grants', JSON.stringify({ operation: 'revoke', id: grant.id }))).status, 403);
  await page.getByRole('button', { name: 'Expire in one hour' }).click();
  await page.getByText('Grant expiry updated.').waitFor();
  assert.ok(grants.list(h.context.id)[0].expires_at > Date.now());
  await page.getByRole('button', { name: 'Revoke', exact: true }).click();
  await page.getByText('No active grants.').waitFor();
  assert.ok(grants.list(h.context.id)[0].revoked_at);
  assert.deepEqual(grantDb.prepare('SELECT operation FROM connector_grant_audit ORDER BY id').all()
    .map(row => row.operation), ['create', 'expiry', 'revoke']);
  const repeat = broker.request({ ...input, item: 'fixture-repeat' }, active.signal, () => {});
  const [repeatCard] = broker.list(h.context.id);
  assert.ok(repeatCard, 'revoking the grant restores the approval prompt');
  enabled = false;
  assert.equal((await post(authorization, endpoint + '/decision', JSON.stringify({ id: repeatCard.id, decision: 'allow' }))).status, 403);
  active.abort();
  assert.equal(await repeat, 'cancelled');
  console.log('Local approval fixture: disabled default, capability gate, allow once, exact grant management, audit and revocation pass.');
} finally {
  active.abort();
  await browser?.close();
  await web?.close();
  await disabled.close();
  grantDb.close();
  db.raw.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
