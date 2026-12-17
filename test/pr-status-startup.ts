import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
const root=mkdtempSync(join(tmpdir(),'t250-startup-'));
process.env.HARNESS_HOME=root;process.env.HARNESS_FIXTURE_HOME_ONLY='1';
const {Harness}=await import('../src/harness.ts');const {DB}=await import('../src/db.ts');
const {CompanyContext}=await import('../src/company.ts');const {registerCompany}=await import('../src/company-registration.ts');
const {readStartupConfig}=await import('../src/startup-config.ts');const {openStartupPrStatuses}=await import('../src/pr-status-startup.ts');
const {openStartupWebCompanies}=await import('../src/web-companies.ts');const {startWeb}=await import('./fixtures/web-authenticated.ts');
const handles:any[]=[];const caches:any[]=[];let web:any;
function company(id:string,registered=true){
 const h=new Harness(new DB(new CompanyContext(join(root,id),id)));handles.push(h);
 h.hire({handle:'operator',kind:'human'});if(registered)registerCompany(h.db,{name:'Synthetic '+id,owner:'operator'});return h;
}
let calls=0;const messages:string[]=[];
const observe:any=async(policy:any,link:any)=>{calls++;assert.equal(policy.repositoryId,1494069525);assert.equal(policy.companyId,'authorized');
 return {repositoryId:policy.repositoryId,number:link.number,identity:{head:'1'.repeat(40),base:'2'.repeat(40),preview:null},state:link.number===32?'merged':link.number===40?'draft':'open'};};
const options={observe,log:(message:string)=>messages.push(message)};
try{
 const h=company('authorized'),other=company('other'),unregistered=company('unregistered',false);
 const opt={value:{githubPrStatuses:true}};
 for(const config of [{value:{}},{value:{githubPrStatuses:false}},{value:{githubPrStatuses:'true'}},{value:{},error:Error('bad')}])assert.equal(openStartupPrStatuses(h,config,'authorized',options),undefined);
 assert.equal(openStartupPrStatuses(other,opt,'authorized',options),undefined);
 assert.equal(openStartupPrStatuses(unregistered,opt,'unregistered',options),undefined);
 assert.equal(openStartupPrStatuses(h,opt,'',options),undefined);assert.equal(calls,0);
 writeFileSync(h.context.configPath,JSON.stringify({githubPrStatuses:true,companyRegistryPath:'missing.json'}));
 const snapshot=readStartupConfig(h.context.configPath);
 writeFileSync(h.context.configPath,'{}');assert.equal(snapshot.value.githubPrStatuses,true);
 const companies=openStartupWebCompanies(h,'operator',undefined,snapshot);assert.equal(companies.list.length,1);
 const cache=openStartupPrStatuses(h,snapshot,'authorized',options)!;assert.ok(cache);caches.push(cache);assert.equal(calls,0);
 const by=h.staff('operator').id;
 for(const number of [32,40,50]){
  h.hire({handle:'worker'+number,kind:'agent'});const ticket=h.createTicket({by,assignee:'worker'+number,title:'Synthetic PR'});
  h.saveCodeRef(ticket,by,{repo_url:'https://github.com/TurkeyMan/headcount',pr_url:'https://github.com/TurkeyMan/headcount/pull/'+number});
  const at=new Date().toISOString();h.db.insert('INSERT INTO sessions(staff_id,status,ticket_id,runtime,model,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',h.staff('worker'+number).id,'idle',ticket,'codex','fixture',at,at);
 }
 const reserve=createServer();await new Promise<void>(done=>reserve.listen(0,'127.0.0.1',done));const port=(reserve.address() as any).port;await new Promise<void>(done=>reserve.close(()=>done()));
 let ready!:()=>void;const listening=new Promise<void>(done=>ready=done);web=startWeb(h,{me:'operator',port,companies,prStatuses:cache,onListening:ready});await listening;
 const state=()=>fetch(web.url+'/api/state',{headers:{connection:'close'}}).then(r=>r.json()) as Promise<any>;
 await state();await new Promise(done=>setImmediate(done));const result=await state();
 for(const [n,expected]of [[32,'merged'],[40,'draft'],[50,'open']])assert.equal(result.staff.find((row:any)=>row.handle==='worker'+n).pr_links[0].state,expected);
 assert.equal(calls,3);await state();assert.equal(calls,3);
 const link={url:'https://github.com/TurkeyMan/headcount/pull/32',owner:'TurkeyMan',repository:'headcount',number:32};
 assert.equal(cache.project('other',link).state,'unknown');cache.refresh('other',[link]);assert.equal(calls,3);
 await web.close();web=null;cache.dispose();cache.refresh('authorized',[link]);assert.equal(cache.project('authorized',link).state,'unknown');assert.equal(calls,3);
 writeFileSync(h.context.configPath,'{');assert.ok(readStartupConfig(h.context.configPath).error);
 assert.ok(messages.some(message=>message.includes('identity mismatch')));
 console.log('PASS startup config snapshot/independent missing-registry fallback; registered identity and copied-config rejection; normal HTTP merged/draft/open projection/dedup/cross-company neutrality; default zero calls and disposal. Synthetic observer only.');
}finally{await web?.close();for(const cache of caches)cache.dispose();for(const h of handles)h.db.raw.close();rmSync(root,{recursive:true,force:true});assert.equal(existsSync(root),false);}
