import { disposableHome } from '../fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { seedModelCatalog } from '../fixtures/model-catalog.ts';
import { seedFixtureLogin } from '../fixtures/auth-client.ts';

const root = disposableHome('harness-import-browser-');
process.env.HARNESS_HOME = join(root, 'company');
process.env.CODEX_HOME = join(root, 'codex-profile');
process.env.HARNESS_CODEX_BIN = fileURLToPath(new URL('../fixtures/local-codex-fork.cjs', import.meta.url));
mkdirSync(process.env.CODEX_HOME);
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('../../src/web.ts');
const { SessionImports } = await import('../../src/external-session-import.ts');
const { DB } = await import('../../src/db.ts');
const { CompanyContext } = await import('../../src/company.ts');
const { registerCompany } = await import('../../src/company-registration.ts');
const { openWebCompanies } = await import('../../src/web-companies.ts');
const { ServeAuth } = await import('../../src/serve-auth.ts');
const { Host } = await import('../../src/host.ts');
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
  secondary.defineAccount({ name:'claude', provider:'claude' });
  seedModelCatalog(secondary, 'claude', 'claude-fixture');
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
      ...(selected === h ? [
        ...Array.from({length:157}, (_, i) => ({ id:`recent-${i}`, title:'Recent session', cwd })),
        { id:'last-by-date', title:'Older external session', cwd },
      ] : []),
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
    const search=dialog.getByRole('searchbox',{name:'Search sessions'});
    await search.fill('SECOND EXTERNAL');
    await sessions.getByRole('option',{name:'Second external session'}).waitFor({ state:'attached' });
    assert.equal(await sessions.getByRole('option',{name:'Existing external session'}).count(),0);
    await search.fill('checkout');
    await sessions.getByRole('option',{name:'Existing external session'}).waitFor({ state:'attached' });
    assert.equal(await sessions.getByRole('option',{name:'Protected original folder'}).count(),0);
    await search.fill('last-by-date');
    await sessions.getByRole('option',{name:'Older external session'}).waitFor({ state:'attached' });
    await search.clear();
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
    await page.getByText('Preserved native history', { exact:true }).waitFor();
    await page.getByText('Preserved native answer', { exact:true }).waitFor();
    assert.equal(await page.getByLabel('Session', { exact:true }).getByRole('option').count(), 1);
    const worker=h.staff('imported-worker');
    assert.deepEqual(h.additionalWorkdirs(owner.id,'worker',worker.id).configured,[cwd]);
    const pending=h.activeSession(worker.id)!;
    assert.equal(pending.model,'gpt-fixture');
    assert.equal(pending.import_source,'external-one');
    assert.equal(pending.turns, 0);
    assert.equal(pending.import_pending, 0);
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
    secondary.pauseAccount(secondary.account('codex').id, '2099-01-01T00:00:00Z', 'limit');
    await page.getByRole('button',{name:'Add an agent to the Second pool pool'}).click();
    await dialog.getByRole('button',{name:'Import session'}).click();
    await dialog.getByRole('combobox',{name:'Import account'}).selectOption('codex');
    await sessions.selectOption('external-two');
    await dialog.getByLabel('Worker name').fill('Imported Worker');
    await dialog.getByRole('checkbox').check();
    await submit.click();
    await page.waitForURL(/\/c\/secondary\/#\/team\/imported-worker\/session$/);
    await page.getByText('Preserved native history', { exact:true }).waitFor();
    await page.getByText('Preserved native answer', { exact:true }).waitFor();
    assert.equal(await page.getByLabel('Session', { exact:true }).getByRole('option').count(), 1);
    const second = secondary.staff('imported-worker');
    const secondSession = secondary.activeSession(second.id)!;
    assert.equal(secondSession.import_source, 'external-two');
    assert.equal(secondSession.turns, 0);
    assert.deepEqual(secondary.additionalWorkdirs(manager.id,'worker',second.id).configured,[cwd]);
    assert.equal(h.activeSession(worker.id)!.import_source, 'external-one');

    const change = page.locator('details').filter({ hasText:'Change model or account' });
    await change.locator('summary').click();
    await change.locator('select').first().selectOption('claude');
    await change.locator('input[list]').fill('claude-fixture');
    await change.getByRole('button', { name:'Switch, keeping full history' }).click();
    await change.getByText(/switches to claude-fixture on claude/).waitFor();
    assert.equal(secondary.session(secondSession.id).turns, 0);

    const host = new Host(secondary, { log:()=>{}, backends:{
      query: (({options,prompt}:any) => (async function*(){
        const entries = await options.sessionStore.load({ sessionId:options.resume });
        assert.match(JSON.stringify(entries), /Preserved native history.*Preserved native answer/s);
        const input = (await prompt[Symbol.asyncIterator]().next()).value;
        assert.match(input.message.content, /moved from.*imported into Headcount.*rest_note/s);
        yield {type:'system',subtype:'init',model:'claude-fixture',session_id:options.resume};
        yield {...input,isReplay:true};
        yield {type:'result',subtype:'success',is_error:false,result:'',user_message_uuids:[input.uuid]};
      })()) as any,
    } });
    try { await host.runTurn(secondSession.id); }
    finally { await host.stop(); }
    const switched = secondary.session(secondSession.id);
    assert.equal(switched.runtime, 'claude');
    assert.equal(switched.turns, 1);
    assert.equal(switched.error, null);
    await page.getByText(/Runs in Claude Code on the claude account/).waitFor();
    assert.equal(await page.getByLabel('Session', { exact:true }).getByRole('option').count(), 1);

    const fallback = await post({ ...protectedRow, position:'pool', name:'Home import', handle:'home-import',
      account:'codex', confirmed:true });
    assert.equal(fallback.status(), 200, await fallback.text());
    const homeSession = secondary.activeSession(secondary.staff('home-import').id)!;
    assert.equal(homeSession.launch_cwd, null);
    assert.equal(homeSession.import_pending, 0);
    assert.deepEqual(secondary.additionalWorkdirs(manager.id,'worker',homeSession.staff_id).configured, []);
    assert.deepEqual(errors,[]);
  } finally { await browser.close();await web.close(); }
} finally {
  secondary.db.raw.close();
  h.db.raw.close();
  rmSync(root,{recursive:true,force:true,maxRetries:3});
}
console.log('PASS pool import confirmation, filtering, immediate history and in-place switching in a scheduled company');
