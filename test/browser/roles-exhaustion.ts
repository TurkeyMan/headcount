// The Roles editor's "When an account runs out" setting: off by default, saved as swap/handover, and left alone by unrelated
// saves. A real browser on a disposable fixture.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const root = mkdtempSync(join(tmpdir(), 'headcount-roles-exhaustion-browser-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('../fixtures/web-authenticated.ts');

const h = new Harness();
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.hire({ handle: 'manu', kind: 'human', position: 'manager' });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });

let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'manu', port: 0, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = []; page.on('pageerror', e => errors.push(String(e)));
  const open = async () => {
    await page.goto(web.url + '/#/roles/coder');
    await page.locator('#main .detail h1').filter({ hasText: 'Coder' }).waitFor();
    return page.getByLabel('When an account runs out');
  };
  const save = async () => {
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForFunction(() => /Saved/.test(document.querySelector('#main .detail')?.textContent ?? ''));
  };

  let select = await open();
  assert.equal(await select.inputValue(), 'off');
  assert.deepEqual(await select.locator('option').allInnerTexts(), ['Wait for the account (default)',
    'Move the session to another account, keeping its history', 'Hand over to a fresh session on another account']);
  assert.equal(await select.isDisabled(), false);
  if (process.env.SCREENSHOT_DIR) {
    await select.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'roles-exhaustion.png') });
  }
  pass('off is the default and the three choices are offered');

  await select.selectOption('handover'); await save();
  assert.equal(h.position('coder').exhaustion_migration, 'handover');
  select = await open();
  assert.equal(await select.inputValue(), 'handover');
  pass('handover is saved and shown again on reload');

  await page.locator('#main .detail textarea').first().fill('Writes code');
  await save();
  assert.equal(h.position('coder').exhaustion_migration, 'handover', 'an unrelated save leaves it alone');
  h.definePosition({ slug: 'coder', exhaustion_migration: 'swap' });
  await page.locator('#main .detail textarea').first().fill('Writes and tests code');
  await save();
  assert.equal(h.position('coder').exhaustion_migration, 'swap', 'an open editor never overwrites a change saved elsewhere');
  pass('only a changed choice is sent');

  select = await open();
  await select.selectOption('off'); await save();
  assert.equal(h.position('coder').exhaustion_migration, null);
  pass('choosing wait returns the role to the default');

  await open();
  let shellAccess = page.getByLabel('Shell access', { exact: true });
  assert.equal(await shellAccess.inputValue(), '');
  assert.equal(await shellAccess.locator('option:checked').innerText(), 'Inherit Headcount default');
  await shellAccess.selectOption('full'); await save();
  assert.equal(h.position('coder').codex_sandbox, 'full');
  await open();
  shellAccess = page.getByLabel('Shell access', { exact: true });
  assert.equal(await shellAccess.inputValue(), 'full');
  await shellAccess.selectOption(''); await save();
  assert.equal(h.position('coder').codex_sandbox, null);
  pass('Codex shell access saves a role override and can reset to inheritance');

  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await web.close();
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`roles-exhaustion: ${groups} groups passed`);
