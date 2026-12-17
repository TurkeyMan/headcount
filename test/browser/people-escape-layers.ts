// T-289: Escape dismisses only the innermost open People layer, in Chromium over disposable homes.
// At 400px the People list is a drawer. Escape from a row's wait popover or "..." menu closes only that layer and puts focus
// back on the row control that opened it; the next Escape closes the drawer and returns focus to its toggle. A native
// person-details dialog keeps its own Escape and focus return. On desktop (no drawer) the same layers still dismiss and
// return focus. No Host, provider or child execution.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-escape-layers-browser-'));
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

function home(id: string, registered: boolean) {
  const h = new Harness(new DB(new CompanyContext(join(root, id), id)));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'workers', title: 'Worker pool', kind: 'worker', reports_to: 'manager' });
  h.hire({ handle: 'operator', name: 'Operator', kind: 'human', position: 'manager' });
  for (const handle of ['active', 'resting']) h.hire({ handle, name: `${handle} worker`, kind: 'agent', position: 'workers' });
  const at = new Date().toISOString();
  // A fresh rest note written in the worker's live idle session is what makes its row show a wait.
  const session = h.db.insert('INSERT INTO sessions (staff_id,status,model,runtime,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    h.staff('resting').id, 'idle', 'claude-sonnet-4-5', 'claude', at, at);
  h.restNote({ by: h.staff('resting').id, session_id: session, category: 'waiting', on: 'operator', reason: 'Synthetic waiting detail.' });
  if (registered) registerCompany(h.db, { name: 'Escape company', owner: 'operator' });
  return h;
}
async function listen(h: Harness, options: Record<string, unknown>) {
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, ...options, onListening }); });
  return web;
}

const registered = home('escape-registered', true), plain = home('escape-plain', false);
const companies = openWebCompanies(registered, 'operator', { version: 2, revision: 't289', companies: [{ id: 'escape-registered', home: registered.context.home, operator: 'operator' }] });
const webs = [await listen(registered, { companies }), await listen(plain, {})];
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const errors: string[] = [];
try {
  for (const [label, base] of [['registered company', webs[0].url + '/c/escape-registered/'], ['unregistered home', webs[1].url + '/']] as const) {
    for (const viewport of [{ width: 400, height: 860 }, { width: 1440, height: 900 }]) {
      const narrow = viewport.width <= 760, name = `${label} ${viewport.width}px`;
      const context = await browser.newContext({ viewport });
      const page: Page = await context.newPage();
      page.on('pageerror', e => errors.push(`${name}: ${e}`));
      const row = (handle: string) => page.locator(`#team .person[data-handle="${handle}"]`);
      const toggle = page.locator('.drawer-toggle');
      const focused = (locator: ReturnType<Page['locator']>) => locator.evaluate(n => n === document.activeElement);
      const describe = () => page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName}.${a.className}` : 'none'; });
      const drawerOpen = async () => narrow ? await toggle.getAttribute('aria-expanded') === 'true' : true;
      const openDrawer = async () => { if (narrow && !await drawerOpen()) { await toggle.click(); await page.locator('.drawer-close').waitFor(); } };
      const secondEscapeClosesDrawer = async (what: string) => {
        if (!narrow) return;
        await page.keyboard.press('Escape');
        assert.equal(await drawerOpen(), false, `${name}: the next Escape after ${what} closes the drawer`);
        assert.equal(await focused(toggle), true, `${name}: drawer Escape returns to the toggle, got ${await describe()}`);
      };
      await page.goto(base + '#/team/active/activity'); await page.locator('.chat .composer textarea').waitFor();
      await openDrawer(); await row('resting').locator('.wait').waitFor();

      // Wait popover, opened by keyboard.
      const wait = row('resting').locator('.wait');
      await wait.scrollIntoViewIfNeeded(); await wait.focus(); await page.keyboard.press('Enter'); await page.locator('.waitpop').waitFor();
      await page.keyboard.press('Escape'); await page.locator('.waitpop').waitFor({ state: 'detached' });
      assert.equal(await drawerOpen(), true, `${name}: Escape on the wait popover leaves the drawer open`);
      assert.equal(await focused(wait), true, `${name}: focus returns to the row's wait control, got ${await describe()}`);
      await secondEscapeClosesDrawer('the wait popover');
      pass(`${name}: wait popover Escape closes only the popover`);
      if (!narrow) {
        // A popover opened by hover while typing elsewhere closes on Escape without taking focus from where the person is.
        const box = page.locator('.chat .composer textarea');
        await box.focus(); await wait.hover(); await page.locator('.waitpop').waitFor();
        await page.keyboard.press('Escape'); await page.locator('.waitpop').waitFor({ state: 'detached' });
        assert.equal(await focused(box), true, `${name}: hover popover Escape leaves focus in the composer, got ${await describe()}`);
        await page.mouse.move(0, 0);
        pass(`${name}: hover-opened popover Escape keeps focus in place`);
      }

      // Row "..." menu, opened by keyboard: focus moves into the body-mounted menu.
      await openDrawer();
      const more = row('active').locator('.more');
      await more.scrollIntoViewIfNeeded(); await more.focus(); await page.keyboard.press('Enter'); await page.locator('.menu').waitFor();
      assert.equal(await page.locator('.menu').evaluate(n => n.contains(document.activeElement)), true, `${name}: menu takes focus`);
      await page.keyboard.press('Escape'); await page.locator('.menu').waitFor({ state: 'detached' });
      assert.equal(await drawerOpen(), true, `${name}: Escape on the row menu leaves the drawer open`);
      assert.equal(await focused(more), true, `${name}: focus returns to the row's "..." button, got ${await describe()}`);
      await secondEscapeClosesDrawer('the row menu');
      pass(`${name}: row menu Escape closes only the menu`);

      // Native person-details dialog keeps its own Escape and focus return (T-279), and leaves the drawer open.
      await openDrawer();
      const info = row('active').locator('.row-info');
      await info.scrollIntoViewIfNeeded(); await info.focus(); await page.keyboard.press('Enter');
      const dialog = page.locator('dialog.person-details'); await dialog.waitFor();
      await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
      assert.equal(await drawerOpen(), true, `${name}: dialog Escape leaves the drawer open`);
      assert.equal(await focused(info), true, `${name}: dialog Escape returns to the row, got ${await describe()}`);
      await secondEscapeClosesDrawer('the details dialog');
      pass(`${name}: native details dialog Escape unchanged`);
      await context.close();
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  for (const web of webs) await web.close();
  companies.close();
  for (const h of [registered, plain]) h.db.raw.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(`ok ${groups} groups`);
