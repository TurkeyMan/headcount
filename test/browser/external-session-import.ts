import { disposableHome } from '../fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { seedModelCatalog } from '../fixtures/model-catalog.ts';
import { seedFixtureLogin } from '../fixtures/auth-client.ts';

const root = disposableHome('harness-import-browser-');
process.env.HARNESS_HOME = join(root, 'company');
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('../../src/web.ts');
const { SessionImports } = await import('../../src/external-session-import.ts');
const { DB } = await import('../../src/db.ts');
const { CompanyContext } = await import('../../src/company.ts');
const { registerCompany } = await import('../../src/company-registration.ts');
const { openWebCompanies } = await import('../../src/web-companies.ts');
const { ServeAuth } = await import('../../src/serve-auth.ts');
const h = new Harness(new DB(new CompanyContext(process.env.HARNESS_HOME, 'primary')));
const secondary = new Harness(new DB(new CompanyContext(join(root, 'secondary'), 'secondary')));
const worktree = join(root, 'checkout');
mkdirSync(worktree);
const cwd = realpathSync.native(worktree);

try {
  const owner = h.hire({ handle: 'owner', kind: 'human' });
  h.definePosition({ slug: 'pool', title: 'Import pool', kind: 'worker' });
  h.defineAccount({ name:'codex', provider:'codex' });
  seedModelCatalog(h, 'codex', 'gpt-fixture');
  const manager = secondary.hire({ handle: 'owner', kind: 'human' });
  secondary.definePosition({ slug: 'pool', title: 'Second pool', kind: 'worker' });
  secondary.defineAccount({ name:'codex', provider:'codex' });
  seedModelCatalog(secondary, 'codex', 'gpt-fixture');
  for (const company of [h, secondary]) registerCompany(company.db, { name: company.context.id, owner: 'owner' });
  const companies = openWebCompanies(h, 'owner', { version: 2, revision: 'fixture', companies:
    [h, secondary].map(({context}) => ({ id: context.id, home: context.home, operator: 'owner' })) });
  secondary.setPeerCompanyHomes(companies.get('secondary')!.h.peerHomes);
  const imports = new SessionImports(companies.list.map(c => c.h), async (selected, account) => {
    assert.ok(selected === h || selected === secondary);
    assert.equal(account.name,'codex');
    return [
      { id:'external-two', title:'Second external session', cwd, model:'gpt-fixture' },
      { id:'external-one', title:'Existing external session', cwd, model:'gpt-fixture', updated:Date.now() },
      { id:'internal-one', title:'Headcount session', cwd:join(h.context.homesDir,'S-10-worker') },
      { id:'protected-one', title:'Protected original folder', cwd:h.context.home },
    ];
  }, cwd);
  const authDb = join(root, 'auth.db');
  const credentials = await seedFixtureLogin(authDb, [{ company_id: h.context.id, staff_id: owner.id }]);
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web=startWeb(h,{ me:'owner', port:0, companies, scheduled: id => id === 'secondary' ? secondary : undefined,
    sessionImports:imports, authDb, publicOrigin:'', onListening }); });
  const browser=await chromium.launch({executablePath:process.env.WEB_BOOT_CHROMIUM});
  try {
    const page=await browser.newPage();
    const errors:string[]=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',route=>new URL(route.request().url()).origin===web.url?route.continue():route.abort());
    assert.equal((await page.request.get(web.url + '/api/session-import/accounts')).status(), 401);
    await page.goto(web.url+'/#/team');
    await page.getByLabel('Username or email').fill(credentials.login);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('button',{name:'Add an agent to the Import pool pool'}).click();
    const dialog=page.getByRole('dialog');
    await dialog.getByRole('button',{name:'Import session'}).click();
    await dialog.getByRole('combobox',{name:'Import account'}).selectOption('codex');
    const sessions=dialog.getByRole('combobox',{name:'External session'});
    await sessions.selectOption('protected-one');
    await dialog.getByText(/worker will start in its Headcount home/).waitFor();
    assert.equal(await sessions.getByRole('option',{name:'Headcount session'}).count(),0);
    await sessions.selectOption('external-one');
    await dialog.getByText(/overlaps the live Serve checkout/).waitFor();
    await dialog.getByText(cwd,{exact:true}).waitFor();
    await dialog.getByText(/gpt-fixture/).last().waitFor();
    await dialog.getByLabel('Worker name').fill('Imported Worker');
    const submit=dialog.getByRole('button',{name:'Import worker'});
    assert.equal(await submit.isDisabled(),true);
    await dialog.getByRole('checkbox').check();
    await submit.click();
    await page.waitForURL(/#\/team\/imported-worker\/session$/);
    const worker=h.staff('imported-worker');
    assert.deepEqual(h.additionalWorkdirs(owner.id,'worker',worker.id).configured,[cwd]);
    const pending=h.activeSession(worker.id)!;
    assert.equal(pending.model,'gpt-fixture');
    assert.equal(pending.import_source,'external-one');
    assert.match(pending.prompt!,/imported into Headcount.*rest_note/s);

    const path = web.url + '/api/companies/secondary/session-import';
    const request = page.request;
    const post = (data: object) => request.post(path, { headers: { origin: web.url }, data });
    assert.equal((await request.get(path + '/accounts')).status(), 404);
    assert.equal((await request.get(path + '/list?account=codex')).status(), 404);
    assert.equal((await post({})).status(), 404);
    const auth = new ServeAuth(authDb);
    try {
      const user = await (await request.get(web.url + '/api/auth/me')).json();
      auth.setGrant(user.id, 'secondary', manager.id);
    } finally { auth.close(); }
    const accounts = await (await request.get(path + '/accounts')).json();
    assert.ok(accounts.some((a: { name: string }) => a.name === 'codex'));
    const rows = await (await request.get(path + '/list?account=codex')).json();
    assert.deepEqual(rows.map((r: { id: string }) => r.id).sort(), ['external-two', 'protected-one']);
    const protectedRow = rows.find((r: { id: string }) => r.id === 'protected-one');
    assert.equal(protectedRow.launch, 'home');
    const forged = await post({ ...protectedRow, position:'pool', name:'Unsafe', handle:'unsafe',
      account:'codex', launch:'original', confirmed:true });
    assert.equal(forged.status(), 400);
    assert.match((await forged.json()).error, /working folder changed/);

    await page.goto(web.url + '/c/secondary/#/team');
    await page.getByRole('button',{name:'Add an agent to the Second pool pool'}).click();
    await dialog.getByRole('button',{name:'Import session'}).click();
    await dialog.getByRole('combobox',{name:'Import account'}).selectOption('codex');
    await sessions.selectOption('external-two');
    await dialog.getByLabel('Worker name').fill('Imported Worker');
    await dialog.getByRole('checkbox').check();
    await submit.click();
    await page.waitForURL(/\/c\/secondary\/#\/team\/imported-worker\/session$/);
    const second = secondary.staff('imported-worker');
    assert.equal(secondary.activeSession(second.id)!.import_source, 'external-two');
    assert.deepEqual(secondary.additionalWorkdirs(manager.id,'worker',second.id).configured,[cwd]);
    assert.equal(h.activeSession(worker.id)!.import_source, 'external-one');
    assert.deepEqual(errors,[]);
  } finally { await browser.close();await web.close(); }
} finally {
  secondary.db.raw.close();
  h.db.raw.close();
  rmSync(root,{recursive:true,force:true,maxRetries:3});
}
console.log('PASS pool import confirmation, filtering, cwd and imported worker');
