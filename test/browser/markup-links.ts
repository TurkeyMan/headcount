// Text markup links in Chromium over the real index and server: pull requests, tickets, people, paths and URLs become
// links in chat text and in ticket text, whether written in prose or alone in a code span. Message text is untrusted:
// fenced code stays literal, javascript: stays inert, and a ticket id inside a path is part of the path.
// Disposable home only: no Host, provider or live GitHub. Desktop and 400px.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';

for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const root = mkdtempSync(join(tmpdir(), 'headcount-markup-links-'));
const WORKTREE = 'D:\\harness-wt\\T-1-service-riley\\tools\\forge-service\\install.ps1';
const PR = 'https://github.com/acme/widget.js/pull/127';
const CALLBACK = 'http://127.0.0.1:4781/github/callback';

try {
  const h = new Harness(new DB(new CompanyContext(join(root, 'headcount'), 'headcount')));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  for (const [handle, kind] of [['operator', 'human'], ['alex', 'human'], ['bea', 'agent'], ['cy', 'agent']] as const) h.hire({ handle, kind, position: 'manager' });
  const alex = h.staff('alex').id, at = new Date().toISOString();
  // One repository linked to one project, so a pull request number alone is unambiguous.
  h.db.run(`INSERT INTO forge_accounts (id,provider,authority,installation_id,generation,state,updated_at) VALUES (1,'github','github.com','1',1,'ok',?)`, at);
  h.db.run('INSERT INTO forge_account_repositories (account_id,repo_id,name,base) VALUES (?,?,?,?)', 1, '1', 'acme/widget.js', 'main');
  const project = h.defineProject({ by: alex, slug: 'solo', name: 'solo' }).id;
  h.db.run('INSERT INTO forge_project_repositories (project_id,account_id,repo_id,base) VALUES (?,?,?,?)', project, 1, '1', 'main');
  h.createTicket({ by: alex, title: 'Markup ticket', label: 'markup', project: 'solo' });
  h.createTicket({ by: alex, title: 'Second ticket', label: 'second', project: 'solo',
    brief: `Ship \`PR #127\` and \`#127\` and PR #127 with \`src/web/index.html\` and \`T-1\`.`+
      `\nTicket T-1, \`T-1\`, @bea, \`@bea\`, @cy and \`@cy\`; qualified acme/widget.js#127 and \`acme/widget.js#127\` beside src/web/index.html.` });
  // bea has a session; cy has never had one.
  h.db.insert('INSERT INTO sessions(staff_id,status,runtime,model,created_at,updated_at) VALUES (?,?,?,?,?,?)', h.staff('bea').id, 'idle', 'codex', 'fixture-model', at, at);

  const body = [
    'Review PR #127 and `PR #127`; ticket T-1 and `T-1`.',
    'Ping @bea, `@bea`, `@cy` and @alex.',
    `Callback \`${CALLBACK}\`, \`javascript:alert(1)\` stays code and [bad](javascript:alert(1)) is inert.`,
    'Paths: D:\\Code\\harness and tools/forge-service/install.ps1, also `D:\\Code\\harness` and `tools/forge-service/install.ps1`.',
    'Qualified acme/widget.js#127 and `acme/widget.js#127`, beside docs/notes.md.',
    `Worktree ${WORKTREE} belongs to T-1.`,
    'Still working: kb:chat-notes and <img src=x onerror="window.__pwned=1">.',
    '',
    '```',
    'PR #127 T-1 @bea D:\\Code\\harness',
    '```',
  ].join('\n');
  const conv = h.openConversation({ by: alex, members: ['operator'], message: 'first' });
  h.post(conv, alex, body);
  registerCompany(h.db, { name: 'Headcount', owner: 'operator' });

  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, companies: openWebCompanies(h, 'operator', undefined), onListening }); });
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  const issues: string[] = [];
  try {
    const open = async (width: number, height: number) => {
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 760 });
      // Record what a copy writes; headless clipboard permissions vary by platform.
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).__copied = text; } } });
      });
      const page = await context.newPage();
      page.on('pageerror', error => issues.push(error.message));
      page.on('dialog', dialog => { issues.push('dialog: ' + dialog.message()); void dialog.dismiss(); });
      await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
      return page;
    };
    const landing = await open(1280, 900);
    await landing.goto(web.url + '/');
    await landing.waitForURL(/\/c\/[^/]+\//);
    const base = `${web.url}/c/${/\/c\/([^/]+)\//.exec(new URL(landing.url()).pathname)![1]}/`;
    await landing.context().close();

    for (const [width, height] of [[1280, 900], [400, 800]]) {
      const where = `${width}px`;
      const page = await open(width, height);
      await page.goto(base + `#/conversations/C-${conv}`);
      await page.waitForFunction(() => [...document.querySelectorAll('main .msg .text')].some(n => n.textContent!.includes('Review PR')) && !!document.querySelector('main .msg .text a[href^="#/tickets/"]'), null, { timeout: 15_000 });
      const seen = await page.evaluate(() => {
        const text = [...document.querySelectorAll('main .msg .text')].find(n => n.textContent!.includes('Review PR'))!;
        const link = (a: Element) => ({ text: a.textContent, code: a.querySelector(':scope > code')?.textContent ?? null, rel: a.getAttribute('rel'), target: a.getAttribute('target'), title: a.getAttribute('title') });
        const links = (selector: string) => [...text.querySelectorAll(`.md > p ${selector}`)].map(link);
        const fence = text.querySelector('pre')!;
        return {
          pr: links('a[href="https://github.com/acme/widget.js/pull/127"]'),
          ticket: links('a[href="#/tickets/T-1"]'),
          bea: links('a[href="#/team/bea/session"]'), cy: links('a[href="#/team/cy"]'), alex: links('a[href="#/team/alex"]'),
          callback: links('a[href="http://127.0.0.1:4781/github/callback"]'),
          hrefs: [...text.querySelectorAll('a')].map(a => a.getAttribute('href')),
          paths: [...text.querySelectorAll('button.path-ref')].map(b => [b.getAttribute('data-path'), !!b.querySelector('code')]),
          anchorsInPaths: text.querySelectorAll('button.path-ref a, a button.path-ref').length,
          kb: !!text.querySelector('a[href="#/kb/chat-notes"]'),
          fenceText: fence.textContent, fenceInteractive: fence.querySelectorAll('a,button').length,
          literalHtml: text.textContent!.includes('<img src=x onerror="window.__pwned=1">'), injected: text.querySelectorAll('img,script,iframe,[onerror]').length,
          jsCode: [...text.querySelectorAll('code')].some(c => c.textContent === 'javascript:alert(1)' && !c.closest('a')),
          pwned: (window as any).__pwned ?? null, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      // Pull requests: prose and code span, the code face kept inside the link.
      assert.deepEqual(seen.pr.map(l => [l.text, l.code, l.rel, l.target]), [['PR #127', null, 'noopener noreferrer', '_blank'], ['PR #127', 'PR #127', 'noopener noreferrer', '_blank'], ['widget.js#127', null, 'noopener noreferrer', '_blank'], ['widget.js#127', 'widget.js#127', 'noopener noreferrer', '_blank']], where);
      // Tickets: the title is expanded in both forms; the id inside the worktree path is not a ticket link.
      assert.deepEqual(seen.ticket.map(l => [l.text, l.code, l.title]), [['T-1 markup', null, 'T-1 Markup ticket'], ['T-1 markup', 'T-1 markup', 'T-1 Markup ticket'], ['T-1 markup', null, 'T-1 Markup ticket']],
        `${where}: three ticket links, none inside the path`);
      // People: an agent with a session opens it; an agent without one and a human open their page.
      assert.deepEqual(seen.bea.map(l => [l.text, l.code]), [['@bea', null], ['@bea', '@bea']], where);
      assert.deepEqual(seen.cy.map(l => [l.text, l.code]), [['@cy', '@cy']], where);
      assert.deepEqual(seen.alex.map(l => l.text), ['@alex'], where);
      // URLs alone in a code span; anything else stays inert.
      assert.deepEqual(seen.callback.map(l => [l.text, l.code, l.rel, l.target]), [[CALLBACK, CALLBACK, 'noopener noreferrer', '_blank']], where);
      assert.ok(seen.jsCode, `${where}: javascript: in code stays plain code`);
      assert.ok(!seen.hrefs.some(href => /^javascript/i.test(String(href))), `${where}: no javascript: link`);
      // Paths: prose and code, each one copy button; the worktree path is one button.
      assert.deepEqual(seen.paths, [['D:\\Code\\harness', false], ['tools/forge-service/install.ps1', false], ['D:\\Code\\harness', true], ['tools/forge-service/install.ps1', true], ['docs/notes.md', false], [WORKTREE, false]], where);
      assert.equal(seen.anchorsInPaths, 0, where);
      assert.ok(seen.kb, `${where}: kb: refs still link`);
      // A fenced block stays literal.
      assert.equal(seen.fenceText, 'PR #127 T-1 @bea D:\\Code\\harness', where); assert.equal(seen.fenceInteractive, 0, where);
      assert.ok(seen.literalHtml && seen.injected === 0 && seen.pwned === null, `${where}: raw HTML stays text`);
      assert.ok(seen.overflow <= 1, `${where}: no horizontal page overflow (got ${seen.overflow})`);

      // A path copies itself when clicked, and says so.
      const button = page.locator('main .msg .text button.path-ref', { hasText: 'install.ps1' }).last();
      await button.click();
      assert.equal(await page.evaluate(() => (window as any).__copied), WORKTREE, `${where}: the worktree path was copied`);
      await page.waitForFunction(() => !!document.querySelector('main .msg .text button.path-ref.copied'));
      // An @handle opens the person's latest session; one without a session opens their page.
      await page.locator('main .msg .text a[href="#/team/cy"]').first().click();
      await page.waitForURL(/#\/team\/cy(\/activity)?$/);
      await page.goBack();
      await page.locator('main .msg .text a[href="#/team/bea/session"]').first().click();
      await page.waitForURL(/#\/team\/bea\/session$/);
      await page.locator('select[aria-label="Session"]').waitFor({ timeout: 10_000 });

      // Ticket text gets the same links, in the ordinary ticket view and in the standalone view (tickets.js). A bare #127
      // is a pull request there because the project has one repository. Ticket titles and agent sessions are read from
      // the server after first paint, so wait for them before asserting.
      const inspect = () => {
        const text = [...document.querySelectorAll('.md')].find(n => n.textContent!.includes('Ship'))!;
        const kinds = (selector: string) => [...text.querySelectorAll(selector)].map(a => [a.textContent, a.getAttribute('title'), !!a.querySelector(':scope > code')]);
        return { pr: kinds('a[href="https://github.com/acme/widget.js/pull/127"]'), ticket: kinds('a[href="#/tickets/T-1"]'),
          bea: kinds('a[href="#/team/bea/session"]'), cy: kinds('a[href="#/team/cy"]'), beaAll: kinds('a[href^="#/team/bea"]').length,
          path: [...text.querySelectorAll('button.path-ref')].map(b => [b.getAttribute('data-path'), !!b.querySelector('code')]) };
      };
      const ready = () => {
        const text = [...document.querySelectorAll('.md')].find(n => n.textContent!.includes('Ship'));
        return !!text && text.querySelectorAll('a[href="#/tickets/T-1"]').length === 3 && [...text.querySelectorAll('a[href="#/tickets/T-1"]')].every(a => a.textContent === 'T-1 markup')
          && text.querySelectorAll('a[href="#/team/bea/session"]').length === 2;
      };
      const expected = {
        pr: [['PR #127', null, true], ['#127', null, true], ['PR #127', null, false], ['widget.js#127', null, false], ['widget.js#127', null, true]],
        ticket: [['T-1 markup', 'T-1 Markup ticket', true], ['T-1 markup', 'T-1 Markup ticket', false], ['T-1 markup', 'T-1 Markup ticket', true]],
        bea: [['@bea', null, false], ['@bea', null, true]], cy: [['@cy', null, false], ['@cy', null, true]], beaAll: 2,
        path: [['src/web/index.html', true], ['src/web/index.html', false]],
      };
      await page.goto(base + '#/tickets/T-2');
      await page.waitForFunction(ready, null, { timeout: 15_000 });
      assert.deepEqual(await page.evaluate(inspect), expected, `${where}: ordinary ticket view`);
      // A mention in ticket text opens the agent's session, or the person's page when there is no session.
      await page.locator('.md a[href="#/team/cy"]').first().click();
      await page.waitForURL(/#\/team\/cy(\/activity)?$/);
      await page.goBack();
      await page.locator('.md a[href="#/team/bea/session"]').last().click();
      await page.waitForURL(/#\/team\/bea\/session$/);
      await page.locator('select[aria-label="Session"]').waitFor({ timeout: 10_000 });

      await page.goto(base + '#/team/alex/activity');
      await page.evaluate(async api => {
        const asset = '/assets/tickets.js'; // browser-side URL, not a Node module
        const { createTicketsView } = await import(asset);
        const sidebarHost = document.createElement('div'), detailHost = document.createElement('div');
        document.body.append(sidebarHost, detailHost);
        const view = createTicketsView({ sidebarHost, detailHost, context: { companyId: 'headcount' }, api: async (path: string) => (await fetch(api + path)).json(),
          tool: async () => ({}), reportOutcome: () => {} });
        await view.navigate({ ticketId: 'T-2', includeClosed: false });
      }, new URL(base).pathname.replace(/^\/c\//, '/api/company/'));
      await page.waitForFunction(ready, null, { timeout: 15_000 });
      assert.deepEqual(await page.evaluate(inspect), expected, `${where}: standalone ticket view`);
      // The standalone host is not laid out in this page, so activate the link itself.
      await page.locator('.ticket-detail .md a[href="#/team/bea/session"]').first().evaluate(a => (a as HTMLElement).click());
      await page.waitForURL(/#\/team\/bea\/session$/);
      await page.context().close();
    }
    assert.deepEqual(issues, [], 'page errors or dialogs');
    console.log('PASS markup links in chat and ticket text: PR refs, T-nnn with titles, @person session jumps, paths (copy), code-span refs and URLs; fenced code literal, javascript: inert, T-nnn inside a path untouched; desktop and 400px');
  } finally { await browser.close(); await web.close(); h.db.raw.close(); }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
