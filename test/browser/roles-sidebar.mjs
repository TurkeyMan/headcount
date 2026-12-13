// Explicit served UI verification on owned disposable homes. No production auth/Host/provider.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createRolesFixture} from '../fixtures/roles-sidebar-server.ts';
const out=resolve(process.argv[2]||'evidence/roles-sidebar');await mkdir(out,{recursive:true});
const report={checks:[],errors:[],completedWidths:[],scope:'T199 actual normal entry plus synthetic populated shell controls; no live/company authorization claim'};
let browser,fixture;
const pass=(width,label)=>report.checks.push({width,label,pass:true});
try {
 fixture=await createRolesFixture();browser=await chromium.launch({headless:true});report.browser=browser.version();
 for(const width of [1440,400]) {
  const context=await browser.newContext({viewport:{width,height:1000},hasTouch:width===400}),page=await context.newPage();
  page.on('pageerror',error=>report.errors.push({width,error:error.stack||error.message}));
  try {
   await page.goto(fixture.url+'/#/roles/coder',{waitUntil:'domcontentloaded'});
   await page.locator('#main .detail h1').filter({hasText:'Coder'}).waitFor();
   assert.equal(await page.locator('.client-sidebar').isVisible(),false);
   assert.equal(await page.locator('.drawer-toggle').isVisible(),false);
   const bounds=await page.locator('.client-work').boundingBox();assert.equal(bounds.x,width===400?56:64);assert.ok(bounds.width>=width-bounds.x-1);
   assert.ok(await page.locator('#main .split > .list').isVisible());assert.ok(await page.locator('#main .split > .detail').isVisible());
   pass(width,'normal Roles list/editor starts beside rail with no unused shell track or drawer');
   const title=page.locator('#main .detail .grid2 input').nth(1);assert.equal(await title.inputValue(),'Coder');await title.fill('Unsaved fixture title');
   await page.waitForResponse(response=>new URL(response.url()).pathname==='/api/state');assert.equal(await title.inputValue(),'Unsaved fixture title');
   pass(width,'state refresh preserves mounted role editor and unsaved text');
   await page.screenshot({path:resolve(out,`${width}-roles.png`)});
   await page.locator('#main .list a[href="#/roles/principal"]').click();await page.locator('#main .detail h1').filter({hasText:'Principal'}).waitFor();
   assert.match(page.url(),/#\/roles\/principal$/);pass(width,'real inner role list selection/deep link still works');
   await page.locator('.client-rail a[href="#/team"]').click();await page.locator('#team .person').first().waitFor({state:'attached'});
   if(width===400){await page.locator('.drawer-toggle').click();await page.locator('.client-sidebar').waitFor({state:'visible'});await page.keyboard.press('Escape');assert.equal(await page.locator('.drawer-toggle').evaluate(n=>n===document.activeElement),true);}
   else await page.locator('.client-sidebar').waitFor({state:'visible'});
   pass(width,'populated People sidebar and mobile drawer/focus return restore on navigation');
   await page.locator('.client-rail a[href="#/roles"]').click();await page.locator('#main .detail h1').filter({hasText:'Principal'}).waitFor();
   assert.equal(await page.locator('.client-sidebar').isVisible(),false);assert.equal(await page.locator('.drawer-toggle').isVisible(),false);
   pass(width,'returning to remembered Roles destination collapses only its empty track');
   await page.goto(fixture.componentUrl,{waitUntil:'domcontentloaded'});await page.waitForFunction(()=>Boolean(window.fixtureShell));
   await page.evaluate(()=>fixtureShell.update({view:'roles',title:'Roles'}));await page.waitForFunction(()=>document.querySelector('#side').hidden);
   await page.evaluate(()=>{const control=document.createElement('button');control.textContent='Authorized company control';window.control=control;fixtureShell.companyHost.append(control);});
   await page.waitForFunction(()=>!document.querySelector('#side').hidden);
   if(width===400)await page.locator('.drawer-toggle').click();
   assert.ok(await page.getByRole('button',{name:'Authorized company control'}).isVisible());
   await page.screenshot({path:resolve(out,`${width}-company-control.png`)});
   await page.evaluate(()=>{const control=document.createElement('select');control.setAttribute('aria-label','Authorized project control');control.append(new Option('Project','one'));window.projectControl=control;fixtureShell.projectHost.append(control);window.control.remove();});
   await page.waitForFunction(()=>!document.querySelector('#side').hidden);assert.equal(await page.evaluate(()=>fixtureShell.projectHost.firstElementChild===window.projectControl),true);
   pass(width,'asynchronously populated company/project controls retain sidebar and node identity');
   await page.evaluate(()=>{projectControl.hidden=true;});await page.waitForFunction(()=>document.querySelector('#side').hidden);
   assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains('drawer-toggle')),false);
   await page.evaluate(()=>{const side=document.createElement('div');side.textContent='Roles supplied sidebar';window.roleSide=side;fixtureShell.setSidebar('roles',side);});
   await page.waitForFunction(()=>!document.querySelector('#side').hidden);assert.equal(await page.evaluate(()=>roleSide.isConnected),true);
   pass(width,'hidden controls do not reserve space; a real Roles sidebar remains usable');
   await page.evaluate(()=>{roleSide.remove();fixtureShell.update({view:'team',title:'Messages'});});
   if(width===400){await page.locator('.drawer-toggle').click();await page.locator('.drawer-close').waitFor({state:'visible'});await page.evaluate(()=>fixtureShell.update({view:'roles',title:'Roles'}));
    await page.waitForFunction(()=>document.querySelector('#side').hidden);assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains('client-title')),true);}
   else {await page.evaluate(()=>fixtureShell.update({view:'roles',title:'Roles'}));await page.waitForFunction(()=>document.querySelector('#side').hidden);}
   pass(width,'collapse closes an empty drawer without focusing a hidden toggle');
   await page.evaluate(()=>fixtureShell.update({view:'accounts',title:'Accounts'}));await page.waitForFunction(()=>!document.querySelector('#side').hidden);
   pass(width,'Accounts remains unchanged for the separate configuration task');
   if(width===1440){await page.setViewportSize({width:1000,height:900});await page.evaluate(()=>fixtureShell.update({view:'roles',title:'Roles'}));await page.waitForFunction(()=>document.querySelector('#side').hidden);assert.equal((await page.locator('.client-work').boundingBox()).x,64);pass(1000,'medium breakpoint also removes the unused 280px track');}
   report.completedWidths.push(width);
  }finally{await context.close();}
 }
 assert.equal(report.errors.length,0);report.result='PASS';
}catch(error){report.result='FAIL';report.error=error.stack;process.exitCode=1;}
finally{await browser?.close();await fixture?.dispose();await writeFile(resolve(out,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({result:report.result,checks:report.checks.length,completedWidths:report.completedWidths,error:report.error,errors:report.errors},null,2));}
