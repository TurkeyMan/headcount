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
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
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
  // This machine's Antigravity sign-in: runnable, with its exact catalogue. A separate profile lists models only for now.
  const agy = h.defineAccount({ name: 'gem-agy', provider: 'gemini', kind: 'default' });
  h.setAccountUsage(agy.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', effort_levels: ['low', 'high'] }],
    not_applicable: [{ field: 'credits', reason: 'subscription quota. An Antigravity plan has weekly and 5-hour limits, not a credit balance.' }] });
  h.setAccountUsage(h.account('gem-agy-3p').id, { ok: true, checked_at: new Date().toISOString(),
    windows: [{ key: 'gemini:3p-weekly:weekly', label: 'Claude and GPT models: Weekly', used_pct: 0, resets_at: null }],
    models: [{ id: 'claude-opus-fixture', name: 'Claude Opus fixture' }] });
  // One estimated turn on the sign-in, for the account's plan estimate.
  h.hire({ handle: 'gw', kind: 'agent', position: 'pool' });
  const sid = h.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'done',?,?)", h.staff('gw').id, new Date().toISOString(), new Date().toISOString());
  const lid = h.db.insert(`INSERT INTO ledger (session_id,staff_id,runtime,model,account_id,tokens_in,tokens_out,cache_read,at) VALUES (?,?,'gemini','gemini-4-neon',?,100,10,0,?)`, sid, h.staff('gw').id, agy.id, new Date().toISOString());
  const cid = h.db.insert(`INSERT INTO quota_clusters (account_id,account_name,started_at,status,allocation_version) VALUES (?,?,?,'closed','agy-weekly-v1')`, agy.id, agy.name, new Date().toISOString());
  // A fully covered turn that used nothing measurable: a real $0.
  h.db.run(`INSERT INTO quota_estimates (ledger_id,cluster_id,usd,status) VALUES (?,?,0,'estimated')`, lid, cid);
  const profileAcct = h.defineAccount({ name: 'gem-profile', provider: 'gemini', kind: 'config_dir', value: join(home, 'agy-profile') });
  h.setAccountUsage(profileAcct.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] });
  // The real-turn qualification case, on the profile: four partial turns, Gemini conflicted, Claude/GPT measured 0.
  for (let i = 0; i < 4; i++) {
    const l = h.db.insert(`INSERT INTO ledger (session_id,staff_id,runtime,model,account_id,tokens_in,tokens_out,cache_read,at) VALUES (?,?,'gemini','gemini-4-hydrogen',?,9930,25,0,?)`, sid, h.staff('gw').id, profileAcct.id, new Date().toISOString());
    h.db.run(`INSERT INTO quota_estimates (ledger_id,cluster_id,usd,status,reason) VALUES (?,?,0,'partial','measured Claude/GPT; withheld Gemini (conflict)')`, l, cid);
  }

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

    // ── an Antigravity sign-in: no credit balance (not applicable), a plan picker, the estimated plan use ──
    await page.goto(web.url + '/#/accounts/gem-agy');
    await page.getByRole('heading', { name: 'gem-agy', exact: true }).waitFor({ timeout: 10_000 });
    await detail.getByRole('heading', { name: 'Estimated plan use', exact: true }).waitFor();
    let agyText = await detail.innerText();
    assert.match(agyText, /Credit balance\s*Not applicable · subscription quota/);
    assert.doesNotMatch(agyText, /Credit balance\s*Unavailable/);
    assert.match(agyText, /Plan\s*not set/);
    assert.match(agyText, /Estimated plan use[\s\S]*Last week\s*≈\$0(\.0+)?, estimated for 1 of 1 turns/i, 'a fully covered $0');
    const planPicker = page.getByLabel('Google plan');
    assert.equal(await planPicker.isVisible(), true);
    assert.deepEqual(await planPicker.locator('option').allInnerTexts(),
      ['Not set', 'Free · $0/month', 'Google AI Plus · $4.99/month', 'Google AI Pro · $19.99/month', 'Google AI Ultra 5x · $99.99/month', 'Google AI Ultra 20x · $199.99/month', 'Custom monthly price']);
    assert.equal(await page.getByLabel('Custom monthly price in USD').isVisible(), false);
    await planPicker.selectOption('custom');
    await page.getByLabel('Custom monthly price in USD').fill('30');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.waitForFunction(() => /Custom plan \(\$30\.00\/month\)/.test(document.querySelector('.detail')?.textContent ?? ''), null, { timeout: 10_000 });
    assert.deepEqual({ plan: h.account('gem-agy').plan, usd: h.account('gem-agy').plan_usd_month }, { plan: 'custom', usd: 30 });
    await page.getByLabel('Google plan').selectOption('ai-ultra-5x');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.waitForFunction(() => /Google AI Ultra 5x · \$99\.99\/month/.test(document.querySelector('.detail')?.textContent ?? ''), null, { timeout: 10_000 });
    assert.equal(h.account('gem-agy').plan, 'ai-ultra-5x');
    agyText = await detail.innerText();
    assert.match(agyText, /Google AI Ultra 5x/);
    await page.goto(web.url + '/#/accounts/gem-agy-3p');
    await page.getByRole('heading', { name: 'gem-agy-3p', exact: true }).waitFor();
    assert.match(await detail.innerText(), /Claude and GPT quota.*Sign-in and plan from gem-agy/);
    assert.match(await detail.innerText(), /Models: claude-opus-fixture/);
    assert.match(await detail.innerText(), /Google AI Ultra 5x/);
    assert.equal(await page.getByLabel('Google plan').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Remove' }).count(), 0);
    // Partial turns only: the headline is unavailable; the detail names what was measured and what was withheld.
    await page.goto(web.url + '/#/accounts/gem-profile');
    await page.getByRole('heading', { name: 'gem-profile', exact: true }).waitFor({ timeout: 10_000 });
    await detail.getByRole('heading', { name: 'Estimated plan use', exact: true }).waitFor();
    const profileText = await detail.innerText();
    assert.match(profileText, /Last week\s*Estimate unavailable\s*4 partial estimates: measured Claude\/GPT; withheld Gemini \(conflict\); \$0(\.0+)? measured/i);
    assert.match(profileText, /4 with conflicting quota readings/);
    assert.doesNotMatch(profileText, /Last week\s*≈/, 'a partial $0 is never the headline');
    // An API key has no plan.
    await page.goto(web.url + '/#/accounts/gemini-a');
    await page.getByRole('heading', { name: 'gemini-a', exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(await page.getByLabel('Google plan').isVisible(), false);

    // ── register form: a Gemini profile sign-in runs agents; a Gemini API key lists models only, with no default model ──
    await page.goto(web.url + '/#/accounts/new');
    await page.getByRole('heading', { name: 'Register an account' }).waitFor({ timeout: 10_000 });
    const [provider, kind] = [detail.locator('select').nth(0), detail.locator('select').nth(1)];
    await provider.selectOption('gemini');
    await kind.selectOption('default');
    assert.match(await detail.innerText(), /Antigravity CLI \(agy\) with the sign-in this machine already has/);
    assert.equal(await page.getByLabel('Default model').isVisible(), true);
    await kind.selectOption('config_dir');
    assert.match(await detail.innerText(), /For now it lists models and usage only/);
    assert.equal(await page.getByLabel('Default model').isVisible(), false, 'no default model for a profile that runs nothing yet');
    await kind.selectOption('api_key_env');
    assert.equal(await page.getByLabel('Default model').isVisible(), false, 'no default model for a Gemini API key');
    assert.match(await detail.innerText(), /Gemini API key from Google AI Studio[\s\S]*lists models only/);
    await provider.selectOption('claude');
    assert.equal(await page.getByLabel('Default model').isVisible(), true);

    // ── role chooser: only runnable accounts and models; an Antigravity sign-in is runnable, an API key is not ──
    await page.goto(web.url + '/#/roles/pool');
    // The chosen-pairs list is empty (and hidden) for this role; the chooser is what offers accounts.
    const summary = page.getByText('Choose account and model', { exact: true });
    await summary.waitFor({ timeout: 10_000 });
    await summary.click();
    const chooser = await page.locator('.role-model-choices').innerText();
    assert.match(chooser, /claude/, 'runnable account offered');
    assert.match(chooser, /gem-agy/, 'an Antigravity sign-in is offered');
    assert.doesNotMatch(chooser, /gemini-a\b/, 'the API-key account is not offered');
    assert.doesNotMatch(chooser, /gemini-3-pro/, 'nor its catalogue-only models');
    assert.doesNotMatch(chooser, /gem-profile|gemini-4-carbon/, 'a separate agy profile is not offered yet');

    assert.deepEqual(issues, [], 'no page errors');
    console.log('PASS Gemini accounts: API-key models and unavailable usage shown, agy plan picker and not-applicable balance, register form by kind, role chooser offers only agy sign-ins');
  } finally { await browser.close(); web.close?.(); }
} finally {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* temp dir */ }
}
