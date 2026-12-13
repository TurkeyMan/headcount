// D72 synthetic SQLite/owned loopback only. No Host/provider/native/child tests.
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Harness } from '../src/harness.ts';
import { DB } from '../src/db.ts';
import { CompanyContext } from '../src/company.ts';
import { CompanyRegistry } from '../src/company-registry.ts';
import { CompanyGateway } from '../src/company-gateway.ts';
import { createCompanyTransport } from '../src/company-transport.ts';
import { createCompanyMessageState,createCompanyToolHttpTransport,createCompanyMessageTransport } from '../src/web/company-message-transport.js';
const root=mkdtempSync(join(process.cwd(),'..','.t92-create-only-')),homes=new Map();
let grant=true,outcomeGrant=true,server,origin,groups=0,legacyWrites=0;
const pass=name=>console.log(`PASS ${++groups} ${name}`);
const command=(slug,title)=>({name:'position_define',args:{slug,title,kind:'standing'},expect:{intent:'create'}});
const actor='operator',credential='synthetic';
try{
 for(const company of ['alpha','beta']){
  const home=join(root,company);mkdirSync(home);const h=new Harness(new DB(new CompanyContext(home,company)));
  h.definePosition({slug:'manager',title:'Manager',can_manage:true});h.hire({handle:actor,kind:'human',position:'manager'});
  h.definePosition({slug:'occupied',title:`Original ${company}`});homes.set(company,h);
 }
 const registry=new CompanyRegistry('v1',[...homes].map(([id,h])=>({id,label:id,home:h.context.home,enabled:true,principals:['user']})));
 const authenticate=value=>value===credential?{id:'user',staff:{alpha:actor,beta:actor}}:null;
 const authorize=g=>grant&&(g.phase!=='outcome'||outcomeGrant);
 const gateway=new CompanyGateway(registry,homes,authenticate,async()=>{legacyWrites++;},{managementWrites:{authorize}});
 const a=homes.get('alpha'),b=homes.get('beta');
 assert.throws(()=>gateway.action(credential,'alpha',command('occupied','MUST NOT UPDATE')));
 assert.equal(a.position('occupied').title,'Original alpha');
 const update=gateway.action(credential,'alpha',{name:'position_define',args:{slug:'occupied',title:'Authorized ordinary update'}});
 await update.execute();assert.equal(a.position('occupied').title,'Authorized ordinary update');
 pass('preexisting slug refused even with update authority; ordinary update remains available');
 const raced=gateway.action(credential,'alpha',command('raced','MUST NOT UPDATE'));
 a.definePosition({slug:'raced',title:'Concurrent original'});await assert.rejects(raced.execute());
 b.definePosition({slug:'raced',title:'Beta balancing fixture role'}); // Keep later intentionally colliding local IDs coherent.
 assert.equal(a.position('raced').title,'Concurrent original');assert.equal(gateway.outcomes(credential).some(x=>x.request===raced.origin.request),false);
 pass('slug occupied after preparation refused in execution transaction');
 grant=false;assert.throws(()=>gateway.action(credential,'alpha',command('denied','Denied')));grant=true;
 const revoked=gateway.action(credential,'alpha',command('revoked','Revoked'));grant=false;await assert.rejects(revoked.execute());grant=true;
 assert.throws(()=>a.position('denied'));assert.throws(()=>a.position('revoked'));
 pass('assertion grants no authority; missing/revoked exact create grants deny');
 for(const expect of [{intent:'update'},{intent:'create',extra:true},{},null])assert.throws(()=>gateway.action(credential,'alpha',{...command('bad','Bad'),expect}));
 assert.throws(()=>gateway.action(credential,'alpha',{name:'project_define',args:{slug:'project',name:'Project'},expect:{intent:'create'}}));
 const legacy=new CompanyGateway(registry,homes,authenticate,async()=>{legacyWrites++;});
 assert.throws(()=>legacy.action(credential,'alpha',command('legacy','No downgrade')));assert.equal(legacyWrites,0);
 pass('malformed/unrelated assertion and unmanaged legacy fallback refused');
 server=createServer(async(req,res)=>{await createCompanyTransport({gateway,resolveCredential:()=>credential,expectedOrigin:origin})(req,res);});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});origin=`http://127.0.0.1:${server.address().port}`;
 const request=async({method,path,body})=>{const response=await fetch(origin+path,{method,headers:{origin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const value=await response.json();if(!response.ok)throw Error(value.error);return value;};
 const ui=company=>({companyId:company,companyName:company,key:'management:role-create',destination:{type:'management',route:'roles'}});
 const transport=createCompanyToolHttpTransport({state:createCompanyMessageState(),request});
 const options={expect:{intent:'create'}},args={slug:'same-new-role',title:'Alpha',kind:'standing'};
 const pending=transport.write(ui('alpha'),'position_define',args,options);args.title='MUTATED';options.expect.intent='update';
 assert.deepEqual(await pending,{status:'completed'});
 await transport.write(ui('beta'),'position_define',{slug:'same-new-role',title:'Beta',kind:'standing'},{expect:{intent:'create'}});
 assert.equal(a.position('same-new-role').title,'Alpha');assert.equal(b.position('same-new-role').title,'Beta');assert.equal(a.position('same-new-role').id,b.position('same-new-role').id);
 const observed=transport.observations()[0];assert.deepEqual(observed.command.expect,{intent:'create'});assert.equal(observed.command.args.title,'Alpha');
 pass('HTTP query/envelope and immutable full recovery fingerprint across colliding homes');
 for(const path of ['/api/companies/alpha/actions','/api/companies/alpha/actions?expect=update','/api/companies/alpha/actions?expect=create&expect=create']){
  const response=await fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(command('query-mismatch','No mutation'))});assert.equal(response.status,400);
 }
 assert.throws(()=>a.position('query-mismatch'));
 pass('query/envelope mismatch or downgrade denied before dispatch');
 const recovering=createCompanyToolHttpTransport({state:createCompanyMessageState(),request:async input=>{
  const value=await request(input);if(input.method==='POST')outcomeGrant=false;return value;
 }});
 await assert.rejects(recovering.write(ui('alpha'),'position_define',{slug:'recoverable',title:'Recoverable'},{expect:{intent:'create'}}),e=>e.code==='OUTCOME_UNKNOWN');
 assert.deepEqual(recovering.observations()[0].command.expect,{intent:'create'});outcomeGrant=true;
 assert.deepEqual(await recovering.reconcile(ui('alpha')),{status:'completed'});
 const lost=createCompanyToolHttpTransport({state:createCompanyMessageState(),request:async input=>{const value=await request(input);if(input.method==='POST')throw Error('lost ACK');return value;}});
 await assert.rejects(lost.write(ui('alpha'),'position_define',{slug:'lost-ack',title:'Once'},{expect:{intent:'create'}}),e=>e.code==='OUTCOME_UNKNOWN');
 await assert.rejects(lost.write(ui('alpha'),'position_define',{slug:'lost-ack',title:'Twice'},{expect:{intent:'create'}}),e=>e.code==='OUTCOME_UNKNOWN');
 await assert.rejects(lost.reconcile(ui('alpha')),/No reconcilable/);assert.equal(a.position('lost-ack').title,'Once');
 pass('ACK-known Check preserves assertion; lost ACK stays unknown/interlocked with no replay');
 let messages=0;const message=createCompanyMessageTransport({state:createCompanyMessageState(),readResource:async()=>{},submitAction:async()=>{messages++;},readOutcomes:async()=>({outcomes:[]})});
 await assert.rejects(message.write(ui('alpha'),'conv_post',{conversation:'C-1',body:'Hello'},{expect:{intent:'create'}}),/Unsupported command precondition/);
 for(const option of [{},{expect:{intent:'update'}},{expect:{intent:'create'},extra:true}])await assert.rejects(transport.write(ui('alpha'),'position_define',{slug:'invalid'},option));
 assert.equal(messages,0);assert.equal(legacyWrites,0);pass('message wrapper and invalid general options reject without dispatch');
 console.log(`${groups} create-only groups PASS; retained ${root}`);
}finally{if(server)await new Promise(resolve=>server.close(resolve));for(const h of homes.values())h.db.raw.close();}
