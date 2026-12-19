
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright';
import type { ForgeService } from '../../src/forge-service.ts';
import { createProjectsNormalFixture } from '../fixtures/projects-normal.ts';

const viewports = [{ width: 1280, height: 720 }, { width: 390, height: 640 }];
function panel(page: Page, name: string) {
  return page.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) }).last();
}

const fixture = await createProjectsNormalFixture();
try {
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    for (const [index, viewport] of viewports.entries()) {
      const page = await browser.newPage({ viewport });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => new URL(route.request().url()).origin === fixture.url ? route.continue() : route.abort());
      const company = fixture.url + '/c/t252-alpha/';
      const api = fixture.url + '/api/company/t252-alpha/';
      const slug = index === 0 ? 'same' : 'new';
      const other = index === 0 ? 'new' : 'same';
      const account = index + 1;
      const repository = { name: 'example/project-' + index, id: String(50 + index), base: 'main' };
      const seed = await page.request.post(api + 'tool/forge_account_stage', { data: {
        installation_id: String(80 + index), enrollment_alias: 'fixture-' + index, expected_generation: 0, repositories: [repository],
      } });
      assert.equal(seed.status(), 200);
      await page.goto(company + '#/company');
      await panel(page, 'Forge accounts').getByText('GitHub sign-in is unavailable here.').waitFor();
      assert.equal(await page.getByRole('button', { name: 'Connect GitHub', exact: true }).isDisabled(), true);
      assert.equal(await page.getByLabel('Operator enrollment alias').count(), 0);
      assert.equal(await page.getByLabel('GitHub App installation ID').count(), 0);
      assert.equal(await page.getByRole('heading', { name: 'Forge repositories', exact: true }).count(), 0);
      assert.equal(await page.locator('[data-review-criteria^="project:"]').count(), 0);
      await page.locator('[data-review-criteria="company"]').waitFor();
      await page.getByRole('heading', { name: 'PR rebase reminders', exact: true }).waitFor();
      assert.equal(await page.getByRole('heading', { name: 'Required CI', exact: true }).count(), 0);

      await page.goto(company + '#/projects/' + slug);
      const links = panel(page, 'Forge repositories');
      await links.getByLabel('Forge account').selectOption(String(account));
      await links.getByLabel('Repository', { exact: true }).selectOption(repository.id);
      await links.getByLabel('Base branch').fill('release');
      await links.getByRole('button', { name: 'Save repository link' }).click();
      await links.getByRole('listitem').filter({ hasText: repository.name + ' · release' }).waitFor();

      const requirements = panel(page, 'Landing requirements');
      assert.equal(await requirements.locator('[data-review-criteria="company"]').count(), 0);
      await requirements.locator('[data-review-criteria="project:' + slug + '"]').waitFor();
      await requirements.getByRole('button', { name: 'Add criterion' }).click();
      await requirements.getByLabel('Criterion id', { exact: true }).fill('tests');
      await requirements.getByLabel('Criterion', { exact: true }).fill('Verify the work');
      await requirements.getByRole('button', { name: 'Save criteria' }).click();
      await requirements.getByText(/Saved 1 criterion/).waitFor();

      const behind = requirements.getByLabel('Commits behind before reminding to rebase');
      await behind.fill(String(8 + index));
      await requirements.getByRole('button', { name: 'Save rebase reminder' }).click();
      await panel(page, 'PR rebase reminders').getByText('Saved.', { exact: true }).waitFor();
      const policy = await page.request.get(api + 'pr-policy?project=' + slug).then(response => response.json());
      assert.deepEqual(policy, { company: 5, override: 8 + index });

      const ci = panel(page, 'Required CI');
      await ci.getByLabel('Require CI before sign-off').check();
      await ci.getByRole('button', { name: 'Save CI requirement' }).click();
      await ci.getByText('Saved.', { exact: true }).waitFor();
      await ci.getByRole('button', { name: 'Add check' }).click();
      await ci.getByLabel('Check name', { exact: true }).fill('Build');
      await ci.getByLabel('Trusted publisher').fill('github-actions');
      const write = page.waitForResponse(response => response.url().endsWith('/tool/forge_ci_policy_set') && response.ok());
      await ci.getByRole('button', { name: 'Save required checks' }).click();
      await write;
      const status = await page.request.get(api + 'project/' + slug + '/forge').then(response => response.json());
      assert.equal(status.ci_gate.enabled, true);
      assert.deepEqual(status.accounts.find((item: {id: number}) => item.id === account).repositories[0].required_checks,
        [{ name: 'Build', publisher: 'github-actions' }]);

      await page.goto(company + '#/projects/' + other);
      await panel(page, 'Forge repositories').getByLabel('Repository', { exact: true }).waitFor();
      assert.equal(await panel(page, 'Forge repositories').getByRole('listitem').filter({ hasText: repository.name }).count(), 0);

      // The same repository linked read-only to a second project, beside the first project's read-write link.
      const reference = panel(page, 'Forge repositories');
      await reference.getByLabel('Forge account').selectOption(String(account));
      await reference.getByLabel('Repository', { exact: true }).selectOption(repository.id);
      assert.equal(await reference.getByLabel('Access').inputValue(), 'read_write', 'new links default to read and write');
      await reference.getByLabel('Access').selectOption({ label: 'Read-only' });
      await reference.getByRole('button', { name: 'Save repository link' }).click();
      const referenceItem = reference.getByRole('listitem').filter({ hasText: repository.name + ' · main' });
      await referenceItem.getByText('read-only', { exact: true }).waitFor();
      const access = (project: string) => page.request.get(api + 'project/' + project + '/forge')
        .then(response => response.json())
        .then(body => body.repositories.filter((row: { name: string }) => row.name === repository.name).map((row: { access: string }) => row.access));
      assert.deepEqual(await access(other), ['read_only']);
      assert.deepEqual(await access(slug), ['read_write']);
      await reference.getByLabel('Forge account').selectOption(String(account));
      await reference.getByLabel('Repository', { exact: true }).selectOption(repository.id);
      assert.equal(await reference.getByLabel('Access').inputValue(), 'read_only', 'the form shows the current access');
      await reference.getByLabel('Access').selectOption({ label: 'Read and write' });
      await reference.getByRole('button', { name: 'Save repository link' }).click();
      await page.waitForFunction(() => !document.querySelector('.forge-access'));
      assert.deepEqual(await access(other), ['read_write']);
      await referenceItem.getByRole('button', { name: 'Unlink' }).click();
      await referenceItem.waitFor({ state: 'detached' });
      await panel(page, 'Required CI').getByRole('form', { name: 'Required checks for ' + repository.name }).waitFor({ state: 'detached' });
      assert.equal(await panel(page, 'Required CI').getByRole('form', { name: 'Required checks for ' + repository.name }).count(), 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await fixture.dispose();
}
let verified = false;
let nextInstallation = '82';
let requestedInstallation: string | undefined;
const service: ForgeService = {
  async beginConnect({ company, installationId }) {
    assert.equal(company, 't252-alpha');
    requestedInstallation = installationId;
    return { attempt: 'protected-attempt', url: 'https://github.com/login/oauth/authorize?state=fixture' };
  },
  async connectionStatus(request) {
    assert.deepEqual(request, { company: 't252-alpha', attempt: 'protected-attempt' });
    return verified ? { state: 'verified', installationId: nextInstallation, ownerId: '200', installationRef: 'service:fixture-ref' }
      : { state: 'pending' };
  },
  async listRepositories(request) {
    assert.deepEqual(request, { company: 't252-alpha', installationRef: 'service:fixture-ref' });
    return [{ id: '52', name: 'example/verified', base: 'main' }];
  },
  async readPull(request) {
    assert.equal(request.installationRef, 'service:fixture-ref');
    assert.equal(request.repositoryId, '52');
    assert.equal(request.pullNumber, '4');
    assert.equal(request.etag, '"etag"');
    return { status: 304 };
  },
  async readChecks(request) {
    assert.equal(request.installationRef, 'service:fixture-ref');
    assert.equal(request.repositoryId, '52');
    assert.equal(request.base, 'main');
    return { testedSha: request.head, base: request.base, checks: [] };
  },
};
const connected = await createProjectsNormalFixture(service);
try {
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const page = await browser.newPage();
    await page.context().route('**/*', route => new URL(route.request().url()).origin === connected.url
      ? route.continue() : route.fulfill({ body: 'Synthetic GitHub authorization' }));
    const company = connected.url + '/c/t252-alpha/';
    const secondary = connected.url + '/api/company/t252-beta/forge/connect/';
    for (const action of ['begin', 'finish']) {
      assert.equal((await page.request.post(secondary + action, { data: {} })).status(), 403);
    }
    await page.goto(company + '#/company');
    const accounts = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge accounts', exact: true }) }).last();
    assert.equal(await accounts.getByLabel('GitHub installation ID (optional)').isVisible(), false);
    const opened = page.waitForEvent('popup');
    await accounts.getByRole('button', { name: 'Connect GitHub', exact: true }).click();
    const popup = await opened;
    await popup.waitForURL('https://github.com/login/oauth/authorize?state=fixture');
    await popup.close();
    const authorization = accounts.getByRole('link', { name: 'Authorize on GitHub' });
    assert.equal(await authorization.getAttribute('href'), 'https://github.com/login/oauth/authorize?state=fixture');
    await accounts.getByRole('button', { name: 'Check authorization' }).click();
    await accounts.getByText('Complete GitHub authorization, then check again.', { exact: true }).waitFor();
    assert.equal(connected.alpha.db.get('SELECT 1 FROM forge_accounts'), undefined, 'a pending authorization cannot enroll');
    verified = true;
    await accounts.getByRole('button', { name: 'Check authorization' }).click();
    await accounts.getByLabel('Forge account').locator('option', { hasText: 'GitHub installation 82' }).waitFor({ state: 'attached' });
    const view = await page.request.get(connected.url + '/api/company/t252-alpha/forge/accounts').then(r => r.text());
    assert.ok(!view.includes('fixture-ref') && !view.includes('protected-attempt'));
    assert.equal(connected.alpha.db.get<{ owner_id: string }>('SELECT owner_id FROM forge_accounts WHERE id=1')?.owner_id, '200');

    await page.goto(company + '#/projects/same');
    const links = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge repositories', exact: true }) }).last();
    await links.getByRole('button', { name: 'Save repository link' }).click();
    await links.getByRole('listitem').filter({ hasText: 'example/verified · main' }).waitFor();

    const { forgeServiceTransport } = await import('../../src/forge-service.ts');
    const transport = forgeServiceTransport(connected.alpha, service);
    const key = { company: 't252-alpha', connection: '1', generation: 1, forge: 'github',
      authority: 'https://api.github.com', repository: '52', change: '4' };
    const request = { key, credentialRef: 'service:fixture-ref', path: '/repos/example/verified/pulls/4', etag: '"etag"' };
    assert.equal((await transport.pull(request)).status, 304);
    const head = 'f'.repeat(40);
    assert.deepEqual(await transport.checks({ key, pr: 'https://github.com/example/verified/pull/4', path: request.path, head, base: 'main' },
      request.credentialRef), { testedSha: head, base: 'main', checks: [], key });
    await assert.rejects(transport.pull({ ...request, key: { ...key, company: 't252-beta' } }), /no verified/);
    await assert.rejects(transport.pull({ ...request, key: { ...key, repository: '7' } }), /no verified/);

    await page.goto(company + '#/company');
    await accounts.getByLabel('Forge account').selectOption('1');
    await accounts.getByText('Choose a GitHub installation', { exact: true }).click();
    await accounts.getByLabel('GitHub installation ID (optional)').fill('83');
    await accounts.getByRole('button', { name: 'Reconnect GitHub' }).click();
    await accounts.getByRole('link', { name: 'Authorize on GitHub' }).waitFor();
    assert.equal(requestedInstallation, '83');
    nextInstallation = '83';
    await accounts.getByRole('button', { name: 'Check authorization' }).click();
    await accounts.getByLabel('Forge account').locator('option', { hasText: 'GitHub installation 83' }).waitFor({ state: 'attached' });
    await assert.rejects(transport.pull(request), /no verified/, 'a reconnect invalidates the old account generation');
    assert.equal(connected.alpha.db.get('SELECT 1 FROM forge_project_repositories'), undefined, 'a changed installation needs fresh bindings');
    await page.setViewportSize(viewports[1]);
    await page.reload();
    await accounts.getByRole('button', { name: 'Connect GitHub', exact: true }).waitFor();
    assert.equal(await accounts.getByLabel('GitHub installation ID (optional)').isVisible(), false);
    assert.equal(await accounts.getByLabel('Operator enrollment alias').count(), 0);
    const compactTab = page.context().waitForEvent('page');
    await accounts.getByRole('button', { name: 'Connect GitHub', exact: true }).click();
    const compactAuthorization = await compactTab;
    await compactAuthorization.waitForURL('https://github.com/login/oauth/authorize?state=fixture');
    await compactAuthorization.close();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  } finally {
    await browser.close();
  }
} finally {
  await connected.dispose();
}
console.log('Forge account and project settings, authorized connection, and scoped read adapter passed in Chromium');
