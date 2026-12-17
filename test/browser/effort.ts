import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'harness-effort-browser-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
try {
  const { Harness } = await import('../../src/harness.ts');
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  const h = new Harness();
  try {
    h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
    h.hire({ handle: 'operator', kind: 'human', position: 'operator' });
    const claude = h.defineAccount({ name: 'anthropic', provider: 'claude' });
    const codex = h.defineAccount({ name: 'openai', provider: 'codex' });
    const other = h.defineAccount({ name: 'openai-alt', provider: 'codex' });
    const claudeModel = 'claude-opus-fixture', codexModel = 'gpt-fixture', unavailable = 'claude-haiku-fixture';
    const checked_at = new Date().toISOString();
    h.setAccountUsage(claude.id, { ok: true, checked_at, windows: [], default_model: claudeModel,
      models: [{ id: claudeModel, effort_levels: ['low', 'high'] }, { id: unavailable }] });
    h.setAccountUsage(codex.id, { ok: true, checked_at, windows: [],
      models: [{ id: codexModel, effort_levels: ['low', 'xhigh'], default_effort: 'low' }] });
    h.setAccountUsage(other.id, { ok: true, checked_at, windows: [],
      models: [{ id: codexModel, effort_levels: ['medium'] }] });
    h.definePosition({ slug: 'worker', title: 'Worker', worker_model_pairs: [
      { account_id: claude.id, model: claudeModel, effort: 'low' },
      { account_id: codex.id, model: codexModel, effort: 'xhigh' },
    ] });
    const agent = h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
    h.setStaff(agent.handle, { model: claudeModel, account: claude.name });
    const sid = h.queuePrompt(agent.id, 'Fixture turn');

    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, onListening }); });
    try {
      const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());

        await page.goto(web.url + '/#/roles/worker');
        const roleSlider = page.getByRole('slider', { name: 'Reasoning effort for anthropic - ' + claudeModel });
        await roleSlider.waitFor();
        assert.equal(await page.getByRole('slider').count(), 2);
        assert.equal(await roleSlider.getAttribute('aria-valuetext'), 'Low');
        await roleSlider.press('End');
        assert.equal(await roleSlider.getAttribute('aria-valuetext'), 'High');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.getByText(/Effort applies from the next turn/).waitFor();
        assert.deepEqual(h.workerModelPairs(h.position('worker')).map(pair => pair.effort), ['high', 'xhigh']);

        await page.goto(web.url + '/#/team/worker/settings');
        const live = page.getByRole('combobox', { name: 'Session reasoning effort' });
        await live.waitFor();
        assert.match(await live.locator('option:checked').innerText(), /High \(role\)/);
        assert.deepEqual(await live.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['', 'low', 'high']);
        const person = page.getByRole('combobox', { name: 'Reasoning effort', exact: true });
        await person.selectOption('low');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.getByText('Saved.', { exact: true }).waitFor();
        assert.equal(h.staff(agent.id).effort, 'low');
        await live.selectOption('high');
        await page.getByText(/Applies from the next turn.*uncached/).waitFor();
        assert.equal(h.session(sid).effort, 'high');
        assert.equal(h.staff(agent.id).effort, 'low', 'The header changes only the live session.');
        await live.selectOption('');
        await page.waitForFunction(() => document.querySelector('.model-effort option:checked')?.textContent === 'Low (person)');
        assert.equal(h.session(sid).effort, null);
        assert.equal(h.switchState(h.session(sid)).pending, undefined);

        await page.locator('.model-action').click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText(/All available models/).click();
        const model = (id: string) => dialog.getByRole('button', { name: new RegExp('^' + id + ' ·') });
        const target = dialog.getByRole('combobox', { name: 'Target reasoning effort' });
        await model(unavailable).click();
        assert.equal(await target.isVisible(), false);
        await model(codexModel).click();
        await dialog.getByRole('combobox', { name: 'Target account' }).selectOption(other.name);
        assert.deepEqual(await target.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['', 'medium']);
        await target.selectOption('medium');
        assert.equal(h.switchState(h.session(sid)).pending, undefined, 'The dialog is a draft until Commit.');
        await dialog.getByRole('button', { name: 'Commit' }).click();
        await dialog.getByRole('button', { name: 'Close' }).waitFor();
        assert.equal(h.switchState(h.session(sid)).pending?.effort, 'medium');
        h.setSwitchState(sid, {});

        await page.goto(web.url + '/#/team/worker/session');
        await page.getByText('Change model or account…', { exact: true }).click();
        const moveEffort = page.getByRole('combobox', { name: 'Reasoning effort', exact: true });
        await moveEffort.selectOption('high');
        await page.getByRole('button', { name: 'Hand over to a fresh session' }).click();
        await page.getByText(/Asked @worker to hand over/).waitFor();
        assert.equal(h.switchState(h.session(sid)).handover?.effort, 'high');

        // Simulate a refresh that removes the person's effort levels and only one of Codex's levels.
        h.setAccountUsage(claude.id, { ok: true, checked_at, windows: [], default_model: claudeModel,
          models: [{ id: claudeModel }, { id: unavailable }] });
        h.setAccountUsage(codex.id, { ok: true, checked_at, windows: [],
          models: [{ id: codexModel, effort_levels: ['low'] }] });
        h.db.run('UPDATE sessions SET sdk_session_id=? WHERE id=?', 'fixture-session', sid);
        await page.goto(web.url + '/#/team/worker/settings');
        await page.getByText(/Account and model changes apply to the next session.*effort change applies on its next turn/).waitFor();
        assert.equal(await person.locator('option:checked').textContent(), 'Low (unavailable)');
        await person.selectOption('');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.getByText('Saved.', { exact: true }).waitFor();
        assert.equal(h.staff(agent.id).effort, null);

        await page.goto(web.url + '/#/roles/worker');
        await page.getByText('High (unavailable)', { exact: true }).waitFor();
        const codexSlider = page.getByRole('slider', { name: 'Reasoning effort for openai - ' + codexModel });
        assert.equal(await codexSlider.getAttribute('aria-valuetext'), 'Extra high (unavailable)');
        await page.getByRole('button', { name: 'Clear unavailable effort for anthropic - ' + claudeModel }).click();
        await page.getByRole('button', { name: 'Clear unavailable effort for openai - ' + codexModel }).click();
        assert.equal(await codexSlider.getAttribute('aria-valuetext'), 'Runtime default');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.getByText(/Effort applies from the next turn/).waitFor();
        assert.deepEqual(h.workerModelPairs(h.position('worker')).map(pair => pair.effort), [null, null]);
        assert.deepEqual(errors, []);
        console.log('PASS Roles sliders, People settings and next-turn override, account-specific Commit and Session handover');
      } finally { await browser.close(); }
    } finally { await web.close(); }
  } finally { h.db.raw.close(); }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
