// T-301: the People wait card and row "..." menu work by touch, in Chromium over a disposable home.
// At 400px with touch emulation (OnePlus-sized phone) the People list is a drawer. Tapping a row's hourglass shows its wait
// card above the drawer. Tapping outside an open card or menu only dismisses it: the control under the tap is not activated,
// the drawer stays open, and a later tap on that control works as usual. On desktop a hover card still closes when the pointer
// leaves, and an outside click on the menu also only dismisses. T-289 keyboard Escape is covered by people-escape-layers.ts.
// No Host, provider or child execution.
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

const root = mkdtempSync(join(tmpdir(), 'headcount-touch-layers-browser-'));
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

const h = new Harness(new DB(new CompanyContext(join(root, 'touch'), 'touch')));
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'workers', title: 'Worker pool', kind: 'worker', reports_to: 'manager' });
h.hire({ handle: 'operator', name: 'Operator', kind: 'human', position: 'manager' });
for (const handle of ['active', 'resting']) h.hire({ handle, name: `${handle} worker`, kind: 'agent', position: 'workers' });
const at = new Date().toISOString();
const session = h.db.insert('INSERT INTO sessions (staff_id,status,model,runtime,created_at,updated_at) VALUES (?,?,?,?,?,?)',
  h.staff('resting').id, 'idle', 'claude-sonnet-4-5', 'claude', at, at);
h.restNote({ by: h.staff('resting').id, session_id: session, category: 'waiting', on: 'operator', reason: 'Synthetic waiting detail.' });
let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const errors: string[] = [];

type Point = { x: number; y: number };
/** Centre of `selector` (the first match), asserted to lie outside `layer`'s box so the tap is a genuine outside tap. */
async function outside(page: Page, selector: string, layer: string): Promise<Point> {
  const p = await page.evaluate(([sel, lay]) => {
    const r = document.querySelector(sel)!.getBoundingClientRect(), l = document.querySelector(lay)!.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return { x, y, clear: x < l.left || x > l.right || y < l.top || y > l.bottom };
  }, [selector, layer] as const);
  assert.equal(p.clear, true, `${selector} must lie outside ${layer} for an outside tap`);
  return p;
}
/** The element a tap at `p` would hit, described by its People layer or row control. */
const hit = (page: Page, p: Point) => page.evaluate(({ x, y }) => {
  const e = document.elementFromPoint(x, y);
  return e?.closest('.waitpop') ? 'waitpop' : e?.closest('.menu') ? 'menu' : e?.classList.contains('layer-scrim') ? 'scrim' : e?.closest('#side') ? 'drawer' : e?.tagName ?? 'none';
}, p);

try {
  {
    const name = '400px touch';
    const context = await browser.newContext({ viewport: { width: 400, height: 860 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(`${name}: ${e}`));
    const row = (handle: string) => page.locator(`#team .person[data-handle="${handle}"]`);
    const toggle = page.locator('.drawer-toggle');
    const drawerOpen = async () => await toggle.getAttribute('aria-expanded') === 'true';
    const route = () => page.evaluate(() => location.hash);
    const tap = (p: Point) => page.touchscreen.tap(p.x, p.y);
    const settle = () => page.waitForTimeout(250);
    await page.goto(web.url + '/#/team/active/activity'); await page.locator('.chat .composer textarea').waitFor();
    await toggle.tap(); await page.locator('.drawer-close').waitFor();
    const operatorName = '#team .person[data-handle="operator"] .person-name';

    // Tapping the hourglass shows the wait card, on top of the drawer.
    const wait = row('resting').locator('.wait');
    await wait.waitFor(); await wait.scrollIntoViewIfNeeded(); await wait.tap();
    const pop = page.locator('.waitpop'); await pop.waitFor();
    assert.match(await pop.innerText(), /Synthetic waiting detail/);
    const box = (await pop.boundingBox())!;
    assert.equal(await hit(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }), 'waitpop', `${name}: the wait card is visible above the drawer`);
    await settle();
    assert.equal(await pop.count(), 1, `${name}: the tapped card stays open (no hover-out close)`);
    pass(`${name}: hourglass tap shows the wait card above the drawer`);

    // Tapping outside the card only dismisses it.
    const before = await route();
    let p = await outside(page, operatorName, '.waitpop');
    assert.equal(await hit(page, p), 'scrim', `${name}: the outside tap lands on the dismiss layer`);
    await tap(p); await pop.waitFor({ state: 'detached' }); await settle();
    assert.equal(await route(), before, `${name}: dismissing the card does not follow the row link underneath`);
    assert.equal(await page.locator('dialog[open]').count(), 0, `${name}: no dialog opened`);
    assert.equal(await drawerOpen(), true, `${name}: the drawer stays open`);
    assert.equal(await page.locator('.layer-scrim').count(), 0, `${name}: the dismiss layer is gone`);
    pass(`${name}: outside tap dismisses the wait card only`);

    // Row "..." menu: tapping outside only dismisses it, and focus returns to the row's "..." button.
    const more = row('active').locator('.more');
    await more.scrollIntoViewIfNeeded(); await more.tap(); await page.locator('.menu').waitFor();
    p = await outside(page, operatorName, '.menu');
    assert.equal(await hit(page, p), 'scrim', `${name}: the outside tap lands on the dismiss layer`);
    await tap(p); await page.locator('.menu').waitFor({ state: 'detached' }); await settle();
    assert.equal(await route(), before, `${name}: dismissing the menu does not follow the row link underneath`);
    assert.equal(await page.locator('dialog[open]').count(), 0, `${name}: no dialog opened`);
    assert.equal(await drawerOpen(), true, `${name}: the drawer stays open`);
    assert.equal(await more.evaluate(n => n === document.activeElement), true, `${name}: focus returns to the row's "..." button`);
    pass(`${name}: outside tap dismisses the row menu only`);

    // Tapping the "..." again (the scrim covers it) closes the menu without reopening it; Escape still closes only the menu.
    await more.tap(); await page.locator('.menu').waitFor();
    const mb = (await more.boundingBox())!, onMore = { x: mb.x + mb.width / 2, y: mb.y + mb.height / 2 };
    assert.equal(await hit(page, onMore), 'scrim', `${name}: the open menu's scrim covers its "..." button`);
    await tap(onMore); await page.locator('.menu').waitFor({ state: 'detached' }); await settle();
    assert.equal(await page.locator('.menu').count(), 0, `${name}: a second tap on "..." closes the menu`);
    await more.tap(); await page.locator('.menu').waitFor();
    await page.keyboard.press('Escape'); await page.locator('.menu').waitFor({ state: 'detached' });
    assert.equal(await drawerOpen(), true, `${name}: Escape on a tapped menu leaves the drawer open`);
    assert.equal(await page.locator('.layer-scrim').count(), 0, `${name}: Escape removes the dismiss layer`);
    pass(`${name}: "..." toggles and Escape still closes only the menu`);

    // With nothing open, the same tap reaches the row control as usual.
    p = await outside(page, operatorName, '.chat');
    await tap(p); await page.waitForFunction(() => location.hash.startsWith('#/team/operator'));
    pass(`${name}: the row control works once the layer is dismissed`);
    await context.close();
  }
  {
    const name = '1440px mouse';
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(`${name}: ${e}`));
    const row = (handle: string) => page.locator(`#team .person[data-handle="${handle}"]`);
    await page.goto(web.url + '/#/team/active/activity'); await page.locator('.chat .composer textarea').waitFor();
    const wait = row('resting').locator('.wait'); await wait.waitFor();
    await wait.hover(); await page.locator('.waitpop').waitFor();
    await page.mouse.move(1200, 800); await page.locator('.waitpop').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.layer-scrim').count(), 0, `${name}: a hover card adds no dismiss layer`);
    pass(`${name}: hover card still closes when the pointer leaves`);

    const before = await page.evaluate(() => location.hash);
    await row('active').locator('.more').click(); await page.locator('.menu').waitFor();
    const p = await outside(page, '#team .person[data-handle="operator"] .person-name', '.menu');
    await page.mouse.click(p.x, p.y); await page.locator('.menu').waitFor({ state: 'detached' });
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => location.hash), before, `${name}: an outside click dismisses without following the link`);
    pass(`${name}: outside click dismisses the row menu only`);
    await context.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  web.close();
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(`ok ${groups} groups`);
