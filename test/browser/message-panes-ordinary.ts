// T-302: side-by-side message panes in the ordinary registered-company entry (C-839), in Chromium over the real
// index and server. Disposable homes only: no Host, provider, probe or child execution.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page, Route } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';
import { callTool } from '../../src/tools.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-t302-panes-'));
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

function home(dir: string, register: boolean) {
  const context = new CompanyContext(join(root, dir), dir), h = new Harness(new DB(context));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  for (const [handle, name, kind] of [['operator', 'Operator', 'human'], ['alex', 'Alex Peer', 'human'], ['bea', 'Bea Peer', 'agent']] as const)
    h.hire({ handle, name, kind, position: 'manager' });
  const alex = h.staff('alex').id, bea = h.staff('bea').id;
  // C-1: DM alex↔operator. C-2: DM bea↔operator. C-3: group chat.
  callTool({ h, staffId: alex }, 'conv_open', { members: ['operator'], message: 'alex says hello' });
  callTool({ h, staffId: bea }, 'conv_open', { members: ['operator'], message: 'bea says hello' });
  callTool({ h, staffId: alex }, 'conv_open', { members: ['operator', 'bea'], title: 'Planning', message: 'group planning message' });
  if (register) registerCompany(h.db, { name: 'Headcount', owner: 'operator' });
  return h;
}
async function listen(h: Harness, companies?: ReturnType<typeof openWebCompanies>) {
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, companies, onListening }); });
  return web;
}
const messages = (h: Harness, conv: number) => h.db.all<{ body: string }>('SELECT body FROM messages WHERE conversation_id=? ORDER BY id', conv).map(m => m.body);

const h = home('headcount', true);
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const issues: string[] = [], consoleLines: string[] = [];
let page!: Page;
try {
  const web = await listen(h, openWebCompanies(h, 'operator', undefined));
  const posts: string[] = [], reads: string[] = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', error => issues.push(error.message));
  page.on('console', message => consoleLines.push(`${message.type()}: ${message.text()}`));
  page.on('requestfailed', request => consoleLines.push(`requestfailed: ${request.method()} ${new URL(request.url()).pathname} ${request.failure()?.errorText}`));
  page.on('response', async response => {
    if (response.status() < 400) return;
    let body = ''; try { body = (await response.text()).slice(0, 500); } catch {}
    consoleLines.push(`response ${response.status()}: ${response.request().method()} ${new URL(response.url()).pathname} ${body}`);
  });
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST') posts.push(path); else if (path.startsWith('/api/')) reads.push(path);
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
  // T-305: hold the entry's first state read so a member page is shown before the panes can install (S.me unknown),
  // the order a fast hash navigation after load can produce. Its "Open beside" must still appear once state arrives.
  let releaseState!: () => void;
  const stateHeld = new Promise<void>(ok => { releaseState = ok; });
  const firstState = page.waitForRequest('**/api/company/*/state');
  await page.route('**/api/company/*/state', async (route: Route) => { await stateHeld; await route.continue(); }, { times: 1 });
  await page.goto(web.url + '/');
  await page.waitForURL(/\/c\/[^/]+\//);
  const company = /\/c\/([^/]+)\//.exec(new URL(page.url()).pathname)![1];
  const base = `${web.url}/c/${company}/`, api = `/api/company/${company}/`;
  const paneHost = page.locator('#message-pane-host');
  const pane = (title: string) => page.locator('.message-pane').filter({ has: page.locator('.message-pane-title', { hasText: title }) });
  const titles = () => page.locator('.message-pane-title').allTextContents();

  {
    // Canonical routes keep their single views; "Open beside" is an explicit, separate gesture.
    await firstState;
    await page.goto(base + '#/team/alex/activity');
    const beside = page.locator('.tabs .open-beside');
    await page.locator('.tabs').getByText('Activity').waitFor();   // member page shown while state is still held
    assert.equal(await beside.count(), 0, 'no panes before state arrives');
    releaseState();
    await beside.waitFor({ timeout: 10_000 });
    assert.equal(await paneHost.isHidden(), true, 'Activity does not show panes');
    assert.equal(await beside.getAttribute('href'), '#/team/alex/pane');
    await page.goto(base + '#/team/alex/chat');   // a human's Chat tab stays the single view
    await page.locator('.chat textarea').waitFor();
    assert.equal(await paneHost.isHidden(), true);
    await beside.click();
    await page.waitForURL(/#\/team\/alex\/pane$/);
    await pane('Alex Peer').getByText('alex says hello').waitFor();
    assert.equal(await paneHost.isVisible(), true);
    assert.equal(await page.locator('#view-host').isHidden(), true);
    // Second pane from an agent's People row menu, without leaving the panes. An agent's legacy Chat link still maps to Activity.
    await page.goto(base + '#/team/bea/chat');
    await page.waitForURL(/#\/team\/bea\/activity$/);
    assert.equal(await paneHost.isHidden(), true);
    await page.goto(base + '#/team/alex/pane');
    await pane('Alex Peer').getByText('alex says hello').waitFor();
    await page.getByRole('button', { name: 'Actions for Bea Peer' }).click();
    await page.getByRole('menuitem', { name: /^Open beside/ }).click();
    await page.waitForURL(/#\/team\/bea\/pane$/);
    await pane('Bea Peer').getByText('bea says hello').waitFor();
    // Third from the canonical conversation detail, which keeps Invite/Tags/Conclude.
    await page.goto(base + '#/conversations/C-3');
    await page.getByRole('button', { name: 'Conclude' }).waitFor();
    await page.locator('.open-beside').click();
    await page.waitForURL(/#\/conversations\/C-3\/pane$/);
    await pane('C-3').getByText('group planning message').waitFor();
    assert.deepEqual(await titles(), ['Alex Peer', 'Bea Peer', 'C-3']);
    const boxes = await Promise.all(['Alex Peer', 'Bea Peer', 'C-3'].map(t => pane(t).boundingBox()));
    assert.ok(boxes.every(Boolean) && boxes[0]!.x < boxes[1]!.x && boxes[1]!.x < boxes[2]!.x, 'three panes side by side');
    assert.ok(boxes.every(b => b!.width >= 280));
    // The pane links back to the canonical view.
    assert.equal(await pane('C-3').locator('.message-pane-details').getAttribute('href'), '#/conversations/C-3');
    // Re-opening an open destination focuses it instead of duplicating it.
    await page.goto(base + '#/team/alex/pane');
    assert.deepEqual(await titles(), ['Alex Peer', 'Bea Peer', 'C-3']);
    assert.equal(await page.locator('.message-pane-tabs [aria-selected="true"]').textContent(), 'Alex Peer');
    pass('canonical routes unchanged; Open beside from Activity, People menu and conversation detail shows three simultaneous panes');
  }
  {
    // Keyboard alternatives for arrange, resize and focus.
    const move = pane('C-3').getByRole('button', { name: 'Move left' });
    await move.focus(); await page.keyboard.press('Enter');
    assert.deepEqual(await titles(), ['Alex Peer', 'C-3', 'Bea Peer']);
    await pane('C-3').getByRole('button', { name: 'Move left' }).focus(); await page.keyboard.press('Space');
    assert.deepEqual(await titles(), ['C-3', 'Alex Peer', 'Bea Peer']);
    const before = (await pane('C-3').boundingBox())!.width;
    const size = pane('C-3').getByRole('slider', { name: 'Width of C-3' });
    await size.focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
    assert.equal(await size.inputValue(), '2');
    assert.equal(await pane('C-3').evaluate(n => (n as HTMLElement).style.flexGrow), '2');
    assert.ok((await pane('C-3').boundingBox())!.width > before, 'resize widens the pane');
    await page.locator('.message-pane-tabs').getByRole('tab', { name: 'Bea Peer' }).focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.message-pane-tabs [aria-selected="true"]').textContent(), 'Bea Peer');
    assert.equal(await pane('Bea Peer').locator('textarea').evaluate(n => n === document.activeElement), true, 'tab focuses the pane composer');
    pass('keyboard: Move left by Enter/Space, width slider by arrows, tab selection focuses the composer');
  }
  {
    // Sends go to each pane's own destination; drafts share the existing composers' company keys.
    await pane('Alex Peer').locator('textarea').fill('to alex from pane');
    const { id } = await (await page.request.get(web.url + '/api/auth/me')).json();
    const key = `serve-user:${id}:harness:company:${company}:draft:dm:alex`;
    assert.equal(await page.evaluate(k => localStorage.getItem(k), key), 'to alex from pane');
    await pane('C-3').locator('textarea').fill('to group from pane');
    await pane('Alex Peer').locator('textarea').press('Enter');
    await pane('Alex Peer').getByText('to alex from pane').waitFor();
    assert.deepEqual(messages(h, 1).slice(-1), ['to alex from pane']);
    assert.equal(await pane('Alex Peer').locator('textarea').inputValue(), '');
    assert.equal(await pane('C-3').locator('textarea').inputValue(), 'to group from pane', 'another pane keeps its draft');
    assert.ok(posts.includes(api + 'tool/conv_post'));
    assert.ok(!posts.some(p => p.startsWith('/api/companies/')), 'ordinary journalled tool route only');
    // The canonical detail composer shows the same draft.
    await page.goto(base + '#/conversations/C-3');
    const detailBox = page.locator('.chat textarea');
    await detailBox.waitFor();
    assert.equal(await detailBox.inputValue(), 'to group from pane');
    pass('per-destination sends; the pane draft is shared with the canonical composer');
  }
  {
    // A delayed pane success must not clear newer text another composer wrote to the same key.
    await page.goto(base + '#/conversations/C-3/pane');
    let release!: () => void, reached!: () => void;
    const held = new Promise<void>(ok => { release = ok; }), arrived = new Promise<void>(ok => { reached = ok; });
    await page.route(`**${api}tool/conv_post`, async (route: Route) => { const response = await route.fetch(); reached(); await held; await route.fulfill({ response }).catch(() => {}); });
    await pane('C-3').locator('textarea').press('Enter');
    await arrived;
    await page.goto(base + '#/conversations/C-3');
    const detailBox = page.locator('.chat textarea');
    await detailBox.waitFor();
    await detailBox.fill('newer text from detail');
    release();
    const { id } = await (await page.request.get(web.url + '/api/auth/me')).json();
    const key = `serve-user:${id}:harness:company:${company}:draft:conv:C-3`;
    await page.waitForFunction(k => localStorage.getItem(k) === 'newer text from detail' && !document.querySelector('.write-unknowns .card'), key);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(k => localStorage.getItem(k), key), 'newer text from detail');
    await page.unroute(`**${api}tool/conv_post`);
    assert.deepEqual(messages(h, 3).slice(-1), ['to group from pane']);
    await page.goto(base + '#/conversations/C-3/pane');
    await page.waitForFunction(() => [...document.querySelectorAll('.message-pane textarea')].some(n => (n as HTMLTextAreaElement).value === 'newer text from detail'));
    pass('delayed pane acknowledgement keeps newer text from the detail composer; the pane adopts it on return');
  }
  {
    // Stale-response isolation: a late read for a closed pane never paints, and other panes keep their own data.
    let release!: () => void, reached!: () => void;
    const held = new Promise<void>(ok => { release = ok; }), arrived = new Promise<void>(ok => { reached = ok; });
    let holdOne = true;
    await page.route(`**${api}conversation/C-2`, async (route: Route) => {
      if (!holdOne) return route.continue();
      holdOne = false;
      const response = await route.fetch(), body = await response.json();
      body.messages = [{ author: '@bea', body: 'STALE LATE REPLY', created_at: new Date().toISOString() }];
      reached(); await held;
      await route.fulfill({ response, json: body }).catch(() => {});
    });
    await page.goto(base + '#/team/alex/activity');   // panes hidden: their reads stop
    await page.goto(base + '#/team/bea/pane');        // re-mount: Bea's next C-2 read is held
    await arrived;
    await pane('Bea Peer').getByRole('button', { name: 'Close' }).click();
    assert.deepEqual(await titles(), ['C-3', 'Alex Peer']);
    release();
    await page.waitForTimeout(400);
    assert.equal(await page.getByText('STALE LATE REPLY').count(), 0, 'closed pane reply is dropped');
    await pane('Alex Peer').getByText('to alex from pane').waitFor();
    await page.unroute(`**${api}conversation/C-2`);
    pass('late reply for a closed pane is dropped; remaining panes keep their own transcripts');
  }
  {
    // Unknown outcomes: the composer locks on its own journal entry; Check opens the captured destination; only
    // dismissing that exact entry unlocks it; nothing is resent.
    // The URL still names Bea's closed pane: the People menu's Open beside re-opens it without a hash change.
    assert.match(page.url(), /#\/team\/bea\/pane$/);
    await page.getByRole('button', { name: 'Actions for Bea Peer' }).click();
    await page.getByRole('menuitem', { name: /^Open beside/ }).click();
    await pane('Bea Peer').getByText('bea says hello').waitFor();
    const malformed = async (route: Route) => { await route.fetch(); await route.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":tr' }).catch(() => {}); };
    await page.route(`**${api}tool/conv_post`, malformed);
    const sent = posts.length;
    await pane('Bea Peer').locator('textarea').fill('bea unknown');
    await pane('Bea Peer').locator('textarea').press('Enter');
    await pane('Bea Peer').locator('.message-journal').waitFor();
    await pane('C-3').locator('textarea').fill('group unknown');
    await pane('C-3').locator('textarea').press('Enter');
    await pane('C-3').locator('.message-journal').waitFor();
    await page.unroute(`**${api}tool/conv_post`);
    assert.equal(await pane('Bea Peer').getByRole('button', { name: 'Send' }).isDisabled(), true);
    assert.equal(await pane('C-3').getByRole('button', { name: 'Send' }).isDisabled(), true);
    // Check opens the canonical view, never a pane route that depends on free capacity.
    assert.equal(await pane('Bea Peer').getByRole('link', { name: 'Check' }).getAttribute('href'), `/c/${company}/#/team/bea/activity`);
    assert.equal(await pane('C-3').getByRole('link', { name: 'Check' }).getAttribute('href'), `/c/${company}/#/conversations/C-3`);
    assert.equal(await page.locator('.write-unknowns .card').count(), 2);
    // Reload: the locks come back from the durable journal, not page memory.
    await page.reload();
    await pane('Bea Peer').locator('.message-journal').waitFor();
    assert.equal(await pane('Bea Peer').getByRole('button', { name: 'Send' }).isDisabled(), true, 'locked after reload');
    await page.goto(base + '#/conversations/C-3/pane');
    await pane('C-3').locator('.message-journal').waitFor();
    assert.equal(await pane('C-3').getByRole('button', { name: 'Send' }).isDisabled(), true, 'reopened pane locked after reload');
    assert.match(await pane('C-3').locator('.err').textContent() ?? '', /Outcome unknown: conv_post C-3/);
    // Close C-3 and fill all four slots: Check still reaches C-3, and its canonical composer refuses a resend.
    await pane('C-3').getByRole('button', { name: 'Close' }).click();
    for (const route of ['#/team/alex/pane', '#/conversations/C-1/pane', '#/conversations/C-2/pane']) await page.goto(base + route);
    await page.locator('.message-pane').nth(3).waitFor();
    assert.equal(await page.locator('.message-pane').count(), 4);
    const card3 = page.locator('.write-unknowns .card').filter({ hasText: 'conv_post C-3' });
    assert.equal(await card3.getByRole('link', { name: /^Check in / }).getAttribute('href'), `/c/${company}/#/conversations/C-3`);
    await card3.getByRole('link', { name: /^Check in / }).click();
    await page.waitForURL(/#\/conversations\/C-3$/);
    await page.getByRole('button', { name: 'Conclude' }).waitFor();
    await page.getByText('group unknown').first().waitFor();   // the applied write is visible for checking
    const detailBox = page.locator('.chat textarea');
    await detailBox.fill('resend attempt');
    await detailBox.press('Enter');
    await page.getByText(/earlier send to this chat has an unknown outcome/).waitFor();
    assert.equal(posts.length - sent, 2, 'Check and the canonical composer never resend');
    // Dismissing Bea's journal row on the global card unlocks Bea only.
    await page.goto(base + '#/team/bea/pane');
    await page.locator('.write-unknowns .card').filter({ hasText: 'conv_post C-2' }).getByRole('button', { name: 'Dismiss' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.write-unknowns .card').length === 1);
    await pane('Bea Peer').locator('.message-journal').waitFor({ state: 'hidden' });
    assert.equal(await pane('Bea Peer').getByRole('button', { name: 'Send' }).isDisabled(), false);
    // C-3's pane (re-opened after freeing a slot) stays locked until its own Dismiss removes exactly its entry.
    await pane('Alex Peer').getByRole('button', { name: 'Close' }).click();
    await page.goto(base + '#/conversations/C-3/pane');
    await pane('C-3').locator('.message-journal').waitFor();
    assert.equal(await pane('C-3').getByRole('button', { name: 'Send' }).isDisabled(), true, 'another entry stays locked');
    await pane('C-3').locator('.message-journal').getByRole('button', { name: 'Dismiss' }).click();
    await page.waitForFunction(() => !document.querySelector('.write-unknowns .card'));
    assert.equal(await pane('C-3').getByRole('button', { name: 'Send' }).isDisabled(), false);
    assert.equal(posts.length - sent, 2, 'each write sent once; Check and Dismiss never resend');
    assert.deepEqual(messages(h, 2).slice(-1), ['bea unknown']);
    assert.deepEqual(messages(h, 3).slice(-1), ['group unknown']);
    // Lost acknowledgement across a page unload: applied once, locked on the next page until dismissed.
    await pane('C-3').locator('textarea').fill('sent then unloaded');
    let reached!: () => void;
    const arrived = new Promise<void>(ok => { reached = ok; });
    await page.route(`**${api}tool/conv_post`, async (route: Route) => { await route.fetch(); reached(); /* the acknowledgement never returns */ });
    const before = posts.length;
    await pane('C-3').locator('textarea').press('Enter');
    await arrived;
    await page.goto(base + '#/team/bea/activity');
    await page.reload();
    await page.unroute(`**${api}tool/conv_post`);
    await page.locator('.write-unknowns .card').filter({ hasText: 'conv_post C-3' }).waitFor();
    await page.getByRole('link', { name: '@operator', exact: true }).waitFor();
    await page.goto(base + '#/conversations/C-3/pane');
    await pane('C-3').locator('.message-journal').waitFor();
    assert.equal(await pane('C-3').getByRole('button', { name: 'Send' }).isDisabled(), true, 'lost acknowledgement stays locked after unload');
    await pane('C-3').locator('.message-journal').getByRole('button', { name: 'Dismiss' }).click();
    await page.waitForFunction(() => !document.querySelector('.write-unknowns .card'));
    assert.equal(await pane('C-3').getByRole('button', { name: 'Send' }).isDisabled(), false);
    assert.equal(posts.length - before, 1, 'sent once across the unload');
    assert.deepEqual(messages(h, 3).slice(-1), ['sent then unloaded']);
    await pane('C-3').locator('textarea').fill('');
    pass('unknown outcome locks per journal entry and survives reload or a lost acknowledgement; Check reaches the canonical view at the pane limit; exact Dismiss unlocks; no resend');
  }
  {
    // Narrow layout: one pane visible at a time, tab switching and 44px targets, no slider.
    await page.setViewportSize({ width: 400, height: 900 });
    await page.goto(base + '#/team/bea/pane');
    await pane('Bea Peer').locator('textarea').waitFor();
    await page.goto(base + '#/conversations/C-3/pane');
    await pane('C-3').locator('textarea').waitFor();
    const visible = async () => (await Promise.all((await page.locator('.message-pane').all()).map(n => n.isVisible()))).filter(Boolean).length;
    assert.equal(await visible(), 1);
    const tab = page.locator('.message-pane-tabs').getByRole('tab', { name: 'Bea Peer' });
    assert.ok((await tab.boundingBox())!.height >= 44);
    await tab.click();
    await pane('Bea Peer').locator('textarea').waitFor();
    assert.equal(await visible(), 1);
    assert.equal(await pane('Bea Peer').getByRole('slider').isHidden(), true);
    for (const name of ['Move left', 'Move right', 'Close']) assert.ok((await pane('Bea Peer').getByRole('button', { name }).boundingBox())!.height >= 44);
    await page.setViewportSize({ width: 1280, height: 900 });
    pass('narrow: one pane at a time, 44px tab and arrange controls, slider hidden');
  }
  {
    // Takeover by an explicit injected context disposes ordinary panes and stops their reads. The real entry is served
    // with a test-only exposure of its existing injection seam.
    await page.route(`**/c/${company}/`, async (route: Route) => {
      const response = await route.fetch();
      const html = (await response.text()).replace('void startCompanies()', 'window.__t302Entry={setInjectedContext};void startCompanies()');
      await route.fulfill({ response, body: html });
    });
    await page.goto(base + '#/team/alex/pane');
    await page.reload();   // a hash-only goto would not reload the document
    await pane('Alex Peer').locator('textarea').waitFor();
    assert.equal(await page.evaluate(() => typeof (window as any).__t302Entry?.setInjectedContext), 'function');
    // Stale origin: a pane send in flight across the takeover completes once at its captured destination only.
    let release!: () => void, reached!: () => void;
    const held = new Promise<void>(ok => { release = ok; }), arrived = new Promise<void>(ok => { reached = ok; });
    await page.route(`**${api}tool/conv_post`, async (route: Route) => { const response = await route.fetch(); reached(); await held; await route.fulfill({ response }).catch(() => {}); });
    const sent = posts.length;
    await pane('Alex Peer').locator('textarea').fill('in flight across takeover');
    await pane('Alex Peer').locator('textarea').press('Enter');
    await arrived;
    await page.evaluate(() => (window as any).__t302Entry.setInjectedContext(null));
    release();
    await page.waitForTimeout(500);
    await page.unroute(`**${api}tool/conv_post`);
    assert.equal(posts.length - sent, 1, 'sent once, never replayed');
    assert.deepEqual(messages(h, 1).slice(-1), ['in flight across takeover']);
    assert.equal(await page.getByText('in flight across takeover').count(), 0, 'nothing painted after takeover');
    assert.equal(await page.locator('.write-unknowns .card').count(), 0, 'acknowledged, not left unknown');
    assert.equal(await page.locator('.message-pane').count(), 0);
    assert.equal(await paneHost.isHidden(), true);
    const after = reads.length;
    await page.waitForTimeout(3000);
    assert.equal(reads.slice(after).filter(p => p.includes('/conversation/') || p.includes('/staff/')).length, 0, 'no pane reads after takeover');
    await page.unroute(`**/c/${company}/`);
    pass('injected takeover disposes ordinary panes, stops their reads, and an in-flight send completes once at its origin');
  }
  assert.deepEqual(issues, []);
  await context.close(); await web.close();

  {
    // The unregistered legacy page and an unknown /pane route keep their existing single views.
    const legacy = home('legacy', false);
    const lw = await listen(legacy);
    const lc = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await lc.newPage();
    const legacyIssues: string[] = [];
    page.on('pageerror', error => legacyIssues.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === lw.url ? route.continue() : route.abort());
    await page.goto(lw.url + '/#/team/alex/pane');
    await page.waitForURL(/\/#\/team\/alex\/activity$/);
    await page.locator('.tabs').waitFor();
    assert.equal(new URL(page.url()).pathname, '/');
    assert.equal(await page.locator('.open-beside').count(), 0);
    assert.equal(await page.locator('#message-pane-host').isHidden(), true);
    await page.goto(lw.url + '/#/conversations/C-3/pane');
    await page.waitForURL(/\/#\/conversations\/C-3$/);
    await page.getByRole('button', { name: 'Conclude' }).waitFor();
    assert.equal(await page.locator('.message-pane').count(), 0);
    assert.deepEqual(legacyIssues, []);
    await lc.close(); await lw.close(); legacy.db.raw.close();
    pass('legacy unregistered page: no panes, /pane routes fall back to the canonical single views');
  }
} catch (error) {
  const shot = join(process.env.FAILURE_DIR || root, 'message-panes-ordinary-failure.png');
  try { await page?.screenshot({ path: shot, fullPage: true }); console.error(`screenshot: ${shot}`); } catch {}
  try {
    console.error('page state:', JSON.stringify(await page?.evaluate(() => ({
      url: location.href, title: document.title, bodyClass: document.body.className,
      tabs: document.querySelector('.tabs')?.outerHTML ?? null,
      view: (document.querySelector('#view-host') as HTMLElement | null)?.innerText?.slice(0, 2000) ?? null,
    })), null, 1));
  } catch (e) { console.error('page state unavailable:', e); }
  console.error('console:', consoleLines.join('\n'));
  console.error('page errors:', issues.join('\n'));
  throw error;
} finally {
  await browser.close();
}
h.db.raw.close();
rmSync(root, { recursive: true, force: true, maxRetries: 5 });
console.log(`PASS message-panes-ordinary browser ${groups} groups`);
