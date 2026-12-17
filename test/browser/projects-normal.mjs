import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
assert.ok(process.argv.includes('--permitted-browser-run'));
const out=resolve(process.argv.find(arg=>arg.startsWith('--output='))?.slice(9)||'../t252-browser-proof');await mkdir(out,{recursive:true});
const report={source:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),hashes:{},checks:[],errors:[],scope:'T252 ordinary /c/id app, owned synthetic homes, existing record-only project actions. No Host, provider, live companies, registry changes or V787.'};
for(const file of ['src/web/index.html','src/web/shell.js','src/web/shell.css','src/web/projects.js','src/web/projects.css','src/web.ts','src/project-summary.ts','test/fixtures/projects-normal.ts','test/browser/projects-normal.mjs'])report.hashes[file]=createHash('sha256').update(await readFile(file)).digest('hex');
const save=()=>writeFile(resolve(out,'report.json'),JSON.stringify(report,null,2));
const absent=pid=>{try{process.kill(pid,0);return false;}catch{return true;}};
let fixture,server,browser,page,width,stdout='',stderr='',child,childExit;
async function step(name,run){const check={width,name};report.checks.push(check);try{await run();check.status='PASS';check.url=page.url();console.log('PASS',width,name);}catch(error){check.status='FAIL';check.error=String(error.stack||error);throw error;}finally{await save();}}
try{
 child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','test/fixtures/projects-normal.ts','--serve'],{cwd:process.cwd(),stdio:['pipe','pipe','pipe'],windowsHide:true});
 child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);childExit=new Promise((done,bad)=>{child.once('exit',(code,signal)=>done({code,signal}));child.once('error',bad);});
 const deadline=Date.now()+15000;while(!stdout.includes('"stage":"ready"')&&Date.now()<deadline){if(child.exitCode!==null)throw Error(stderr);await new Promise(done=>setTimeout(done,25));}
 fixture=stdout.split(/\r?\n/).filter(Boolean).map(line=>{try{return JSON.parse(line);}catch{return null;}}).find(value=>value?.stage==='ready');
 assert.ok(fixture?.synthetic&&fixture.pid===child.pid&&/^http:\/\/127\.0\.0\.1:\d+$/.test(fixture.url));report.fixture=fixture;
 server=await chromium.launchServer({headless:true});const browserProcess=server.process();report.browser={pid:browserProcess.pid,args:browserProcess.spawnargs,profile:browserProcess.spawnargs.find(arg=>arg.startsWith('--user-data-dir='))?.slice(16)};
 browser=await chromium.connect(server.wsEndpoint());
 for(width of [1440,400]){
  const context=await browser.newContext({viewport:{width,height:900}});page=await context.newPage();page.on('pageerror',error=>report.errors.push(String(error)));
  const posts=[];page.on('request',request=>{if(request.method()==='POST')posts.push(request.url());});
  const alpha=fixture.url+'/c/t252-alpha/',beta=fixture.url+'/c/t252-beta/',alphaTool=fixture.url+'/api/company/t252-alpha/tool/project_define';
  const category=()=>page.locator('.configuration-category[href="#/projects"]');
  const openSidebar=async()=>{if(width===400&&await page.locator('.drawer-toggle').getAttribute('aria-expanded')!=='true')await page.locator('.drawer-toggle').click();};
  const closeSidebar=async()=>{if(width===400&&await page.locator('.drawer-toggle').getAttribute('aria-expanded')==='true')await page.locator('.drawer-close').click();};
  const clickCategory=async view=>{await openSidebar();await page.locator('.configuration-category[href="#/'+view+'"]').click();};
  const projectAction=async label=>{await openSidebar();await page.locator('.project-actions button').filter({hasText:new RegExp('^'+label+'$')}).click();await closeSidebar();};
  const selectProject=async slug=>{await openSidebar();await page.locator('.project-list [data-project="'+slug+'"]').click();await closeSidebar();};
  const name=()=>page.locator('.project-editor [name="name"]'),slug=()=>page.locator('.project-editor [name="slug"]');
  await page.goto(alpha+'#/settings');await page.locator('h1').filter({hasText:/Settings/}).waitFor();
  await step('configuration cog exposes Projects with one selector and no Projects rail',async()=>{
   await page.locator('.client-rail a[href="#/settings"]').click();await clickCategory('company');
   await page.getByRole('heading',{name:'Company',exact:true}).waitFor();await page.getByText('Registered company: Alpha company',{exact:true}).waitFor();await page.locator('[data-company-guidance="text"]').waitFor();
   await clickCategory('projects');
   await openSidebar();await page.locator('.project-list [data-project="same"]').waitFor();assert.equal(await page.locator('.client-rail a[href="#/projects"]:visible').count(),0);assert.equal(await page.locator('select[aria-label="Company"]').count(),1);
   assert.equal(await page.locator('.configuration-projects .project-list').count(),1);assert.equal(await page.locator('.projects-view .project-list').count(),0);await closeSidebar();
  });
  await step('literal new deep link edits existing project; Refresh/poll/category return retain input',async()=>{
   await page.goto(alpha+'#/projects/new');await name().waitFor();assert.equal(await slug().inputValue(),'new');assert.equal(await slug().isDisabled(),true);
   await name().fill('Alpha draft '+width);await page.evaluate(()=>globalThis.savedProjectName=document.querySelector('.project-editor [name="name"]'));
   await projectAction('Refresh');await page.waitForTimeout(3300);
   assert.equal(await name().inputValue(),'Alpha draft '+width);assert.equal(await page.evaluate(()=>savedProjectName===document.querySelector('.project-editor [name="name"]')),true);
   await clickCategory('accounts');await page.locator('h1').filter({hasText:/Accounts/}).waitFor();await clickCategory('projects');await name().waitFor();
   assert.equal(await name().inputValue(),'Alpha draft '+width);assert.equal(await page.evaluate(()=>savedProjectName===document.querySelector('.project-editor [name="name"]')),true);
   await page.locator('.project-editor > form button[type="submit"]').click();await page.locator('.project-list [data-project="new"]').filter({hasText:'Alpha draft '+width}).waitFor({state:'attached'});assert.equal(await page.locator('.project-editor > form').count(),0);
  });
  await step('typed new creation remains separate and duplicate is not dispatched',async()=>{
   await projectAction('New project');assert.equal(await slug().isDisabled(),false);assert.equal(await slug().inputValue(),'');
   await slug().fill('new');await name().fill('Must not replace');const before=posts.length;await page.locator('.project-editor > form button[type="submit"]').click();
   await page.getByText('This project ID already exists. Select it from the list to edit.',{exact:true}).waitFor();assert.equal(posts.length,before);
  });
  await step('two-home empty/list create and same-slug records stay isolated',async()=>{
   await openSidebar();await page.locator('select[aria-label="Company"]').selectOption('t252-beta');await page.waitForURL(beta+'**');await page.locator('.client-rail a[href="#/settings"]').click();await clickCategory('projects');
   if(width===1440){await page.getByText('No projects in this company.',{exact:true}).waitFor();await projectAction('New project');await slug().fill('same');await name().fill('Beta same');await page.locator('.project-editor > form button[type="submit"]').click();await page.locator('.project-list [data-project="same"]').filter({hasText:'Beta same'}).waitFor();}
   await selectProject('same');assert.equal(await name().inputValue(),'Beta same');
   const rows=await page.request.get(fixture.url+'/api/company/t252-alpha/projects').then(r=>r.json());assert.equal(rows.find(row=>row.slug==='same').name,width===1440?'Alpha same':'Committed unknown 1440');
  });
  await step('definite refusal preserves the canonical editor and entered draft',async()=>{
   await page.goto(alpha+'#/projects/new');await name().waitFor();await name().fill('Refused '+width);await page.evaluate(()=>globalThis.refusedInput=document.querySelector('.project-editor [name="name"]'));
   await page.route(alphaTool,route=>route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({ok:false,error:'Synthetic refusal'})}),{times:1});
   await page.locator('.project-editor > form button[type="submit"]').click();await page.getByText('Synthetic refusal',{exact:true}).waitFor();assert.equal(await name().inputValue(),'Refused '+width);assert.equal(await page.evaluate(()=>refusedInput===document.querySelector('.project-editor [name="name"]')),true);
  });
  await step('deep-link A then select B: unknown Check reaches B in its origin without resending',async()=>{
   assert.match(page.url(),/#\/projects\/new$/);await selectProject('same');assert.equal(await slug().inputValue(),'same');
   await name().fill('Committed unknown '+width);const before=posts.length;
   await page.route(alphaTool,async route=>{await route.fetch();await route.fulfill({status:502,contentType:'application/json',body:'not a definite acknowledgement'});},{times:1});
   await page.locator('.project-editor > form button[type="submit"]').click();await page.locator('.project-editor').getByText(/Outcome unknown/).waitFor();assert.equal(await page.locator('.project-editor > form button[type="submit"]').isDisabled(),true);assert.equal(posts.length,before+1);
   await openSidebar();await page.locator('select[aria-label="Company"]').selectOption('t252-beta');await page.waitForURL(beta+'**');
   const check=page.locator('.write-unknowns a').filter({hasText:'Check in Alpha company'});await check.waitFor();assert.equal(await check.getAttribute('href'),'/c/t252-alpha/#/projects/same');const count=posts.length;await check.click();await name().waitFor();assert.equal(await slug().inputValue(),'same');assert.equal(await name().inputValue(),'Committed unknown '+width);assert.equal(posts.length,count);
   const rows=await page.request.get(fixture.url+'/api/company/t252-alpha/projects').then(r=>r.json());assert.equal(rows.find(row=>row.slug==='new').name,'Alpha draft '+width);
   await page.locator('.write-unknowns button').filter({hasText:'Dismiss'}).click();
  });
  await step('late project summary cannot replace Accounts after departure; narrow bounds hold',async()=>{
   let release,entered;const arrived=new Promise(done=>entered=done);const gate=new Promise(done=>release=done);
   await page.route(fixture.url+'/api/company/t252-alpha/projects',async route=>{entered();await gate;await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify([{slug:'late',name:'Late summary must not paint',lead:null,status:'active',health:'green',now:''}])});},{times:1});
   await projectAction('Refresh');await arrived;await clickCategory('accounts');await page.locator('h1').filter({hasText:/Accounts/}).waitFor();release();await page.waitForTimeout(100);assert.equal(await page.getByText('Late summary must not paint',{exact:true}).count(),0);
   await clickCategory('projects');await page.locator('.project-list [data-project="same"]').waitFor({state:'attached'});
   await page.locator('.projects-view').waitFor();await page.getByRole('heading',{name:'Projects',exact:true}).waitFor();
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   await page.screenshot({path:resolve(out,'projects-'+width+'.png'),fullPage:true});
   if(width===400){await openSidebar();await page.screenshot({path:resolve(out,'projects-400-drawer.png'),fullPage:true});await closeSidebar();}
  });
  await context.close();
 }
 assert.deepEqual(report.errors,[]);report.result='PASS';
}catch(error){report.result='FAIL';report.error=String(error.stack||error);
 try{report.failureSnapshot=await page?.evaluate(()=>({url:location.href,text:document.body.innerText,viewport:{width:innerWidth,height:innerHeight}}));}catch(capture){report.snapshotError=String(capture);}
 try{await page?.screenshot({path:resolve(out,'failure.png'),fullPage:true});}catch(capture){report.screenshotError=String(capture);}
 process.exitCode=1;
}finally{
 try{await browser?.close();await server?.close();}catch(error){report.browserCloseError=String(error);}
 if(child){child.stdin.end('stop\n');report.fixtureExit=await Promise.race([childExit,new Promise(done=>setTimeout(()=>done({timeout:true}),10000))]);}
 await writeFile(resolve(out,'fixture-stdout.log'),stdout);await writeFile(resolve(out,'fixture-stderr.log'),stderr);
 report.cleanup={browserPidAbsent:!report.browser?.pid||absent(report.browser.pid),fixturePidAbsent:!child?.pid||absent(child.pid),homeAbsent:!fixture?.home||!existsSync(fixture.home),profileAbsent:!report.browser?.profile||!existsSync(report.browser.profile)};
 if(Object.values(report.cleanup).some(value=>!value)){report.result='FAIL';process.exitCode=1;}
 await save();console.log(JSON.stringify({result:report.result,checks:report.checks.length,cleanup:report.cleanup}));
}
