// Clone and Delete in Settings → Roles, in a real browser: the Serve company, a company this Serve schedules, and a mounted
// company it does not schedule. Each has the same roles so local IDs collide; every write must land in its own company.
// The source role has Full Shell access and an extra folder: a person copies the folder everywhere, and Shell access in every
// company this Serve runs; the unscheduled mount may not set it.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-roles-clone-delete-browser-'));
const NAMES: Record<string, string> = { headcount: 'Headcount', openwatt: 'OpenWatt', beautifulcode: 'BeautifulCode' };
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

function company(id: string) {
  const context = new CompanyContext(join(root, id), id), h = new Harness(new DB(context));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'operator', name: `${NAMES[id]} operator`, kind: 'human', position: 'manager' });
  const by = h.staff('operator').id;
  h.defineProject({ by, slug: 'web', name: 'Web app' });
  h.definePosition({ slug: 'lead', title: 'Lead', reports_to: 'manager' });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'lead', project: 'web',
    description: `Builds ${NAMES[id]}`, role_prompt: 'Write tests first.', expertise: ['web-ui'], network: false, exhaustion_migration: 'swap',
    codex_sandbox: 'full' });
  const folder = join(root, `${id}-folder`); mkdirSync(folder);
  h.savePositionWorkdirs('coder', [realpathSync(folder)], '');
  h.definePosition({ slug: 'spare', title: 'Spare', reports_to: 'manager' });
  registerCompany(h.db, { name: NAMES[id], owner: 'operator' });
  return { context, h };
}

const headcount = company('headcount'), openwatt = company('openwatt'), beautifulcode = company('beautifulcode');
openwatt.h.db.raw.close(); beautifulcode.h.db.raw.close();
const companies = openWebCompanies(headcount.h, 'operator', { version: 2, revision: 'roles-v1', companies: [
  { id: 'headcount', home: headcount.context.home, operator: 'operator' },
  { id: 'openwatt', home: openwatt.context.home, operator: 'operator' },
  { id: 'beautifulcode', home: beautifulcode.context.home, operator: 'operator' }] });
const bcRun = new Harness(new DB(beautifulcode.context));   // as the Serve's scheduler holds it
let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => {
  web = startWeb(headcount.h, { me: 'operator', port: 0, companies, onListening, scheduled: id => id === 'beautifulcode' ? bcRun : undefined });
});
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const issues: string[] = [];
let page!: Page;
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', error => issues.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
  const detail = page.locator('#main .detail');
  const open = async (id: string, slug: string, title: string) => {
    await page.goto(`${web.url}/c/${id}/#/roles/${slug}`);
    await detail.locator('h1').filter({ hasText: new RegExp(`^${title}$`) }).waitFor();
  };
  const listed = () => page.locator('.list.tree a').evaluateAll(links => links.map(a => a.getAttribute('href')));
  const harness = (id: string) => id === 'headcount' ? headcount.h : id === 'beautifulcode' ? bcRun : companies.get(id)!.h;
  const others = (id: string) => Object.keys(NAMES).filter(other => other !== id).map(other => JSON.stringify(harness(other).db.all('SELECT slug, deleted_at FROM positions ORDER BY id')));

  for (const id of ['headcount', 'beautifulcode', 'openwatt']) {
    const h = harness(id), untouched = others(id);

    // Clone: the ID follows the title until edited; the copy opens in the editor with the source's settings.
    await open(id, 'coder', 'Coder');
    await detail.getByRole('button', { name: 'Clone…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Clone Coder' });
    await dialog.waitFor();
    assert.equal(await dialog.getByLabel('Title').inputValue(), 'Coder (copy)');
    assert.equal(await dialog.getByLabel('Role ID').inputValue(), 'coder-copy');
    await dialog.getByLabel('Title').fill('API Coder');
    assert.equal(await dialog.getByLabel('Role ID').inputValue(), 'api-coder');
    await dialog.getByLabel('Role ID').fill('lead');
    await dialog.getByRole('button', { name: 'Clone role' }).click();
    await dialog.getByRole('alert').filter({ hasText: 'already exists' }).waitFor();
    await dialog.getByLabel('Role ID').fill('api-coder');
    await dialog.getByLabel('Title').fill('API coder');
    assert.equal(await dialog.getByLabel('Role ID').inputValue(), 'api-coder', 'an edited ID no longer follows the title');
    await dialog.getByRole('button', { name: 'Clone role' }).click();
    await page.waitForURL(new RegExp(`/c/${id}/#/roles/api-coder$`));
    await detail.locator('h1').filter({ hasText: /^API coder$/ }).waitFor();
    await detail.locator('.role-notice').filter({ hasText: 'Cloned from Coder.' }).waitFor();
    assert.equal(await dialog.count(), 0);
    const copy = h.position('api-coder'), source = h.position('coder');
    assert.deepEqual([copy.kind, copy.reports_to, copy.project_id, copy.description, copy.role_prompt, copy.network, copy.exhaustion_migration],
      [source.kind, source.reports_to, source.project_id, `Builds ${NAMES[id]}`, 'Write tests first.', 0, 'swap']);
    assert.deepEqual(h.tagsOf('position', copy.id), ['web-ui']);
    assert.deepEqual(h.positionWorkdirs(copy.id).map(grant => grant.path), h.positionWorkdirs(source.id).map(grant => grant.path), 'a person copies extra folders');
    const notice = await detail.locator('.role-notice').textContent();
    if (id !== 'openwatt') {
      assert.equal(copy.codex_sandbox, 'full', 'a company this Serve runs copies Shell access for a human manager');
      assert.doesNotMatch(notice!, /Shell access was not copied/);
    } else {
      assert.equal(copy.codex_sandbox, null, 'a mount with no runtime here may not set Shell access, so the copy inherits it');
      assert.match(notice!, /Shell access was not copied/);
    }
    assert.doesNotMatch(notice!, /folder/);
    assert.equal(await detail.locator('textarea').nth(1).inputValue(), 'Write tests first.', 'the editor shows the copied prompt');
    assert.ok((await listed()).includes('#/roles/api-coder'));
    // The copy is editable straight away.
    await detail.locator('textarea').first().fill('Builds the API');
    await detail.getByRole('button', { name: 'Save', exact: true }).click();
    await detail.getByText(/^Saved/).waitFor();
    assert.equal(h.position('api-coder').description, 'Builds the API');
    assert.equal(h.position('coder').description, `Builds ${NAMES[id]}`);
    pass(`${NAMES[id]}: Clone asks for a title and ID, copies the role's settings within this company's grant rules and opens the copy`);

    // Delete: refusals inline without a dialog, then a confirmed delete of a vacant role.
    await open(id, 'manager', 'Manager');
    await detail.getByRole('button', { name: 'Delete…' }).click();
    await detail.locator('.role-manage .err').filter({ hasText: 'still has an occupant (@operator)' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    await open(id, 'lead', 'Lead');
    await detail.getByRole('button', { name: 'Delete…' }).click();
    await detail.locator('.role-manage .err').filter({ hasText: 'Coder, API coder report to Lead' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    // A refusal from the server stays in the dialog: someone else seated a person after the page loaded.
    await open(id, 'spare', 'Spare');
    h.hire({ handle: 'late', kind: 'human', position: 'spare' });
    await detail.getByRole('button', { name: 'Delete…' }).click();
    let confirm = page.getByRole('dialog', { name: 'Delete Spare?' });
    assert.equal(await confirm.getByRole('button', { name: 'Cancel' }).evaluate(b => b === document.activeElement), true, 'Cancel has focus');
    await confirm.getByRole('button', { name: 'Delete role' }).click();
    await confirm.getByRole('alert').filter({ hasText: 'differ from the expected list' }).waitFor();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    h.unseat(h.staff('late').id, 'spare');
    assert.doesNotThrow(() => h.position('spare'));
    await open(id, 'spare', 'Spare');
    await detail.getByRole('button', { name: 'Delete…' }).click();
    confirm = page.getByRole('dialog', { name: 'Delete Spare?' });
    await confirm.waitFor();
    h.deletePosition(h.staff('operator').id, 'spare', []);
    const replacement = h.definePosition({ slug: 'spare', title: 'Replacement' });
    await confirm.getByRole('button', { name: 'Delete role' }).click();
    await confirm.getByRole('alert').filter({ hasText: 'role has been replaced' }).waitFor();
    assert.equal(h.position('spare').id, replacement.id);
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await page.reload();
    await detail.locator('h1').filter({ hasText: 'Replacement' }).waitFor();
    await detail.getByRole('button', { name: 'Delete…' }).click();
    await page.getByRole('dialog', { name: 'Delete Replacement?' }).getByRole('button', { name: 'Delete role' }).click();
    await page.waitForURL(new RegExp(`/c/${id}/#/roles$`));
    await page.waitForFunction(() => !document.querySelector('.list.tree a[href="#/roles/spare"]'));
    assert.throws(() => h.position('spare'), /No such position/);
    assert.deepEqual(others(id), untouched, 'the other companies are unchanged');
    pass(`${NAMES[id]}: Delete refuses occupied and parent roles inline, shows a server refusal in the dialog, and deletes a vacant role`);
  }
  assert.deepEqual(issues, []);
} catch (error) {
  if (process.env.FAILURE_DIR) await page?.screenshot({ path: join(process.env.FAILURE_DIR, 'roles-clone-delete-failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await web.close();
  bcRun.db.raw.close();
  headcount.h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`roles-clone-delete: ${groups} groups passed`);
