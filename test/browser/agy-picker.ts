// Antigravity pickers in the page: base models with an effort slider, and one action for a same-sign-in change.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'harness-agy-picker-browser-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
try {
  const { Harness } = await import('../../src/harness.ts');
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  const { parseAgyModels } = await import('../../src/accounts.ts');
  const { recordsFor } = await import('../../src/records.ts');
  const h = new Harness();
  try {
    h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
    h.hire({ handle: 'operator', kind: 'human', position: 'operator' });
    const checked_at = new Date().toISOString();
    const agy = h.defineAccount({ name: 'agy', provider: 'gemini', kind: 'default' });
    h.setAccountUsage(agy.id, { ok: true, checked_at, windows: [], models: parseAgyModels([
      'gemini-4-neon-high\tGemini 4 Neon (High)', 'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)', 'gemini-pro-orchestrator\tOrchestrator (Carbon)'].join('\n')) });
    const claude = h.defineAccount({ name: 'anthropic', provider: 'claude' });
    h.setAccountUsage(claude.id, { ok: true, checked_at, windows: [], models: [{ id: 'claude-opus-fixture' }] });
    const third = h.account('agy-3p');
    h.setAccountUsage(third.id, { ok: true, checked_at, windows: [], models: [{ id: 'claude-sonnet-fixture', effort_levels: ['low', 'high'] }] });
    // A role saved before the collapse keeps its combined ID.
    h.definePosition({ slug: 'worker', title: 'Worker', worker_model_pairs: [{ account_id: agy.id, model: 'gemini-4-neon-high' }] });
    const agent = h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
    const sid = h.queuePrompt(agent.id, 'Fixture turn');
    h.db.run(`UPDATE sessions SET runtime='gemini', account_id=?, model='gemini-4-carbon-medium', sdk_session_id='fixture-acp' WHERE id=?`, agy.id, sid);
    recordsFor(h.context).appendGemini(sid, 'fixture-acp', [{ role: 'user', kind: 'text', text: 'Recorded Gemini prompt' }]);

    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, onListening }); });
    try {
      const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());

        // Roles: the saved combined ID is still listed; the chooser offers base models only, and a base model has a slider.
        await page.goto(web.url + '/#/roles/worker');
        await page.getByText('agy - gemini-4-neon-high', { exact: true }).waitFor();
        await page.getByText('Choose account and model').click();
        await page.locator('.role-model-choices summary', { hasText: /^agy(?:\s|$)/ }).click();
        const listed = await page.getByRole('combobox', { name: 'Models for agy' }).locator('option')
          .evaluateAll(options => options.map(option => option.textContent));
        assert.deepEqual(listed.slice(1).sort(), ['agy - gemini-4-carbon', 'agy - gemini-4-neon', 'agy - gemini-pro-orchestrator']);
        await page.getByRole('combobox', { name: 'Models for agy' }).selectOption({ label: 'agy - gemini-4-neon' });
        await page.getByRole('button', { name: 'Add account and model' }).click();
        const slider = page.getByRole('slider', { name: 'Reasoning effort for agy - gemini-4-neon' });
        await slider.press('End');
        assert.equal(await slider.getAttribute('aria-valuetext'), 'High');
        assert.equal(await page.getByRole('slider').count(), 1, 'combined IDs and orchestrators have no slider');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.getByText(/Effort applies from the next turn/).waitFor();
        assert.deepEqual(h.workerModelPairs(h.position('worker')).map(p => [p.model, p.effort ?? null]),
          [['gemini-4-neon-high', null], ['gemini-4-neon', 'high']]);

        // Change model: same sign-in shows the effort control and a single action.
        await page.goto(web.url + '/#/team/worker/chat');
        await page.locator('.model-action').click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText(/All available models/).click();
        const model = (id: string) => dialog.getByRole('button', { name: new RegExp('(^| · )' + id + ' · ') }).last();
        assert.equal(await dialog.getByRole('button', { name: /gemini-4-neon-high/ }).count(), 0, 'combined ID not offered');
        await model('gemini-4-neon').click();
        const effort = dialog.getByRole('combobox', { name: 'Target reasoning effort' });
        assert.deepEqual(await effort.locator('option').evaluateAll(o => o.map(x => (x as HTMLOptionElement).value)), ['', 'low', 'high']);
        const kept = dialog.getByText('Applies on the next turn in this session. Conversation context is kept.');
        assert.equal(await kept.isVisible(), true);
        assert.equal(await dialog.getByRole('radio', { name: 'Hand over' }).isVisible(), false, 'no swap or handover choice');
        // Outside that path (another runtime) the ordinary choices return.
        await model('claude-opus-fixture').click();
        assert.equal(await dialog.getByRole('radio', { name: 'Hand over' }).isVisible(), true);
        assert.equal(await kept.isVisible(), false);
        await model('claude-sonnet-fixture').click();
        assert.equal(await kept.isVisible(), true);
        assert.equal(await dialog.getByRole('radio', { name: 'Hand over' }).isVisible(), false, 'the other quota account keeps the same session');
        await effort.selectOption('low');
        await dialog.getByRole('button', { name: 'Commit' }).click();
        await dialog.getByRole('button', { name: 'Close' }).waitFor();
        const state = h.switchState(h.session(sid));
        assert.equal(state.pending?.model, 'claude-sonnet-fixture');
        assert.equal(state.pending?.account_id, third.id);
        assert.equal(state.pending?.effort, 'low');
        assert.equal(state.handover, undefined);

        await dialog.getByRole('button', { name: 'Close' }).click();
        h.cancelSwitch(h.staff('operator').id, sid);
        await page.locator('.model-action').click();
        await dialog.getByText(/All available models/).click();
        await model('claude-opus-fixture').click();
        await dialog.getByText(/Messages and tool activity carry over as text/).waitFor();
        await dialog.getByRole('radio', { name: 'Direct swap' }).check();
        await dialog.getByRole('button', { name: 'Commit' }).click();
        await dialog.getByRole('button', { name: 'Close' }).waitFor();
        assert.equal(h.switchState(h.session(sid)).pending?.account_id, claude.id);
        assert.equal(h.switchState(h.session(sid)).handover, undefined);
        assert.deepEqual(errors, []);
        console.log('PASS agy pickers: base models with slider, saved combined ID kept, single same-sign-in action, choices restored');
      } finally { await browser.close(); }
    } finally { await web.close(); }
  } finally { h.db.raw.close(); }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
