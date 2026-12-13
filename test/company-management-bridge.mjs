// Selection + management calls in disposable homes over owned loopback; no provider/process.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { CompanyRegistry } from '../src/company-registry.ts';
import { CompanyGateway } from '../src/company-gateway.ts';
import { createCompanyTransport } from '../src/company-transport.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { callTool } from '../src/tools.ts';
import { createCompanyContext } from '../src/web/company-context.js';
import { createCompanyMessageState, createCompanyToolHttpTransport, createCompanyMessageHttpTransport } from '../src/web/company-message-transport.js';

const root=realpathSync.native(mkdtempSync(join(process.cwd(),'..','.t92-management-'))), homes=new Map();
let server, origin, allowed=true, handle='operator', writes=0;
try {
  for(const company of ['alpha','beta']) {
    const home=join(root,company);mkdirSync(home);
    const h=new Harness(new DB(new CompanyContext(home,company)));
    h.definePosition({slug:'manager',title:'Manager',can_manage:true});
    h.definePosition({slug:'viewer',title:'Viewer'});
    h.hire({handle:'operator',kind:'human',position:'manager'});
    h.hire({handle:'viewer',kind:'human',position:'viewer'});
    homes.set(company,h);
  }
  const companies=[...homes].map(([id,h])=>({id,label:`Synthetic ${id}`,home:h.context.home,enabled:true,principals:['user']}));
  const registry=new CompanyRegistry('synthetic-v1',companies);
  const gateway=new CompanyGateway(registry,homes,credential=>credential==='synthetic'&&allowed
    ?{id:'user',staff:{alpha:handle,beta:handle}}:null,async({harness,staffId},command)=>{
      writes++; const result=callTool({h:harness,staffId},command.name,command.args);
      try{return JSON.parse(result);}catch{return result;}
    });
  server=createServer(async(req,res)=>{
    if(!await createCompanyTransport({gateway,resolveCredential:()=> 'synthetic',expectedOrigin:origin})(req,res)){res.writeHead(404);res.end();}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  origin=`http://127.0.0.1:${server.address().port}`;
  const request=async({method,path,body,signal})=>{
    const response=await fetch(origin+path,{method,signal,headers:{origin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    const result=await response.json();if(!response.ok)throw Error(result.error);return result;
  };
  const state=createCompanyMessageState(),transport=createCompanyToolHttpTransport({state,request});
  const ui=company=>({companyId:company,companyName:`Synthetic ${company}`,destination:{type:'management',route:'organisation'},key:'management:organisation'});
  const context=createCompanyContext(companies.map(c=>({id:c.id,name:c.label})),{
    subscribe:()=>()=>{},read:async()=>null,write:(company,command)=>transport.write(ui(company),command.name,command.args),
  });
  try {
    const list=await request({method:'GET',path:'/api/companies'});
    assert.deepEqual(list.companies.map(c=>c.id),['alpha','beta']);
    context.select('alpha');
    const delayed=context.action({name:'position_define',args:{slug:'synthetic-pm',title:'Alpha PM',reports_to:'manager'}});
    context.select('beta');
    assert.deepEqual(await delayed(),{stale:true});
    assert.equal(homes.get('alpha').position('synthetic-pm').title,'Alpha PM');
    assert.throws(()=>homes.get('beta').position('synthetic-pm'));
    assert.equal(transport.observations()[0].origin.companyId,'alpha');
    assert.equal(transport.observations()[0].state,'succeeded');
    await context.action({name:'position_define',args:{slug:'synthetic-pm',title:'Beta PM',reports_to:'manager'}})();
    assert.equal(homes.get('beta').position('synthetic-pm').id,homes.get('alpha').position('synthetic-pm').id);
    console.log('PASS selection plus delayed organisation command stays in captured company; colliding role IDs isolated');

    for(const company of ['alpha','beta']) {
      context.select(company);
      await context.action({name:'staff_hire',args:{handle:'synthetic-pm',kind:'human',position:'synthetic-pm'}})();
      await context.action({name:'project_define',args:{slug:'same-project',name:`Project ${company}`,lead:'synthetic-pm'}})();
    }
    assert.equal(homes.get('alpha').project('same-project').id,homes.get('beta').project('same-project').id);
    assert.equal(homes.get('alpha').project('same-project').name,'Project alpha');
    assert.equal(homes.get('beta').project('same-project').name,'Project beta');
    console.log('PASS existing staff/project tools create isolated synthetic org/project under selected company');

    // Existing policy intentionally grants management to humans; do not invent a weaker human role.
    await assert.rejects(transport.write(ui('alpha'),'position_define',{slug:'denied',title:'Denied',can_manage:'not-a-boolean'}),e=>e.code==='TOOL_REJECTED');
    assert.throws(()=>homes.get('alpha').position('denied'));
    handle='operator';allowed=false;
    await assert.rejects(transport.write(ui('beta'),'project_define',{slug:'denied',name:'Denied'}),e=>e.code==='OUTCOME_UNKNOWN');
    allowed=true;
    assert.throws(()=>homes.get('beta').project('denied'));
    console.log('PASS existing tool validation and revoked credential fail closed; existing human management policy unchanged');

    const freshState=createCompanyMessageState();
    const lost=createCompanyToolHttpTransport({state:freshState,request:async options=>{
      const result=await request(options);if(options.method==='POST')throw Error('lost ack');return result;
    }});
    const before=writes;
    await assert.rejects(lost.write(ui('alpha'),'project_define',{slug:'one-application',name:'Once'}),e=>e.code==='OUTCOME_UNKNOWN');
    context.select('alpha');context.select('beta');context.select('alpha');
    const recreated=createCompanyToolHttpTransport({state:freshState,request});
    await assert.rejects(recreated.write(ui('alpha'),'project_define',{slug:'one-application',name:'Twice'}),e=>e.code==='OUTCOME_UNKNOWN');
    assert.equal(writes,before+1);assert.equal(homes.get('alpha').project('one-application').name,'Once');
    const chat=createCompanyMessageHttpTransport({state:createCompanyMessageState(),request});
    await assert.rejects(chat.write(ui('alpha'),'project_define',{slug:'wrong-seam',name:'Wrong'}),/Unsupported/);
    console.log('PASS management lost-ack interlock survives ABA/recreation; chat retains its narrow command allowlist');
  } finally {context.dispose();}
  console.log(`Retained synthetic fixture: ${root}`);
} finally {
  if(server)await new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeIdleConnections();});
  for(const h of homes.values())h.db.raw.close();
}
