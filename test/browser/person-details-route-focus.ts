// T-279: keyboard focus when a People person-details task link opens Tickets, in Chromium over disposable homes.
// A registered company page (/c/<id>/) and an unregistered single home. Same-view Escape/Close still return focus to the
// row; following the task link moves focus to the mounted ticket heading; a user focus move or a newer route during the
// ticket load is never overridden. No Host, provider or child execution.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page, Route } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../../src/web.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-route-focus-browser-'));
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

function home(id: string, registered: boolean) {
  const h = new Harness(new DB(new CompanyContext(join(root, id), id)));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'workers', title: 'Worker pool', kind: 'worker', reports_to: 'manager' });
  h.hire({ handle: 'operator', name: 'Operator', kind: 'human', position: 'manager' });
  h.hire({ handle: 'active', name: 'Active worker', kind: 'agent', position: 'workers' });
  const by = h.staff('operator').id;
  const ticket = h.createTicket({ by, title: 'Focus target work', assignee: 'active', items: [{ kind: 'check', text: 'Synthetic' }] });
  h.updateTicket(ticket, by, { status: 'in_progress', now: 'Synthetic running session; no Host exists.' });
  const at = new Date().toISOString();
  h.db.insert('INSERT INTO sessions (staff_id,status,ticket_id,model,runtime,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
    h.staff('active').id, 'running', ticket, 'claude-sonnet-4-5', 'claude', at, at);
  if (registered) registerCompany(h.db, { name: 'Focus company', owner: 'operator' });
  return { h, ref: `T-${ticket}` };
}
async function listen(h: Harness, options: Record<string, unknown>) {
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, ...options, onListening }); });
  return web;
}

const registered = home('focus-registered', true), plain = home('focus-plain', false);
const companies = openWebCompanies(registered.h, 'operator', { version: 2, revision: 't279', companies: [{ id: 'focus-registered', home: registered.h.context.home, operator: 'operator' }] });
const webs = [await listen(registered.h, { companies }), await listen(plain.h, {})];
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const errors: string[] = [];
try {
  for (const [label, web, base, ref] of [
    ['registered company', webs[0], webs[0].url + '/c/focus-registered/', registered.ref],
    ['unregistered home', webs[1], webs[1].url + '/', plain.ref],
  ] as const) {
    const page: Page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => errors.push(`${label}: ${e}`));
    const info = () => page.locator('#team .person[data-handle="active"] .row-info');
    const dialog = page.locator('dialog.person-details');
    const activeIs = (selector: string) => page.evaluate(s => document.activeElement === document.querySelector(s), selector);
    const describe = () => page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName}.${a.className}:${(a.textContent || '').trim().slice(0, 40)}` : 'none'; });
    const people = async () => { await page.goto(base + '#/team/active/activity'); await info().waitFor(); };
    const openDetails = async () => { await info().focus(); await page.keyboard.press('Enter'); await dialog.waitFor(); };
    const taskLink = () => dialog.locator(`a[href="#/tickets/${ref}"]`);
    const ticketHeading = () => page.locator('#main .detail h1', { hasText: 'Focus target work' });

    // Same-view dismissal is unchanged: Escape and Close both return focus to the row's details button.
    await people();
    await openDetails(); await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
    assert.equal(await info().evaluate(n => n === document.activeElement), true, `${label}: Escape returns to row`);
    await openDetails(); await dialog.getByRole('button', { name: 'Close', exact: true }).focus(); await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await info().evaluate(n => n === document.activeElement), true, `${label}: Close returns to row`);
    pass(`${label}: same-view Escape/Close focus return preserved`);

    // Intentional departure: keyboard activation of the task link lands focus on the mounted ticket heading.
    await openDetails(); await taskLink().focus(); await page.keyboard.press('Enter');
    await page.waitForURL(base + '#/tickets/' + ref); await ticketHeading().waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('#main .detail h1'));
    assert.equal(await dialog.count(), 0);
    assert.equal(await ticketHeading().evaluate(n => n === document.activeElement && n.getClientRects().length > 0), true, `${label}: focus on ticket heading, got ${await describe()}`);
    await page.keyboard.press('Tab');
    const next = await page.evaluate(() => { const a = document.activeElement; return { inMain: !!a?.closest('#main'), body: a === document.body, tag: a?.tagName }; });
    assert.equal(next.body, false); assert.equal(next.inMain, true, `${label}: Tab continues inside the ticket view`);
    const continued = await page.evaluate(() => { (window as any).__t279 = document.activeElement; return true; });
    assert.ok(continued);
    await page.waitForResponse(r => /\/ticket\//.test(new URL(r.url()).pathname) && r.request().method() === 'GET', { timeout: 10000 });
    assert.equal(await page.evaluate(() => document.activeElement === (window as any).__t279), true, `${label}: detail poll does not move focus`);
    pass(`${label}: task link departure focuses mounted ticket heading; Tab continues; poll does not steal`);

    // A user focus move while the ticket loads is never overridden.
    for (const scenario of ['user focus', 'newer route'] as const) {
      await people();
      let release!: () => void, arrived!: () => void;
      const gate = new Promise<void>(r => release = r), arrival = new Promise<void>(r => arrived = r);
      await page.route(url => new URL(url).pathname.endsWith('/ticket/' + ref), async (route: Route) => {
        const response = await route.fetch(); arrived(); await gate; await route.fulfill({ response }).catch(() => {});
      }, { times: 1 });
      await openDetails(); await taskLink().focus(); await page.keyboard.press('Enter'); await arrival;
      if (scenario === 'user focus') {
        await page.locator('.client-rail a[href="#/kb"]').focus();
        release(); await ticketHeading().waitFor(); await page.waitForTimeout(300);
        assert.equal(await activeIs('.client-rail a[href="#/kb"]'), true, `${label}: user focus kept, got ${await describe()}`);
      } else {
        await page.evaluate(() => { location.hash = '#/team/active/activity'; });
        await info().waitFor(); release(); await page.waitForTimeout(300);
        await page.evaluate(r => { location.hash = '#/tickets/' + r; }, ref);
        await ticketHeading().waitFor(); await page.waitForTimeout(300);
        assert.equal(await ticketHeading().evaluate(n => n === document.activeElement), false, `${label}: dropped departure never re-applies`);
      }
      pass(`${label}: ${scenario} during ticket load is not overridden`);
    }
    await page.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  for (const web of webs) await web.close();
  companies.close();
  for (const h of [registered.h, plain.h]) h.db.raw.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(`ok ${groups} groups`);
