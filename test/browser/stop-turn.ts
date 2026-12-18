// The session view offers Stop turn while a turn runs, shows "Stopping…" until the host has stopped it, and reports a refusal.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'harness-stop-turn-browser-'));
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
    const model = 'claude-opus-fixture';
    h.setAccountUsage(claude.id, { ok: true, checked_at: new Date().toISOString(), windows: [], default_model: model, models: [{ id: model }] });
    h.definePosition({ slug: 'worker', title: 'Worker' });
    const agent = h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
    h.setStaff(agent.handle, { model, account: claude.name });
    const sid = h.queuePrompt(agent.id, 'Fixture turn');
    // No host runs here: the fixture plays its part by setting the session's state directly.
    const set = (status: string) => h.db.run('UPDATE sessions SET status=?, interrupt_by=NULL WHERE id=?', status, sid);
    set('running');

    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, onListening }); });
    try {
      const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());

        await page.goto(web.url + '/#/team/worker/session');
        const stop = page.getByRole('button', { name: 'Stop turn', exact: true });
        await stop.waitFor();
        await stop.click();
        const stopping = page.getByRole('button', { name: 'Stopping…', exact: true });
        await stopping.waitFor();
        assert.equal(await stopping.isDisabled(), true, 'not sent twice');
        await page.getByText(/Stopping S-\d+'s turn/).waitFor();
        assert.equal(h.session(sid).interrupt_by, operator.id, 'the stop is recorded for the host');
        // Reloaded while the host has yet to act, the view still says it is stopping.
        await page.reload();
        await stopping.waitFor();
        // The host stops the turn and the session goes idle: the button goes and the view says so.
        set('idle');
        await page.getByText(/Turn ended\. S-\d+ is idle\./).waitFor();
        assert.equal(await page.getByRole('button', { name: /Stop turn|Stopping…/ }).count(), 0);

        assert.match(await page.locator('select[aria-label="Session"] option:checked').innerText(), /idle/);

        // Not offered when the session is not running.
        await page.reload();
        await page.getByRole('button', { name: 'Send' }).waitFor();
        assert.equal(await stop.count(), 0);

        // A refusal is shown beside the button: here the turn ends just as the click is sent.
        set('running');
        await page.reload();
        await stop.waitFor();
        await page.route('**/tool/session_interrupt', async route => { set('idle'); await route.continue(); });
        await stop.click();
        await page.getByText(/is idle; only a running turn can be stopped/).waitFor();
        assert.equal(h.session(sid).interrupt_by, null);
        assert.deepEqual(errors, []);
        console.log('PASS Stop turn shown while running, "Stopping…" until the session is idle, hidden otherwise; a refusal is shown');
      } finally { await browser.close(); }
    } finally { await web.close(); }
  } finally { h.db.raw.close(); }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
