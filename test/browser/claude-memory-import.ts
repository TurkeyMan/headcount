// Claude project memories in the browser: the Pool session import offers them for the role's project by default, and
// Project Settings in a scheduled secondary company imports a Claude project folder's memories without a session.
import { disposableHome } from '../fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { seedModelCatalog } from '../fixtures/model-catalog.ts';
import { seedFixtureLogin } from '../fixtures/auth-client.ts';

const root = disposableHome('harness-memory-import-browser-');
process.env.HARNESS_HOME = join(root, 'company');
process.env.CLAUDE_CONFIG_DIR = join(root, 'default-claude-profile');
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('../../src/web.ts');
const { SessionImports } = await import('../../src/external-session-import.ts');
const { DB } = await import('../../src/db.ts');
const { CompanyContext } = await import('../../src/company.ts');
const { registerCompany } = await import('../../src/company-registration.ts');
const { openWebCompanies } = await import('../../src/web-companies.ts');
const { claudeProjectFolder } = await import('../../src/claude-memories.ts');
const h = new Harness(new DB(new CompanyContext(process.env.HARNESS_HOME, 'primary')));
const secondary = new Harness(new DB(new CompanyContext(join(root, 'secondary'), 'secondary')));
const profile = join(root, 'claude-profile');
mkdirSync(join(root, 'repo'), { recursive: true });
mkdirSync(profile);
const cwd = realpathSync.native(join(root, 'repo'));
const projectDir = join(profile, 'projects', claudeProjectFolder(cwd));
mkdirSync(join(projectDir, 'memory'), { recursive: true });
writeFileSync(join(projectDir, 'memory', 'MEMORY.md'), '- [Style](style.md) — house code style\n');
writeFileSync(join(projectDir, 'memory', 'style.md'), '---\nname: code-style\ndescription: Tabs, not spaces\n---\nUse **tabs**.\n');
writeFileSync(join(projectDir, 'memory', 'deploy.md'), 'Deploy with the release script.\n');
const source = randomUUID();
writeFileSync(join(projectDir, source + '.jsonl'), JSON.stringify({ type: 'user', uuid: randomUUID(), parentUuid: null,
  isSidechain: false, sessionId: source, cwd, timestamp: new Date().toISOString(),
  message: { role: 'user', content: 'Native Claude history' } }) + '\n');

try {
  const owners = [h, secondary].map(company => {
    const owner = company.hire({ handle: 'owner', kind: 'human' });
    company.defineProject({ slug: 'site', name: 'Site', by: owner.id });
    company.definePosition({ slug: 'pool', title: 'Site pool', kind: 'worker', project: 'site' });
    const a = company.defineAccount({ name: 'claude', provider: 'claude', kind: 'config_dir', value: profile });
    company.setAccountUsage(a.id, { ok: true, checked_at: new Date().toISOString(), windows: [], default_model: 'claude-fixture',
      models: [{ id: 'claude-fixture', effort_levels: ['low', 'high'] }] });
    seedModelCatalog(company, 'claude', 'claude-fixture');
    registerCompany(company.db, { name: company.context.id, owner: 'owner' });
    return owner;
  });
  // The secondary company's project worked from the same folder; its Project Settings should suggest it.
  secondary.saveAdditionalWorkdirs(owners[1].id, 'project', 'site', [cwd], 0);
  const companies = openWebCompanies(h, 'owner', { version: 2, revision: 'fixture', companies:
    [h, secondary].map(({ context }) => ({ id: context.id, home: context.home, operator: 'owner' })) });
  secondary.setPeerCompanyHomes(companies.get('secondary')!.h.peerHomes);
  const imports = new SessionImports(companies.list.map(c => c.h),
    async () => [{ id: source, title: 'Claude site session', cwd, model: 'claude-fixture' }], join(root, 'checkout'), join(root, 'tmp'));
  const authDb = join(root, 'auth.db');
  const credentials = await seedFixtureLogin(authDb, [{ company_id: h.context.id, staff_id: owners[0].id },
    { company_id: secondary.context.id, staff_id: owners[1].id }]);
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'owner', port: 0, companies,
    scheduled: id => id === 'secondary' ? secondary : undefined, sessionImports: imports, authDb, publicOrigin: '', onListening }); });
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
    await page.goto(web.url + '/#/team');
    await page.getByLabel('Username or email').fill(credentials.login);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in' }).click();

    // ── Pool → Import session: memories default to the role's project ──
    await page.getByRole('button', { name: 'Add an agent to the Site pool pool' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Import session' }).click();
    await dialog.getByRole('combobox', { name: 'Import account' }).selectOption('claude');
    await dialog.getByRole('combobox', { name: 'External session' }).selectOption(source);
    const include = dialog.getByRole('checkbox', { name: 'Import project memories' });
    await include.waitFor();
    assert.equal(await include.isChecked(), true);
    await dialog.getByText('Import 2 project memories from Claude Code').waitFor();
    const destination = dialog.getByRole('combobox', { name: 'Memory destination' });
    assert.equal(await destination.inputValue(), 'P:site');
    assert.deepEqual(await destination.locator('option').evaluateAll(o => o.map(x => (x as HTMLOptionElement).value)), ['P:site', 'pool', 'worker']);
    await dialog.locator('details', { hasText: '2 new' }).locator('summary').click();
    await dialog.locator('tr[data-memory-file="style.md"]', { hasText: 'Tabs, not spaces' }).waitFor();
    await dialog.getByLabel('Worker name').fill('Site Worker');
    await dialog.getByRole('checkbox', { name: /confirm the working directory/ }).check();
    await dialog.getByRole('button', { name: 'Import worker' }).click();
    await page.waitForURL(/#\/team\/site-worker\/session$/);
    const op = h.staff('owner');
    assert.deepEqual(h.ctxScopeIndex(op, 'P:site').entries.map(e => e.key), ['code-style', 'deploy']);
    assert.equal(h.ctxGet(op, 'P:site', 'code-style').summary, 'Tabs, not spaces');
    assert.equal(h.ctxGet(op, 'P:site', 'deploy').value, 'Deploy with the release script.');
    assert.equal(secondary.ctxScopeIndex(secondary.staff('owner'), 'P:site').entries.length, 0, 'other company untouched');

    // ── Project Settings in the scheduled secondary company: retroactive import, then an idempotent repeat ──
    await page.goto(web.url + '/c/secondary/#/projects/site');
    const open = page.getByRole('button', { name: 'Import Claude memories…' });
    await open.click();
    const importer = page.getByRole('dialog', { name: 'Import Claude memories into Site' });
    const folder = importer.getByRole('combobox', { name: 'Claude project folder' });
    await importer.getByText('2 new.').waitFor();
    assert.equal(await folder.inputValue(), claudeProjectFolder(cwd));
    assert.match(await folder.locator('option:checked').textContent() ?? '', /★ .*2 memories \(project folder\)/);
    await importer.locator('tr[data-memory-file="deploy.md"][data-status="new"]').waitFor();
    await importer.getByRole('button', { name: 'Import memories' }).click();
    await importer.getByText(/Imported into P:site: 2 added, 0 updated, 0 unchanged/).waitFor();
    assert.equal(await importer.getByRole('button', { name: 'Import memories' }).isDisabled(), true);
    const so = secondary.staff('owner');
    assert.deepEqual(secondary.ctxScopeIndex(so, 'P:site').entries.map(e => e.key), ['code-style', 'deploy']);
    await importer.getByRole('button', { name: 'Close' }).click();
    await page.locator('section.memory-table[data-memory-scope="P:site"] button[data-memory-key="code-style"]').waitFor();
    await open.click();
    await importer.getByText('2 already present.').waitFor();
    assert.equal(await importer.getByRole('button', { name: 'Import memories' }).isDisabled(), true);
    await importer.getByRole('button', { name: 'Close' }).click();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await web.close(); }
} finally {
  secondary.db.raw.close();
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log('PASS Claude memory import during Pool session import and from Project Settings in a scheduled company');
