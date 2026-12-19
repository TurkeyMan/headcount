// T248 explicit supported disposable normal-entry and scoped-grant verification.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createRolesConfigurationFixture} from '../fixtures/roles-configuration.ts';
assert.ok(process.argv.includes('--permitted-browser-run'));
const out=resolve(process.argv.find(x=>x.startsWith('--output='))?.slice(9)||'../t248-browser-proof');await mkdir(out,{recursive:true});
const report={source:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),hashes:{},checks:[],errors:[],scope:'T248 synthetic ordinary entry + explicit CompanyApplication fixture binding. No live/provider/Host, record_command or dormant ticket activation.'};
for(const file of ['src/web/index.html','src/web/shell.js','src/web/shell.css','test/fixtures/roles-configuration.ts','test/browser/roles-configuration.mjs'])report.hashes[file]=createHash('sha256').update(await readFile(file)).digest('hex');
let fixture,server,browser,page,width;
const save=()=>writeFile(resolve(out,'report.json'),JSON.stringify(report,null,2));
async function step(name,fn){const entry={width,name};report.checks.push(entry);try{await fn();entry.status='PASS';entry.url=page.url();console.log('PASS',width,name);}catch(e){entry.status='FAIL';entry.error=String(e.stack||e);throw e;}finally{await save();}}
try{
 fixture=await createRolesConfigurationFixture();report.fixture={root:fixture.root,ordinary:fixture.url,scoped:fixture.scopedUrl};
 server=await chromium.launchServer({headless:true});report.owned={pid:server.process().pid,profile:server.process().spawnargs.find(x=>x.startsWith('--user-data-dir='))};browser=await chromium.connect(server.wsEndpoint());report.browser=browser.version();
 for(width of [1440,400]){
  fixture.ordinary.definePosition({slug:'coder',title:'Coder'});
  const context=await browser.newContext({viewport:{width,height:1000}});page=await context.newPage();page.on('pageerror',e=>report.errors.push({width,error:e.stack||e.message}));
  const drawer=async()=>{if(width===400&&!await page.locator('.client-sidebar').isVisible())await page.locator('.drawer-toggle').click();};
  const close=async()=>{if(width===400&&await page.locator('.client-sidebar').isVisible())await page.keyboard.press('Escape');};
  const category=async name=>{await drawer();await page.locator('.configuration-categories').getByRole('link',{name,exact:true}).click();};
  const ordinaryTitle=()=>page.locator('#main .card').first().locator('.grid2').first().locator('input').nth(1);
  await step('Roles deep link uses one actual configuration list and single main editor',async()=>{
   await page.goto(fixture.url+'/#/roles/coder');await ordinaryTitle().waitFor();assert.equal(await ordinaryTitle().inputValue(),'Coder');await drawer();
   assert.equal(await page.locator('.client-rail a[href="#/roles"]').count(),0);assert.equal(await page.locator('.client-rail a[aria-current]').getAttribute('href'),'#/settings');
   assert.equal(await page.locator('.configuration-categories a[aria-current]').textContent(),'Roles');assert.equal(await page.locator('.configuration-roles a[href="#/roles/coder"]').count(),1);
   assert.equal(await page.locator('#main .split').count(),0);assert.equal(await page.locator('#main .list').count(),0);assert.equal(await page.locator('.configuration-roles a[href="#/roles/coder"]').getAttribute('class'),'on');await close();
  });
  await step('mounted unsaved title survives state polling, drawer and current category reselection',async()=>{
   const title=ordinaryTitle();await title.fill('UNSAVED '+width);await title.evaluate(n=>window.roleInput=n);
   await page.waitForResponse(r=>r.url()===fixture.url+'/api/state');assert.equal(await title.inputValue(),'UNSAVED '+width);assert.ok(await title.evaluate(n=>n===window.roleInput));
   await category('Roles');assert.equal(await title.inputValue(),'UNSAVED '+width);assert.ok(await title.evaluate(n=>n===window.roleInput));
   await page.locator('.client-rail a[href="#/settings"]').click();assert.equal(await title.inputValue(),'UNSAVED '+width);assert.ok(await title.evaluate(n=>n===window.roleInput));
  });
  await step('Settings and Accounts retain their categories; Roles returns to remembered selection',async()=>{
   await category('Settings');await page.locator('#main h1').filter({hasText:/^Settings$/}).waitFor();await category('Accounts');await drawer();
   await page.locator('.configuration-accounts a[href="#/accounts/first"]').click();await page.getByRole('button',{name:'Save',exact:true}).waitFor();
   await category('Roles');await ordinaryTitle().waitFor();assert.match(page.url(),/#\/roles\/coder$/);assert.equal(await ordinaryTitle().inputValue(),'Coder');
   await drawer();await page.screenshot({path:resolve(out,width+'-ordinary.png')});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await close();
  });
  await step('ordinary role Save and New role deep link retain actual workflows',async()=>{
   await ordinaryTitle().fill('Saved coder '+width);await page.getByRole('button',{name:'Save',exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('#main .actions')?.textContent.includes('Saved.'));
   assert.equal(fixture.ordinary.position('coder').title,'Saved coder '+width);
   // T-8: an untouched Network control is not sent; Off and back to the default persist through the real tool path
   assert.equal(fixture.ordinary.position('coder').network??null,null);
   const network=page.getByRole('combobox',{name:'Network access',exact:true});
   for(const [value,stored] of [['off',0],['',null]]){
    // act() clears its note on click and sets .okmsg only once the save handler has finished
    await network.selectOption(value);await page.getByRole('button',{name:'Save',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#main .actions .okmsg'));
    assert.equal(fixture.ordinary.position('coder').network??null,stored);
    await page.waitForFunction(v=>document.querySelector('#main select[aria-label="Network access"]')?.value===v,value);
   }
   await page.goto(fixture.url+'/#/roles/new');const create=page.getByRole('button',{name:'Create role',exact:true});await create.waitFor();assert.equal(await create.count(),1);
   assert.equal(await page.locator('#main .split').count(),0);
  });
  await step('late ordinary Roles read cannot overwrite another configuration category',async()=>{
   let held,resolveHeld;const pending=new Promise(r=>resolveHeld=r);
   await page.route('**/api/positions',async route=>{const response=await route.fetch();held={route,response};resolveHeld();});
   await page.evaluate(()=>location.hash='#/roles/coder');await pending;await category('Settings');await page.locator('#main h1').filter({hasText:/^Settings$/}).waitFor();
   await held.route.fulfill({response:held.response});await page.unroute('**/api/positions');assert.equal(await page.locator('#main h1').filter({hasText:/^Settings$/}).count(),1);assert.equal(await page.locator('.configuration-roles').isVisible(),false);
  });
  await step('scoped real grants mount Roles list/editor without ordinary fallback',async()=>{
   await page.goto(fixture.scopedUrl+'/#/roles/same-role');await ordinaryTitle().waitFor();assert.equal(await ordinaryTitle().inputValue(),'OpenWatt role');await drawer();
   assert.equal(await page.locator('.configuration-roles a[href="#/roles/same-role"]').count(),1);assert.equal(await page.locator('.configuration-roles a[href="#/create-role"]').count(),1);
   assert.equal(await page.locator('#main .split').count(),0);await close();
  });
  await step('separate editor grant denial keeps authorized basic list and disables editing',async()=>{
   fixture.scoped.grant('openwatt','role-editor','same-role',false);await page.evaluate(()=>location.hash='#/roles');await drawer();
   await page.locator('.configuration-roles a[href="#/roles/same-role"]').click();await page.getByRole('button',{name:'Save unavailable'}).waitFor();
   assert.ok(await page.getByRole('button',{name:'Save unavailable'}).isDisabled());assert.ok(!(await page.locator('#main').textContent()).includes('GRANTED_ROLE_PROMPT_openwatt'));
   assert.equal(await page.locator('#main input:not([disabled])').count(),0);await drawer();assert.equal(await page.locator('.configuration-roles a[href="#/roles/same-role"]').count(),1);await close();
   fixture.scoped.grant('openwatt','role-editor','same-role',true);
  });
  await step('literal new role and specific detail deep links remain scoped existing roles',async()=>{
   await page.evaluate(()=>location.hash='#/roles/new');await ordinaryTitle().waitFor();assert.equal(await ordinaryTitle().inputValue(),'OpenWatt literal new role');
   assert.equal(await page.getByRole('button',{name:'Save',exact:true}).count(),1);
   await page.evaluate(()=>location.hash='#/roles/same-role/specific');await ordinaryTitle().waitFor();await page.waitForFunction(()=>document.querySelector('#main input[disabled]')?.value==='same-role');
  });
  await step('create-only route stays distinct and origin draft survives company switching',async()=>{
   await drawer();await page.locator('.configuration-roles a[href="#/create-role"]').click();const form=page.locator('.role-create-view form');await form.waitFor();
   await form.locator('[name="slug"]').fill('draft-'+width);await form.locator('[name="title"]').fill('Origin draft '+width);
   await drawer();assert.equal(await page.locator('.configuration-roles a[href="#/roles"]').textContent(),'All roles');
   await page.getByRole('combobox',{name:'Company',exact:true}).selectOption('beautifulcode');await page.locator('.role-create-view form [name="slug"]').waitFor();
   await page.waitForFunction(()=>document.querySelector('.role-create-view [name="slug"]')?.value==='');
   await drawer();await page.getByRole('combobox',{name:'Company',exact:true}).selectOption('openwatt');await page.waitForFunction(w=>document.querySelector('.role-create-view [name="slug"]')?.value==='draft-'+w,width);
   await close();
  });
  await step('hint removal hides scoped creation without granting ordinary new-role behavior',async()=>{
   await page.evaluate(()=>{location.hash='#/roles';window.t248.rebind(false);});await drawer();await page.locator('.configuration-roles').getByText('Role creation unavailable',{exact:false}).waitFor();
   assert.equal(await page.locator('.configuration-roles a[href="#/create-role"]').count(),0);
   await page.evaluate(()=>location.hash='#/create-role');await page.locator('#main').getByText('Role creation unavailable',{exact:false}).waitFor();assert.equal(await page.locator('.role-create-view form').count(),0);
  });
  await step('late company list cannot paint another company; null clears role content and deep-link memory',async()=>{
   await page.evaluate(()=>{location.hash='#/roles';window.t248.rebind(true);});await drawer();await page.locator('.configuration-roles a[href="#/roles/same-role"]').waitFor();
   let held,resolveHeld;const pending=new Promise(r=>resolveHeld=r);
   await page.route('**/api/companies/openwatt/management/positions',async route=>{const response=await route.fetch();held={route,response};resolveHeld();});
   await page.evaluate(()=>location.hash='#/roles/same-role');await pending;await drawer();await page.getByRole('combobox',{name:'Company',exact:true}).selectOption('beautifulcode');
   await ordinaryTitle().waitFor();await page.waitForFunction(()=>[...document.querySelectorAll('#main input')].some(n=>n.value==='BeautifulCode role'));
   await held.route.fulfill({response:held.response});await page.unroute('**/api/companies/openwatt/management/positions');await drawer();
   assert.ok(!(await page.locator('.configuration-roles').textContent()).includes('OpenWatt role'));await page.screenshot({path:resolve(out,width+'-scoped.png')});
   await page.evaluate(()=>window.t248.clear());assert.equal(await page.locator('.configuration-roles').textContent(),'');assert.equal(await page.locator('.configuration-categories a').filter({hasText:'Roles'}).getAttribute('href'),'#/roles');
   assert.match(await page.locator('#view-host').textContent(),/No company selected/);assert.equal(fixture.scoped.dispatches,0);
  });
  await context.close();
 }
 assert.equal(report.errors.length,0);report.result='PASS';
}catch(e){report.result='FAIL';report.error=String(e.stack||e);process.exitCode=1;await page?.screenshot({path:resolve(out,'failure.png')}).catch(()=>{});}
finally{
 await browser?.close();await server?.close();await fixture?.close();report.fixtureHomeAbsent=fixture?!existsSync(fixture.root):null;
 if(report.owned){try{process.kill(report.owned.pid,0);report.owned.absent=false;}catch(e){report.owned.absent=e.code==='ESRCH';}}await save();console.log(JSON.stringify({result:report.result,checks:report.checks.length,error:report.error,errors:report.errors,owned:report.owned,fixtureHomeAbsent:report.fixtureHomeAbsent},null,2));
}
