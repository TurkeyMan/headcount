
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import type { ForgeService } from '../../src/forge-service.ts';
import { createProjectsNormalFixture } from '../fixtures/projects-normal.ts';

const fixture = await createProjectsNormalFixture();
try {
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === fixture.url ? route.continue() : route.abort());
    const company = fixture.url + '/c/t252-alpha/';
    await page.goto(company + '#/company');
    const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge accounts', exact: true }) }).last();
    async function stage(installation: string, repo: string, id: string) {
      await panel.getByLabel('GitHub App installation ID').fill(installation);
      await panel.getByLabel('Operator enrollment alias').fill('fixture-' + installation);
      await panel.getByLabel('Repository owner/name').fill(repo);
      await panel.getByLabel('GitHub repository ID').fill(id);
      const saved = page.waitForResponse(response => response.url().endsWith('/forge/accounts') && response.ok());
      await panel.getByRole('button', { name: 'Stage account', exact: true }).click();
      await saved;
    }
    await stage('80', 'example/one', '50');
    await stage('81', 'example/two', '51');
    await page.goto(company + '#/projects/same');
    const links = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge repositories', exact: true }) }).last();
    await links.getByLabel('Forge account').selectOption('2');
    await links.getByLabel('Repository', { exact: true }).selectOption('51');
    await links.getByLabel('Base branch').fill('release');
    await links.getByRole('button', { name: 'Save repository link' }).click();
    await links.getByRole('listitem').filter({ hasText: 'example/two · release · GitHub installation 81' }).waitFor();
    await links.getByRole('button', { name: 'Unlink' }).click();
    await links.getByRole('listitem').waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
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
    await page.route('**/*', route => new URL(route.request().url()).origin === connected.url ? route.continue() : route.abort());
    const company = connected.url + '/c/t252-alpha/';
    const secondary = connected.url + '/api/company/t252-beta/forge/connect/';
    for (const action of ['begin', 'finish']) {
      assert.equal((await page.request.post(secondary + action, { data: {} })).status(), 403);
    }
    await page.goto(company + '#/company');
    const accounts = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Forge accounts', exact: true }) }).last();
    await accounts.getByRole('button', { name: 'Connect GitHub', exact: true }).click();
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
    await accounts.getByLabel('GitHub installation ID (optional)').fill('83');
    await accounts.getByRole('button', { name: 'Reconnect GitHub' }).click();
    await accounts.getByRole('link', { name: 'Authorize on GitHub' }).waitFor();
    assert.equal(requestedInstallation, '83');
    nextInstallation = '83';
    await accounts.getByRole('button', { name: 'Check authorization' }).click();
    await accounts.getByLabel('Forge account').locator('option', { hasText: 'GitHub installation 83' }).waitFor({ state: 'attached' });
    await assert.rejects(transport.pull(request), /no verified/, 'a reconnect invalidates the old account generation');
    assert.equal(connected.alpha.db.get('SELECT 1 FROM forge_project_repositories'), undefined, 'a changed installation needs fresh bindings');
  } finally {
    await browser.close();
  }
} finally {
  await connected.dispose();
}
console.log('Forge account and project settings, authorized connection, and scoped read adapter passed in Chromium');
