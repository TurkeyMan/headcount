import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { seedModelCatalog } from '../fixtures/model-catalog.ts';
import { createProjectsNormalFixture } from '../fixtures/projects-normal.ts';

const fixture = await createProjectsNormalFixture();
try {
  const { alpha } = fixture;
  const operator = alpha.staff('operator');
  alpha.defineAccount({ name: 'fixture', provider: 'claude' });
  seedModelCatalog(alpha, 'fixture', 'claude-fixture');
  alpha.definePosition({ slug: 'worker', title: 'Worker', project: 'same', account: 'fixture', model: 'claude-fixture' });
  const worker = alpha.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
  const previous = alpha.queuePrompt(worker.id, 'Earlier session');
  alpha.closeSession(previous);
  const sid = alpha.queuePrompt(worker.id, 'Fixture session');
  function folder(name: string) {
    const path = join(fixture.home, name);
    mkdirSync(path);
    return realpathSync.native(path);
  }
  const projectFolder = folder('project-folder');
  const workerFolder = folder('worker-folder');
  const sessionFolder = folder('session-folder');
  const betaFolder = folder('beta-folder');
  const beta = fixture.companies.get('t252-beta')!.h;
  beta.defineProject({ slug: 'same', name: 'Beta same', by: beta.staff('operator').id });
  const url = fixture.url;
  const company = url + '/c/t252-alpha/';
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    async function visit(origin: string, hash: string, title: string) {
      await page.goto(origin + hash);
      const card = page.locator('section.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
      await card.getByLabel('Folder path').waitFor();
      return card;
    }
    async function saved(origin: string, hash: string, title: string, directory: string) {
      const card = await visit(origin, hash, title);
      await card.getByLabel('Folder path').fill(directory);
      await card.getByRole('button', { name: 'Add folder' }).click();
      const write = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/workdirs'));
      await card.getByRole('button', { name: 'Save folders' }).click();
      assert.ok((await write).ok());
      await card.getByRole('button', { name: 'Save folders' }).waitFor();
      await page.reload();
      await card.getByRole('option', { name: directory }).waitFor();
    }

    await saved(company, '#/projects/same', 'Project folders', projectFolder);
    await saved(company, '#/team/worker/settings', 'Worker folders', workerFolder);
    await saved(company, '#/team/worker/session', 'Session folders', sessionFolder);
    const sessionCard = await visit(company, '#/team/worker/session', 'Session folders');
    await sessionCard.getByLabel('Folder path').fill(workerFolder);
    await sessionCard.getByRole('button', { name: 'Add folder' }).click();
    const oldSave = await sessionCard.getByRole('button', { name: 'Save folders' }).elementHandle();
    assert.ok(oldSave);
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const metadata = new RegExp(`/api/company/t252-alpha/session/S-${previous}$`);
    await page.route(metadata, async route => {
      await delayed;
      await route.continue();
    });
    const blocked = page.waitForRequest(metadata);
    try {
      await page.getByRole('combobox', { name: 'Session', exact: true }).selectOption(`S-${previous}`);
      await blocked;
      assert.equal(await sessionCard.count(), 0, 'hide the old editor while loading the selected session');
      // Simulate a save event that still holds a reference to the old editor.
      const attempted = await oldSave.evaluate(button => {
        const send = window.fetch;
        const requests: string[] = [];
        window.fetch = (...args) => {
          if (args[1]?.method === 'POST') requests.push(String(args[0]));
          return send(...args);
        };
        try { (button as HTMLButtonElement).click(); }
        finally { window.fetch = send; }
        return requests;
      });
      assert.deepEqual(attempted, []);
      assert.deepEqual(alpha.additionalWorkdirs(operator.id, 'session', sid).configured, [sessionFolder]);
    } finally {
      release();
    }
    await page.getByRole('heading', { name: 'Session folders' }).waitFor();
    assert.equal(await sessionCard.getByRole('button', { name: 'Save folders' }).count(), 0, 'ended sessions remain read-only');

    await saved(url + '/c/t252-beta/', '#/projects/same', 'Project folders', betaFolder);
    assert.deepEqual(alpha.additionalWorkdirs(operator.id, 'project', 'same').configured, [projectFolder]);
    assert.deepEqual(alpha.additionalWorkdirs(operator.id, 'worker', worker.id).configured, [workerFolder]);
    assert.deepEqual(alpha.additionalWorkdirs(operator.id, 'session', sid).configured, [sessionFolder]);
    assert.deepEqual(beta.additionalWorkdirs(beta.staff('operator').id, 'project', 'same').configured, [betaFolder]);

    const card = await visit(company, '#/projects/same', 'Project folders');
    await card.getByLabel('Folder path').fill(beta.context.home);
    await card.getByRole('button', { name: 'Add folder' }).click();
    const refused = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/workdirs'));
    await card.getByRole('button', { name: 'Save folders' }).click();
    assert.equal((await refused).ok(), false);
    await card.getByText(/company database folder/).waitFor();
    assert.deepEqual(alpha.additionalWorkdirs(operator.id, 'project', 'same').configured, [projectFolder]);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
} finally {
  await fixture.dispose();
}
console.log('PASS project, worker and session folder editors persist and protect company homes');
