// Ordinary selected-company HTTP against disposable homes. No Host/provider/startup.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {CompanyContext} from '../src/company.ts';
import {DB} from '../src/db.ts';
import {Harness} from '../src/harness.ts';
import {registerCompany,readCompany} from '../src/company-registration.ts';
import {openWebCompanies} from '../src/web-companies.ts';
import {startWeb} from './fixtures/web-authenticated.ts';
import {startWeb as startSignedOutWeb} from '../src/web.ts';
const root=mkdtempSync(join(tmpdir(),'company-guidance-'));
const fixtures=['alpha','beta'].map(id=>{
  const h=new Harness(new DB(new CompanyContext(join(root,id),id)));
  h.definePosition({slug:'worker',title:'Worker',kind:'worker'});
  h.hire({handle:'operator',name:id,kind:'human'});
  h.hire({handle:'reader',name:'Reader',kind:'agent',position:'worker'});
  registerCompany(h.db,{name:id+' registered',owner:'operator'});
  return h;
});
let web:ReturnType<typeof startWeb>|undefined,denied:ReturnType<typeof startWeb>|undefined;
try {
  const [a,b]=fixtures;
  const companies=openWebCompanies(a,'operator',{version:2,revision:'guidance-test',companies:fixtures.map(h=>({id:h.context.id,home:h.context.home,operator:'operator'}))});
  web=await new Promise(ok=>{const w=startWeb(a,{me:'operator',port:0,companies,onListening:()=>ok(w)});});
  const call=async(path:string,body?:unknown)=>{
    const response=await fetch(web!.url+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,value:await response.json() as any};
  };
  const before=companies.list.map(c=>c.h.db.raw.prepare('SELECT total_changes() AS n').get());
  for(const id of ['alpha','beta'])assert.deepEqual(await call(`/api/company/${id}/company-guidance`),{status:200,value:{exists:false,company:null,can_edit:true}});
  assert.deepEqual(companies.list.map(c=>c.h.db.raw.prepare('SELECT total_changes() AS n').get()),before);
  assert.equal((await call('/api/company/missing/company-guidance')).status,404);
  assert.equal((await call('/api/company/beta/company-registry')).status,404);
  const args={company:{name:'Shared guidance label',text:'Alpha only'}};
  assert.equal((await call('/api/company/alpha/tool/startup_guidance_set',args)).status,200);
  assert.deepEqual((await call('/api/company/alpha/company-guidance')).value,{exists:true,company:args.company,can_edit:true});
  assert.deepEqual((await call('/api/company/beta/company-guidance')).value,{exists:false,company:null,can_edit:true});
  assert.equal(readCompany(a.db)!.name,'alpha registered');
  assert.equal((await call('/api/company/beta/tool/startup_guidance_set',{company:{name:'Shared guidance label',text:'Beta only'}})).status,200);
  assert.equal((await call('/api/company/beta/company-guidance')).value.company.text,'Beta only');
  // T-245: review criteria read/write per company over the same gates.
  const criteria=[{id:'minimal-patch',text:'Minimal patch'}];
  assert.equal((await call('/api/company/alpha/tool/startup_guidance_set',{review_criteria:{company:criteria}})).status,200);
  assert.deepEqual((await call('/api/company/alpha/review-criteria')).value,{company:criteria,projects:[]});
  assert.deepEqual((await call('/api/company/beta/review-criteria')).value,{company:[],projects:[]});
  assert.equal((await call('/api/company/alpha/tool/startup_guidance_set',{review_criteria:{company:[...criteria,...criteria]}})).status,400);
  for(const company of [{name:' ',text:''},{name:'x'.repeat(161),text:''},{name:'valid',text:'x'.repeat(8001)}])
    assert.equal((await call('/api/company/beta/tool/startup_guidance_set',{company})).status,400);
  const cross=await fetch(web!.url+'/api/company/beta/tool/startup_guidance_set',{method:'POST',headers:{origin:'http://different.invalid','content-type':'application/json'},body:JSON.stringify(args)});
  assert.equal(cross.status,403);
  assert.equal((await fetch(web!.url+'/api/company/beta/tool/startup_guidance_set',{method:'POST',body:'{}'})).status,415);
  denied=await new Promise(ok=>{const w=startSignedOutWeb(a,{me:'operator',port:0,authDb:join(root,'signed-out.db'),publicOrigin:'',onListening:()=>ok(w)});});
  assert.equal((await fetch(denied!.url+'/api/company-guidance')).status,401);
  assert.equal((await fetch(denied!.url+'/api/review-criteria')).status,401);
  assert.equal((await fetch(denied!.url+'/api/tool/startup_guidance_set',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(args)})).status,401);
  assert.equal(a.startupGuidance()!.company_text,'Alpha only');
  for(const h of fixtures)assert.equal(h.db.get<{n:number}>('SELECT COUNT(*) n FROM sessions')!.n,0);
  console.log('PASS guidance HTTP: two-home isolation, authenticated reads and writes, no GET writes, existing validation and origin/JSON gates; no sessions');
} finally {
  await denied?.close();await web?.close();for(const h of fixtures)if(h.db.raw.isOpen)h.db.raw.close();rmSync(root,{recursive:true,force:true});
}
// The landing suite discovers .ts entries; include the pure DOM-model lifetime checks.
process.stdout.write(execFileSync(process.execPath,[join(import.meta.dirname,'company-guidance-view.mjs')],{encoding:'utf8'}));
