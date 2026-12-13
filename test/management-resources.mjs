// D65 synthetic SQLite/owned loopback GETs only; no Host/provider/process execution.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { CompanyRegistry } from '../src/company-registry.ts';
import { CompanyGateway } from '../src/company-gateway.ts';
import { CompanyApplication } from '../src/company-application.ts';
import { createCompanyTransport } from '../src/company-transport.ts';
import { AdmissionAuthority, initialAdmissionState } from '../src/admission.ts';
import { DisposableAuthorityStore } from '../src/disposable-authority-store.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';

const root=realpathSync.native(mkdtempSync(join(process.cwd(),'..','.t92-management-reads-'))),homes=new Map();
const grants=new Set(),seen=[];
let active=true,principal='user',mapping='operator',numericGrant=false,cases=0,server,store,app;
const pass=name=>console.log(`PASS ${++cases} ${name}`);
const grantKey=g=>JSON.stringify([g.company,g.principal,g.staffId,g.resource,g.target]);
const grant=(company,resource,target='*')=>grants.add(grantKey({company,principal:'user',staffId:homes.get(company).staff('operator').id,resource,target}));
const authenticate=credential=>active&&credential==='synthetic'?{id:principal,staff:{alpha:mapping,beta:mapping}}:null;
const authorize=request=>{assert.ok(Object.isFrozen(request));seen.push(request);return numericGrant?1:grants.has(grantKey(request));};
const oldEnv={HARNESS_MODEL:process.env.HARNESS_MODEL,HARNESS_CODEX_MODEL:process.env.HARNESS_CODEX_MODEL};
delete process.env.HARNESS_MODEL;delete process.env.HARNESS_CODEX_MODEL;
try{
  for(const company of ['alpha','beta']){
    const home=join(root,company);mkdirSync(home);const h=new Harness(new DB(new CompanyContext(home,company)));
    h.definePosition({slug:'manager',title:'Manager',can_manage:true});
    h.hire({handle:'operator',kind:'human',position:'manager'});h.hire({handle:'agent',kind:'agent',position:'manager'});
    for(const [name,provider]of [['first','claude'],['second','codex']]){
      const account=h.defineAccount({name,provider,kind:'default',note:'ACCOUNT_NOTE_SECRET'});
      // Taint DATA ONLY: never create/open the fake profile path. Initial fixture's
      // config_dir creation was denied and is not retried through another path.
      h.db.run("UPDATE accounts SET kind='config_dir',value=? WHERE id=?",`C:/PROFILE_SECRET-${company}-${name}`,account.id);
      h.setAccountUsage(account.id,{ok:true,checked_at:new Date().toISOString(),identity:'IDENTITY_SECRET',plan:'PLAN_SECRET',error:'ERROR_SECRET',note:'NOTE_SECRET',
        models:[{id:`catalog-${company}-${name}`,name:`Model ${company} ${name}`,extra:'MODEL_EXTRA_SECRET'}],default_model:`default-${company}-${name}`,windows:[]});
    }
    h.definePosition({slug:'same-role',title:`Role ${company}`,account:'first',description:`DESC_SECRET-${company}`,role_prompt:`ROLE_SECRET-${company}`});
    h.definePosition({slug:'automatic-pool',title:'Automatic pool',kind:'worker',worker_models:['claude-sonnet-5-5']});
    h.definePosition({slug:'other-role',title:`Other ${company}`,account:'second',model:'gpt-6-sol'});
    h.ctxSet(h.staff('operator'),'same-role','guide',`CTX_SECRET-${company}`);
    h.defineProject({by:h.staff('operator').id,slug:'same-project',name:`Project ${company}`,description:`PROJECT_SECRET-${company}`,lead:'operator'});
    h.defineProject({by:h.staff('operator').id,slug:'empty-summary',name:'Empty summary'});
    h.db.run("UPDATE projects SET lead_id=NULL WHERE slug='empty-summary'");
    homes.set(company,h);
  }
  const registry=new CompanyRegistry('synthetic-v1',[...homes].map(([id,h])=>({id,label:id,home:h.context.home,enabled:true,principals:['user','other']})));
  const gateway=new CompanyGateway(registry,homes,authenticate,async()=>{throw Error('No writes in GET fixture');},{authorizeManagement:authorize});
  const noGrants=new CompanyGateway(registry,homes,authenticate,async()=>{});
  assert.throws(()=>noGrants.readManagement('synthetic','alpha','state'),/denied/);
  assert.throws(()=>gateway.readManagement('synthetic','alpha','projects'),/denied/);
  grant('alpha','projects');numericGrant=true;assert.throws(()=>gateway.readManagement('synthetic','alpha','projects'),/denied/);numericGrant=false;
  active=false;assert.throws(()=>gateway.readManagement('synthetic','alpha','projects'),/authentication/);active=true;
  principal='other';assert.throws(()=>gateway.readManagement('synthetic','alpha','projects'),/denied/);principal='user';
  assert.throws(()=>gateway.readManagement('synthetic','unknown','projects'),/denied/);
  mapping='agent';assert.throws(()=>gateway.readManagement('synthetic','alpha','projects'),/mapping/);mapping='operator';
  pass('company/active human authentication and exact true resource grant required; unknown and cross-principal access denied');

  for(const company of homes.keys())for(const resource of ['state','positions','projects'])grant(company,resource);
  assert.equal(homes.get('alpha').position('same-role').id,homes.get('beta').position('same-role').id);
  assert.equal(homes.get('alpha').project('same-project').id,homes.get('beta').project('same-project').id);
  for(const company of homes.keys()){
    const state=gateway.readManagement('synthetic',company,'state').value;
    assert.equal(state.me,'operator');assert.equal(state.host,null);assert.equal(state.unread,null);assert.equal(state.decisions,null);assert.equal(state.accounts,null);
    assert.deepEqual(state.unavailable,['host','unread','decisions','accounts']);
    assert.deepEqual(Object.keys(state.staff[0]).sort(),['handle','kind','name','positions','status']);
    const roles=gateway.readManagement('synthetic',company,'positions').value;
    assert.equal(roles.find(p=>p.slug==='same-role').title,`Role ${company}`);
    assert.deepEqual(Object.keys(roles[0]).sort(),['can_manage','kind','occupants','reports_to','slug','title']);
    const projects=gateway.readManagement('synthetic',company,'projects').value;
    assert.deepEqual(projects.map(p=>p.slug),['empty-summary','same-project']);
    assert.deepEqual(projects[0],{slug:'empty-summary',name:'Empty summary',lead:null,status:'active',health:'green',now:''});
    assert.equal(projects[1].name,`Project ${company}`);assert.equal(projects[1].lead,'operator');
    assert.ok(!JSON.stringify([state,roles,projects]).includes('SECRET'));
  }
  pass('same local role/project IDs stay scoped; minimal summaries, exact null/empty fields and unavailable counters contain no private data');

  assert.throws(()=>gateway.readManagement('synthetic','alpha','role-editor/same-role'),/denied/);
  grant('alpha','role-editor','same-role');const editor=gateway.readManagement('synthetic','alpha','role-editor/same-role').value;
  assert.deepEqual(Object.keys(editor).sort(),['context','description','expertise','role_prompt','slug']);
  assert.equal(editor.role_prompt,'ROLE_SECRET-alpha');assert.deepEqual(editor.context,[{key:'guide',value:'CTX_SECRET-alpha'}]);
  assert.throws(()=>gateway.readManagement('synthetic','alpha','role-editor/other-role'),/denied/);
  assert.throws(()=>gateway.readManagement('synthetic','beta','role-editor/same-role'),/denied/);
  assert.throws(()=>gateway.readManagement('synthetic','alpha','role-runtime/same-role'),/denied/);
  assert.throws(()=>gateway.readManagement('synthetic','alpha','accounts'),/denied/);
  grants.delete(grantKey({company:'alpha',principal:'user',staffId:homes.get('alpha').staff('operator').id,resource:'role-editor',target:'same-role'}));
  assert.throws(()=>gateway.readManagement('synthetic','alpha','role-editor/same-role'),/denied/);
  pass('editor text/context are separately exact role/company granted and revoked, not inferred from summary or runtime access');

  for(const company of homes.keys()){
    grant(company,'accounts');for(const role of ['same-role','other-role','automatic-pool'])grant(company,'role-runtime',role);
    const catalog=gateway.readManagement('synthetic',company,'accounts').value;
    for(const account of catalog.accounts)assert.deepEqual(Object.keys(account).sort(),['name','provider','usage']);
    const first=catalog.accounts.find(a=>a.name==='first');assert.deepEqual(first.usage,{models:[{id:`catalog-${company}-first`,name:`Model ${company} first`}],default_model:`default-${company}-first`});
    assert.ok(!JSON.stringify(catalog).includes('SECRET'));
    const role=gateway.readManagement('synthetic',company,'role-runtime/same-role').value;
    assert.deepEqual(Object.keys(role).sort(),['account','model','resolved','slug','worker_models']);
    assert.deepEqual(role.worker_models,[]);assert.equal(role.resolved.account,'first');assert.equal(role.resolved.model,`default-${company}-first`);
    const pool=gateway.readManagement('synthetic',company,'role-runtime/automatic-pool').value;
    assert.deepEqual(pool.worker_models,['claude-sonnet-5-5']);assert.equal(pool.account,'');assert.equal(pool.model,'');
    assert.ok(!JSON.stringify(role).includes('ROLE_SECRET'));assert.ok(!('by_account'in role));
  }
  pass('runtime selection catalog and role defaults have explicit safe fields, no credentials/profile/identity/quota or by_account export');

  for(const company of homes.keys())for(const role of ['same-role','other-role'])for(const account of ['first','second']){
    const path=`role-account-model/${role}?account=${account}`;
    assert.throws(()=>gateway.readManagement('synthetic',company,path),/denied/);
    grant(company,'role-account-model',JSON.stringify([role,account]));
    const result=gateway.readManagement('synthetic',company,path).value;
    assert.deepEqual(Object.keys(result).sort(),['account','model','model_source','slug']);assert.equal(result.slug,role);assert.equal(result.account,account);
    assert.equal(result.model,role==='other-role'&&account==='second'?'gpt-6-sol':`default-${company}-${account}`);
    assert.equal(seen.at(-1).target,JSON.stringify([role,account]));
  }
  process.env.HARNESS_MODEL='HOST_ENV_SECRET';process.env.HARNESS_CODEX_MODEL='CODEX_HOST_ENV_SECRET';
  const hidden=gateway.readManagement('synthetic','alpha','role-runtime/same-role').value;
  assert.equal(hidden.resolved.model,null);assert.equal(hidden.resolved.model_source,'host default unavailable in this projection');assert.ok(!JSON.stringify(hidden).includes('ENV_SECRET'));
  delete process.env.HARNESS_MODEL;delete process.env.HARNESS_CODEX_MODEL;
  pass('all company/role/account permutations require independent exact grants; host environment model defaults remain unavailable');

  let origin,enabled=true;
  const resolveCredential=()=> 'synthetic';
  const standalone=()=>createCompanyTransport({gateway,resolveCredential,expectedOrigin:origin,managementReads:enabled});
  let handler=(req,res)=>standalone()(req,res);
  server=createServer(async(req,res)=>{if(!await handler(req,res)){res.writeHead(404);res.end();}});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  origin=`http://127.0.0.1:${server.address().port}`;
  const get=async(path,options={})=>{const response=await fetch(origin+path,{headers:{origin},...options});return {status:response.status,value:await response.json()};};
  assert.equal((await get('/api/companies/alpha/management/projects')).status,200);
  enabled=false;assert.equal((await get('/api/companies/alpha/management/projects')).status,404);enabled=true;
  for(const path of ['accounts?extra=1','role-runtime/same-role?account=first','role-account-model/same-role','role-account-model/same-role?account=first&account=second'])
    assert.equal((await get('/api/companies/alpha/management/'+path)).status,400);
  assert.equal((await get('/api/companies/alpha/management/raw')).status,404);
  assert.equal((await get('/api/companies/alpha/management/projects',{method:'POST'})).status,405);
  active=false;const denied=await get('/api/companies/alpha/management/projects');assert.deepEqual(denied,{status:403,value:{ok:false,error:'Access denied'}});active=true;
  pass('owned loopback opt-in paths/method/query allowlist and opaque fresh authorization denial');

  store=DisposableAuthorityStore.createNew(join(root,'authority.sqlite'),registry.revision,initialAdmissionState({globalCap:0,companyCaps:{alpha:0,beta:0},identities:{},signIns:{}}));
  const authority=new AdmissionAuthority(store),fence=authority.claim('synthetic-owner');let dispatches=0;
  app=new CompanyApplication({registry,homes,authenticate,schedulerCredential:'synthetic',resolveCredential,expectedOrigin:origin,
    write:async()=>{throw Error('No writes in GET fixture');},authority,fence,now:()=>100,
    dispatch:async()=>{dispatches++;return 'uncertain';},managementReads:{authorize}});
  handler=app.handle;
  const mounted=await get('/api/companies/beta/management/projects');assert.equal(mounted.status,200);assert.equal(mounted.value.company,'beta');
  assert.equal(mounted.value.value[1].name,'Project beta');await app.tick();assert.equal(dispatches,0);
  const beta=homes.get('beta');beta.db.run('DELETE FROM projects');assert.deepEqual((await get('/api/companies/beta/management/projects')).value,{company:'beta',value:[]});
  grants.delete(grantKey({company:'beta',principal:'user',staffId:beta.staff('operator').id,resource:'projects',target:'*'}));
  assert.equal((await get('/api/companies/beta/management/projects')).status,403);
  pass('application factory opt-in serves concrete projects path, empty list and revoked grants with dispatch cap zero');

  const h=homes.get('alpha'),before=h.account('first').usage_json;
  h.db.run('UPDATE accounts SET usage_json=? WHERE name=?',JSON.stringify({models:[{id:'known',value:'TAINT_SECRET'}],default_model:'known',value:'TAINT_SECRET'}),'first');
  assert.ok(!JSON.stringify(gateway.readManagement('synthetic','alpha','accounts')).includes('TAINT_SECRET'));
  h.db.run('UPDATE accounts SET usage_json=? WHERE name=?','[]','first');
  assert.equal((await get('/api/companies/alpha/management/accounts')).status,403);
  h.db.run('UPDATE positions SET worker_models=? WHERE slug=?',JSON.stringify({secret:'TAINT_SECRET'}),'same-role');
  assert.equal((await get('/api/companies/alpha/management/role-runtime/same-role')).status,403);
  h.db.run('UPDATE positions SET worker_models=? WHERE slug=?',JSON.stringify([]),'same-role');
  h.db.run('UPDATE accounts SET usage_json=? WHERE name=?',before,'first');
  h.db.run("UPDATE staff SET status='paused' WHERE handle='operator'");assert.equal((await get('/api/companies/alpha/management/state')).status,403);
  h.db.run("UPDATE staff SET status='active' WHERE handle='operator'");
  pass('extra stored metadata never serializes; malformed role config and inactive mapped human fail opaque/closed');
  console.log(`Retained synthetic fixture: ${root}`);
}finally{
  app?.close();if(server)await new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeIdleConnections();});
  for(const h of homes.values())h.db.raw.close();store?.close();
  for(const [key,value]of Object.entries(oldEnv))if(value===undefined)delete process.env[key];else process.env[key]=value;
}
