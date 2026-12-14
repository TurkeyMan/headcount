// Long-form text renders as markdown (src/web/markdown.js) in the served production page: KB article body and
// ticket brief/result. Stored text is untrusted, so raw HTML must stay literal and unsafe link targets must be inert.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'headcount-markdown-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];

const BODY = [
  'Opening paragraph with **bold**, *em*, `code <b>x</b>` and a ref T-1.',
  'Second line of the same paragraph.',
  '',
  '## Section heading',
  '- first item with kb:other-article',
  '- second item',
  '  - nested item',
  '',
  '1. one',
  '2. two',
  '',
  '> quoted',
  '',
  '```ts',
  'const x = "<script>window.__pwned=1</script>";',
  '```',
  '',
  '| Key | Value |',
  '| --- | ---: |',
  '| a | 1 |',
  '',
  '<img src=x onerror="window.__pwned=1"> literal html',
  '',
  '[safe](https://example.com/doc) [bad](javascript:window.__pwned=1) [article](kb:other-article) ![pic](https://example.com/p.png)',
].join('\n');

try {
  const { Harness } = await import('../../src/harness.ts');
  const { startWeb } = await import('../../src/web.ts');
  const h = new Harness();
  try {
    h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
    h.hire({ handle: 'md-tester', name: 'Markdown tester', kind: 'human', position: 'operator' });
    const by = h.staff('md-tester').id;
    h.kbWrite({ by, slug: 'kb:md-article', title: 'Markdown article', body: BODY, tags: ['test'] });
    const ticket = h.createTicket({ by, title: 'Markdown ticket', brief: '## Problem\n- point **one**\n- point two\n\nSee kb:md-article.' });
    h.updateTicket(ticket, by, { result: 'Done in `src/web/markdown.js`, see T-' + ticket + '.' });
    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'md-tester', port: 0, onListening }); });
    try {
      const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
      try {
        const issues: string[] = [];
        for (const [width, height] of [[1280, 900], [400, 800]]) {
          const page = await browser.newPage({ viewport: { width, height } });
          page.on('pageerror', error => issues.push(error.message));
          page.on('dialog', dialog => { issues.push('dialog: ' + dialog.message()); void dialog.dismiss(); });
          await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());

          await page.goto(web.url + '/#/kb/md-article', { timeout: 15_000 });
          const md = page.locator('main .md').first();
          await md.locator('table').waitFor({ timeout: 10_000 });
          const kb = await md.evaluate(root => ({
            strong: root.querySelector('p strong')?.textContent, em: root.querySelector('p em')?.textContent,
            code: root.querySelector('p code')?.textContent, br: !!root.querySelector('p br'),
            ticketLink: root.querySelector('p a[href="#/tickets/T-1"]')?.textContent,
            heading: root.querySelector('h3')?.textContent,
            bullets: [...root.querySelectorAll(':scope > ul > li')].length, nested: root.querySelector('ul li ul li')?.textContent,
            kbLink: root.querySelector('ul a[href="#/kb/other-article"]')?.textContent,
            ordered: [...root.querySelectorAll('ol > li')].map(li => li.textContent),
            quote: root.querySelector('blockquote')?.textContent,
            pre: root.querySelector('pre code')?.textContent, lang: root.querySelector('pre code')?.getAttribute('data-lang'),
            cells: [...root.querySelectorAll('td')].map(td => td.textContent), align: (root.querySelector('td:nth-child(2)') as HTMLElement)?.style.textAlign,
            literal: [...root.querySelectorAll('p')].some(p => p.textContent?.includes('<img src=x onerror=')),
            elements: root.querySelectorAll('script,img,iframe,[onerror]').length,
            links: [...root.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')]),
            pwned: (window as any).__pwned ?? null,
          }));
          assert.equal(kb.strong, 'bold'); assert.equal(kb.em, 'em'); assert.equal(kb.code, 'code <b>x</b>'); assert.ok(kb.br, 'single newline kept as a break');
          assert.equal(kb.ticketLink, 'T-1', 'refs in text stay linked');
          assert.equal(kb.heading, 'Section heading');
          assert.equal(kb.bullets, 2); assert.equal(kb.nested, 'nested item'); assert.equal(kb.kbLink, 'kb:other-article');
          assert.deepEqual(kb.ordered, ['one', 'two']); assert.equal(kb.quote, 'quoted');
          assert.equal(kb.pre, 'const x = "<script>window.__pwned=1</script>";'); assert.equal(kb.lang, 'ts');
          assert.deepEqual(kb.cells, ['a', '1']); assert.equal(kb.align, 'right');
          assert.ok(kb.literal, 'raw HTML is shown as text'); assert.equal(kb.elements, 0, 'no script/img/iframe/handler elements');
          assert.equal(kb.pwned, null, 'no injected script ran');
          const link = (text: string) => kb.links.find(l => l[0] === text);
          assert.deepEqual(link('safe'), ['safe', 'https://example.com/doc', '_blank', 'noopener noreferrer']);
          assert.equal(link('bad'), undefined, 'javascript: link is rendered as plain text');
          assert.equal(link('article')?.[1], '#/kb/other-article');
          assert.equal(link('pic')?.[1], 'https://example.com/p.png', 'images are links, not loaded');
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.ok(overflow <= 1, `no horizontal page overflow at ${width}px (got ${overflow})`);

          await page.goto(web.url + '/#/tickets/T-' + ticket, { timeout: 15_000 });
          const brief = page.locator('.tk .brief .md');
          await brief.waitFor({ timeout: 10_000 });
          const tk = await page.evaluate(() => {
            const b = document.querySelector('.tk .brief .md')!, r = document.querySelector('.tk .result')!;
            return { heading: b.querySelector('h3')?.textContent, items: [...b.querySelectorAll('li')].map(li => li.textContent),
              strong: b.querySelector('li strong')?.textContent, kb: b.querySelector('a[href="#/kb/md-article"]')?.textContent,
              resultInline: !!r.querySelector('span.md-inline code'), resultBlock: !!r.querySelector('div.md'), resultText: r.textContent };
          });
          assert.equal(tk.heading, 'Problem'); assert.deepEqual(tk.items, ['point one', 'point two']); assert.equal(tk.strong, 'one');
          assert.equal(tk.kb, 'kb:md-article');
          assert.ok(tk.resultInline && !tk.resultBlock, 'a one-paragraph result stays inline beside its caption');
          assert.match(tk.resultText ?? '', /Done in src\/web\/markdown\.js, see T-\d+\./);
          await page.close();
        }
        assert.deepEqual(issues, [], 'page errors or dialogs');
        console.log('PASS markdown renders in KB article body and ticket brief/result; raw HTML and javascript: links inert; desktop and 400px');
      } finally { await browser.close(); }
    } finally { await web.close(); }
  } finally { h.db.raw.close(); }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
