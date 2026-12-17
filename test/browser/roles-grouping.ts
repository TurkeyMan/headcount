// T-2: the Roles list groups roles under their project, company-wide roles first, and the editor's Project select
// rebinds a role. A real browser on a disposable fixture.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const root = mkdtempSync(join(tmpdir(), 'headcount-roles-grouping-browser-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('../fixtures/web-authenticated.ts');

const h = new Harness();
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.hire({ handle: 'manu', kind: 'human', position: 'manager' });
const manu = h.staff('manu').id;
h.defineProject({ by: manu, slug: 'web', name: 'Web app' });
h.defineProject({ by: manu, slug: 'api', name: 'API server' });
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker', reports_to: 'manager' });
h.definePosition({ slug: 'web-lead', title: 'Web lead', reports_to: 'manager', project: 'web' });
h.definePosition({ slug: 'web-coder', title: 'Web coder', kind: 'worker', reports_to: 'web-lead', project: 'web' });
h.definePosition({ slug: 'api-coder', title: 'API coder', kind: 'worker', reports_to: 'manager', project: 'api' });

let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'manu', port: 0, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = []; page.on('pageerror', e => errors.push(String(e)));
  const layout = () => page.locator('.list.tree .role-group').evaluateAll(nodes => nodes.map(g => ({
    project: (g as HTMLElement).dataset.project,
    title: g.querySelector('.role-group-title')?.textContent ?? null,
    roles: [...g.querySelectorAll('a')].map(a => [a.getAttribute('href'), parseInt((a as HTMLElement).style.paddingLeft)]),
  })));

  await page.goto(web.url + '/#/roles');
  await page.locator('.list.tree .role-group').first().waitFor();
  assert.deepEqual(await layout(), [
    { project: '', title: 'Company-wide', roles: [['#/roles/manager', 16], ['#/roles/reviewer', 32]] },
    { project: 'api', title: 'API server', roles: [['#/roles/api-coder', 16]] },
    { project: 'web', title: 'Web app', roles: [['#/roles/web-lead', 16], ['#/roles/web-coder', 32]] },
  ]);
  pass('company-wide first, then projects by name; each keeps its reporting tree, cross-group managers start a new tree');

  await page.locator('.list.tree a[href="#/roles/api-coder"]').click();
  await page.locator('#main .detail h1').filter({ hasText: 'API coder' }).waitFor();
  const select = page.locator('#main .detail select').filter({ has: page.locator('option', { hasText: 'Company-wide (no project)' }) });
  assert.equal(await select.inputValue(), 'api');
  assert.deepEqual(await select.locator('option').allInnerTexts(), ['Company-wide (no project)', 'API server', 'Web app']);
  await select.selectOption('web');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.list.tree .role-group[data-project="web"] a[href="#/roles/api-coder"]'));
  assert.equal(h.position('api-coder').project_id, h.project('web').id);
  const after = await layout();
  assert.deepEqual(after.map(g => g.project), ['', 'web'], 'the emptied project group disappears');
  assert.deepEqual(after[1].roles, [['#/roles/web-lead', 16], ['#/roles/web-coder', 32], ['#/roles/api-coder', 16]]);
  pass('editor Project select rebinds the role and the list regroups');

  await select.selectOption('');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.list.tree .role-group[data-project=""] a[href="#/roles/api-coder"]'));
  assert.equal(h.position('api-coder').project_id, null);
  pass('choosing Company-wide clears the binding');

  // a failed project read must not show a bound role as company-wide, nor clear its binding on an unrelated save
  await page.route('**/api/projects', route => route.fulfill({ status: 500, body: 'unavailable' }));
  await page.goto(web.url + '/#/roles/web-lead');
  await page.locator('#main .detail h1').filter({ hasText: 'Web lead' }).waitFor();
  const kept = page.locator('#main .detail select').filter({ has: page.locator('option', { hasText: 'Company-wide (no project)' }) });
  assert.equal(await kept.inputValue(), 'web');
  assert.equal(await kept.isDisabled(), true);
  await page.locator('#main .detail textarea').first().fill('Leads the web app');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.waitForFunction(() => /Saved/.test(document.querySelector('#main .detail')?.textContent ?? ''));
  assert.equal(h.position('web-lead').description, 'Leads the web app');
  assert.equal(h.position('web-lead').project_id, h.project('web').id, 'binding kept');
  await page.unroute('**/api/projects');
  pass('failed project read: binding shown read-only and kept through an unrelated save');

  for (const slug of ['web-lead', 'web-coder', 'api-coder']) h.definePosition({ slug, project: '' });
  await page.goto(web.url + '/#/roles/manager');
  await page.locator('#main .detail h1').filter({ hasText: 'Manager' }).waitFor();
  assert.equal(await page.locator('.list.tree .role-group-title').count(), 0, 'no headings when every role is company-wide');
  pass('with no project bindings the list stays a plain tree');

  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await web.close();
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`roles-grouping: ${groups} groups passed`);
