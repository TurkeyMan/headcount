
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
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
console.log('Forge company and project settings passed in Chromium');
