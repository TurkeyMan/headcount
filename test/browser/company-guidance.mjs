// Owned Edge + actual candidate HTTP only; no attach/endpoint scan or live DB.
import assert from 'node:assert/strict';
import {spawn,spawnSync,execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {createHash} from 'node:crypto';
import {chromium} from 'playwright';
const root=resolve(import.meta.dirname,'../..'),output=resolve(process.argv[2]||join(root,'guidance-browser'));
await mkdir(output,{recursive:true});const temp=await mkdtemp(join(tmpdir(),'guidance-browser-')),profile=join(temp,'edge');
const pause=ms=>new Promise(ok=>setTimeout(ok,ms));
let edge,fixture,browser,ready,fixtureLog='',edgeLog='',spawnError;
const results=[],errors=[];
const env={...process.env,HARNESS_HOME:join(temp,'data'),COMPANY_GUIDANCE_FIXTURE:'1'};
for(const key of ['HARNESS_LAND_SOURCE','HARNESS_FOLLOW_GITHUB','HARNESS_LAND_SYNC_GITHUB','HARNESS_GITHUB_CI_WORKFLOW_BLOB'])delete env[key];
try {
  fixture=spawn(process.execPath,['--disable-warning=ExperimentalWarning',join(root,'test/fixtures/company-guidance-web.ts')],{cwd:root,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  fixture.stdout.on('data',d=>{fixtureLog+=d;for(const line of fixtureLog.split('\n'))try{const j=JSON.parse(line);if(j.ready)ready=j;}catch{}});
  fixture.stderr.on('data',d=>fixtureLog+=d);fixture.on('error',e=>spawnError=e);
  for(let i=0;i<100&&!ready;i++){if(spawnError)throw spawnError;if(fixture.exitCode!==null)throw Error(fixtureLog);await pause(50);}assert.ok(ready,'Fixture ready');
  edge=spawn(process.env.SETTINGS_EDGE_BIN||'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',['--headless=new','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'--no-first-run','about:blank'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  edge.on('error',e=>spawnError=e);for(const stream of [edge.stdout,edge.stderr])stream.on('data',d=>edgeLog+=d);
  let port;for(let i=0;i<100;i++){if(spawnError)throw spawnError;if(edge.exitCode!==null)throw Error(edgeLog);try{port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{}if(port)break;await pause(100);}assert.ok(port,'Owned CDP ready');
  browser=await chromium.connectOverCDP('http://127.0.0.1:'+port);
  const hashes={};for(const file of ['src/web.ts','src/web/index.html','src/web/shell.js','src/web/company-guidance.js'])hashes[file]=createHash('sha256').update(await readFile(join(root,file))).digest('hex');
  await writeFile(join(output,'source.json'),JSON.stringify({head:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),hashes},null,2));
  const context=browser.contexts()[0],page=await context.newPage();page.on('pageerror',e=>errors.push(String(e)));
  for(const company of ['alpha','beta']) {
    await page.setViewportSize({width:1440,height:1000});await page.goto(ready.url+`/c/${company}/#/company`);
    await page.locator('main form').waitFor();
    assert.match(await page.locator('main').innerText(),new RegExp(company==='alpha'?'Alpha registered':'Beta registered'));
    const name=page.locator('[data-company-guidance=name]'),text=page.locator('[data-company-guidance=text]'),save=page.getByRole('button',{name:'Save startup guidance',exact:true});
    if(company==='alpha'){
      await name.fill('Alpha guidance label');await text.fill('Alpha guidance body');assert.equal(await save.isDisabled(),true);
      await page.locator('[data-company-guidance=confirm]').check();assert.equal(await save.isEnabled(),true);
      assert.equal((await(await fetch(ready.url+'/api/company/alpha/company-guidance')).json()).exists,false,'No write before save');
    }else{assert.equal(await name.inputValue(),'Beta guidance label');assert.equal(await page.locator('[data-company-guidance=confirm]').count(),0);}
    for(const [label,width,height]of [['desktop',1440,1000],['narrow',390,844]]){
      await page.setViewportSize({width,height});
      const geometry=await page.evaluate(()=>({noOverflow:document.documentElement.scrollWidth<=innerWidth+1,cardsFit:[...document.querySelectorAll('main .card')].every(x=>x.scrollWidth<=x.clientWidth+1)}));
      assert.ok(geometry.noOverflow&&geometry.cardsFit);await page.screenshot({path:join(output,`${company}-${label}.png`)});results.push({company,label,...geometry});
    }
    await save.click();await page.getByRole('status').filter({hasText:'Startup guidance saved for'}).waitFor();
    const value=await(await fetch(ready.url+`/api/company/${company}/company-guidance`)).json();assert.equal(value.company.name,company==='alpha'?'Alpha guidance label':'Beta guidance label');
  }
  const beta=await(await fetch(ready.url+'/api/company/beta/company-guidance')).json();assert.equal(beta.company.text,'Existing beta guidance');
  // Current navigation entry and original deep links stay available.
  await page.setViewportSize({width:1440,height:1000});await page.locator('.client-rail a[href="#/settings"]').click();await page.locator('.configuration-category[href="#/settings"]').click();await page.locator('main h1').filter({hasText:'Settings'}).waitFor();
  await page.locator('.configuration-category[href="#/company"]').click();await page.locator('main form').waitFor();
  await page.goBack();await page.locator('main h1').filter({hasText:'Settings'}).waitFor();await page.goForward();await page.locator('main form').waitFor();
  // Lose a real save acknowledgement. The existing journal must keep one origin-
  // bound Check after navigating to Beta; no replay against either company.
  await page.goto(ready.url+'/c/alpha/#/company');await page.locator('main form').waitFor();
  let sends=0;
  await page.route('**/api/company/alpha/tool/startup_guidance_set',async route=>{sends++;await route.fetch();await route.abort('failed');});
  await page.locator('[data-company-guidance=text]').fill('Saved alpha with lost acknowledgement');
  await page.getByRole('button',{name:'Save startup guidance',exact:true}).click();
  await page.getByRole('status').filter({hasText:'nothing was resent'}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Save startup guidance',exact:true}).isDisabled(),true);assert.equal(sends,1);
  await page.unroute('**/api/company/alpha/tool/startup_guidance_set');
  await page.goto(ready.url+'/c/beta/#/company');await page.locator('main form').waitFor();
  const check=page.locator('.write-unknowns a[href="/c/alpha/#/company"]');await check.waitFor();assert.match(await check.innerText(),/Check in (Alpha registered|alpha)/);
  await page.screenshot({path:join(output,'beta-alpha-origin-check.png')});
  assert.equal((await(await fetch(ready.url+'/api/company/alpha/company-guidance')).json()).company.text,'Saved alpha with lost acknowledgement');
  assert.equal((await(await fetch(ready.url+'/api/company/beta/company-guidance')).json()).company.text,'Existing beta guidance');
  // Missing registry must not turn the runtime ID into a synthetic display name.
  const missing=await context.newPage();missing.on('pageerror',e=>errors.push(String(e)));
  await missing.route('**/api/company-registry',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({companies:[]})}));
  await missing.goto(ready.url+'/c/alpha/#/company');await missing.getByText('Company settings unavailable',{exact:true}).waitFor();assert.equal(await missing.locator('main form').count(),0);await missing.close();
  // Hold the real authorized read while leaving the route; its late response cannot repaint Inbox.
  await page.goto(ready.url+'/c/beta/#/inbox');await page.locator('main h1').filter({hasText:'Inbox'}).waitFor();
  let release,seen=false;const held=new Promise(ok=>release=ok);
  await page.route('**/api/company/beta/company-guidance',async route=>{const response=await route.fetch();seen=true;await held;await route.fulfill({response});});
  await page.goto(ready.url+'/c/beta/#/company');for(let i=0;i<60&&!seen;i++)await pause(50);assert.ok(seen);
  await page.locator('.client-rail a[href="#/inbox"]').click();await page.locator('main h1').filter({hasText:'Inbox'}).waitFor();release();await pause(200);assert.equal(await page.locator('main form').count(),0);await page.unroute('**/api/company/beta/company-guidance');
  assert.deepEqual(errors,[]);await writeFile(join(output,'result.json'),JSON.stringify({passed:true,results,errors},null,2));
  console.log('PASS served Company identity/guidance, first-save gate, two-home saves, peer navigation/history and desktop/narrow');
}catch(e){process.exitCode=1;await writeFile(join(output,'result.json'),JSON.stringify({passed:false,error:String(e.stack||e),results,errors},null,2));console.error(e);}
finally {
  try{if(browser){const session=await browser.newBrowserCDPSession();await session.send('Browser.close');}}catch{}
  await pause(500);if(edge?.pid&&edge.exitCode===null)spawnSync('taskkill',['/PID',String(edge.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
  if(fixture?.stdin.writable)fixture.stdin.end('close\n');for(let i=0;i<40&&fixture?.exitCode===null;i++)await pause(50);if(fixture?.pid&&fixture.exitCode===null)fixture.kill();await pause(200);
  const alive=pid=>{try{if(!pid)return false;process.kill(pid,0);return true;}catch{return false;}};
  const cleanup={edgePid:edge?.pid,edgeExit:edge?.exitCode,edgeAbsent:!alive(edge?.pid),fixturePid:fixture?.pid,fixtureExit:fixture?.exitCode,fixtureAbsent:!alive(fixture?.pid)};
  await writeFile(join(output,'cleanup.json'),JSON.stringify(cleanup,null,2));await writeFile(join(output,'fixture.log'),fixtureLog);await writeFile(join(output,'edge.log'),edgeLog);if(!cleanup.edgeAbsent||!cleanup.fixtureAbsent)process.exitCode=1;
}
