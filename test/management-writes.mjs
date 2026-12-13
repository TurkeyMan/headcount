// Synthetic SQLite/owned loopback only. No Host, provider, child or native test.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { CompanyContext } from '../src/company.ts';
import { CompanyRegistry } from '../src/company-registry.ts';
import { CompanyGateway } from '../src/company-gateway.ts';
import { createCompanyTransport } from '../src/company-transport.ts';
import { parseManagedCommand, describeMutation, executeManagedTool } from '../src/management-writes.ts';
import { TOOLS } from '../src/tools.ts';
import { createCompanyMessageState, createCompanyToolTransport } from '../src/web/company-message-transport.js';
const root=mkdtempSync(join(process.cwd(),'..','.t92-management-writes-')),homes=new Map();
let active=true,allowed=true,outcomeAllowed=true,grantValue=true,seen=[],count=0,legacyCalls=0,server;
const pass=name=>console.log(`PASS ${++count} ${name}`);
const auth=c=>active&&c==='synthetic'?{id:'operator-principal',staff:{alpha:'operator',beta:'operator'}}:null;
const policy=g=>{assert.ok(Object.isFrozen(g));assert.ok(Object.isFrozen(g.related));seen.push(g);return allowed&&(g.phase!=='outcome'||outcomeAllowed)&&grantValue;};
try{
  for(const id of ['alpha','beta']){
    const home=join(root,id);mkdirSync(home);const h=new Harness(new DB(new CompanyContext(home,id)));
    h.definePosition({slug:'manager',title:'Manager',can_manage:true});h.hire({handle:'operator',kind:'human',position:'manager'});
    h.definePosition({slug:'same-role',title:'Same role',description:'PRIVATE_ROLE',role_prompt:'PRIVATE_PROMPT'});
    h.hire({handle:'same-agent',kind:'agent',position:'same-role',persona:'PRIVATE_PERSONA'});
    h.defineProject({slug:'same-project',name:id,description:'PRIVATE_DESCRIPTION',by:h.staff('operator').id});
    homes.set(id,h);
  }
  const registry=new CompanyRegistry('fixture-v1',[...homes].map(([id,h])=>({id,label:id,home:h.context.home,enabled:true,principals:['operator-principal']})));
  const make=()=>new CompanyGateway(registry,homes,auth,async()=>{legacyCalls++;return 'RAW_LEGACY';},{managementWrites:{authorize:policy}});
  const gateway=make(),alpha=homes.get('alpha'),beta=homes.get('beta');
  const cmd=(name,args)=>({name,args});
  for(const input of [cmd('host_restart',{}),cmd('project_define',{slug:'same-project',description:'forbidden'}),
    {...cmd('project_define',{slug:'same-project'}),origin:{company:'beta'}},cmd('staff_set',{handle:'same-agent',paused:true}),
    cmd('position_define',{slug:'same-role',worker_models:[]}),cmd('seat_assign',{handle:'same-agent',position:'same-role',remove:false})])
    assert.throws(()=>gateway.action('synthetic','alpha',input));
  assert.throws(()=>gateway.action(null,'alpha',cmd('project_define',{slug:'same-project'})));
  assert.throws(()=>gateway.action('synthetic','foreign',cmd('project_define',{slug:'same-project'})));
  for(const resource of ['tickets','events'])assert.throws(()=>gateway.read('synthetic','alpha',resource));
  assert.throws(()=>gateway.readPane('synthetic','alpha','staff/operator'));assert.throws(()=>gateway.subscribe('synthetic','alpha'));
  pass('strict allowlist, forged origin, identity and legacy read bypass denial');
  const input=cmd('project_define',{slug:'same-project',name:'Saved alpha'}),action=gateway.action('synthetic','alpha',input);
  input.args.name='MUTATED';await action.execute();await action.execute();
  assert.equal(alpha.project('same-project').name,'Saved alpha');assert.equal(beta.project('same-project').name,'beta');
  const first=gateway.outcomes('synthetic')[0];assert.equal(first.company,'alpha');assert.deepEqual(first.value,{status:'completed'});
  assert.ok(!JSON.stringify(gateway.outcomes('synthetic')).includes('PRIVATE'));assert.equal(legacyCalls,0);
  assert.equal(alpha.project('same-project').id,beta.project('same-project').id);
  pass('same local IDs, immutable origin/payload, normalized success, execute once');
  for(const command of [cmd('position_define',{slug:'same-role',title:'Changed'}),cmd('staff_hire',{handle:'new-agent',kind:'agent',position:'same-role'}),
    cmd('staff_set',{handle:'same-agent',name:'Changed',persona:'SECRET_NEW'}),cmd('seat_assign',{handle:'same-agent',position:'manager'}),
    cmd('seat_assign',{handle:'same-agent',position:'manager',remove:true})])await gateway.action('synthetic','alpha',command).execute();
  assert.equal(alpha.staff('new-agent').kind,'agent');assert.equal(alpha.staff('same-agent').name,'Changed');
  assert.equal(gateway.outcomes('synthetic').length,6);assert.ok(!JSON.stringify(gateway.outcomes('synthetic')).includes('SECRET_NEW'));
  pass('all five synchronous tools preserve existing behavior with safe result ledger');
  const revoked=gateway.action('synthetic','alpha',cmd('project_define',{slug:'same-project',name:'REVOKED'}));
  allowed=false;await assert.rejects(revoked.execute());assert.equal(alpha.project('same-project').name,'Saved alpha');allowed=true;
  grantValue=1;assert.throws(()=>gateway.action('synthetic','alpha',cmd('project_define',{slug:'same-project'})));grantValue=true;
  outcomeAllowed=false;assert.equal(gateway.outcomes('synthetic').length,0);outcomeAllowed=true;
  active=false;assert.throws(()=>gateway.outcomes('synthetic'));active=true;
  assert.ok(seen.some(g=>g.phase==='outcome'));pass('fresh exactly-true write and outcome grants with revocation');
  const race=gateway.action('synthetic','alpha',cmd('project_define',{slug:'new-project',name:'original'}));
  alpha.defineProject({slug:'new-project',name:'concurrent',by:alpha.staff('operator').id});await assert.rejects(race.execute());
  assert.equal(alpha.project('new-project').name,'concurrent');
  const related=gateway.action('synthetic','alpha',cmd('project_define',{slug:'same-project',lead:'same-agent'}));
  alpha.db.run("UPDATE projects SET lead_id=? WHERE slug='same-project'",alpha.staff('new-agent').id);
  await assert.rejects(related.execute());pass('create/update and related-target races denied before mutation');
  const failure=gateway.action('synthetic','alpha',cmd('staff_hire',{handle:'same-agent',kind:'agent',position:'same-role',persona:'TAINTED_ERROR'}));
  await failure.execute();const failed=gateway.outcomes('synthetic').find(x=>x.request===failure.origin.request);
  assert.equal(failed.ok,false);assert.equal(failed.error,'Action failed');
  const original=alpha.renderProject;alpha.renderProject=()=>{throw Error('RAW_RENDER_SECRET');};
  const rollback=gateway.action('synthetic','alpha',cmd('project_define',{slug:'same-project',name:'ROLLBACK'}));
  await rollback.execute();alpha.renderProject=original;assert.equal(alpha.project('same-project').name,'Saved alpha');
  assert.equal(gateway.outcomes('synthetic').find(x=>x.request===rollback.origin.request).error,'Action failed');
  pass('domain and post-write render failures normalize after atomic rollback');
  const command=parseManagedCommand(cmd('project_define',{slug:'same-project',name:'AMBIGUOUS'}));
  const scope=describeMutation(alpha,command),rawExec=alpha.db.raw.exec.bind(alpha.db.raw);
  alpha.db.raw.exec=sql=>{const value=rawExec(sql);if(sql==='COMMIT')throw Error('postcommit capture uncertainty');return value;};
  const uncertain=executeManagedTool(alpha,alpha.staff('operator').id,command,scope,()=>{});
  alpha.db.raw.exec=rawExec;assert.equal(uncertain.kind,'unknown');assert.equal(alpha.project('same-project').name,'AMBIGUOUS');
  pass('ambiguous commit reports unknown instead of fabricated failure');
  const frozen=make(),recording=frozen.action('synthetic','alpha',cmd('project_define',{slug:'same-project',name:'COMMITTED'}));
  const mapSet=Map.prototype.set;
  Map.prototype.set=function(key,value){if(value?.ok===true&&value?.request===recording.origin.request)throw Error('ledger unavailable');return mapSet.call(this,key,value);};
  try{await assert.rejects(recording.execute(),/unknown/);}finally{Map.prototype.set=mapSet;}
  assert.equal(alpha.project('same-project').name,'COMMITTED');assert.throws(()=>frozen.action('synthetic','alpha',cmd('project_define',{slug:'same-project'})));
  await assert.rejects(recording.execute(),/unknown/);pass('postcommit ledger failure freezes writes and never replays');
  const legacy=new CompanyGateway(registry,homes,auth,async()=> 'legacy authorized value');
  assert.ok(legacy.read('synthetic','alpha','tickets'));const legacyAction=legacy.action('synthetic','alpha',{anything:true});
  await legacyAction.execute();assert.equal(legacy.outcomes('synthetic')[0].value,'legacy authorized value');
  pass('ordinary legacy mode stays separate and unchanged');
  const httpGateway=make();let origin;
  server=createServer(async(req,res)=>{await createCompanyTransport({gateway:httpGateway,resolveCredential:()=> 'synthetic',expectedOrigin:origin})(req,res);});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});origin=`http://127.0.0.1:${server.address().port}`;
  const response=await fetch(`${origin}/api/companies/alpha/actions`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(cmd('project_define',{slug:'same-project',name:'HTTP'}))});
  assert.equal(response.status,200);const ack=await response.json();assert.equal(ack.origin.company,'alpha');
  const outcomes=await(await fetch(`${origin}/api/outcomes`)).json();assert.ok(!JSON.stringify(outcomes).includes('PRIVATE'));
  assert.equal((await fetch(`${origin}/api/companies/alpha/tickets`)).status,403);
  const deniedKb=[['knowledge_query',{query:'PRIVATE'}],['kb_read',{slug:'private'}],
    ['kb_write',{title:'Unexpected',body:'Unexpected'}],['kb_history',{slug:'private'}],['kb_archive',{slug:'private'}]];
  let kbHandlerCalls=0;
  const handlers=deniedKb.map(([name])=>{const def=TOOLS.find(t=>t.name===name);assert.ok(def);return [def,def.run];});
  const changes=()=>[...homes.values()].map(h=>h.db.get('SELECT total_changes() n').n);
  const beforeChanges=changes(),beforeLegacy=legacyCalls,beforeOutcomes=httpGateway.outcomes('synthetic');
  try{
    for(const [def] of handlers)def.run=()=>{kbHandlerCalls++;throw Error('KB handler must not run');};
    for(const [name,args] of deniedKb){
      const rejected=await fetch(`${origin}/api/companies/alpha/actions`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(cmd(name,args))});
      assert.equal(rejected.status,403,name);assert.deepEqual(await rejected.json(),{ok:false,error:'Access denied'},name);
    }
    assert.equal(kbHandlerCalls,0);assert.equal(legacyCalls,beforeLegacy);
    assert.deepEqual(changes(),beforeChanges);assert.deepEqual(httpGateway.outcomes('synthetic'),beforeOutcomes);
  }finally{for(const [def,run] of handlers)def.run=run;}
  pass('owned loopback normalized action/outcomes; legacy routes and all five KB handlers denied without effects');
  const ui={companyId:'alpha',companyName:'Alpha',key:'management:projects',destination:{type:'management',route:'projects'}};
  const shared=createCompanyMessageState();let submissions=0;
  const lost=()=>createCompanyToolTransport({state:shared,submitAction:async(company,command)=>{
    submissions++;const action=httpGateway.action('synthetic',company,command);await action.execute();throw Error('Synthetic lost acknowledgement');
  },readOutcomes:async()=>({outcomes:httpGateway.outcomes('synthetic')})});
  await assert.rejects(lost().write(ui,'project_define',{slug:'same-project',name:'LOST_ACK'}),e=>e.code==='OUTCOME_UNKNOWN');
  await assert.rejects(lost().write(ui,'project_define',{slug:'same-project',name:'REPLAY'}),e=>e.code==='OUTCOME_UNKNOWN');
  await assert.rejects(lost().reconcile(ui),/No reconcilable/);assert.equal(submissions,1);assert.equal(alpha.project('same-project').name,'LOST_ACK');
  pass('lost ACK remains unknown across adapter recreation and cannot replay or infer a match');
  const recovering=createCompanyToolTransport({state:createCompanyMessageState(),submitAction:async(company,command)=>{
    const action=httpGateway.action('synthetic',company,command);await action.execute();outcomeAllowed=false;return {origin:action.origin};
  },readOutcomes:async()=>({outcomes:httpGateway.outcomes('synthetic')})});
  await assert.rejects(recovering.write(ui,'project_define',{slug:'same-project',name:'ACK_KNOWN'}),e=>e.code==='OUTCOME_UNKNOWN');
  assert.equal(recovering.observations()[0].state,'unknown');outcomeAllowed=true;
  assert.deepEqual(await recovering.reconcile(ui),{status:'completed'});assert.equal(recovering.observations()[0].state,'succeeded');
  pass('ACK-known outcome denial stays unknown until explicit freshly authorized read-only Check');
  console.log(`${count} management write groups PASS`);
}finally{if(server)await new Promise(resolve=>server.close(resolve));for(const h of homes.values())h.db.raw.close();}
