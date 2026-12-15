// T-309: the company-scoped Roles editor binds and clears a role's project through the strict management write path.
// Chromium on the t142 disposable fixture (current source, strictWrites); synthetic grants, no Host or provider.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
// @ts-ignore: untyped .mjs fixture
import { startT142Fixture } from '../t142-fixture.mjs';

const fixture = await startT142Fixture({ backendRoot: fileURLToPath(new URL('../..', import.meta.url)), strictWrites: true });
const openwatt = fixture.homes.get('openwatt'), beautifulcode = fixture.homes.get('beautifulcode');
openwatt.defineProject({ by: openwatt.staff('operator').id, slug: 'other', name: 'OpenWatt other' });
beautifulcode.defineProject({ by: beautifulcode.staff('operator').id, slug: 'bc-only', name: 'BeautifulCode only' });
assert.equal(openwatt.project('other').id, beautifulcode.project('bc-only').id, 'local project IDs collide across companies');
fixture.grant('openwatt', 'role-account-model', JSON.stringify(['same-role', 'second']));
const bound = (h: any) => h.position('same-role').project_id;
const writes = () => fixture.strictGrants.filter((g: any) => g.phase === 'write' && g.command === 'position_define');
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = []; page.on('pageerror', e => errors.push(String(e)));
  const open = async () => {
    await page.goto(fixture.url + '/');
    await page.waitForFunction(() => (window as any).t142?.binding);
    await page.evaluate(() => { location.hash = '#/roles/same-role'; });
    await page.locator('#main .detail h1').filter({ hasText: 'OpenWatt role' }).waitFor();
  };
  const select = page.locator('#main .detail select').filter({ has: page.locator('option', { hasText: 'Company-wide (no project)' }) });
  const save = () => page.getByRole('button', { name: 'Save', exact: true }).click();
  const waitWrites = (n: number) => (async () => { const end = Date.now() + 5000; while (writes().length < n) { if (Date.now() > end) throw Error('write grant not seen'); await new Promise(r => setTimeout(r, 20)); } })();

  await open();
  await select.waitFor();
  assert.equal(await select.isDisabled(), false);
  assert.equal(await select.inputValue(), '');
  assert.deepEqual(await select.locator('option').allInnerTexts(), ['Company-wide (no project)', 'OpenWatt other', 'OpenWatt project']);
  pass('scoped editor lists only the selected company\'s projects from the D65 Projects read');

  let before = writes().length;
  await select.selectOption('other');
  await save(); await waitWrites(before + 1);
  assert.deepEqual(writes().at(-1).project, { from: null, to: { key: 'other', id: 2 } });
  assert.equal(writes().at(-1).company, 'openwatt');
  await page.waitForFunction(() => document.querySelector('.list.tree .role-group[data-project="other"] a[href="#/roles/same-role"]'));
  assert.equal(bound(openwatt), openwatt.project('other').id); assert.equal(bound(beautifulcode), null);
  pass('binding a project sends a directional grant for this company and the list regroups');

  before = writes().length;
  await page.locator('#main .detail h1').filter({ hasText: 'OpenWatt role' }).waitFor();
  await select.selectOption('');
  await save(); await waitWrites(before + 1);
  assert.deepEqual(writes().at(-1).project, { from: { key: 'other', id: 2 }, to: null });
  await page.waitForFunction(() => !document.querySelector('.list.tree .role-group[data-project="other"]'));
  assert.equal(bound(openwatt), null);
  pass('choosing Company-wide sends an explicit clear');

  fixture.setWriteAccess({ write: false });
  await page.locator('#main .detail h1').filter({ hasText: 'OpenWatt role' }).waitFor();
  await select.selectOption('same');
  await save();
  await page.locator('#main .detail .actions').filter({ hasText: 'Write outcome unknown; do not resend' }).waitFor();
  assert.equal(bound(openwatt), null);
  fixture.setWriteAccess({ write: true });
  pass('a refused write grant surfaces through the existing outcome handling and changes nothing');

  openwatt.definePosition({ slug: 'same-role', project: 'same' });
  fixture.grant('openwatt', 'projects', '*', false);
  await open();
  assert.equal(await select.inputValue(), 'same');
  assert.equal(await select.isDisabled(), true);
  before = writes().length;
  await page.locator('#main .detail textarea').first().fill('Rewritten description');
  await save();
  await waitWrites(before + 1);
  assert.ok(!writes().at(-1).fields.includes('project')); assert.ok(!Object.hasOwn(writes().at(-1), 'project'));
  await page.waitForFunction(() => /Saved/.test(document.querySelector('#main .detail')?.textContent ?? ''));
  assert.equal(openwatt.position('same-role').description, 'Rewritten description');
  assert.equal(bound(openwatt), openwatt.project('same').id, 'binding kept');
  pass('refused Projects read: binding read-only and omitted from an unrelated save');

  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await fixture.close();
}
console.log(`roles-project-scoped: ${groups} groups passed`);
