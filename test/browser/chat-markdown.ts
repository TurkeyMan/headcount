// Chat messages render as markdown on every chat route of the ordinary registered-company page: the conversation
// detail, a member's Activity chat and a message pane. Message text is untrusted: raw HTML stays literal, unsafe link
// targets stay inert, refs and mentions stay linked, and image markers still open the viewer. Desktop and 400px.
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

const root = mkdtempSync(join(tmpdir(), 'headcount-chat-markdown-'));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const rich = (post: string) => [
  '**Plan** for T-1 with @bea, see kb:chat-notes.',
  '- first *step*',
  '- second `code <b>x</b>`',
  '',
  '<img src=x onerror="window.__pwned=1"> literal html',
  '[bad](javascript:window.__pwned=1) [safe](https://example.com/doc) [notes](kb:chat-notes)',
  `[context](${post}) and bare ${post}`,
].join('\n');

try {
  const context = new CompanyContext(join(root, 'headcount'), 'headcount'), h = new Harness(new DB(context));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  for (const [handle, name, kind] of [['operator', 'Operator', 'human'], ['alex', 'Alex Peer', 'human'], ['bea', 'Bea Peer', 'agent']] as const)
    h.hire({ handle, name, kind, position: 'manager' });
  const alex = h.staff('alex').id;
  h.createTicket({ by: alex, title: 'Chat markdown ticket', label: 'chat md' });
  const conv = h.openConversation({ by: alex, members: ['operator'], message: 'plain line one\nplain line two' });
  const first = h.db.get<{ id: number }>('SELECT MIN(id) AS id FROM messages WHERE conversation_id=?', conv)!.id, post = `C-${conv}:${first}`;
  h.post(conv, alex, rich(post));
  h.post(conv, alex, 'Picture *below*', false, [{ name: 'dot.png', bytes: PNG }]);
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
    for (const [width, height] of [[1280, 900], [400, 800]]) {
      for (const [name, route, scope] of [['conversation detail', `#/conversations/C-${conv}`, 'main'], ['member Activity', '#/team/alex/activity', 'main'],
        ['message pane', `#/conversations/C-${conv}/pane`, '#message-pane-host']] as const) {
        const page = await open(width, height);   // a fresh page per route, so no earlier view can satisfy the wait
        await page.goto(base + route);
        await page.waitForFunction(s => [...document.querySelectorAll(`${s} .msg .text`)].filter(n => !n.closest('[hidden]')).length === 3
          && !!document.querySelector(`${s} .msg .text .md li`), scope, { timeout: 10_000 });
        const seen = await page.evaluate(([scope, postHref]) => {
          const msgs = [...document.querySelectorAll(`${scope} .msg .text`)].filter(n => !n.closest('[hidden]'));
          const find = (needle: string) => msgs.find(m => m.textContent!.includes(needle))!;
          const rich = find('Plan'), plain = find('plain line one'), pic = find('Picture');
          return {
            strong: rich.querySelector('strong')?.textContent, items: [...rich.querySelectorAll('li')].map(li => li.textContent),
            em: rich.querySelector('li em')?.textContent, code: rich.querySelector('li code')?.textContent,
            ticket: [...rich.querySelectorAll('a[href="#/tickets/T-1"]')].map(a => [a.textContent, a.getAttribute('title')]),
            post: [...rich.querySelectorAll(`a[href="${postHref}"]`)].map(a => a.textContent),
            mention: rich.querySelector('a[href="#/team/bea"]')?.textContent, kb: [...rich.querySelectorAll('a[href="#/kb/chat-notes"]')].map(a => a.textContent),
            links: [...rich.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href'), a.getAttribute('rel')]),
            literal: rich.textContent!.includes('<img src=x onerror="window.__pwned=1"> literal html'),
            elements: rich.querySelectorAll('script,img,iframe,[onerror]').length,
            plainBreak: !!plain.querySelector('p br'), plainText: plain.textContent,
            picEm: pic.querySelector('.md em')?.textContent, picMarkerHidden: !pic.textContent!.includes('[image A-'),
            picImg: pic.querySelectorAll('button.att-open > img.att').length,
            pwned: (window as any).__pwned ?? null,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        }, [scope, `#/conversations/C-${conv}/message/${first}`] as const);
        const where = `${name} at ${width}px`;
        assert.equal(seen.strong, 'Plan', where);
        assert.deepEqual(seen.items, ['first step', 'second code <b>x</b>'], where);
        assert.equal(seen.em, 'step', where); assert.equal(seen.code, 'code <b>x</b>', where);
        assert.deepEqual(seen.ticket, [['T-1 chat md', 'T-1 Chat markdown ticket']], `${where}: ticket title enrichment kept`);
        assert.deepEqual(seen.post, ['context', post], `${where}: links to one message stay navigable, as a markdown target and as bare text`);
        assert.equal(seen.mention, '@bea', where); assert.deepEqual(seen.kb, ['kb:chat-notes', 'notes'], where);
        assert.ok(!seen.links.some(l => String(l[1]).startsWith('javascript')), `${where}: javascript: link inert`);
        assert.deepEqual(seen.links.find(l => l[0] === 'safe'), ['safe', 'https://example.com/doc', 'noopener noreferrer'], where);
        assert.ok(seen.literal, `${where}: raw HTML shown as text`); assert.equal(seen.elements, 0, `${where}: no injected elements`);
        assert.ok(seen.plainBreak, `${where}: single newline kept as a line break`);
        assert.equal(seen.plainText, 'plain line oneplain line two', where);
        assert.equal(seen.picEm, 'below', where); assert.ok(seen.picMarkerHidden, where); assert.equal(seen.picImg, 1, `${where}: image marker is an image`);
        assert.equal(seen.pwned, null, where); assert.ok(seen.overflow <= 1, `${where}: no horizontal page overflow (got ${seen.overflow})`);

        await page.locator(`${scope} button.att-open`).first().click();
        await page.locator('dialog.image-viewer[open]').waitFor({ timeout: 5_000 });
        await page.keyboard.press('Escape');
        await page.locator('dialog.image-viewer').waitFor({ state: 'detached', timeout: 5_000 });
        if (name === 'conversation detail') {   // the markdown link opens the centered one-post view
          await page.locator(`${scope} .msg .md a`, { hasText: 'context' }).click();
          await page.waitForURL(new RegExp(`#/conversations/C-${conv}/message/${first}$`));
          await page.locator('.msg.target', { hasText: 'plain line one' }).waitFor({ timeout: 10_000 });
        }
        await page.close();
      }
    }
    assert.deepEqual(issues, [], 'page errors or dialogs');
    console.log('PASS chat markdown on conversation detail, member Activity and message pane: formatting, refs, titles, one-post links, mentions, images and viewer; raw HTML and javascript: inert; desktop and 400px');
  } finally { await browser.close(); await web.close(); h.db.raw.close(); }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
