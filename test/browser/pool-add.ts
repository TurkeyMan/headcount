// The "+" on a worker pool heading: Automatic hires with no account, model or effort saved; an explicit account|model pair (with
// effort where the account reports levels) is saved by one staff_hire and used exactly by the agent's next session, even outside the
// pool's own choices; half a pair is refused in the dialog and nothing is created. Real Harness and Serve, Playwright Chromium.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'headcount-pool-add-'));
process.env.HARNESS_HOME = home;
try {
  const { DB } = await import('../../src/db.ts');
  const { Harness } = await import('../../src/harness.ts');
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  const h = new Harness(new DB(join(home, 'harness.db')));
  const opus = 'claude-opus-5-5', sonnet = 'claude-sonnet-5-5';
  const reading = (models: object[]) => ({ ok: true, checked_at: new Date().toISOString(), default_model: opus, models, windows: [] });
  h.setAccountUsage(h.account('claude').id, reading([{ id: opus, default: true }]));
  const spare = h.defineAccount({ name: 'spare', provider: 'claude' });
  h.setAccountUsage(spare.id, reading([{ id: opus }, { id: sonnet, effort_levels: ['low', 'high'] }]));
  h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
  h.definePosition({ slug: 'pool', title: 'Pool', kind: 'worker', worker_models: [opus] });
  h.hire({ handle: 'op', name: 'Operator fixture', kind: 'human', position: 'operator' });
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'op', port: 0, onListening }); });
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const issues: string[] = [];
    page.on('pageerror', error => issues.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
    await page.goto(web.url + '/#/team');
    const open = async () => {
      await page.getByRole('button', { name: 'Add an agent to the Pool pool' }).click();
      const dialog = page.getByRole('dialog', { name: 'Add an agent to the Pool pool' });
      await dialog.waitFor();
      return { dialog, account: dialog.locator('select').first(), model: dialog.locator('input[list]'), effort: dialog.getByLabel('Reasoning effort') };
    };

    // Automatic: nothing saved.
    let d = await open();
    assert.match(await d.account.locator('option').first().textContent() ?? '', /Automatic/);
    assert.equal(await d.effort.isVisible(), false, 'no effort without an explicit pair');
    // The name box must not be taken for Contact Info or a login by a password manager.
    const nameBox = d.dialog.getByLabel('Name');
    assert.equal(await nameBox.getAttribute('autocomplete'), 'off');
    for (const attribute of ['data-lpignore', 'data-1p-ignore', 'data-bwignore', 'data-nordpass-ignore', 'data-protonpass-ignore'])
      assert.notEqual(await nameBox.getAttribute(attribute), null, attribute);
    assert.equal(await nameBox.getAttribute('data-form-type'), 'other');
    await d.dialog.getByLabel('Name').fill('Ada');
    await d.dialog.getByRole('button', { name: 'Create' }).click();
    await page.waitForURL(/#\/team\/ada/);
    const ada = h.staff('ada');
    assert.deepEqual([ada.account_id, ada.model, ada.effort], [null, null, null], 'Automatic pins nothing');

    // Half a pair: refused in the dialog, nothing created.
    await page.goto(web.url + '/#/team');
    d = await open();
    await d.dialog.getByLabel('Name').fill('Bea');
    await d.account.selectOption('spare');
    await d.dialog.getByRole('button', { name: 'Create' }).click();
    await d.dialog.getByRole('alert').filter({ hasText: 'Choose a model for this account' }).waitFor();
    assert.equal(h.db.get('SELECT 1 FROM staff WHERE handle=?', 'bea'), undefined, 'half a pair creates nothing');

    // Explicit pair outside the pool's list, with effort: saved by the hire and used as chosen.
    await d.model.fill(sonnet);
    await d.effort.waitFor({ state: 'visible' });
    await d.effort.selectOption('high');
    assert.match(await d.dialog.textContent() ?? '', /Uses claude-sonnet-5-5 on spare exactly as chosen/);
    await d.dialog.getByRole('button', { name: 'Create' }).click();
    await page.waitForURL(/#\/team\/bea/);
    const bea = h.staff('bea');
    assert.deepEqual([bea.account_id, bea.model, bea.effort], [spare.id, sonnet, 'high'], 'explicit pair and effort saved on the agent');
    const session = h.session(h.queuePrompt(bea.id, 'Start'));
    assert.deepEqual([session.account_id, session.model], [spare.id, sonnet], 'the next session uses exactly that pair');
    assert.equal(h.switchState(session).explicit, true);
    assert.deepEqual(issues, []);
    console.log('PASS pool add dialog: Automatic pins nothing, half a pair refused, explicit pair and effort saved and used');
  } finally {
    await browser.close();
    await web.close();
    h.db.raw.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
