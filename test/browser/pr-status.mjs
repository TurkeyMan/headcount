// Explicit isolated browser verification. Never imported by root test discovery.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createPrFixture} from '../fixtures/pr-status-server.ts';
const out=resolve(process.argv[2]||'evidence/pr-status');await mkdir(out,{recursive:true});
const report={scope:'T195 current app, synthetic registered observations, no live GitHub/Host/provider',checks:[],errors:[],widths:[],browser:null};
let browser;
function pass(width,label){report.checks.push({width,label,pass:true});}
try {
 browser=await chromium.launch({headless:true});report.browser=browser.version();
 for(const width of [1440,390]) {
  const fixture=await createPrFixture(),context=await browser.newContext({viewport:{width,height:900},hasTouch:width===390});
  const page=await context.newPage();page.on('pageerror',error=>report.errors.push({width,error:error.stack||error.message}));
  await context.route('https://github.com/**',route=>route.fulfill({contentType:'text/html',body:'<title>Synthetic PR target</title><p>Fixture link target</p>'}));
  try {
   await page.goto(fixture.url,{waitUntil:'domcontentloaded'});
   await page.locator('.person[data-handle="draft"] .row-pr').waitFor({state:'attached'});
   if(width===390)await page.locator('.drawer-toggle').click();
   for(const name of ['draft','open','failed','merged','unknown'])await page.locator(`.person[data-handle="${name}"] .row-pr.pr-${name}`).waitFor();
   pass(width,'draft/open/failed/merged/neutral states on ordinary served rows');
   const row=name=>page.locator(`.person[data-handle="${name}"]`);
   const link=row('open').locator('.row-pr');assert.equal(await link.getAttribute('target'),'_blank');assert.match(await link.getAttribute('rel'),/noopener/);
   assert.match(await link.getAttribute('aria-label'),/Open; observed/);
   const parentHash=await page.evaluate(()=>location.hash),popupWait=page.waitForEvent('popup');
   if(width===390)await link.tap();else{await link.focus();await page.keyboard.press('Enter');}
   const popup=await popupWait;await popup.waitForLoadState('domcontentloaded');assert.match(popup.url(),/github\.com\/TurkeyMan\/headcount\/pull\/102$/);await popup.close();
   assert.equal(await page.evaluate(()=>location.hash),parentHash);pass(width,'keyboard/touch opens safe PR in a separate tab without navigating app');
   // A PR anchor closes the mobile drawer through the existing sidebar handler.
   if(width===390&&!await page.locator('.client-sidebar').isVisible())await page.locator('.drawer-toggle').click();
   const multiple=row('multiple').locator('.row-pr');await multiple.click();await page.locator('.pr-chooser').waitFor({state:'visible'});
   assert.equal(await page.locator('.pr-chooser a').count(),2);assert.match(await page.locator('.pr-chooser').innerText(),/Several references/);
   await page.keyboard.press('Escape');await page.locator('.pr-chooser').waitFor({state:'detached'});await page.waitForFunction(()=>document.activeElement?.classList.contains('row-pr'));
   pass(width,'ambiguous PR chooser and Escape focus return');
   await row('draft').locator('.row-info').focus();await page.keyboard.press('Enter');await page.locator('.person-details').waitFor({state:'visible'});
   await page.screenshot({path:resolve(out,`${width}-info.png`)});await page.locator('.person-details button').filter({hasText:'Close'}).click();
   assert.equal(await row('draft').locator('.row-info svg').count(),1);assert.equal(await row('draft').locator('.row-info').innerText(),'');
   pass(width,'SVG info action keeps native dialog and keyboard behavior');
   await row('waiting').locator('.wait').click();await page.locator('.waitpop').waitFor({state:'visible'});
   assert.match(await page.locator('.waitpop').innerText(),/Fixture waiting popover/);assert.equal(await row('waiting').locator('.wait svg').count(),1);
   await page.screenshot({path:resolve(out,`${width}-waiting.png`)});await page.keyboard.press('Escape');
   pass(width,'SVG waiting action preserves the existing rest/wait popover');
   if(width===390&&!await page.locator('.client-sidebar').isVisible())await page.locator('.drawer-toggle').click();
   fixture.set('open','merged');await row('open').locator('.row-pr.pr-merged').waitFor({timeout:15000});
   pass(width,'existing state refresh updates the observed PR status');
   await row('multiple').locator('.row-pr').click();await page.locator('.pr-chooser').waitFor({state:'visible'});
   const changingChoice=page.locator('.pr-chooser a[href$="/106"]');await changingChoice.focus();
   fixture.set('multiple','merged');await page.locator('.pr-chooser a.pr-merged[href$="/106"]').waitFor({timeout:15000});
   assert.match(await page.evaluate(()=>document.activeElement?.href||''),/\/106$/);
   pass(width,'open chooser refresh preserves focused safe link while status changes');
   await page.screenshot({path:resolve(out,`${width}-choices.png`)});await page.keyboard.press('Escape');
   const geometry=await page.evaluate(()=>{
    const rows=[...document.querySelectorAll('.person')].map(row=>{const box=row.getBoundingClientRect(),nodes=[...row.querySelectorAll('.row-ref,.row-pr,.wait,.row-info,.more')].map(n=>({kind:n.className,box:n.getBoundingClientRect()}));
     return {handle:row.dataset.handle,width:box.width,overlap:nodes.some((a,i)=>nodes.slice(i+1).some(b=>Math.min(a.box.right,b.box.right)-Math.max(a.box.left,b.box.left)>1)),outside:nodes.some(n=>n.box.left<box.left-1||n.box.right>box.right+1),pr:nodes.find(n=>n.kind.includes('row-pr'))?.box.toJSON()};});
    return {width:innerWidth,scroll:document.documentElement.scrollWidth,rows};
   });
   assert.ok(geometry.scroll<=width);assert.ok(geometry.rows.every(r=>!r.overlap&&!r.outside));assert.ok(geometry.rows.filter(r=>r.pr).every(r=>r.pr.width>=24&&r.pr.height>=(width===390?44:28)));
   pass(width,'compact rows keep separate hit areas and no horizontal overflow');
   await page.screenshot({path:resolve(out,`${width}-rows.png`)});
   await row('multiple').locator('.row-pr').click();await page.locator('.pr-chooser').waitFor({state:'visible'});
   await page.evaluate(()=>{location.hash='#/settings';});await page.locator('.pr-chooser').waitFor({state:'detached'});
   await page.locator('#main > .top h1').filter({hasText:/^Settings$/}).waitFor();
   assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains('row-pr')),false);
   pass(width,'route change closes chooser without restoring stale row focus');
   report.widths.push({width,geometry});
  }finally{await context.close();await fixture.dispose();}
 }
 assert.equal(report.errors.length,0);report.result='PASS';
}catch(error){report.result='FAIL';report.error=error.stack;process.exitCode=1;}
finally{await browser?.close();await writeFile(resolve(out,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({result:report.result,checks:report.checks.length,error:report.error,errors:report.errors},null,2));}
