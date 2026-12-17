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
const h = new Harness();
const worktree = join(root, 'checkout');
mkdirSync(worktree);
const cwd = realpathSync.native(worktree);

try {
  const owner = h.hire({ handle: 'owner', kind: 'human' });
  h.definePosition({ slug: 'pool', title: 'Import pool', kind: 'worker' });
  h.defineAccount({ name:'codex', provider:'codex' });
  seedModelCatalog(h, 'codex', 'gpt-fixture');
  const imports = new SessionImports([], async (_h, account) => {
    assert.equal(account.name,'codex');
    return [
      { id:'external-one', title:'Existing external session', cwd, model:'gpt-fixture', updated:Date.now() },
      { id:'internal-one', title:'Headcount session', cwd:join(h.context.homesDir,'S-10-worker') },
      { id:'protected-one', title:'Protected original folder', cwd:h.context.home },
    ];
  }, cwd);
  const authDb = join(root, 'auth.db');
  const credentials = await seedFixtureLogin(authDb, [{ company_id: h.context.id, staff_id: owner.id }]);
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web=startWeb(h,{ me:'owner', port:0, sessionImports:imports, authDb, publicOrigin:'', onListening }); });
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
    assert.deepEqual(errors,[]);
  } finally { await browser.close();await web.close(); }
} finally {
  h.db.raw.close();
  rmSync(root,{recursive:true,force:true,maxRetries:3});
}
console.log('PASS pool import confirmation, filtering, cwd and imported worker');
