// Exercise the production index and server in a disposable Chromium context.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { APIRequestContext } from 'playwright';
import { init, parse } from 'es-module-lexer';

await init;

function moduleReferences(source: string, url: string) {
  const [imports] = parse(source, url);
  return imports.flatMap(entry => {
    if (!entry.specifier || (entry.type === 'dynamic' && entry.glob)) return [];
    return [entry.specifier];
  });
}

async function checkScriptGraph(request: APIRequestContext, documentUrl: string, scripts: { src: string; text: string }[]) {
  const origin = new URL(documentUrl).origin;
  const seen = new Set<string>();
  async function check(reference: string, from: string) {
    const url = new URL(reference, from);
    assert.equal(url.origin, origin, 'Unexpected external script: ' + url.href);
    url.hash = '';
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const response = await request.get(url.href, { maxRedirects: 0, timeout: 5_000 });
    assert.equal(response.status(), 200, 'Script ' + url.pathname + ' referenced by ' + from);
    assert.match(response.headers()['content-type'] ?? '', /(?:javascript|ecmascript)/i, url.href);
    for (const child of moduleReferences(await response.text(), url.href)) await check(child, url.href);
  }
  for (const script of scripts) {
    if (script.src) await check(script.src, documentUrl);
    else for (const reference of moduleReferences(script.text, documentUrl)) await check(reference, documentUrl);
  }
  assert.ok(seen.size > 0, 'Expected the real web application script graph');
  return seen.size;
}

const home = mkdtempSync(join(tmpdir(), 'headcount-web-boot-'));
process.env.HARNESS_HOME = home;
try {
  const { Harness } = await import('../../src/harness.ts');
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  const h = new Harness();
  try {
    h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
    h.hire({ handle: 'web-boot', name: 'Web boot fixture', kind: 'human', position: 'operator' });
    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => {
      web = startWeb(h, { me: 'web-boot', port: 0, onListening });
    });
    try {
      const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
      try {
        const page = await browser.newPage();
        const issues: string[] = [];
        page.on('pageerror', error => issues.push(error.message));
        page.on('requestfailed', request => {
          if (request.resourceType() === 'script') issues.push(request.url() + ': ' + request.failure()?.errorText);
        });
        page.on('response', response => {
          if (response.request().resourceType() === 'script' && response.status() !== 200) {
            issues.push(response.url() + ': HTTP ' + response.status());
          }
        });
        await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
        const response = await page.goto(web.url, { timeout: 15_000 });
        assert.equal(response?.status(), 200, 'The served index must return HTTP 200');
        const scripts = await page.locator('script').evaluateAll(elements => elements.map(element => {
          const script = element as HTMLScriptElement;
          return { src: script.src, text: script.textContent ?? '' };
        }));
        const count = await checkScriptGraph(page.request, web.url + '/', scripts);
        assert.deepEqual(issues, [], 'Errors observed during browser startup');
        await page.getByRole('heading', { name: 'Web boot fixture', exact: true }).waitFor({ timeout: 10_000 });
        assert.deepEqual(issues, [], 'Errors observed while rendering the landing view');
        console.log('PASS served index, ' + count + ' reachable scripts and visible fixture heading in Chromium');
      } finally {
        await browser.close();
      }
    } finally {
      await web.close();
    }
  } finally {
    h.db.raw.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
