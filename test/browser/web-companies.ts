// T-219: the real index and server in Chromium over Headcount alone, then three disposable companies with colliding local IDs.
// No Host, provider, probe or child execution. Same Playwright layer as web-boot.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../../src/web.ts';
import { callTool } from '../../src/tools.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-web-companies-browser-'));
const NAMES: Record<string, string> = { headcount: 'Headcount', openwatt: 'OpenWatt', beautifulcode: 'BeautifulCode' };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

function company(id: string) {
  const context = new CompanyContext(join(root, id), id), h = new Harness(new DB(context));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'operator', name: `${NAMES[id]} operator`, kind: 'human', position: 'manager' });
  h.hire({ handle: 'peer', name: `${NAMES[id]} peer`, kind: 'human', position: 'manager' });
  const by = h.staff('operator').id, peer = h.staff('peer').id;
  h.defineProject({ slug: 'same', name: `${NAMES[id]} project`, by });
  h.createTicket({ by, title: `${NAMES[id]} ticket`, project: 'same' });
  // C-1: an unread notice for the operator. C-2: an image A-1. Same local IDs in every company.
  callTool({ h, staffId: peer }, 'conv_open', { members: ['operator'], title: 'Hello', message: `hello from ${NAMES[id]}` });
  callTool({ h, staffId: peer }, 'conv_open', { members: ['operator'], title: 'Picture', message: `${NAMES[id]} picture`, images: [{ data: PNG, name: `${id}.png` }] });
  registerCompany(h.db, { name: NAMES[id], owner: 'operator' });
  return { context, h };
}
async function listen(h: Harness, companies: ReturnType<typeof openWebCompanies>) {
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, companies, onListening }); });
  return web;
}
const selector = (page: Page) => page.getByRole('combobox', { name: 'Company', exact: true });
const pathOf = (page: Page) => new URL(page.url()).pathname;

const headcount = company('headcount');
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const issues: string[] = [];
let page!: Page;
try {
  // 1. Headcount alone: same app at /c/headcount/, one-option selector, legacy deep link pinned to Headcount.
  {
    const web = await listen(headcount.h, openWebCompanies(headcount.h, 'operator', undefined));
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    page.on('pageerror', error => issues.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
    await page.goto(web.url + '/');
    await page.waitForURL(/\/c\/headcount\//);
    await page.getByRole('heading', { name: 'Headcount operator', exact: true }).first().waitFor();
    assert.deepEqual(await selector(page).locator('option').allTextContents(), ['Headcount']);
    await page.goto(web.url + '/#/tickets/T-1');
    await page.waitForURL(/\/c\/headcount\/#\/tickets\/T-1$/);
    await page.getByText('Headcount ticket').first().waitFor();
    await context.close(); await web.close();
    pass('Headcount alone: / and legacy deep links open the same shell bound to Headcount');
  }

  // 2. Three companies with colliding local IDs.
  const openwatt = company('openwatt'), beautifulcode = company('beautifulcode');
  openwatt.h.db.raw.close(); beautifulcode.h.db.raw.close();
  const companies = openWebCompanies(headcount.h, 'operator', { version: 2, revision: 'browser-v1', companies: [
    { id: 'headcount', home: headcount.context.home, operator: 'operator' },
    { id: 'openwatt', home: openwatt.context.home, operator: 'operator' },
    { id: 'beautifulcode', home: beautifulcode.context.home, operator: 'operator' }] });
  const web = await listen(headcount.h, companies);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', error => issues.push(error.message));
  const posts: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(new URL(request.url()).pathname); });
  await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
  {
    await page.goto(web.url + '/c/openwatt/#/tickets/T-1');
    await page.getByText('OpenWatt ticket').first().waitFor();
    assert.deepEqual(await selector(page).locator('option').allTextContents(), ['Headcount', 'OpenWatt', 'BeautifulCode']);
    assert.equal(await selector(page).inputValue(), 'openwatt');
    await selector(page).selectOption('beautifulcode');
    await page.waitForURL(/\/c\/beautifulcode\/$/);
    await page.goto(web.url + '/c/beautifulcode/#/tickets/T-1');
    await page.getByText('BeautifulCode ticket').first().waitFor();
    assert.equal(await page.getByText('OpenWatt ticket').count(), 0);
    await page.goBack(); await page.goBack();
    await page.waitForURL(/\/c\/openwatt\/#\/tickets\/T-1$/);
    await page.getByText('OpenWatt ticket').first().waitFor();
    // Bare / resumes the last selection; an unqualified deep link stays Headcount.
    await page.goto(web.url + '/');
    await page.waitForURL(/\/c\/openwatt\//);
    await page.goto(web.url + '/#/tickets/T-1');
    await page.waitForURL(/\/c\/headcount\/#\/tickets\/T-1$/);
    await page.getByText('Headcount ticket').first().waitFor();
    const unknown = await page.goto(web.url + '/c/nope/');
    assert.equal(unknown?.status(), 404);
    assert.match(await page.locator('body').innerText(), /Unknown company/);
    pass('selector switches by page; history, bare / and legacy links keep a dependable company; unknown company has no fallback');
  }
  {
    // Same attachment ID A-1 in two companies: the image is fetched from the page's company.
    for (const id of ['openwatt', 'beautifulcode']) {
      await page.goto(`${web.url}/c/${id}/#/conversations/C-2`);
      await page.getByText(`${NAMES[id]} picture`).first().waitFor();
      const img = page.locator('img.att').first();
      await img.waitFor();
      assert.equal(await img.getAttribute('src'), `/api/company/${id}/attachment/1`);
      assert.ok(await img.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth === 1));
    }
    pass('same local attachment and conversation IDs render from the selected company only');
  }
  {
    // A held acknowledgement across company navigation: the server applies the write, the page leaves before the response,
    // and the next page shows an origin-bound unknown with a Check link. Nothing is resent.
    const unread = (h: Harness) => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE read_at IS NULL AND staff_id=?', h.staff('operator').id)!.n;
    const ow = companies.get('openwatt')!.h;
    assert.ok(unread(ow) > 0);
    let release!: () => void, arrived!: () => void;
    const held = new Promise<void>(ok => { release = ok; }), reached = new Promise<void>(ok => { arrived = ok; });
    await page.route('**/api/company/openwatt/inbox/read', async route => {
      const response = await route.fetch(); arrived(); await held;
      await route.fulfill({ response }).catch(() => {});
    });
    await page.goto(web.url + '/c/openwatt/#/inbox');
    await reached;
    assert.equal(unread(ow), 0, 'server applied the write before its acknowledgement');
    const before = posts.length;
    await selector(page).selectOption('beautifulcode');   // bounded wait, then leaves with the write still unacknowledged
    await page.waitForURL(/\/c\/beautifulcode\/$/, { timeout: 30_000 });
    release();
    const card = page.locator('.write-unknowns .card').filter({ hasText: 'Outcome unknown in OpenWatt' });
    await card.waitFor();
    assert.match(await card.innerText(), /mark inbox read/);
    assert.match(await card.innerText(), /not resent/);
    assert.equal(await card.getByRole('link', { name: 'Check in OpenWatt' }).getAttribute('href'), '/c/openwatt/#/inbox');
    assert.equal(posts.slice(before).filter(p => p.startsWith('/api/company/openwatt/')).length, 0, 'no replay after navigation');
    // Reload keeps the unknown (journalled, not memory-only) until dismissed.
    await page.reload();
    await card.waitFor();
    await card.getByRole('button', { name: 'Dismiss' }).click();
    assert.equal(await card.count(), 0);
    await page.unroute('**/api/company/openwatt/inbox/read');
    pass('held acknowledgement across company switch: applied once, shown as unknown with origin Check, not resent, survives reload');
  }
  {
    // Secondary runtime actions are refused before any handler, from the same UI calls.
    const refused = await page.evaluate(async () => (await fetch('/api/company/openwatt/tool/worker_spawn', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"position":"manager"}' })).status);
    assert.equal(refused, 403);
    pass('secondary runtime tool refused through the browser origin');
  }
  assert.deepEqual(issues, []);
  await context.close(); await web.close();
  assert.equal(companies.get('openwatt')!.h.db.raw.isOpen, false);
  assert.equal(headcount.h.db.raw.isOpen, true);
  pass('no page errors; owned secondaries closed with the web, Headcount handle left to its owner');
} catch (error) {
  try { await page?.screenshot({ path: join(root, 'failure.png'), fullPage: true }); console.error(`screenshot: ${join(root, 'failure.png')}`); } catch {}
  throw error;
} finally {
  await browser.close();
}
headcount.h.db.raw.close();
rmSync(root, { recursive: true, force: true, maxRetries: 5 });
console.log(`PASS web-companies browser ${groups} groups`);
