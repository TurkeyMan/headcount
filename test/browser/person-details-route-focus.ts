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
import { startWeb } from '../fixtures/web-authenticated.ts';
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
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page: Page = await context.newPage();
    page.on('pageerror', e => errors.push(`${label}: ${e}`));
    // Test-only probe, appended at the app's own startup line: read the pending transfer and drive the real
    // company-context invalidation (setInjectedContext), which ordinary pages otherwise only reach from a shell host.
    const marker = 'refresh().then(route);';
    await page.route(url => { const p = new URL(url).pathname; return p === '/' || p === '/c/focus-registered/'; }, async (route: Route) => {
      const response = await route.fetch(), body = await response.text();
      assert.equal(body.split(marker).length, 2, `${label}: one startup marker`);
      await route.fulfill({ response, body: body.replace(marker, marker + 'window.__t279probe={pending:()=>pendingRouteFocus,clearContext:()=>setInjectedContext(null)};') });
    });
    const pending = () => page.evaluate(() => (window as any).__t279probe.pending());
    const info = () => page.locator('#team .person[data-handle="active"] .row-info');
    const dialog = page.locator('dialog.person-details');
    const activeIs = (selector: string) => page.evaluate(s => document.activeElement === document.querySelector(s), selector);
    // T-288: the 3 s state poll rebuilds the #team rows (renderSide) and may re-render the ticket view, so a locator's
    // element can be replaced between its resolution and a separate evaluate. Look up and compare in one evaluate.
    const rowFocused = () => activeIs('#team .person[data-handle="active"] .row-info');
    const headingFocused = () => page.evaluate(() => { const a = document.activeElement;
      return !!a?.matches('#main .detail h1') && (a.textContent || '').includes('Focus target work') && a.getClientRects().length > 0; });
    const describe = () => page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName}.${a.className}:${(a.textContent || '').trim().slice(0, 40)}` : 'none'; });
    const people = async () => { await page.goto(base + '#/team/active/activity'); await info().waitFor(); };
    const openDetails = async () => { await info().focus(); await page.keyboard.press('Enter'); await dialog.waitFor(); };
    const taskLink = () => dialog.locator(`a[href="#/tickets/${ref}"]`);
    const ticketHeading = () => page.locator('#main .detail h1', { hasText: 'Focus target work' });

    // Hold one network response (default: the ticket detail) so a scenario can act while the destination is loading.
    const hold = async (suffix = '/ticket/' + ref) => {
      let release!: () => void, arrived!: () => void;
      const gate = new Promise<void>(r => release = r), arrival = new Promise<void>(r => arrived = r);
      await page.route(url => new URL(url).pathname.endsWith(suffix), async (route: Route) => {
        const response = await route.fetch(); arrived(); await gate; await route.fulfill({ response }).catch(() => {});
      }, { times: 1 });
      return { release, arrival };
    };
    const depart = async () => { await openDetails(); await taskLink().focus(); await page.keyboard.press('Enter'); };

    // An earlier, now-stale Tickets route completing late must not consume a newer departure's transfer. Leaving Tickets
    // aborts its fetches, so on a fresh page the earlier route is held at the first, unabortable ticket-filters import,
    // which the newer departure's route then awaits too; the earlier continuation runs first on release.
    await people();
    const filtersModule = await hold('/assets/ticket-filters.js');
    await page.evaluate(r => { location.hash = '#/tickets/' + r; }, ref); await filtersModule.arrival;
    await page.evaluate(() => { location.hash = '#/team/active/activity'; }); await info().waitFor();
    await depart(); await page.waitForURL(base + '#/tickets/' + ref);
    assert.notEqual(await pending(), null, `${label}: departure transfer pending while the destination loads`);
    filtersModule.release();
    await page.waitForFunction(() => document.activeElement?.matches('#main .detail h1'), undefined, { timeout: 10000 });
    assert.equal(await headingFocused(), true, `${label}: newer departure focuses its destination`);
    assert.equal(await pending(), null);
    pass(`${label}: stale earlier ticket route does not consume a newer departure`);

    // Same-view dismissal is unchanged: Escape and Close both return focus to the row's details button.
    await people();
    await openDetails(); await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
    assert.equal(await rowFocused(), true, `${label}: Escape returns to row`);
    await openDetails(); await dialog.getByRole('button', { name: 'Close', exact: true }).focus(); await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await rowFocused(), true, `${label}: Close returns to row`);
    pass(`${label}: same-view Escape/Close focus return preserved`);

    // Intentional departure: keyboard activation of the task link lands focus on the mounted ticket heading.
    await openDetails(); await taskLink().focus(); await page.keyboard.press('Enter');
    await page.waitForURL(base + '#/tickets/' + ref); await ticketHeading().waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('#main .detail h1'));
    // T-288: the hashchange closes the dialog at once, but its removal runs in the native 'close' event task, which
    // Chromium may dispatch after the cached ticket view has mounted and taken focus. Assert it is closed now, then
    // that the late close handler removes it without pulling focus back to the row.
    assert.equal(await page.locator('dialog.person-details[open]').count(), 0, `${label}: departure closes the dialog`);
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await headingFocused(), true, `${label}: focus on ticket heading, got ${await describe()}`);
    await page.keyboard.press('Tab');
    const next = await page.evaluate(() => { const a = document.activeElement; return { inMain: !!a?.closest('#main'), body: a === document.body, tag: a?.tagName }; });
    assert.equal(next.body, false); assert.equal(next.inMain, true, `${label}: Tab continues inside the ticket view`);
    const continued = await page.evaluate(() => { (window as any).__t279 = document.activeElement; return true; });
    assert.ok(continued);
    await page.waitForResponse(r => /\/ticket\//.test(new URL(r.url()).pathname) && r.request().method() === 'GET', { timeout: 10000 });
    assert.equal(await page.evaluate(() => document.activeElement === (window as any).__t279), true, `${label}: detail poll does not move focus`);
    pass(`${label}: task link departure focuses mounted ticket heading; Tab continues; poll does not steal`);

    // Modified and middle clicks open elsewhere: this view keeps its dialog, records no transfer and Escape still returns.
    const opened: Page[] = [];
    context.on('page', p => { opened.push(p); });
    const clicks: [string, { modifiers?: ('Control' | 'Shift')[]; button?: 'middle' }][] =
      [['Ctrl+click', { modifiers: ['Control'] }], ['Shift+click', { modifiers: ['Shift'] }], ['middle click', { button: 'middle' }]];
    for (const [how, options] of clicks) {
      await people(); await openDetails();
      await taskLink().click(options); await page.waitForTimeout(300);
      assert.equal(page.url(), base + '#/team/active/activity', `${label}: ${how} keeps this view`);
      assert.equal(await dialog.count(), 1, `${label}: ${how} keeps the dialog`);
      assert.equal(await pending(), null, `${label}: ${how} records no transfer`);
      await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
      assert.equal(await rowFocused(), true, `${label}: ${how} then Escape returns to row, got ${await describe()}`);
    }
    for (const p of opened) await p.close();
    pass(`${label}: Ctrl/Shift/middle click keep the dialog and same-view focus return`);

    // A user focus move while the ticket loads is never overridden.
    for (const scenario of ['user focus', 'newer route'] as const) {
      await people();
      const { release, arrival } = await hold();
      await depart(); await arrival;
      if (scenario === 'user focus') {
        await page.locator('.client-rail a[href="#/kb"]').focus();
        release(); await ticketHeading().waitFor(); await page.waitForTimeout(300);
        assert.equal(await activeIs('.client-rail a[href="#/kb"]'), true, `${label}: user focus kept, got ${await describe()}`);
      } else {
        await page.evaluate(() => { location.hash = '#/team/active/activity'; });
        await info().waitFor(); release(); await page.waitForTimeout(300);
        await page.evaluate(r => { location.hash = '#/tickets/' + r; }, ref);
        await ticketHeading().waitFor(); await page.waitForTimeout(300);
        assert.equal(await activeIs('#main .detail h1'), false, `${label}: dropped departure never re-applies`);
      }
      pass(`${label}: ${scenario} during ticket load is not overridden`);
    }

    // A company-context change while the destination loads drops the transfer; the late route never moves focus.
    await people();
    const changed = await hold();
    await depart(); await changed.arrival;
    assert.notEqual(await pending(), null);
    await page.evaluate(() => (window as any).__t279probe.clearContext());
    assert.equal(await pending(), null, `${label}: context change drops the transfer`);
    const neutral = await describe();
    changed.release(); await page.waitForTimeout(300);
    assert.equal(await describe(), neutral, `${label}: late ticket load leaves context focus alone`);
    assert.equal(await page.locator('#main .detail h1:focus').count(), 0);
    pass(`${label}: company-context change during ticket load drops the transfer`);
    await context.close();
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
