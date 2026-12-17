import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
assert.ok(process.argv.includes('--permitted-browser-run'));
const out=resolve(process.argv.find(arg=>arg.startsWith('--output='))?.slice(9)||'../t270-browser-proof');await mkdir(out,{recursive:true});
const report={source:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),hashes:{},checks:[],errors:[],scope:'T270/T271 ordinary Chats only; two owned synthetic homes plus genuine legacy fallback. No Host/provider/live data or whole-shell acceptance.'};
for(const file of ['src/web/index.html','src/web/personal-conversations.js','src/web/personal-conversations.css','test/fixtures/chats-normal.ts','test/browser/chats-normal.mjs'])report.hashes[file]=createHash('sha256').update(await readFile(file)).digest('hex');
const save=()=>writeFile(resolve(out,'report.json'),JSON.stringify(report,null,2));
const absent=pid=>{try{process.kill(pid,0);return false;}catch{return true;}};
let child,closed,fixture,server,browser,page,width,stdout='',stderr='';
async function step(name,run){const check={width,name};report.checks.push(check);try{await run();check.status='PASS';check.url=page.url();console.log('PASS',width,name);}catch(error){check.status='FAIL';check.error=String(error.stack||error);throw error;}finally{await save();}}
try{
 child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','test/fixtures/chats-normal.ts','--serve'],{cwd:process.cwd(),stdio:['pipe','pipe','pipe'],windowsHide:true});
 child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
 closed=new Promise((done,bad)=>{child.once('close',(code,signal)=>done({code,signal}));child.once('error',bad);});
 const deadline=Date.now()+15000;while(!stdout.includes('"stage":"ready"')&&Date.now()<deadline){if(child.exitCode!==null)throw Error(stderr);await new Promise(done=>setTimeout(done,20));}
 fixture=stdout.split(/\r?\n/).map(line=>{try{return JSON.parse(line);}catch{return null;}}).find(value=>value?.stage==='ready');
 assert.ok(fixture?.synthetic&&fixture.pid===child.pid&&/^http:\/\/127\.0\.0\.1:\d+$/.test(fixture.url));report.fixture=fixture;
 server=await chromium.launchServer({headless:true});const browserProcess=server.process();report.browser={pid:browserProcess.pid,args:browserProcess.spawnargs,profile:browserProcess.spawnargs.find(arg=>arg.startsWith('--user-data-dir='))?.slice(16)};
 browser=await chromium.connect(server.wsEndpoint());
 for(width of [1440,400]){
  const context=await browser.newContext({viewport:{width,height:900}});page=await context.newPage();page.on('pageerror',error=>report.errors.push(String(error)));
  await context.route('**/*',route=>[fixture.url,fixture.legacyUrl].includes(new URL(route.request().url()).origin)?route.continue():route.abort());
  const posts=[],reads=[];page.on('request',request=>{if(request.method()==='POST')posts.push(request.url());if(request.url().includes('conversation-page'))reads.push(request.url());});
  const alpha=fixture.url+'/c/t270-alpha/',beta=fixture.url+'/c/t270-beta/';
  const list=()=>page.locator('.personal-conversations'),box=()=>page.locator('.chat .composer textarea');
  const show=async()=>{if(width===400&&await page.locator('.drawer-toggle').getAttribute('aria-expanded')!=='true')await page.locator('.drawer-toggle').click();};
  const hide=async()=>{if(width===400&&await page.locator('.drawer-toggle').getAttribute('aria-expanded')==='true')await page.locator('.drawer-close').click();};
  const row=title=>list().locator('.pc-row').filter({has:page.locator('strong').filter({hasText:new RegExp('^'+title+'$')})});
  const goto=async(url)=>{
   const before=new URL(page.url()),next=new URL(url);
   const old=before.origin===next.origin&&before.pathname===next.pathname&&before.hash!==next.hash?await box().elementHandle():null;
   await page.goto(url);if(old)await old.waitForElementState('hidden');await box().waitFor();
  };
  await step('server-local Mine and canonical deep-link/Back selection; no unqualified reads',async()=>{
   await goto(alpha+'#/conversations/C-1');await show();await row('Alpha Alex chat').waitFor();assert.equal(await row('Alpha Bea chat').count(),0);
   assert.equal(await row('Alpha Alex chat').getAttribute('aria-current'),'true');
   await row('Alpha older 42').click();await page.waitForURL('**/#/conversations/C-46');await box().waitFor();await page.goBack();await box().waitFor();await show();
   assert.equal(await row('Alpha Alex chat').getAttribute('aria-current'),'true');await hide();
   await goto(beta+'#/conversations/C-2');await show();await row('Beta Bea chat').waitFor();assert.equal(await row('Beta Alex chat').count(),0);
   assert.ok(reads.every(url=>new URL(url).pathname.startsWith('/api/company/')));assert.ok(reads.every(url=>!new URL(url).searchParams.has('member')));
   assert.equal(await page.locator('select[aria-label="Company"]').count(),1);await hide();
  });
  await step('D34 search-first untagged Discover, strong selection and bounded Load older',async()=>{
   await goto(alpha+'#/conversations/C-1');await show();await row('Alpha Alex chat').waitFor();assert.equal(await list().locator('.pc-row').count(),40);
   await list().getByRole('button',{name:'Load older',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.pc-row').length===44);
   const before=reads.length;await list().getByRole('button',{name:'Discover',exact:true}).click();await list().getByText(/Search to discover/).waitFor();assert.equal(reads.length,before);
   assert.equal(await list().getByRole('button',{name:'Discover',exact:true}).getAttribute('aria-pressed'),'true');
   const colours=await list().locator('.pc-modes button').evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).backgroundColor));assert.notEqual(colours[0],colours[1]);
   await list().getByRole('searchbox').fill('hiddenneedle');await list().getByRole('button',{name:'Search',exact:true}).click();await row('Alpha untagged hiddenneedle').waitFor();assert.equal(await list().locator('.pc-row').count(),1);
   await page.screenshot({path:resolve(out,'discover-'+width+'.png')});await row('Alpha untagged hiddenneedle').click();await page.waitForURL('**/#/conversations/C-3');await box().waitFor();
   await show();await list().getByRole('button',{name:'Mine',exact:true}).click();await list().getByRole('searchbox').fill('');await list().getByRole('button',{name:'Search',exact:true}).click();await row('Alpha Alex chat').waitFor();
   await page.screenshot({path:resolve(out,'mine-'+width+'.png')});await hide();
  });
  await step('colliding conversation/DM drafts survive return/reload, scoped successful clear, legacy bytes preserved',async()=>{
   await page.evaluate(()=>localStorage.setItem('harness:draft:conv:C-2','Unattributed old text'));
   await goto(alpha+'#/conversations/C-2');assert.equal(await box().inputValue(),'');await box().fill('Alpha draft '+width);await page.reload();await box().waitFor();assert.equal(await box().inputValue(),'Alpha draft '+width);
   await goto(alpha+'#/team/peer/chat');await box().fill('Alpha DM '+width);
   await goto(beta+'#/conversations/C-2');assert.equal(await box().inputValue(),'');await box().fill('Beta draft '+width);
   await goto(beta+'#/team/peer/chat');assert.equal(await box().inputValue(),'');await box().fill('Beta DM '+width);
   await goto(alpha+'#/team/peer/chat');assert.equal(await box().inputValue(),'Alpha DM '+width);
   await goto(beta+'#/team/peer/chat');assert.equal(await box().inputValue(),'Beta DM '+width);
   await goto(beta+'#/conversations/C-2');assert.equal(await box().inputValue(),'Beta draft '+width);await page.locator('.chat .composer button').click();await page.waitForFunction(()=>document.querySelector('.chat textarea').value==='');
   await goto(alpha+'#/conversations/C-2');assert.equal(await box().inputValue(),'Alpha draft '+width);assert.equal(await page.evaluate(()=>localStorage.getItem('harness:draft:conv:C-2')),'Unattributed old text');
  });
  await step('scoped attachment post lost acknowledgement retains origin Check without replay',async()=>{
   await goto(beta+'#/conversations/C-2');await box().fill('Unknown Beta '+width);
   const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jlp8AAAAASUVORK5CYII=';
   await box().evaluate((node,data)=>{const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0)),transfer=new DataTransfer();transfer.items.add(new File([bytes],'fixture.png',{type:'image/png'}));node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true}));},png);
   await page.locator('.chat .attbar img').waitFor();const before=posts.length;
   await page.route(fixture.url+'/api/company/t270-beta/tool/conv_post',async route=>{await route.fetch();await route.fulfill({status:502,contentType:'application/json',body:'Lost acknowledgement'});},{times:1});
   await page.locator('.chat .composer button').click();await page.locator('.write-unknowns').getByText(/Outcome unknown in Beta/).waitFor();assert.equal(posts.length,before+1);
   await goto(alpha+'#/conversations/C-1');const check=page.locator('.write-unknowns a').filter({hasText:'Check in Beta'});await check.waitFor();assert.equal(await check.getAttribute('href'),'/c/t270-beta/#/conversations/C-2');const count=posts.length;await check.click();await box().waitFor();assert.equal(posts.length,count);await page.locator('.chat .msgs img').last().waitFor();
   await page.locator('.write-unknowns button').filter({hasText:'Dismiss'}).click();
  });
  await step('late list after departure cannot repaint Settings; errors are distinct from empty',async()=>{
   await goto(alpha+'#/conversations/C-1');await show();await row('Alpha Alex chat').waitFor();let release,entered;const arrival=new Promise(done=>entered=done),gate=new Promise(done=>release=done);
   await page.route(fixture.url+'/api/company/t270-alpha/conversation-page?**',async route=>{entered();await gate;await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({rows:[{id:'C-999',title:'Stale injected list',updated_at:'2020',status:'open',messages:0,members:[],tags:[]}],hasMore:false,nextCursor:null})});},{times:1});
   await list().getByRole('button',{name:'Refresh list',exact:true}).click();await arrival;await hide();await page.locator('.client-rail a[href="#/settings"]').click();await page.getByRole('heading',{name:'Settings',exact:true}).waitFor();release();await page.waitForTimeout(100);assert.equal(await page.getByText('Stale injected list',{exact:true}).count(),0);
   await page.route(fixture.url+'/api/company/t270-alpha/conversation-page?**',route=>route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({error:'Synthetic denied'})}),{times:1});
   await page.locator('.client-rail a[href="#/conversations"]').click();await show();await list().getByText(/Synthetic denied/).waitFor();await list().getByRole('button',{name:'Refresh list',exact:true}).click();await row('Alpha Alex chat').waitFor();
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  });
  await step('genuine legacy path and unknown-company failure keep existing fallback boundary',async()=>{
   await page.goto(fixture.legacyUrl+'/#/conversations/C-1');await box().waitFor();assert.equal(await list().count(),0);
   await page.evaluate(()=>{const id=document.querySelector('meta[name="serve-user"]')?.content;localStorage.setItem((id?'serve-user:'+id+':':'')+'harness:draft:conv:C-1','Legacy visible');});await page.reload();await box().waitFor();assert.equal(await box().inputValue(),'Legacy visible');
   const unknown=await page.request.get(fixture.url+'/api/company/unknown/conversation-page');assert.equal(unknown.status(),404);
  });
  await context.close();
 }
 assert.deepEqual(report.errors,[]);report.result='PASS';
}catch(error){report.result='FAIL';report.error=String(error.stack||error);process.exitCode=1;
 try{report.failureSnapshot=await page?.evaluate(()=>({url:location.href,text:document.body.innerText,viewport:{width:innerWidth,height:innerHeight}}));}catch(error){report.snapshotError=String(error);}
 try{await page?.screenshot({path:resolve(out,'failure.png')});}catch(error){report.screenshotError=String(error);}
}finally{
 try{await browser?.close();await server?.close();}catch(error){report.browserCloseError=String(error);}
 if(child){child.stdin.end('stop\n');let timer;try{report.fixtureExit=await Promise.race([closed,new Promise(done=>timer=setTimeout(()=>done({timeout:true}),10000))]);}finally{clearTimeout(timer);}}
 await writeFile(resolve(out,'fixture-stdout.log'),stdout);await writeFile(resolve(out,'fixture-stderr.log'),stderr);
 report.cleanup={browserPidAbsent:!report.browser?.pid||absent(report.browser.pid),fixturePidAbsent:!child?.pid||absent(child.pid),homeAbsent:!fixture?.home||!existsSync(fixture.home),profileAbsent:!report.browser?.profile||!existsSync(report.browser.profile)};
 if(report.fixtureExit?.code!==0||Object.values(report.cleanup).some(value=>!value)){report.result='FAIL';process.exitCode=1;}
 await save();console.log(JSON.stringify({result:report.result,checks:report.checks.length,cleanup:report.cleanup}));
}
