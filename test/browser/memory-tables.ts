// Memory tables on the Projects, Roles and Agent → Context views of two companies served together (the Serve company and
// a secondary one). Rows list key and summary; a row expands to its Markdown body read on demand. Project, role and
// personal tables add, edit and delete; the agent page lists its role and project memories read-only. Each company's
// page reads and writes only its own records, and a write from a foreign origin is refused.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { createProjectsNormalFixture } from '../fixtures/projects-normal.ts';

const fixture = await createProjectsNormalFixture();
try {
  const alpha = fixture.alpha, beta = fixture.companies.get('t252-beta')!.h;
  const companies = [['t252-alpha', alpha], ['t252-beta', beta]] as const;
  for (const [id, h] of companies) {
    const op = h.staff('operator');
    if (id === 't252-beta') h.defineProject({ slug: 'same', name: 'Beta same', by: op.id });
    h.definePosition({ slug: 'builder', title: 'Builder', reports_to: 'manager', project: 'same' });
    const ada = h.hire({ handle: 'ada', kind: 'agent', position: 'builder' });
    h.ctxSet(op, 'P:same', 'build', `## Build for ${id}\n\nUse **release** mode and keep <b>raw</b> literal.`, `How ${id} builds`);
    h.ctxSet(op, 'P:same', 'stale', 'Remove me');
    h.ctxSet(op, 'builder', 'ci', `CI for ${id}`, 'CI steps');
    h.ctxSet(ada, 'me', 'focus', `Focus in ${id}`);
  }
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const errors: string[] = [];
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => { errors.push('dialog: ' + dialog.message()); void dialog.dismiss(); });
    await page.route('**/*', route => new URL(route.request().url()).origin === fixture.url ? route.continue() : route.abort());

    const table = (p: Page, scope: string) => p.locator(`section.memory-table[data-memory-scope="${scope}"]:visible`);
    const expand = async (scope: string, key: string) => {
      const t = table(page, scope);
      await t.locator(`button[data-memory-key="${key}"]`).click();
      const detail = t.locator(`[data-memory-detail="${key}"] .memory-body`);
      await detail.waitFor();
      return detail;
    };
    const until = async (check: () => boolean, what: string) => {
      for (let n = 0; n < 100 && !check(); n++) await new Promise(r => setTimeout(r, 50));
      assert.ok(check(), what);
    };

    for (const [id, h] of companies) {
      const base = `${fixture.url}/c/${id}/`, op = h.staff('operator');
      const keys = (scope: string) => (h.ctxScopeIndex(op, scope).entries).map(e => e.key);

      // ── Projects: index, expand, edit, add, delete ──
      await page.goto(base + '#/projects/same');
      const project = table(page, 'P:same');
      await project.locator('button[data-memory-key="build"]').waitFor();
      assert.equal(await project.locator('tr.memory-row', { hasText: 'build' }).locator('td').nth(1).textContent(), `How ${id} builds`);
      const body = await expand('P:same', 'build');
      assert.equal(await body.locator('h3').textContent(), `Build for ${id}`, `${id}: Markdown heading`);
      assert.equal(await body.locator('strong').textContent(), 'release');
      assert.ok((await body.textContent())!.includes('<b>raw</b>') && !(await body.locator('b').count()), `${id}: raw HTML stays literal`);
      await project.locator('[data-memory-detail="build"] button[data-action="edit"]').click();
      const form = project.locator('form[data-memory-form="build"]');
      await form.locator('[data-field="body"]').fill(`## Build for ${id}\n\nEdited in the browser.`);
      await form.locator('[data-field="summary"]').fill('Edited summary');
      await form.locator('button[data-action="save"]').click();
      await until(() => h.ctxGet(op, 'P:same', 'build').value.endsWith('Edited in the browser.'), `${id}: project edit saved`);
      assert.equal(h.ctxGet(op, 'P:same', 'build').summary, 'Edited summary');
      await project.locator('tr.memory-row', { hasText: 'Edited summary' }).waitFor();
      await project.locator('details.memory-add summary').click();
      const add = project.locator('form[data-memory-form="new"]');
      await add.locator('[data-field="key"]').fill('release');
      await add.locator('[data-field="summary"]').fill('Release checklist');
      await add.locator('[data-field="body"]').fill('- tag\n- publish');
      await add.locator('button[data-action="save"]').click();
      await until(() => keys('P:same').includes('release'), `${id}: project memory added`);
      await expand('P:same', 'stale');
      const remove = project.locator('[data-memory-detail="stale"] button[data-action="delete"]');
      await remove.click();
      assert.equal(await remove.textContent(), 'Confirm delete');
      assert.deepEqual(keys('P:same'), ['build', 'release', 'stale'], `${id}: delete asks for confirmation first`);
      await remove.click();
      await until(() => !keys('P:same').includes('stale'), `${id}: project memory deleted`);

      // ── Roles: editable role table ──
      await page.goto(base + '#/roles/builder');
      const role = table(page, 'builder');
      await role.locator('button[data-memory-key="ci"]').waitFor();
      assert.equal(await (await expand('builder', 'ci')).textContent(), `CI for ${id}`);
      await role.locator('details.memory-add summary').click();
      const roleAdd = role.locator('form[data-memory-form="new"]');
      await roleAdd.locator('[data-field="key"]').fill('review');
      await roleAdd.locator('[data-field="body"]').fill('Ask for review early.');
      await roleAdd.locator('button[data-action="save"]').click();
      await until(() => keys('builder').includes('review'), `${id}: role memory added`);

      // ── Agent → Context: editable personal table, read-only role and project indexes ──
      await page.goto(base + '#/team/ada/context');
      const personal = table(page, '@ada');
      await personal.locator('button[data-memory-key="focus"]').waitFor();
      assert.equal(await (await expand('@ada', 'focus')).textContent(), `Focus in ${id}`);
      await personal.locator('details.memory-add summary').click();
      const mine = personal.locator('form[data-memory-form="new"]');
      await mine.locator('[data-field="key"]').fill('next');
      await mine.locator('[data-field="body"]').fill('Pick up the importer.');
      await mine.locator('button[data-action="save"]').click();
      await until(() => h.ctxList('staff', h.staff('ada').id).some(r => r.key === 'next'), `${id}: personal memory added`);
      for (const scope of ['builder', 'P:same']) {
        const t = table(page, scope);
        await t.waitFor();
        assert.equal(await t.locator('details.memory-add').count(), 0, `${id}: ${scope} is read-only on the agent page`);
      }
      assert.match(String(await (await expand('P:same', 'release')).textContent()), /tag/);
      assert.equal(await table(page, 'P:same').locator('[data-memory-detail="release"] button[data-action="edit"]').count(), 0);
      assert.deepEqual(await table(page, 'builder').locator('button[data-memory-key]').allTextContents(), ['ci', 'review']);
    }

    // Each company kept its own records.
    assert.match(alpha.ctxGet(alpha.staff('operator'), 'builder', 'ci').value, /t252-alpha/);
    assert.match(beta.ctxGet(beta.staff('operator'), 'builder', 'ci').value, /t252-beta/);
    assert.match(beta.ctxGet(beta.staff('operator'), 'P:same', 'build').value, /^## Build for t252-beta/);

    // A cross-origin write is refused before it reaches the tool.
    const refused = await fetch(`${fixture.url}/api/company/t252-alpha/tool/context_set`, { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://attacker.invalid' }, body: JSON.stringify({ scope: 'P:same', key: 'evil', value: 'x' }) });
    assert.ok(refused.status === 403 || refused.status === 401, `foreign origin refused (got ${refused.status})`);
    assert.ok(!alpha.ctxList('project', alpha.project('same').id).some(r => r.key === 'evil'));

    // 400px: the tables stay within the viewport.
    await page.setViewportSize({ width: 400, height: 800 });
    await page.goto(`${fixture.url}/c/t252-alpha/#/team/ada/context`);
    await table(page, '@ada').locator('button[data-memory-key]').first().waitFor();
    const overflow = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('.memory-table')].map(n => n.getBoundingClientRect().right - document.documentElement.clientWidth)));
    assert.ok(overflow <= 1, `memory tables fit 400px (overflow ${overflow})`);
    assert.deepEqual(errors, []);
    console.log('PASS memory tables: project, role and personal add/edit/delete, on-demand bodies with safe Markdown, read-only role and project indexes on the agent page, two companies kept apart, foreign-origin write refused, 400px');
  } finally { await browser.close(); }
} finally { await fixture.dispose(); }
