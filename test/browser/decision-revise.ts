// T-32: an open Decisions view follows revisions and withdrawals made from another session (a second DB connection here),
// keeps the reader's side-chat and typed answer, and a click on a version that changed or was withdrawn in the meantime is
// refused by the server and the card redrawn, never recorded. Served production page, disposable home.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'headcount-decision-revise-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];

try {
  const { Harness } = await import('../../src/harness.ts');
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  const h = new Harness();
  const other = new Harness();   // "another session": its own connection to the same database
  try {
    h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
    h.hire({ handle: 'tester', name: 'Decider', kind: 'human', position: 'operator' });
    h.definePosition({ slug: 'asker', title: 'Asker', reports_to: 'operator' });
    h.hire({ handle: 'asker', name: 'Asker', kind: 'human', position: 'asker' });
    const by = h.staff('asker').id;
    const ask = (question: string, options: string[]) => Number(h.askDecision({ by, to: 'tester', working_on: 'Checking that open decision cards follow revisions.', why_yours: 'Fixture choice.',
      situation: 'Disposable fixture.', question, options }).request.slice(2));
    const revise = (id: number, question: string, options: string[], note: string) =>
      other.reviseDecision({ by, id, expected_card: other.cardToken(other.request(id)), note, question, options });
    const d1 = ask('Which port?', ['Port 3', 'Port 4']);
    const d2 = ask('Keep the old board?', ['Keep', 'Recycle']);
    const d3 = ask('Order spares?', ['Yes', 'No']);

    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'tester', port: 0, onListening }); });
    try {
      const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
      try {
        const issues: string[] = [];
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        page.on('pageerror', error => issues.push(error.message));
        page.on('dialog', dialog => { issues.push('dialog: ' + dialog.message()); void dialog.dismiss(); });
        await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
        await page.goto(web.url + '/#/decisions', { timeout: 15_000 });
        const card = (id: number) => page.locator(`main .card.decision[data-request="D-${id}"]`);
        await card(d3).waitFor({ timeout: 10_000 });

        // 1. Revision from another session while the reader is typing an answer and a side-chat question.
        const before = await card(d1).getAttribute('data-card');
        await card(d1).locator('.side input').fill('side question draft');
        await card(d1).locator(':scope > input').fill('my own words');
        await card(d1).locator(':scope > input').focus();
        await page.evaluate(id => { (document.querySelector(`[data-request="D-${id}"] .side`) as any).__kept = true; }, d1);
        const t0 = Date.now();
        revise(d1, 'Which port, now that port 5 exists?', ['Port 3', 'Port 5'], 'port 5 was added');
        await page.waitForFunction(([id, old]) => document.querySelector(`[data-request="D-${id}"]`)?.getAttribute('data-card') !== old, [d1, before] as const, { timeout: 6_000 });
        const reviseMs = Date.now() - t0;
        const seen = await page.evaluate(id => { const c = document.querySelector(`[data-request="D-${id}"]`)!;
          return { q: [...c.querySelectorAll('.q')].map(q => q.textContent).join('|'), opts: [...c.querySelectorAll('.opts button')].map(b => b.textContent),
            typed: (c.querySelector(':scope > input') as HTMLInputElement).value, focused: document.activeElement === c.querySelector(':scope > input'),
            side: (c.querySelector('.side input') as HTMLInputElement).value, kept: !!(c.querySelector('.side') as any).__kept,
            banner: c.querySelector('[role=status]')?.textContent, revised: c.querySelector('.revised')?.textContent };
        }, d1);
        assert.equal(seen.q, 'Which port, now that port 5 exists?');
        assert.deepEqual(seen.opts, ['aPort 3', 'bPort 5'], 'the old option is gone');
        assert.equal(seen.typed, 'my own words', 'typed answer kept'); assert.ok(seen.focused, 'focus stays in the answer box');
        assert.equal(seen.side, 'side question draft', 'side-chat draft kept'); assert.ok(seen.kept, 'the same side-chat element is kept');
        assert.match(seen.banner ?? '', /changed while you had it open/);
        assert.match(seen.revised ?? '', /Revised[\s\S]*port 5 was added[\s\S]*Previous version[\s\S]*Which port\?[\s\S]*Port 4/);

        // 2. Race: the asker revises between the reader's click and its arrival at the server. The answer is refused, not recorded.
        const answerRoute = (id: number, change: () => void) => page.route('**/api/tool/decision_answer', async route => {
          if (route.request().postDataJSON()?.request === `D-${id}`) change();
          await route.continue();
        });
        await answerRoute(d1, () => revise(d1, 'Which port, given port 5 is slow?', ['Port 3', 'Port 5 (slow)'], 'port 5 is slow'));
        const raced = await card(d1).getAttribute('data-card');
        await card(d1).locator('.opts button').first().click();
        await page.waitForFunction(([id, old]) => document.querySelector(`[data-request="D-${id}"]`)?.getAttribute('data-card') !== old, [d1, raced] as const, { timeout: 6_000 });
        assert.equal(h.request(d1).status, 'open', 'the stale click was not recorded');
        assert.match(await card(d1).locator('[role=status]').textContent() ?? '', /Your answer was not sent: D-\d+ has changed since you read it/);
        assert.equal(await card(d1).locator(':scope > input').inputValue(), 'my own words', 'typed answer survives the refusal');
        await page.unrouteAll({ behavior: 'wait' });
        await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
        const beforeAnswer = await card(d2).elementHandle();
        await card(d1).locator('.opts button').nth(1).click();
        await page.waitForFunction(id => !document.querySelector(`[data-request="D-${id}"]`), d1, { timeout: 6_000 });
        // A successful answer reloads Decisions. Wait for the new view to see d2 open
        // before withdrawing it, since the withdrawal notice depends on that snapshot.
        await page.waitForFunction(node => !node.isConnected, beforeAnswer, { timeout: 6_000 });
        await beforeAnswer.dispose();
        await card(d2).waitFor({ timeout: 6_000 });
        assert.deepEqual([h.request(d1).status, h.request(d1).answer], ['answered', 'b) Port 5 (slow). my own words'], 'the current version is answered');

        // 3. Withdrawal from another session: the card is replaced by a note; nothing can be answered.
        const t1 = Date.now();
        other.withdrawDecision(by, d2);
        await page.locator(`main .card.decision.closed[data-request="D-${d2}"]`).waitFor({ timeout: 6_000 });
        const withdrawMs = Date.now() - t1;
        assert.match(await page.locator(`main [data-request="D-${d2}"]`).textContent() ?? '', /was withdrawn by @asker/);
        assert.equal(await page.locator(`main [data-request="D-${d2}"] button`).count(), 0, 'no answer buttons on a withdrawn card');

        // 4. Race: withdrawn between click and server.
        await answerRoute(d3, () => other.withdrawDecision(by, d3));
        await card(d3).locator('.opts button').first().click();
        await page.locator(`main .card.decision.closed[data-request="D-${d3}"]`).waitFor({ timeout: 6_000 });
        assert.match(await page.locator(`main [data-request="D-${d3}"]`).textContent() ?? '', /Your answer was not sent\. D-\d+ was withdrawn/);
        assert.deepEqual([h.request(d3).status, h.request(d3).answer], ['withdrawn', null]);
        await page.close();

        // 5. Review round 1: a Decisions load that finishes after the reader left must not replace the destination's poll.
        ask('Still open for the navigation check?', ['Yes', 'No']);
        const nav = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        nav.on('pageerror', error => issues.push(error.message));
        await nav.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
        await nav.goto(web.url + '/#/team', { timeout: 15_000 });
        await nav.locator('main').waitFor();
        let release!: () => void; const held = new Promise<void>(r => { release = r; });
        let first = true;
        await nav.route('**/api/tool/decision_list', async route => { if (first) { first = false; await held; } await route.continue(); });
        const calls: [string, number][] = [];
        nav.on('request', r => { const p = new URL(r.url()).pathname; if (p === '/api/tool/decision_list' || p === '/api/stoppages') calls.push([p, Date.now()]); });
        await nav.evaluate(() => { location.hash = '#/decisions'; });
        await nav.waitForFunction(() => document.querySelector('main h1')?.textContent === 'Decisions needed');
        await nav.evaluate(() => { location.hash = '#/stoppages'; });
        await nav.waitForFunction(() => document.querySelector('main h1')?.textContent !== 'Decisions needed');
        await nav.waitForTimeout(300);
        const released = Date.now(); release();
        await nav.waitForTimeout(11_000);
        const after = (p: string) => calls.filter(([q, at]) => q === p && at > released + 100).length;
        assert.equal(after('/api/tool/decision_list'), 0, 'no Decisions poll runs after leaving the view');
        assert.ok(after('/api/stoppages') >= 2, `the destination keeps polling (${after('/api/stoppages')} stoppages reads in 11 s)`);
        assert.equal(await nav.locator('main .card.decision').count(), 0, 'the late load drew nothing');
        await nav.close();

        assert.deepEqual(issues, [], 'page errors or dialogs');
        console.log(`PASS decision cards follow another session's revision (${reviseMs} ms) and withdrawal (${withdrawMs} ms) (2.5 s polling, no push channel); typed answer, focus and side-chat kept; stale and withdrawn clicks refused and redrawn, never recorded; a late Decisions load after navigation neither draws nor replaces the destination poll`);
      } finally { await browser.close(); }
    } finally { await web.close(); }
  } finally { other.db.raw.close(); h.db.raw.close(); }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
