// T-314: message permalinks in the ordinary registered-company entry, in Chromium over the real index and server.
// Disposable home only: no Host, provider or child execution.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';

for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const root = mkdtempSync(join(tmpdir(), 'headcount-t314-links-'));
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

const h = new Harness(new DB(new CompanyContext(join(root, 'headcount'), 'headcount')));
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
for (const handle of ['operator', 'alex']) h.hire({ handle, kind: 'human', position: 'manager' });
const operator = h.staff('operator').id, alex = h.staff('alex').id;
const conv = h.openConversation({ by: operator, members: ['alex'], title: 'Long history' });
const other = h.openConversation({ by: operator, members: ['alex'], title: 'Other chat' });
for (let i = 1; i <= 260; i++) h.post(conv, i % 2 ? operator : alex, `post number ${i}`);
h.post(other, alex, 'elsewhere');
const ids = h.db.all<{ id: number }>('SELECT id FROM messages WHERE conversation_id=? ORDER BY id', conv).map(r => r.id);
const target = ids[19];   // "post number 20": older than the latest 200-message page
const foreign = h.db.get<{ id: number }>('SELECT id FROM messages WHERE conversation_id=?', other)!.id;
registerCompany(h.db, { name: 'Headcount', owner: 'operator' });

let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, companies: openWebCompanies(h, 'operator', undefined), onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const issues: string[] = [];
try {
  for (const [width, height] of [[1280, 900], [400, 800]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 760 });
    // Record what Copy link writes; headless clipboard permissions vary by platform.
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).__copied = text; } } });
    });
    const page: Page = await context.newPage();
    page.on('pageerror', error => issues.push(error.message));
    page.on('dialog', dialog => { issues.push('dialog: ' + dialog.message()); void dialog.dismiss(); });
    await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());

    // The operator is a member with unread messages: opening a permalink must not mark them read.
    const unreadFrom = ids[5];
    const marker = () => h.db.get<{ n: number }>('SELECT last_read_id n FROM conversation_members WHERE conversation_id=? AND staff_id=?', conv, operator)!.n;
    h.db.run('UPDATE conversation_members SET last_read_id=? WHERE conversation_id=? AND staff_id=?', unreadFrom, conv, operator);
    // An unqualified deep link resolves to the registered company and keeps the post route.
    await page.goto(`${web.url}/#/conversations/C-${conv}/message/${target}`);
    await page.waitForURL(/\/c\/[^/]+\//);
    const company = /\/c\/([^/]+)\//.exec(new URL(page.url()).pathname)![1];
    const highlighted = page.locator('.msg.target');
    await highlighted.waitFor({ timeout: 15_000 });
    assert.match(await highlighted.locator('.text').innerText(), /^post number 20$/);
    const shown = await page.locator('.chat .msg').count();
    assert.equal(shown, 20 + 50, 'the 19 older posts that exist, the post, and 50 newer');
    assert.match(await page.locator('.focus-bar').first().innerText(), new RegExp(`Showing message ${target}`));
    assert.match(await page.locator('.focus-bar').last().innerText(), /Newer messages are not shown/);
    const inView = await highlighted.evaluate(node => {
      const box = node.getBoundingClientRect(), pane = node.closest('.msgs')!.getBoundingClientRect();
      return box.bottom > pane.top && box.top < pane.bottom;
    });
    assert.ok(inView, 'the linked post is scrolled into view');
    // Polling keeps the centered window even when newer posts arrive.
    const newer = `a newer post while reading at ${width}px`;
    h.post(conv, alex, newer);
    await page.waitForTimeout(3200);
    assert.equal(await page.locator('.msg.target').count(), 1, 'the window survives polling');
    assert.equal(await page.locator('.chat .msg', { hasText: newer }).count(), 0, 'it does not jump to the latest');
    assert.equal(marker(), unreadFrom, 'opening and polling a permalink leaves the unread marker alone');
    pass(`${width}px: unqualified permalink → company page, bounded window around an older post, highlighted and in view, stable across polling, unread marker kept`);

    // Copy link gives the canonical company-qualified URL, usable by touch at narrow widths.
    const copy = page.locator(`.msg[data-message-id="${ids[24]}"] .msg-link`);
    if (width < 760) {
      const size = await copy.boundingBox();
      assert.ok(size && size.height >= 44 && size.width >= 44, 'a 44px touch target');
      await copy.tap();
    } else await copy.click();
    await page.waitForFunction(() => (window as any).__copied);
    const copied = await page.evaluate(() => (window as any).__copied);
    assert.equal(copied, `${web.url}/c/${encodeURIComponent(company)}/#/conversations/C-${conv}/message/${ids[24]}`);
    assert.equal(await copy.innerText(), 'Copied');
    // The copied link opens that post.
    await page.goto(copied);
    await page.locator('.msg.target').waitFor();
    assert.match(await page.locator('.msg.target .text').innerText(), /^post number 25$/);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `no horizontal overflow at ${width}px (${overflow})`);
    pass(`${width}px: Copy link writes /c/<company>/#/conversations/C-n/message/<id> and that link reopens the post`);

    // Show latest returns to the ordinary latest page; a late centered response cannot replace it.
    await page.locator('.focus-bar a', { hasText: 'Show latest messages' }).first().click();
    await page.waitForURL(new RegExp(`#/conversations/C-${conv}$`));
    await page.locator('.chat .msg', { hasText: newer }).waitFor();
    await page.waitForTimeout(3200);
    assert.equal(await page.locator('.msg.target').count(), 0);
    assert.equal(await page.locator('.focus-bar').count(), 0);
    assert.equal(await page.locator('.chat .msg').count(), 200, 'the latest page as before');
    pass(`${width}px: Show latest returns to the unchanged latest page and stays there`);

    assert.ok(marker() > unreadFrom, 'the ordinary latest view still marks messages read');
    // Missing targets: a post from another conversation and a malformed ID show a notice, never a transcript, and read nothing.
    h.db.run('UPDATE conversation_members SET last_read_id=? WHERE conversation_id=? AND staff_id=?', unreadFrom, conv, operator);
    for (const [hash, why] of [[`#/conversations/C-${conv}/message/${foreign}`, new RegExp(`Message ${foreign} is not in C-${conv}`)],
      [`#/conversations/C-${conv}/message/abc`, /not name a valid message ID/]] as const) {
      await page.evaluate(next => { location.hash = next; }, hash);
      const notice = page.locator('.chat .focus-bar[role="status"]');
      await notice.waitFor();
      assert.match(await notice.innerText(), why);
      assert.equal(await page.locator('.chat .msg').count(), 0, 'no transcript for a missing target');
      assert.equal(await notice.locator('a').getAttribute('href'), `#/conversations/C-${conv}`);
      await page.waitForTimeout(2800);
      assert.equal(marker(), unreadFrom, `a missing target leaves the unread marker alone (${hash})`);
    }
    pass(`${width}px: a post from another conversation or a malformed ID gets a clear notice and a way to the latest messages`);

    // C-n:m in message text links to the post.
    if (width === 1280) {
      h.post(other, alex, `see C-${conv}:${target} for the background, and C-${conv} generally`);
      await page.evaluate(next => { location.hash = next; }, `#/conversations/C-${other}`);
      const ref = page.locator(`.chat a[href="#/conversations/C-${conv}/message/${target}"]`);
      await ref.waitFor();
      assert.equal(await ref.innerText(), `C-${conv}:${target}`);
      assert.equal(await page.locator(`.chat a[href="#/conversations/C-${conv}"]`).count(), 1, 'a bare C-n still links the conversation');
      await ref.click();
      await page.locator('.msg.target').waitFor();
      assert.match(await page.locator('.msg.target .text').innerText(), /^post number 20$/);
      pass('C-n:m in message text links to that post');
    }
    await context.close();
  }
  assert.deepEqual(issues, [], 'page errors or dialogs');
} finally {
  await browser.close();
  await web.close();
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
