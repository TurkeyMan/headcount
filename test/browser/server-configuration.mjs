// Manual normal-entry verification; owned Chromium and disposable DB only.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createConfigurationFixture} from '../fixtures/server-configuration.ts';
const out=resolve(process.argv[2]||'evidence/server-configuration');await mkdir(out,{recursive:true});
const report={checks:[],errors:[],widths:[],scope:'T200 normal served entry; synthetic disposable accounts, no external sign-in/refresh/provider action'};
let browser,fixture;
const pass=(width,label)=>report.checks.push({width,label,pass:true});
try{
 fixture=await createConfigurationFixture();browser=await chromium.launch({headless:true});report.browser=browser.version();
 for(const width of [1440,400]){
  const context=await browser.newContext({viewport:{width,height:1000},hasTouch:width===400}),page=await context.newPage();
  page.on('pageerror',e=>report.errors.push({width,error:e.stack||e.message}));
  const drawer=async()=>{if(width===400&&!await page.locator('.client-sidebar').isVisible())await page.locator('.drawer-toggle').click();};
  const category=async name=>{await drawer();await page.locator('.configuration-categories').getByRole('link',{name,exact:true}).click();};
  try{
   await page.goto(fixture.url+'/#/accounts/alpha',{waitUntil:'domcontentloaded'});
   await page.locator('#main .detail h1').filter({hasText:'alpha'}).waitFor();
   await page.getByRole('button',{name:'Save',exact:true}).waitFor();
   assert.equal(await page.locator('.client-rail a[href="#/accounts"]').count(),0);
   assert.equal(await page.locator('.client-rail a[href="#/settings"] svg').count(),1);
   assert.equal(await page.locator('.client-rail a[aria-current]').getAttribute('title'),'Server configuration');
   assert.equal(await page.locator('#main .split').count(),0);
   assert.equal(await page.locator('#main .detail .grid2 input').first().inputValue(),'alpha');
   assert.equal(await page.locator('#main .detail .grid2 input').first().isDisabled(),true);
   assert.ok(await page.locator('#main code.cmd').isVisible());
   pass(width,'account deep link selects one Server cog and retains real editor/sign-in without duplicate split');
   const actions=[];
   await page.route('**/api/accounts/refresh',async route=>{actions.push({kind:'refresh',args:route.request().postDataJSON()});await route.fulfill({json:{}});});
   await page.route('**/api/tool/account_define',async route=>{actions.push({kind:'save',args:route.request().postDataJSON()});await route.fulfill({json:{ok:true,result:{name:'alpha'}}});});
   await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/accounts'),page.getByRole('button',{name:'Check now',exact:true}).click()]);
   await page.getByRole('button',{name:'Save',exact:true}).waitFor();
   await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/accounts'),page.getByRole('button',{name:'Save',exact:true}).click()]);
   await page.getByRole('button',{name:'Save',exact:true}).waitFor();
   assert.deepEqual(actions[0],{kind:'refresh',args:{name:'alpha'}});
   assert.deepEqual(actions[1],{kind:'save',args:{name:'alpha',provider:'claude',kind:'default',value:'',default_model:'',note:'Fixture alpha note'}});
   pass(width,'actual Check now and Save handlers retain request payloads through intercepted provider-safe transport');
   let refreshed=false;
   await page.route('**/api/accounts',async route=>{
    const response=await route.fetch(),json=await response.json();
    if(refreshed)json.accounts.find(a=>a.name==='alpha').usage={ok:true,identity:'Refreshed fixture identity',plan:'Fixture plan',windows:[],models:[]};
    await route.fulfill({json});
   });
   let finishRefresh,refreshArrived;const deferredRefresh=new Promise(ok=>{refreshArrived=ok;});
   await page.route('**/api/accounts/refresh',async route=>{refreshArrived();await new Promise(ok=>{finishRefresh=ok;});refreshed=true;await route.fulfill({json:{}});},{times:1});
   const successorRead=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/accounts');
   await page.getByRole('button',{name:'Save',exact:true}).click();await deferredRefresh;await successorRead;
   await page.getByRole('button',{name:'Save',exact:true}).waitFor();
   assert.equal(await page.locator('#main').getByText('Refreshed fixture identity',{exact:true}).count(),0);
   finishRefresh();await page.locator('#main').getByText('Refreshed fixture identity',{exact:true}).waitFor();
   pass(width,'deferred post-Save refresh repaints the successor with fresh sign-in status without manual navigation');
   await drawer();
   assert.equal(await page.locator('.configuration-category[aria-current]').textContent(),'Accounts');
   assert.ok(await page.locator('.configuration-accounts a[href="#/accounts/beta"]').isVisible());
   await page.screenshot({path:resolve(out,`${width}-accounts-sidebar.png`)});
   await page.locator('.configuration-accounts a[href="#/accounts/beta"]').click();
   await page.locator('#main .detail h1').filter({hasText:'beta'}).waitFor();
   await page.getByRole('button',{name:'Save',exact:true}).waitFor();
   assert.equal(await page.locator('#main .detail .grid2 input').first().inputValue(),'beta');
   if(width===400)assert.equal(await page.locator('.client-sidebar').isVisible(),false);
   pass(width,'existing account list selects beta and closes mobile drawer');
   await category('Settings');await page.locator('#main > .top h1').filter({hasText:/^Settings$/}).waitFor();
   assert.ok((await page.locator('#main').textContent()).includes('Read only'));
   assert.ok((await page.locator('#main').textContent()).includes('Observed: Unknown'));
   assert.equal(await page.locator('.configuration-accounts').isVisible(),false);
   await page.screenshot({path:resolve(out,`${width}-settings.png`)});
   await drawer();assert.equal(await page.locator('.configuration-category[aria-current]').textContent(),'Settings');
   await page.locator('.configuration-categories').getByRole('link',{name:'Accounts',exact:true}).click();
   await page.locator('#main .detail .muted').filter({hasText:'Pick an account'}).waitFor();
   pass(width,'Settings provenance remains read-only; Accounts category opens existing overview');
   await drawer();await page.getByRole('button',{name:'Register account',exact:true}).click();
   await page.getByRole('heading',{name:'Register an account',exact:true}).waitFor();
   assert.equal(await page.locator('#main .detail .grid2 input').first().isDisabled(),false);
   await page.goBack();await page.locator('#main .detail .muted').filter({hasText:'Pick an account'}).waitFor();
   await page.goBack();await page.getByRole('heading',{name:'Settings',exact:true}).waitFor();
   await page.goForward();await page.locator('#main .detail .muted').filter({hasText:'Pick an account'}).waitFor();
   pass(width,'registration route and browser Back/Forward preserve category selection');
   // Hold the actual Settings HTTP result, then leave and return (ABA).
   let release,arrived;const held=new Promise(ok=>{arrived=ok;});
   await page.route('**/api/settings',async route=>{const response=await route.fetch();arrived();await new Promise(ok=>{release=ok;});await route.fulfill({response});},{times:1});
   await category('Settings');await held;
   await category('Accounts');await page.locator('#main .detail .muted').filter({hasText:'Pick an account'}).waitFor();
   release();await page.waitForResponse(r=>new URL(r.url()).pathname==='/api/settings');
   await page.waitForTimeout(50);assert.equal(await page.locator('#main > .top h1').textContent(),'Accounts');
   pass(width,'late Settings response cannot replace Accounts after category switch');
   let releaseAccounts,accountsArrived;const heldAccounts=new Promise(ok=>{accountsArrived=ok;});
   await page.route('**/api/accounts',async route=>{const response=await route.fetch();accountsArrived();await new Promise(ok=>{releaseAccounts=ok;});await route.fulfill({response});},{times:1});
   await page.evaluate(()=>{location.hash='#/accounts/alpha';});await heldAccounts;
   await category('Settings');await page.getByRole('heading',{name:'Settings',exact:true}).waitFor();
   const settingsNode=await page.locator('#main > .top').evaluate(node=>{window.savedSettingsNode=node;return true;});assert.ok(settingsNode);
   releaseAccounts();await page.waitForResponse(r=>new URL(r.url()).pathname==='/api/accounts');await page.waitForTimeout(50);
   assert.ok(await page.locator('#main > .top').evaluate(node=>node===window.savedSettingsNode));
   pass(width,'late account read cannot attach a stale list or replace Settings');
   await page.locator('.client-rail a[href="#/roles"]').click();
   await page.locator('#main > .top h1').filter({hasText:'Roles'}).waitFor();
   assert.equal(await page.locator('.client-sidebar').isVisible(),false);
   await page.locator('.client-rail a[href="#/team"]').click();
   await page.waitForFunction(()=>document.querySelector('.sidebar-heading strong').textContent==='Team');
   await drawer();assert.ok(await page.locator('.team-context').isVisible());
   if(width===400){await page.keyboard.press('Escape');assert.equal(await page.locator('.drawer-toggle').evaluate(n=>n===document.activeElement),true);}
   await page.locator('.client-rail a[href="#/settings"]').click();await page.getByRole('heading',{name:'Settings',exact:true}).waitFor();
   pass(width,'Roles collapse and populated People sidebar/focus survive configuration navigation');
   const work=await page.locator('.client-work').boundingBox();assert.equal(work.x,width===400?56:384);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
   pass(width,'configuration fits viewport with one sidebar track');
   report.widths.push(width);
  }finally{await context.close();}
 }
 assert.equal(report.errors.length,0);report.result='PASS';
}catch(e){report.result='FAIL';report.error=e.stack;process.exitCode=1;}
finally{await browser?.close();await fixture?.dispose();await writeFile(resolve(out,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));}
