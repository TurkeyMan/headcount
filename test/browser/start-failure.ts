// T-222: the agent page's "cannot start" banner follows the polled state in place: absent → failure → changed reason → cleared,
// without rebuilding the page (the chat draft and focus survive), and a page navigated away from never shows another agent's banner.
// Same Playwright Chromium layer as web-boot; a real Harness, Host (no sessions run) and Serve.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { seedModelCatalog } from '../fixtures/model-catalog.ts';

const home = mkdtempSync(join(tmpdir(), 'headcount-start-failure-'));
process.env.HARNESS_HOME = home;
try {
  const { DB } = await import('../../src/db.ts');
  const { Harness } = await import('../../src/harness.ts');
  const { Host } = await import('../../src/host.ts');
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  const h = new Harness(new DB(join(home, 'harness.db')));
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
  host['usageDue'] = Infinity;
  host['clockDue'] = Infinity;
  try {
    h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
    h.definePosition({ slug: 'pool', title: 'Pool', kind: 'worker' });
    const op = h.hire({ handle: 'op', name: 'Operator fixture', kind: 'human', position: 'operator' });
    const cid = h.hire({ handle: 'cid', name: 'Cid', kind: 'agent', position: 'pool' });
    h.hire({ handle: 'ada', name: 'Ada', kind: 'agent', position: 'pool' });
    // A message the host cannot start cid for, with whatever model cid is set to now.
    const failWith = (model: string) => {
      h.setStaff('cid', { model });
      h.openConversation({ by: op.id, members: ['cid'], message: `Please start (${model})` });
      host.tick();
      assert.equal(h.activeSession(cid.id), undefined);
      const reason = h.staff('cid').start_error;
      assert.ok(reason?.includes(model), `the failure is recorded with its model: ${reason}`);
      return reason!;
    };
    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'op', port: 0, onListening }); });
    const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const issues: string[] = [];
      page.on('pageerror', error => issues.push(error.message));
      await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
      await page.goto(web.url + '/#/team/cid/chat');
      await page.getByRole('heading', { name: 'Cid', exact: true }).waitFor({ timeout: 10_000 });
      const bar = page.locator('[data-startbar="cid"]');
      assert.equal(await bar.count(), 1, 'the agent page mounts the banner slot');
      assert.equal(await bar.isVisible(), false, 'a startable agent shows no banner');

      // A draft in progress, with focus in the composer: the banner's updates must not disturb either.
      const box = page.locator('#main textarea, main textarea').filter({ visible: true }).first();
      await box.click();
      await box.fill('half-written reply');
      const focused = () => box.evaluate(node => node === document.activeElement);
      const keep = async (when: string) => {
        assert.equal(await box.inputValue(), 'half-written reply', `the draft survives ${when}`);
        assert.ok(await focused(), `focus stays in the composer ${when}`);
      };

      // absent → failure: the next state poll shows it without reopening the page
      const first = failWith('model-nobody-serves');
      await page.waitForFunction(text => { const b = document.querySelector('[data-startbar="cid"]') as HTMLElement | null;
        return !!b && !b.hidden && b.textContent!.includes(text); }, first, { timeout: 10_000 });
      assert.match(await bar.innerText(), /The host cannot start Cid/);
      await keep('a failure appearing');

      // changed reason: replaced in place
      const second = failWith('another-unserved-model');
      assert.notEqual(second, first);
      await page.waitForFunction(text => document.querySelector('[data-startbar="cid"]')?.textContent?.includes(text), second, { timeout: 10_000 });
      assert.ok(!(await bar.innerText()).includes(first), 'the old reason is gone');
      await keep('the reason changing');

      // cleared: a usable setting lets the kept messages start a session, and the banner goes
      h.setStaff('cid', { model: 'claude-opus-5-5' });
      host.tick();
      assert.ok(h.activeSession(cid.id), 'the kept message starts cid');
      assert.equal(h.staff('cid').start_error, null);
      await page.waitForFunction(() => (document.querySelector('[data-startbar="cid"]') as HTMLElement | null)?.hidden === true, null, { timeout: 10_000 });
      await keep('the failure clearing');

      // Navigation guard: on another member's page, cid's failure never shows; back on cid's page, the fresh one does.
      await page.goto(web.url + '/#/team/ada/chat');
      await page.getByRole('heading', { name: 'Ada', exact: true }).waitFor({ timeout: 10_000 });
      h.db.run("UPDATE sessions SET status='failed', ended_at=? WHERE staff_id=?", new Date().toISOString(), cid.id);
      const third = failWith('third-unserved-model');
      await page.waitForTimeout(3_500);   // at least one state poll while on ada's page
      assert.equal(await page.locator('[data-startbar="cid"]').count(), 0, "cid's banner is not on ada's page");
      assert.equal(await page.locator('[data-startbar="ada"]').isVisible(), false, 'ada shows no failure');
      await page.goto(web.url + '/#/team/cid/chat');
      await page.locator('[data-startbar="cid"]').filter({ hasText: third }).waitFor({ timeout: 10_000 });
      assert.deepEqual(issues, [], 'no page errors');
      console.log('PASS agent-page start banner: absent → failure → changed → cleared in place, draft and focus kept, navigation guarded');
    } finally {
      await browser.close();
      await web.close();
    }
  } finally {
    h.db.raw.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
