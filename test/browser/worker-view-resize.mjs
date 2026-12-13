// Explicit T227 normal-entry check: disposable fixture/owned browser, never V710.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {startFixture,conv} from '../member-activity/fixture.ts';
assert.ok(process.argv.includes('--permitted-browser-run'),'Explicit separate T227 authorization required');
const out=resolve(process.argv.find(x=>x.startsWith('--output='))?.slice(9)||'../t227-browser-proof');await mkdir(out,{recursive:true});
const report={source:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),checks:[],errors:[],scope:'T227 normal ordinary entry, synthetic DB only; injected workspace not exercised; no V710 run'};
let server,browser,fixture,currentPage;
const pass=(width,label)=>report.checks.push({width,label});
try{
 fixture=await startFixture();report.fixture={url:fixture.url,home:fixture.home};
 server=await chromium.launchServer({headless:true});report.owned={pid:server.process().pid,profile:server.process().spawnargs.find(x=>x.startsWith('--user-data-dir='))};
 browser=await chromium.connect(server.wsEndpoint());report.browser=browser.version();
 for(const width of [1440,400]){
  const context=await browser.newContext({viewport:{width,height:1000}}),page=currentPage=await context.newPage();
  page.on('pageerror',e=>report.errors.push({width,error:e.stack||e.message}));
  await page.goto(fixture.url+'/#/team/worker/chat');await page.locator('.activity-resizer').waitFor();
  assert.match(page.url(),/\/worker\/activity$/);assert.equal(await page.locator('#main .tabs a').filter({hasText:/^Chat$/}).count(),0);
  assert.equal(await page.locator('#main .composer textarea').count(),1);pass(width,'legacy worker Chat link becomes Activity with one composer');
  const box=page.locator('#main .composer textarea');await box.fill('KEEP T227 '+width);await box.evaluate(n=>{window.t227Box=n;});
  const divider=page.getByRole('separator',{name:'Activity height'}),heightBefore=Number(await divider.getAttribute('aria-valuenow'));
  let rect=await divider.boundingBox();await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);await page.mouse.down();await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2+65,{steps:8});await page.mouse.up();
  assert.ok(Number(await divider.getAttribute('aria-valuenow'))>heightBefore+40);pass(width,'real pointer resizes Activity/chat height');
  await divider.focus();await page.keyboard.press('Home');assert.equal(await divider.getAttribute('aria-valuenow'),await divider.getAttribute('aria-valuemin'));
  await page.keyboard.press('ArrowDown');const afterArrow=Number(await divider.getAttribute('aria-valuenow'));assert.ok(afterArrow>Number(await divider.getAttribute('aria-valuemin')));
  await page.keyboard.press('End');assert.equal(await divider.getAttribute('aria-valuenow'),await divider.getAttribute('aria-valuemax'));
  await page.keyboard.press('Home');await page.keyboard.press('ArrowDown');pass(width,'Activity keyboard arrows/Home/End enforce bounds');
  const older=page.getByRole('button',{name:'Older',exact:true});await older.waitFor({state:'visible'});
  const feedBox=await page.locator('.member-activity-host').boundingBox(),olderBox=await older.boundingBox();
  assert.ok(olderBox.y+olderBox.height<=feedBox.y+feedBox.height+1,'feed controls remain inside minimum-sized panel');
  if(width===400)await page.locator('.drawer-toggle').click();
  const side=page.getByRole('separator',{name:'People sidebar width'});await side.waitFor({state:'visible'});
  const before=Number(await side.getAttribute('aria-valuenow'));rect=await side.boundingBox();
  await page.mouse.move(rect.x+rect.width/2,rect.y+200);await page.mouse.down();await page.mouse.move(rect.x+rect.width/2+35,rect.y+200,{steps:7});await page.mouse.up();
  assert.ok(Number(await side.getAttribute('aria-valuenow'))>before);pass(width,'real pointer resizes People sidebar');
  await side.focus();await page.keyboard.press('End');assert.equal(await side.getAttribute('aria-valuenow'),await side.getAttribute('aria-valuemax'));
  const sideBox=await page.locator('.client-sidebar').boundingBox();assert.ok(sideBox.width<=width-56);assert.ok(sideBox.width>=240);
  await page.keyboard.press('Home');await page.keyboard.press('ArrowRight');assert.equal(Number(await side.getAttribute('aria-valuenow')),Number(await side.getAttribute('aria-valuemin'))+16);
  pass(width,'People keyboard bounds leave usable workspace/drawer');
  if(width===400){await page.screenshot({path:resolve(out,`${width}-drawer.png`)});await page.keyboard.press('Escape');}
  await box.focus();fixture.addProgress('T227 POLL '+width);await page.waitForFunction(w=>document.querySelector('.worker-progress')?.textContent.includes('T227 POLL '+w),width);
  assert.equal(await box.inputValue(),'KEEP T227 '+width);assert.ok(await box.evaluate(n=>n===window.t227Box&&document.activeElement===n));
  assert.equal(await page.locator('#main .composer textarea').count(),1);pass(width,'poll/resize retain exact composer, draft and focus');
  await page.evaluate(()=>location.hash='#/team/worker/chat');await page.waitForFunction(()=>location.hash.endsWith('/activity'));
  assert.ok(await box.evaluate(n=>n===window.t227Box));assert.equal(await box.inputValue(),'KEEP T227 '+width);pass(width,'same worker alias navigation keeps composer identity');
  await page.evaluate(()=>{localStorage.setItem('harness:member-tab','chat');location.hash='#/team/other';});await page.locator('#main h1').filter({hasText:'Another worker'}).waitFor();
  await page.waitForFunction(()=>location.hash==='#/team/other/activity');assert.equal(await page.evaluate(()=>localStorage.getItem('harness:member-tab')),'activity');pass(width,'remembered worker Chat selection normalizes');
  await page.evaluate(()=>location.hash='#/team/worker/activity');await box.waitFor();assert.equal(await box.inputValue(),'KEEP T227 '+width);
  pass(width,'destination navigation restores origin draft');
  await page.screenshot({path:resolve(out,`${width}-worker.png`)});
  await page.locator('.client-rail a[href="#/conversations"]').click();await page.locator('#main h1').filter({hasText:'Conversations'}).waitFor();
  await page.evaluate(c=>location.hash='#/conversations/C-'+c,conv);await page.locator('#main .composer textarea').waitFor();
  assert.equal(await page.locator('.activity-resizer').count(),0);assert.match(page.url(),/\/conversations\/C-/);pass(width,'global Chats and C-n conversation stay separate');
  await context.close();
 }
 assert.equal(report.errors.length,0);report.result='PASS';
}catch(error){report.result='FAIL';report.error=error.stack;process.exitCode=1;await currentPage?.screenshot({path:resolve(out,'failure.png')}).catch(()=>{});}
finally{
 await browser?.close();await server?.close();await fixture?.close();
 if(report.owned){try{process.kill(report.owned.pid,0);report.owned.absent=false;}catch(e){report.owned.absent=e.code==='ESRCH';}}
 report.fixtureClosed=true;await writeFile(resolve(out,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
}
