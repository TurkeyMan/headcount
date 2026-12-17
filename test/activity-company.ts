// Bound-company HTTP provenance; colliding staff/note/ticket IDs must stay in their own DB.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CompanyContext} from '../src/company.ts';
import {DB} from '../src/db.ts';
import {Harness} from '../src/harness.ts';
import {startWeb} from './fixtures/web-authenticated.ts';
import {registerCompany} from '../src/company-registration.ts';
import {openWebCompanies} from '../src/web-companies.ts';
const root=mkdtempSync(join(tmpdir(),'t226-companies-'));
const make=(id:string)=>{
  const context=new CompanyContext(join(root,id),id),h=new Harness(new DB(context));
  h.definePosition({slug:'manager',title:'Manager',can_manage:true});
  h.hire({handle:'operator',kind:'human',position:'manager'});h.hire({handle:'worker',kind:'agent'});
  registerCompany(h.db,{name:id,owner:'operator'});
  const worker=h.staff('worker').id;
  const ticket=h.createTicket({by:h.staff('operator').id,title:'Private title '+id,assignee:'worker'});
  h.restNote({by:worker,category:'other',reason:id+' retained rest',ticket_id:ticket});
  h.statusUpdate({by:worker,text:id+' terse status'});
  return {context,h};
};
const primary=make('headcount'),secondary=make('secondary');secondary.h.db.raw.close();
const companies=openWebCompanies(primary.h,'operator',{version:2,revision:'t226',companies:[{id:'headcount',home:primary.context.home,operator:'operator'},{id:'secondary',home:secondary.context.home,operator:'operator'}]});
let web!:ReturnType<typeof startWeb>;
try{
  await new Promise<void>(onListening=>{web=startWeb(primary.h,{me:'operator',port:0,companies,onListening});});
  for(const id of ['headcount','secondary']){
    const result=await fetch(web.url+`/api/company/${id}/staff/worker/activity`);assert.equal(result.status,200);
    const page=await result.json(),text=JSON.stringify(page.events);
    assert.ok(text.includes(id+' retained rest'));assert.ok(text.includes(id+' terse status'));
    assert.ok(!text.includes((id==='headcount'?'secondary':'headcount')+' retained rest'));
    const preview=await(await fetch(web.url+`/api/company/${id}/staff/worker/progress`)).json();assert.equal(preview[0].summary,id+' terse status');
  }
  console.log('PASS actual company-prefixed Activity/preview with colliding note/staff/ticket IDs; historical reasons stay in bound DB');
}finally{if(web)await web.close();primary.h.db.raw.close();rmSync(root,{recursive:true,force:true});}
