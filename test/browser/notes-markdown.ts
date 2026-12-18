// Authored workflow notes render as compact markdown on the ordinary registered-company page: conversation agenda and
// outcome, personal and role memories (expanded from their tables), a decision's revision note and ticket item outcomes (ordinary and standalone
// ticket views). Generated labels stay plain. Raw HTML stays literal. Desktop and 400px.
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

const root = mkdtempSync(join(tmpdir(), 'headcount-notes-markdown-'));
// Each note has inline code, emphasis, a ref and raw HTML; the block notes also have a list.
const note = (what: string) => `${what} uses \`src/${what}.ts\`, **bold**, T-1 and <b>raw</b>`;
const block = (what: string) => `${note(what)}\n\n- first\n- second`;

try {
  const context = new CompanyContext(join(root, 'headcount'), 'headcount'), h = new Harness(new DB(context));
  h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
  h.definePosition({ slug: 'builder', title: 'Builder', reports_to: 'operator' });
  h.hire({ handle: 'operator', name: 'Operator', kind: 'human', position: 'operator' });
  h.hire({ handle: 'ada', name: 'Ada Builder', kind: 'agent', position: 'builder' });
  h.hire({ handle: 'asker', name: 'Asker', kind: 'human', position: 'builder' });
  const op = h.staff('operator').id, ada = h.staff('ada');
  const ticket = h.createTicket({ by: op, title: 'Notes ticket', label: 'notes' });
  h.updateTicket(ticket, op, { now: 'Status **stays** plain' });
  const item = h.addItem({ on: 'T-' + ticket, by: op, kind: 'check', text: 'Check **text** stays plain' });
  h.setItem(item, op, { state: 'done', outcome: note('outcome') });
  const conv = h.openConversation({ by: op, members: ['ada'], title: 'Notes chat', agenda: note('agenda'), message: 'hello' });
  h.concludeConversation(conv, op, block('summary'));
  h.ctxSet(ada, 'me', 'focus', block('personal'));
  h.ctxSet(ada, 'builder', 'shared', note('role'));
  const asker = h.staff('asker').id;
  const decision = Number(h.askDecision({ by: asker, to: 'operator', working_on: 'Checking markdown in decision revision notes.', why_yours: 'Fixture choice.', situation: 'Disposable fixture.', question: 'Which?', options: ['A', 'B'] }).request.slice(2));
  h.reviseDecision({ by: asker, id: decision, expected_card: h.cardToken(h.request(decision)), note: note('revision'), question: 'Which now?', options: ['A', 'C'] });
  registerCompany(h.db, { name: 'Headcount', owner: 'operator' });

  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, companies: openWebCompanies(h, 'operator', undefined), onListening }); });
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const issues: string[] = [];
    const open = async (width: number, height: number) => {
      const page = await browser.newPage({ viewport: { width, height } });
      page.on('pageerror', error => issues.push(error.message));
      page.on('dialog', dialog => { issues.push('dialog: ' + dialog.message()); void dialog.dismiss(); });
      await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
      return page;
    };
    const landing = await open(1280, 900);
    await landing.goto(web.url + '/');
    await landing.waitForURL(/\/c\/[^/]+\//);
    const base = `${web.url}/c/${/\/c\/([^/]+)\//.exec(new URL(landing.url()).pathname)![1]}/`;
    await landing.close();

    // The rendered note whose code span is `src/<what>.ts`: its code, strong, ref link, literal HTML and list items.
    const rendered = (page: Page, what: string) => page.evaluate(what => {
      const code = [...document.querySelectorAll('.md code')].find(c => c.textContent === `src/${what}.ts`);
      const md = code?.closest('.md');
      if (!md) return null;
      return { inline: md.classList.contains('md-inline'), strong: md.querySelector('strong')?.textContent,
        ref: md.querySelector('a[href="#/tickets/T-1"]')?.textContent, literal: md.textContent!.includes('<b>raw</b>'), raw: !!md.querySelector('b'),
        items: [...md.querySelectorAll('li')].map(li => li.textContent) };
    }, what);
    const expectNote = (seen: Awaited<ReturnType<typeof rendered>>, where: string, list = false) => {
      assert.ok(seen, `${where}: rendered as markdown`);
      assert.equal(seen.strong, 'bold', where); assert.match(seen.ref ?? '', /^T-1/, `${where}: ref stays linked`);
      assert.ok(seen.literal && !seen.raw, `${where}: raw HTML stays literal`);
      assert.deepEqual(seen.items, list ? ['first', 'second'] : [], where);
      assert.equal(seen.inline, !list, `${where}: one paragraph stays inline`);
    };
    const show = async (page: Page, route: string, what: string, memories = false) => {
      await page.goto(base + route);
      if (memories) {
        // Memory tables list key and summary; each body renders when its row is expanded.
        await page.waitForSelector('button[data-memory-key]', { timeout: 10_000 });
        const closed = page.locator('button[data-memory-key][aria-expanded="false"]');
        while (await closed.count()) await closed.first().click();
        await page.waitForFunction(() => [...document.querySelectorAll('[data-memory-detail]')].every(row => row.querySelector('.memory-body')), undefined, { timeout: 10_000 });
      }
      await page.waitForFunction(what => [...document.querySelectorAll('.md code')].some(c => c.textContent === `src/${what}.ts`), what, { timeout: 10_000 });
    };
    // How far any rendered note reaches past the viewport (the notes themselves, not unrelated page chrome).
    const overflow = (page: Page) => page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('.md')].map(n => n.getBoundingClientRect().right - document.documentElement.clientWidth)));

    for (const [width, height] of [[1280, 900], [400, 800]]) {
      const at = (what: string) => `${what} at ${width}px`;
      let page = await open(width, height);
      await show(page, `#/conversations/C-${conv}`, 'agenda');
      expectNote(await rendered(page, 'agenda'), at('conversation agenda'));
      expectNote(await rendered(page, 'summary'), at('conversation outcome'), true);
      assert.ok(await overflow(page) <= 1, at('conversation notes fit the width'));
      await page.close();

      page = await open(width, height);
      await show(page, '#/team/ada/context', 'personal', true);
      expectNote(await rendered(page, 'personal'), at('personal side-context'), true);
      expectNote(await rendered(page, 'role'), at('role side-context on the member page'));
      assert.ok(await overflow(page) <= 1, at('context notes fit the width'));
      await page.close();

      page = await open(width, height);
      await show(page, '#/roles/builder', 'role', true);
      expectNote(await rendered(page, 'role'), at('role side-context on the role page'));
      await page.close();

      page = await open(width, height);
      await show(page, '#/decisions', 'revision');
      expectNote(await rendered(page, 'revision'), at('decision revision note'));
      await page.close();

      page = await open(width, height);
      await show(page, `#/tickets/T-${ticket}`, 'outcome');
      expectNote(await rendered(page, 'outcome'), at('item outcome, ordinary ticket view'));
      const plain = await page.evaluate(() => ({ now: document.querySelector('.tk .now')?.textContent, item: document.querySelector('.tk .item .txt')?.textContent,
        bold: !!document.querySelector('.tk .now strong, .tk .item .txt strong') }));
      assert.deepEqual(plain, { now: 'Status **stays** plain', item: 'Check **text** stays plain', bold: false }, at('now line and item text stay plain'));
      assert.ok(await overflow(page) <= 1, at('ticket notes fit the width'));

      // Standalone ticket view (src/web/tickets.js) mounted over the same company API.
      const standalone = await page.evaluate(async ({ ticket, api }) => {
        const asset = '/assets/tickets.js'; // browser-side URL, not a Node module
        const { createTicketsView } = await import(asset);
        const sidebarHost = document.createElement('div'), detailHost = document.createElement('div');
        document.body.append(sidebarHost, detailHost);
        const view = createTicketsView({ sidebarHost, detailHost, context: { companyId: 'headcount' }, api: async (path: string) => (await fetch(api + path)).json(),
          tool: async () => ({}), reportOutcome: () => {} });
        await view.navigate({ ticketId: 'T-' + ticket, includeClosed: false });
        for (let n = 0; n < 100 && !detailHost.querySelector('.ticket-outcome'); n++) await new Promise(r => setTimeout(r, 50));
        const out = detailHost.querySelector('.ticket-outcome');
        const result = { code: out?.querySelector('.md-inline code')?.textContent, strong: out?.querySelector('strong')?.textContent,
          ref: out?.querySelector('a[href="#/tickets/T-1"]')?.textContent, raw: !!out?.querySelector('b'), literal: !!out?.textContent?.includes('<b>raw</b>') };
        view.dispose(); sidebarHost.remove(); detailHost.remove();
        return result;
      }, { ticket, api: new URL(base).pathname.replace(/^\/c\//, '/api/company/') });
      assert.deepEqual(standalone, { code: 'src/outcome.ts', strong: 'bold', ref: 'T-1', raw: false, literal: true }, at('item outcome, standalone ticket view'));
      await page.close();
    }
    assert.deepEqual(issues, [], 'page errors or dialogs');
    console.log('PASS compact markdown in conversation agenda/outcome, personal and role side-context, decision revision note and item outcomes (ordinary + standalone ticket views); now line and item text stay plain; raw HTML literal; desktop and 400px');
  } finally { await browser.close(); await web.close(); h.db.raw.close(); }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
