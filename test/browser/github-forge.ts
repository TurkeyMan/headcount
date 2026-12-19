import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { AUTH_CODE, GITHUB_PAT, INVALID_PAT, inServeForgeFixture } from '../fixtures/in-serve-forge.ts';

const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
try {
  for (const [index, viewport] of [{ width: 1280, height: 780 }, { width: 390, height: 640 }].entries()) {
    const configured = index === 1;
    const fixture = await inServeForgeFixture(configured);
    const [{ ForgeScheduler }, { forgeServiceTransport }] = await Promise.all([
      import('../../src/forge-host.ts'), import('../../src/forge-service.ts'),
    ]);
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
      assert.equal(await connect.isEnabled(), true);
      const repositories = () => page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge repositories', exact: true }) }).last();
      const linkRepository = async () => {
        await page.goto(company + '#/projects/repo');
        const links = repositories();
        await links.getByLabel('Forge account', { exact: true }).selectOption('1');
        await links.getByLabel('Repository', { exact: true }).selectOption('42');
        await links.getByRole('button', { name: 'Save repository link' }).click();
        await links.getByRole('listitem').filter({ hasText: 'example/repository · main' }).waitFor();
      };
      if (!configured) {
        assert.equal(await page.getByText(/callback URL/).count(), 0);
        await connect.click();
        const secret = page.getByLabel('GitHub personal access token', { exact: true });
        assert.equal(await secret.getAttribute('type'), 'password');
        await secret.fill(INVALID_PAT);
        await page.getByRole('button', { name: 'Connect with token' }).click();
        await page.getByText(/GitHub rejected the token/).waitFor();
        assert.equal(await secret.inputValue(), '');
        await secret.fill(GITHUB_PAT);
        await page.getByLabel('Account label (optional)', { exact: true }).fill('Fixture reads');
        await page.getByRole('button', { name: 'Connect with token' }).click();
        await page.getByRole('option', { name: /Fixture reads · @fixture-user/ }).waitFor({ state: 'attached' });
        await page.getByRole('listitem').filter({ hasText: 'example/repository' }).waitFor();
        await page.getByRole('button', { name: 'Refresh repositories' }).click();
        await page.getByText('Saved.', { exact: true }).waitFor();
        const access = () => h.db.get<{ access: string }>('SELECT access FROM forge_accounts WHERE id=1')!.access;
        assert.equal(access(), 'read_only');
        assert.equal(await page.getByLabel('Write access', { exact: true }).inputValue(), 'read_only');
        await page.getByText(/issue writes also need Issues: Read and write/).waitFor();
        await page.getByLabel('Write access', { exact: true }).selectOption('read_write');
        await page.getByRole('button', { name: 'Save write access' }).click();
        for (let i = 0; i < 100 && access() !== 'read_write'; i++) await page.waitForTimeout(50);
        assert.equal(access(), 'read_write', 'a human manager opts the token account into writes');
        await page.getByRole('option', { name: 'Read and write: agents push branches and change PRs', selected: true }).waitFor({ state: 'attached' });
        const accessRoute = origin + '/api/company/' + h.context.id + '/forge/token/access';
        const generation = h.db.get<{ generation: number }>('SELECT generation FROM forge_accounts WHERE id=1')!.generation;
        const downgrade = JSON.stringify({ account_id: 1, expected_generation: generation, access: 'read_only' });
        const foreign = await page.request.post(accessRoute, { headers: { origin: 'https://example.invalid', 'content-type': 'application/json' }, data: downgrade });
        assert.equal(foreign.status(), 403, 'the browser cookie needs the exact Serve origin');
        const bearer = await fetch(accessRoute, { method: 'POST', headers: { origin, authorization: 'Bearer hc_pat_fixture', 'content-type': 'application/json' }, body: downgrade });
        assert.ok(bearer.status === 401 || bearer.status === 403, 'a bearer token cannot change write access');
        assert.equal(access(), 'read_write');
        assert.ok(!(await page.content()).includes(GITHUB_PAT));
        assert.ok(!(await page.evaluate(() => JSON.stringify({ localStorage, sessionStorage }))).includes(GITHUB_PAT));
        await linkRepository();
        const { operator } = fixture;
        const ticket = h.createTicket({ by: operator.id, owner: operator.handle, assignee: operator.handle,
          title: 'Observe a token-backed merge', project: 'repo' });
        const linkedIssue = 'https://github.com/example/repository/issues/12';
        await page.goto(company + '#/tickets/T-' + ticket);
        await page.getByRole('button', { name: 'Edit ticket', exact: true }).click();
        let editor = page.getByRole('dialog');
        const issueInput = () => editor.getByLabel('GitHub issue URL');
        await issueInput().fill('https://github.com/other/repository/issues/12');
        await editor.getByRole('button', { name: 'Save changes' }).click();
        await editor.getByRole('alert').filter({ hasText: 'linked to this active ticket project' }).waitFor();
        await issueInput().fill(linkedIssue + '/');
        await editor.getByRole('button', { name: 'Save changes' }).click();
        const issueLink = page.getByRole('link', { name: 'example/repository#12', exact: true });
        await issueLink.waitFor();
        assert.equal(await issueLink.getAttribute('href'), linkedIssue);
        const info = await page.request.get(origin + '/api/company/' + h.context.id + '/ticket/' + ticket);
        assert.deepEqual((await info.json()).forge_issue, { repo_id: '42', issue_number: 12, issue_url: linkedIssue });
        await page.getByRole('button', { name: 'Edit ticket', exact: true }).click();
        editor = page.getByRole('dialog');
        assert.equal(await issueInput().inputValue(), linkedIssue);
        await issueInput().fill('');
        await editor.getByRole('button', { name: 'Save changes' }).click();
        await issueLink.waitFor({ state: 'detached' });
        h.updateTicket(ticket, operator.id, { status: 'in_progress' });
        h.signOffTicket(operator.id, ticket, 'Verified test', ['https://github.com/example/repository/pull/7']);
        fixture.merged();
        const scheduler = new ForgeScheduler(h, forgeServiceTransport(h, fixture.forge));
        await scheduler.tick();
        assert.equal(h.ticket(ticket).status, 'done');
        await page.goto(company + '#/company');
        const accounts = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge accounts', exact: true }) }).last();
        await accounts.getByLabel('Forge account', { exact: true }).selectOption('1');
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: 'Disconnect account' }).click();
        await page.getByRole('option', { name: /Fixture reads.*disconnected/ }).waitFor({ state: 'attached' });
        assert.deepEqual(readdirSync(fixture.tokenPath), []);
      } else {
        const first = page.waitForEvent('popup');
        await page.getByRole('button', { name: 'Connect GitHub App', exact: true }).click();
        const callback: Page = await first;
        await callback.getByText(/GitHub authorization received/).waitFor();
        await page.getByRole('button', { name: 'Check authorization', exact: true }).click();
        await page.getByRole('option', { name: /GitHub installation 40/ }).waitFor({ state: 'attached' });
        await linkRepository();
        assert.equal(fixture.calls.filter(call => call.path === '/login/oauth/access_token').length, 1);
      }
      assert.deepEqual(errors, []);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    } finally { await context?.close(); await fixture.close(); }
  }
} finally { await browser.close(); }
console.log('PASS zero-config token connection, project linking, merge and disconnect, plus optional OAuth in Chromium');
