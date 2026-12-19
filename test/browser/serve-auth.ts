import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../../src/web.ts';
import { WebFiles } from '../../src/web-files.ts';
import { openWebCompanies } from '../../src/web-companies.ts';
import { seedFixtureLogin } from '../fixtures/auth-client.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-browser-auth-'));
function company(id: string) {
  const h = new Harness(new DB(new CompanyContext(join(root, id), id)));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'operator', kind: 'human', position: 'manager' });
  h.hire({ handle: 'reader', kind: 'human', position: 'manager' });
  registerCompany(h.db, { name: id === 'primary' ? 'Primary fixture' : 'Secondary fixture', owner: 'operator' });
  return h;
}
const primary = company('primary'), secondary = company('secondary');
const serveHome = join(root, 'server');
mkdirSync(serveHome);
const authDb = join(serveHome, 'auth.db');
const webDir = join(root, 'external web');
cpSync(join(import.meta.dirname, '../../src/web'), webDir, { recursive: true });
writeFileSync(join(webDir, 'external.css'), 'body {}');
const credentials = await seedFixtureLogin(authDb, [{ company_id: primary.context.id, staff_id: primary.staff('operator').id }]);
const companies = openWebCompanies(primary, 'operator', { version: 2, revision: 'browser-auth', companies: [primary, secondary]
  .map(h => ({ home: h.context.home, id: h.context.id, operator: 'operator' })) });
let web!: ReturnType<typeof startWeb>;
try {
  let paused = false;
  const serveControls = {
    status: () => ({ running: 0, paused }),
    settings: () => ({ rows: [] }),
    pause: (next: boolean) => ({ paused: paused = next }),
    restart: (dry_run: boolean) => ({ dry_run, interrupted: [], queued: [] }),
  };
  await new Promise<void>(onListening => {
    web = startWeb(primary, { me: 'operator', companies, port: 0, serveHome, serveControls,
      webFiles: new WebFiles(webDir), publicOrigin: '', onListening });
  });
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    async function signIn(username: string, password: string) {
      await page.getByLabel('Username or email').fill(username);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in' }).click();
    }
    await page.goto(web.url + '/c/primary/#/accounts');
    await page.getByRole('heading', { name: 'Sign in to Headcount' }).waitFor();
    // Real credentials keep their autocomplete so a password manager still offers to fill them.
    assert.equal(await page.getByLabel('Username or email').getAttribute('autocomplete'), 'username');
    assert.equal(await page.getByLabel('Password', { exact: true }).getAttribute('autocomplete'), 'current-password');
    await signIn(credentials.login, 'wrong password');
    await page.getByRole('alert').getByText(/Sign-in failed/).waitFor();
    let allowIdentity!: () => void;
    const heldIdentity = new Promise<void>(resolve => { allowIdentity = resolve; });
    await page.route('**/api/auth/me', async route => { await heldIdentity; await route.continue(); }, { times: 1 });
    const identity = page.waitForRequest('**/api/auth/me');
    await signIn(credentials.login, credentials.password);
    await identity;
    try {
      assert.equal(await page.getByRole('combobox', { name: 'Company', exact: true }).count(), 0);
      assert.equal(await page.getByRole('link', { name: '@operator' }).count(), 0);
    } finally { allowIdentity(); }
    await page.waitForURL('**/c/primary/#/accounts');
    const cookie = (await context.cookies()).find(c => c.name === 'headcount_session');
    assert.ok(cookie?.httpOnly);
    assert.equal(cookie.sameSite, 'Lax');
    assert.equal(cookie.path, '/');
    assert.doesNotMatch(await page.evaluate(() => document.cookie), /headcount_session/);
    assert.equal(await (await context.request.get(web.url + '/assets/external.css')).text(), 'body {}');
    assert.deepEqual(await page.getByRole('combobox', { name: 'Company', exact: true }).locator('option').allInnerTexts(), ['Primary fixture']);
    assert.equal((await context.request.get(web.url + '/c/secondary/')).status(), 404);
    await page.getByRole('link', { name: '@operator' }).click();
    await page.getByRole('heading', { name: 'Serve users' }).waitFor();
    await page.getByRole('button', { name: 'Pause Serve' }).click();
    await page.getByRole('button', { name: 'Resume Serve' }).waitFor();
    assert.equal(paused, true);
    await page.getByRole('button', { name: 'Resume Serve' }).click();
    await page.getByRole('button', { name: 'Pause Serve' }).waitFor();
    assert.equal(paused, false);
    assert.equal(await page.evaluate(async () => (await fetch('/api/serve/status')).status), 403, 'browser GET omits Origin');
    // Account creation keeps both credential tokens; the token and grant forms and their fields opt out of autofill popups.
    assert.equal(await page.getByLabel('Username', { exact: true }).getAttribute('autocomplete'), 'username');
    assert.equal(await page.getByLabel('Username', { exact: true }).getAttribute('data-lpignore'), null);
    assert.equal(await page.getByLabel('Password').getAttribute('autocomplete'), 'new-password');
    assert.equal(await page.getByLabel('Password').getAttribute('data-lpignore'), null);
    for (const form of ['#create-token', '#grant']) assert.equal(await page.locator(form).getAttribute('autocomplete'), 'off', form);
    for (const field of ['#create [name=display_name]', '#create [name=email]', '#create-token [name=label]', '#create-token [name=expiry]',
      '#create-token [name=scope]', '#grant [name=user_id]', '#grant [name=company_id]', '#grant [name=staff_handle]'])
      for (const attribute of ['autocomplete', 'data-lpignore', 'data-1p-ignore', 'data-bwignore', 'data-nordpass-ignore', 'data-protonpass-ignore', 'data-form-type'])
        assert.notEqual(await page.locator(field).getAttribute(attribute), null, `${field} ${attribute}`);
    const password = 'Disposable secondary fixture password!';
    await page.getByLabel('Username', { exact: true }).fill('limited');
    await page.getByLabel('Display name').fill('Limited fixture');
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Create user' }).click();
    await page.getByRole('listitem').getByText(/Limited fixture/).waitFor();
    await page.getByLabel('User', { exact: true }).selectOption({ label: 'limited' });
    await page.getByLabel('Company', { exact: true }).selectOption({ label: 'Secondary fixture' });
    await page.getByLabel('Local human handle').fill('reader');
    await page.getByRole('button', { name: 'Save grant' }).click();
    await page.getByRole('listitem').getByText(/limited.*Secondary fixture/).waitFor();
    const tokens = page.getByRole('region', { name: 'Access Tokens' });
    await tokens.getByLabel('Token label').fill('Chromium token');
    await tokens.getByLabel('Limit to selected companies').check();
    await tokens.getByRole('checkbox', { name: 'Primary fixture' }).check();
    await tokens.getByRole('button', { name: 'Create access token' }).click();
    const tokenField = tokens.getByLabel('New access token');
    await tokenField.waitFor();
    const token = await tokenField.inputValue();
    assert.match(token, /^hc_pat_[A-Za-z0-9_-]{43}$/);
    const headers = { authorization: 'Bearer ' + token };
    assert.equal((await fetch(web.url + '/api/serve/status', { headers: { ...headers, origin: web.url } })).status, 403);
    assert.equal((await fetch(web.url + '/api/company/primary/state', { headers })).status, 200);
    assert.equal((await fetch(web.url + '/api/company/secondary/state', { headers })).status, 404);
    await page.goto(web.url + '/c/primary/#/team');
    await page.getByRole('link', { name: '@operator' }).waitFor();
    await page.goBack({ waitUntil: 'domcontentloaded' });
    const tokenRow = tokens.getByRole('listitem').filter({ hasText: 'Chromium token' });
    await tokenRow.waitFor();
    assert.equal(await tokenField.isVisible(), false);
    assert.equal(await tokenField.inputValue(), '');
    assert.ok(!(await tokenRow.innerText()).includes(token));
    await tokenRow.getByRole('button', { name: 'Revoke token' }).click();
    await tokenRow.getByText(/Revoked/).waitFor();
    assert.equal((await fetch(web.url + '/api/company/primary/state', { headers })).status, 401);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('heading', { name: 'Sign in to Headcount' }).waitFor();
    assert.ok(!(await context.cookies()).some(cookie => cookie.name === 'headcount_session'));
    assert.equal((await context.request.get(web.url + '/api/state')).status(), 401);
    await signIn('limited', password);
    await page.waitForURL('**/c/secondary/');
    assert.deepEqual(await page.getByRole('combobox', { name: 'Company', exact: true }).locator('option').allInnerTexts(), ['Secondary fixture']);
    assert.equal((await context.request.get(web.url + '/api/company/primary/state')).status(), 404);
    const adminResponse = await page.evaluate(async () => {
      const response = await fetch('/api/serve/admin', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: '{}' });
      return { status: response.status, error: (await response.json()).error };
    });
    assert.deepEqual(adminResponse, { status: 403, error: 'Serve administrator required' });
    await page.getByRole('link', { name: '@reader' }).click();
    await page.getByText('Limited fixture (limited)').waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Serve users' }).isVisible(), false);
    const otherPage = await context.newPage();
    assert.equal((await otherPage.goto(web.url + '/c/primary/'))?.status(), 404);
    await otherPage.getByText('Unknown company').waitFor();

    // A second loopback port is same-site and cross-origin. Chromium sends the cookie and supplies Origin.
    const writeUrl = web.url + '/api/company/secondary/inbox/read';
    const secondOrigin = createServer((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(`<form action="${writeUrl}" method="post"><button>Mark inbox read</button></form>`);
    });
    await new Promise<void>((resolve, reject) => {
      secondOrigin.once('error', reject);
      secondOrigin.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = secondOrigin.address();
      assert.ok(address && typeof address !== 'string');
      const otherOrigin = `http://127.0.0.1:${address.port}`;
      await otherPage.goto(otherOrigin);
      const [response] = await Promise.all([
        otherPage.waitForResponse(response => response.url() === writeUrl && response.request().method() === 'POST'),
        otherPage.getByRole('button', { name: 'Mark inbox read' }).click(),
      ]);
      assert.equal(await response.request().headerValue('origin'), otherOrigin);
      assert.ok((await response.request().headerValue('cookie'))?.includes('headcount_session='));
      assert.equal(response.status(), 403);
      assert.equal((await response.json()).error, 'Cross-origin request refused');
    } finally {
      await new Promise<void>((resolve, reject) => secondOrigin.close(error => error ? reject(error) : resolve()));
    }
    console.log('PASS direct Chromium sign-in, HttpOnly cookie, logout, grant filtering, company and admin denial, cross-origin write rejection, and one-time access token display and revocation');
  } finally { await browser.close(); }
} finally {
  await web?.close();
  primary.db.raw.close(); secondary.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
