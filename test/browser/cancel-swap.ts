// A queued model swap can be withdrawn from the model dialog and from the session view.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'harness-cancel-swap-browser-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
try {
  const { Harness } = await import('../../src/harness.ts');
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  const h = new Harness();
  try {
    h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
    const operator = h.hire({ handle: 'operator', kind: 'human', position: 'operator' });
    const claude = h.defineAccount({ name: 'anthropic', provider: 'claude' });
    const model = 'claude-opus-fixture', other = 'claude-sonnet-fixture';
    h.setAccountUsage(claude.id, { ok: true, checked_at: new Date().toISOString(), windows: [], default_model: model,
      models: [{ id: model }, { id: other }] });
    h.definePosition({ slug: 'worker', title: 'Worker' });
    const agent = h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
    h.setStaff(agent.handle, { model, account: claude.name });
    const sid = h.queuePrompt(agent.id, 'Fixture turn');
    const pending = () => h.switchState(h.session(sid)).pending;

    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, onListening }); });
    try {
      const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());

        // The model dialog offers the cancel while a swap waits.
        h.requestSwitch(operator.id, sid, { model: other, account: claude.name });
        await page.goto(web.url + '/#/team/worker/settings');
        await page.locator('.model-action').click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText('A model swap is already queued for the next turn.').waitFor();
        await dialog.getByRole('button', { name: 'Cancel queued swap' }).click();
        await dialog.getByText(/Cancelled S-\d+'s pending swap to claude-sonnet-fixture on anthropic/).waitFor();
        assert.equal(pending(), undefined);
        assert.equal(await dialog.getByRole('button', { name: 'Cancel queued swap' }).count(), 0);
        await dialog.getByRole('button', { name: 'Close' }).click();

        // The session view shows the queued swap with its own Cancel button.
        h.requestSwitch(operator.id, sid, { model: other, account: claude.name });
        await page.goto(web.url + '/#/team/worker/session');
        const queued = page.getByText(`Switches to ${other} on anthropic at its next turn.`);
        await queued.waitFor();
        await page.getByRole('button', { name: 'Cancel swap', exact: true }).click();
        await queued.waitFor({ state: 'detached' });
        assert.equal(pending(), undefined);
        assert.equal(await page.getByRole('button', { name: 'Cancel swap', exact: true }).count(), 0);

        // A refusal is shown beside the button: here the swap is withdrawn elsewhere just as the click is sent.
        h.requestSwitch(operator.id, sid, { model: other, account: claude.name });
        await page.reload();
        await queued.waitFor();
        await page.route('**/tool/session_switch', async route => { h.setSwitchState(sid, {}); await route.continue(); });
        await page.getByRole('button', { name: 'Cancel swap', exact: true }).click();
        await page.getByText(/has no pending model swap to cancel/).waitFor();
        assert.deepEqual(errors, []);
        console.log('PASS queued swap cancelled from the model dialog and the session view; a refusal is shown');
      } finally { await browser.close(); }
    } finally { await web.close(); }
  } finally { h.db.raw.close(); }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
