// T-311: the Accounts page shows a Gemini account's models and its unavailable usage, the register form keeps Gemini to an API key
// variable, and the role account/model chooser never offers it. Same Playwright Chromium layer as web-boot; disposable home, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { seedModelCatalog } from '../fixtures/model-catalog.ts';

const home = mkdtempSync(join(tmpdir(), 'headcount-gemini-accounts-'));
process.env.HARNESS_HOME = home;
try {
  const { DB } = await import('../../src/db.ts');
  const { Harness } = await import('../../src/harness.ts');
  const { GEMINI_UNAVAILABLE } = await import('../../src/accounts.ts');
  const { startWeb } = await import('../../src/web.ts');
  const h = new Harness(new DB(join(home, 'harness.db')));
  h.ensureDefaultAccounts();
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
  h.definePosition({ slug: 'pool', title: 'Pool', kind: 'worker' });
  h.hire({ handle: 'op', name: 'Operator fixture', kind: 'human', position: 'operator' });
  const gemini = h.defineAccount({ name: 'gemini-a', provider: 'gemini', value: 'GEMINI_KEY_FIXTURE' });
  // The reading a successful Gemini probe stores (test/gemini-accounts.ts covers the probe itself).
  h.setAccountUsage(gemini.id, { ok: true, checked_at: new Date().toISOString(), plan: 'Gemini API key', windows: [], unavailable: GEMINI_UNAVAILABLE,
    models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }, { id: 'gemini-3-flash', name: 'Gemini 3 Flash' }], note: 'Model list only.' });

  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'op', port: 0, onListening }); });
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const issues: string[] = [];
    page.on('pageerror', error => issues.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
    // Refreshing would call the stubbed-out provider: refuse it, the page must still render.
    await page.route('**/api/accounts/refresh', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));

    // ── account detail: models listed, usage unavailable with reasons, not offered for sessions ──
    await page.goto(web.url + '/#/accounts/gemini-a');
    await page.getByRole('heading', { name: 'gemini-a', exact: true }).waitFor({ timeout: 10_000 });
    const detail = page.locator('.detail');
    const text = await detail.innerText();
    assert.match(text, /Gemini · API key from the environment/);
    assert.match(text, /Models: gemini-3-pro, gemini-3-flash/);
    for (const label of ['Quota', 'Credit balance', 'Token usage']) assert.match(text, new RegExp(`${label}\\s*Unavailable`), `${label} shown unavailable`);
    assert.doesNotMatch(text, /\b0(\.0)?%/, 'unknown usage is never shown as zero');
    assert.doesNotMatch(text, /No plan limits reported/);
    assert.match(text, /not offered for roles, people or workers/);
    // the list row and sidebar say "usage unavailable", not "no plan limits"
    const row = page.locator('a.row', { hasText: 'gemini-a' }).first();
    assert.match(await row.innerText(), /Gemini \(models and usage only\)/);
    assert.match(await row.innerText(), /usage unavailable/);
    await page.waitForFunction(() => document.getElementById('limits')?.textContent?.includes('usage unavailable'), null, { timeout: 10_000 });
    // an existing Gemini account cannot be switched to a runtime provider in the form
    const providerSelect = detail.locator('select').first();
    assert.equal(await providerSelect.isDisabled(), true);

    // ── register form: choosing Gemini forces the API key variable and hides the default model ──
    await page.goto(web.url + '/#/accounts/new');
    await page.getByRole('heading', { name: 'Register an account' }).waitFor({ timeout: 10_000 });
    const [provider, kind] = [detail.locator('select').nth(0), detail.locator('select').nth(1)];
    await provider.selectOption('gemini');
    assert.equal(await kind.inputValue(), 'api_key_env');
    assert.equal(await kind.locator('option[value="config_dir"]').isDisabled(), true);
    assert.equal(await page.getByLabel('Default model').isVisible(), false, 'no default model for Gemini');
    assert.match(await detail.innerText(), /Gemini API key from Google AI Studio/);
    await provider.selectOption('claude');
    assert.equal(await kind.locator('option[value="config_dir"]').isDisabled(), false, 'switching back re-enables the other kinds');
    assert.equal(await page.getByLabel('Default model').isVisible(), true);

    // ── role chooser: only runnable accounts and models ──
    await page.goto(web.url + '/#/roles/pool');
    // The chosen-pairs list is empty (and hidden) for this role; the chooser is what offers accounts.
    const summary = page.getByText('Choose account and model', { exact: true });
    await summary.waitFor({ timeout: 10_000 });
    await summary.click();
    const chooser = await page.locator('.role-model-choices').innerText();
    assert.match(chooser, /claude/, 'runnable account offered');
    assert.doesNotMatch(chooser, /gemini/i, 'Gemini account and models not offered');

    assert.deepEqual(issues, [], 'no page errors');
    console.log('PASS Gemini account: models and unavailable usage shown, register form limited, not offered in role chooser');
  } finally { await browser.close(); web.close?.(); }
} finally {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* temp dir */ }
}
