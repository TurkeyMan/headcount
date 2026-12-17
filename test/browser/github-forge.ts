import assert from 'node:assert/strict';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { AUTH_CODE, inServeForgeFixture } from '../fixtures/in-serve-forge.ts';

const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
try {
  for (const [index, viewport] of [{ width: 1280, height: 780 }, { width: 390, height: 640 }].entries()) {
    const configured = index === 1;
    const fixture = await inServeForgeFixture(configured);
    let context: BrowserContext | undefined;
    try {
      const { web, credentials, h } = fixture;
      context = await browser.newContext({ viewport });
      const origin = web.url, company = origin + '/c/' + h.context.id + '/';
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        if (!configured || url.origin !== 'https://github.com' || url.pathname !== '/login/oauth/authorize') return route.abort();
        assert.equal(url.searchParams.get('redirect_uri'), origin + '/api/forge/github/callback');
        fixture.challenge(url);
        const callback = new URL(url.searchParams.get('redirect_uri')!);
        callback.searchParams.set('state', url.searchParams.get('state')!);
        callback.searchParams.set('code', AUTH_CODE);
        return route.fulfill({ status: 302, headers: { location: callback.href } });
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      const auth = await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { origin } });
      assert.equal(auth.status(), 200);
      await page.goto(company + '#/company');
      const connect = page.getByRole('button', { name: 'Connect GitHub', exact: true });
      await connect.waitFor();
      if (!configured) {
        assert.equal(await connect.isDisabled(), true);
        await page.getByText('GitHub sign-in is unavailable until a GitHub App is configured in Serve.', { exact: true }).waitFor();
        await page.getByText(origin + '/api/forge/github/callback', { exact: true }).waitFor();
      } else {
        assert.equal(await connect.isEnabled(), true);
        const first = page.waitForEvent('popup');
        await connect.click();
        const callback: Page = await first;
        await callback.getByText(/GitHub authorization received/).waitFor();
        await page.getByRole('button', { name: 'Check authorization', exact: true }).click();
        await page.getByRole('option', { name: /GitHub installation 40/ }).waitFor({ state: 'attached' });
        await page.goto(company + '#/projects/repo');
        const repositories = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge repositories', exact: true }) }).last();
        await repositories.getByLabel('Forge account', { exact: true }).selectOption('1');
        await repositories.getByLabel('Repository', { exact: true }).selectOption('42');
        await repositories.getByRole('button', { name: 'Save repository link' }).click();
        await repositories.getByRole('listitem').filter({ hasText: 'example/repository · main' }).waitFor();
        assert.equal(fixture.calls.filter(call => call.path === '/login/oauth/access_token').length, 1);
      }
      assert.deepEqual(errors, []);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    } finally { await context?.close(); await fixture.close(); }
  }
} finally { await browser.close(); }
console.log('PASS desktop setup state and compact browser OAuth callback and project repository linking');
