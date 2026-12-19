// In Chromium, a second registered company that Serve runs connects GitHub, links a repository and completes a merge
// through its own forge, exactly as the Serve's own company does; the other company sees none of it.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { AUTH_CODE, GITHUB_PAT, inServeForgeFixture } from '../fixtures/in-serve-forge.ts';

const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
try {
  for (const configured of [false, true]) {
    const fixture = await inServeForgeFixture(configured, { peer: true });
    const [{ ForgeScheduler }, { forgeServiceTransport }] = await Promise.all([
      import('../../src/forge-host.ts'), import('../../src/forge-service.ts'),
    ]);
    let context: BrowserContext | undefined;
    try {
      const { web, credentials, h, tokenPath } = fixture;
      const peer = fixture.peer!;
      context = await browser.newContext({ viewport: { width: 1280, height: 780 } });
      const origin = web.url, company = origin + '/c/' + peer.h.context.id + '/', home = origin + '/c/' + h.context.id + '/';
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        if (!configured || url.origin !== 'https://github.com' || url.pathname !== '/login/oauth/authorize') return route.abort();
        fixture.challenge(url);
        const callback = new URL(url.searchParams.get('redirect_uri')!);
        callback.searchParams.set('state', url.searchParams.get('state')!);
        callback.searchParams.set('code', AUTH_CODE);
        return route.fulfill({ status: 302, headers: { location: callback.href } });
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { origin } })).status(), 200);
      await page.goto(company + '#/company');
      const connect = page.getByRole('button', { name: 'Connect GitHub', exact: true });
      await connect.waitFor();
      assert.equal(await connect.isEnabled(), true);
      if (!configured) {
        await connect.click();
        await page.getByLabel('GitHub personal access token', { exact: true }).fill(GITHUB_PAT);
        await page.getByLabel('Account label (optional)', { exact: true }).fill('Peer reads');
        await page.getByRole('button', { name: 'Connect with token' }).click();
        await page.getByRole('option', { name: /Peer reads · @fixture-user/ }).waitFor({ state: 'attached' });
        await page.getByRole('button', { name: 'Refresh repositories' }).click();
        await page.getByText('Saved.', { exact: true }).waitFor();
        assert.ok(!(await page.content()).includes(GITHUB_PAT));
        assert.deepEqual(readdirSync(tokenPath).map(file => JSON.parse(readFileSync(join(tokenPath, file), 'utf8')).company),
          [peer.h.context.id], 'the credential belongs to the peer company');
      } else {
        const popup = page.waitForEvent('popup');
        await page.getByRole('button', { name: 'Connect GitHub App', exact: true }).click();
        const callback: Page = await popup;
        await callback.getByText(/GitHub authorization received/).waitFor();
        await page.getByRole('button', { name: 'Check authorization', exact: true }).click();
        await page.getByRole('option', { name: /GitHub installation 40/ }).waitFor({ state: 'attached' });
      }
      // Link the repository under the peer's project and complete a merge through the peer's own forge.
      await page.goto(company + '#/projects/repo');
      const links = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge repositories', exact: true }) }).last();
      await links.getByLabel('Forge account', { exact: true }).selectOption('1');
      await links.getByLabel('Repository', { exact: true }).selectOption('42');
      await links.getByRole('button', { name: 'Save repository link' }).click();
      await links.getByRole('listitem').filter({ hasText: 'example/repository · main' }).waitFor();
      const ticket = peer.h.createTicket({ by: peer.operator.id, owner: 'operator', assignee: 'operator', title: 'Peer merge', project: 'repo' });
      peer.h.updateTicket(ticket, peer.operator.id, { status: 'in_progress' });
      peer.h.signOffTicket(peer.operator.id, ticket, 'Verified test', ['https://github.com/example/repository/pull/7']);
      fixture.merged();
      await new ForgeScheduler(peer.h, forgeServiceTransport(peer.h, peer.forge)).tick();
      assert.equal(peer.h.ticket(ticket).status, 'done');

      // The Serve's own company shows no account and no link of the peer.
      await page.goto(home + '#/company');
      await page.getByRole('button', { name: 'Connect GitHub', exact: true }).waitFor();
      assert.equal(await page.getByRole('option', { name: /Peer reads|GitHub installation 40/ }).count(), 0);
      assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM forge_accounts')!.n, 0);
      assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM forge_project_repositories')!.n, 0);
      assert.deepEqual(errors, []);
    } finally { await context?.close(); await fixture.close(); }
  }
} finally { await browser.close(); }
console.log('PASS a scheduled peer company connects GitHub by token or App, links its repository and completes a merge, isolated from the Serve company');
