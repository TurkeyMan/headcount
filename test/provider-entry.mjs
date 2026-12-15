// Pure callbacks, SQLite and in-process Host lifecycle only. Seven named child_process helpers are guarded; not containment proof.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, realpathSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const processMethods=['spawn','spawnSync','fork','exec','execSync','execFile','execFileSync'];
const originals=new Map(processMethods.map(name=>[name,childProcess[name]]));
let unexpectedProcessCalls=0;
for(const name of processMethods)childProcess[name]=()=>{unexpectedProcessCalls++;throw Error('Process execution forbidden in this fixture');};
syncBuiltinESMExports();
const { Host }=await import('../src/host.ts');
const { fixtureHostOwnership }=await import('../src/host-ownership.ts');
const { Harness }=await import('../src/harness.ts');
const { DB }=await import('../src/db.ts');
const { CompanyContext }=await import('../src/company.ts');
const { AdmissionAuthority,initialAdmissionState,accountKey }=await import('../src/admission.ts');
const { DisposableAuthorityStore }=await import('../src/disposable-authority-store.ts');
const { refreshAccount,refreshAccounts }=await import('../src/accounts.ts');
const { enterProviderTurn,hasUnprovenProviderEntry,createFreshProviderHarness }=await import('../src/provider-entry.ts');
const root=realpathSync.native(mkdtempSync(join(process.cwd(),'..','.t92-provider-entry-')));
const fixtures=[];let cases=0;
const pass=name=>console.log(`PASS ${++cases} ${name}`);
function fixture({cap=2,runtime='codex',unknownQuota=false}={}){
  const folder=join(root,String(fixtures.length));mkdirSync(folder);
  const homes=new Map(),hosts=new Map(),sessions=new Map(),calls=[],probes=[];
  for(const company of ['alpha','beta']){
    const h=createFreshProviderHarness(folder,company,company);
    h.definePosition({slug:'manager',title:'Manager',can_manage:true});
    h.definePosition({slug:'worker',title:'Worker',reports_to:'manager'});
    const operator=h.hire({handle:'operator',kind:'human',position:'manager'});
    const a=h.defineAccount({name:'fixture',provider:runtime,kind:'default'});
    const model=runtime==='codex'?'gpt-6-sol':'claude-sonnet-5-5';
    h.setAccountUsage(a.id,{ok:true,checked_at:new Date().toISOString(),models:[{id:model}],windows:[{key:'test',label:'Test',used_pct:20,resets_at:new Date(Date.now()+3600000).toISOString()}]});
    h.hire({handle:'agent',kind:'agent',position:'worker'});h.setStaff('agent',{account:'fixture',model});
    const session=h.queuePrompt(h.staff('agent').id,`original ${company}`,{conversations:[7]});
    homes.set(company,h);sessions.set(company,session);
  }
  const policy={globalCap:cap,companyCaps:{alpha:2,beta:2},identities:Object.fromEntries([...homes].map(([id,h])=>[accountKey(id,String(h.account('fixture').id)),'shared'])),
    signIns:{shared:{observedAt:0,validUntil:1000,holdUntil:0,windows:[unknownQuota?null:20],maxConcurrent:cap}}};
  const store=DisposableAuthorityStore.createNew(join(folder,'authority.sqlite'),'synthetic-v1',initialAdmissionState(policy));
  const authority=new AdmissionAuthority(store),fence=authority.claim(`fixture-${fixtures.length}`);
  const state=()=>store.transaction(s=>structuredClone(s));
  function reserve(pin){
    assert.ok(Object.isFrozen(pin));if(pin.workdirs)assert.ok(Object.isFrozen(pin.workdirs));
    assert.equal(pin.companyHome,homes.get(pin.company).context.home);
    const signIn=policy.identities[accountKey(pin.company,String(pin.account))];
    if(!signIn||policy.signIns[signIn].windows.some(n=>n===null))return null;
    authority.enqueue(fence,{company:pin.company,request:pin.request,account:String(pin.account)});
    const slot=authority.admit(fence,100);if(!slot)return null;
    assert.equal(slot.company,pin.company);assert.equal(slot.request,pin.request);
    const prepared=authority.prepareStart(fence,slot.id,100);
    authority.running(fence,prepared.id,prepared.incarnation);
    return prepared;
  }
  let turnResult=async()=>({kind:'completed',value:{}}),probeResult=async()=>({kind:'completed',value:{ok:true,checked_at:new Date().toISOString(),windows:[],models:[]}});
  const entry={mode:'disposable-in-process',turn:async(pin,controls)=>{
    calls.push(pin);const slot=reserve(pin);if(!slot)return {kind:'denied',reason:'No eligible shared capacity'};
    return turnResult(pin,controls,slot);
  },probe:async pin=>{
    probes.push(pin);const slot=reserve(pin);if(!slot)return {kind:'denied',reason:'Quota unknown or capacity unavailable'};
    return probeResult(pin,slot);
  }};
  for(const [company,h]of homes){
    const host=new Host(h,{coordinated:entry,maxConcurrent:0,debounceMs:0,log:()=>{}});
    host.usageDue=Infinity;host.clockDue=Infinity;
    host.runClaude=async()=>{throw Error('Direct Claude fallback');};host.runCodex=async()=>{throw Error('Direct Codex fallback');};
    hosts.set(company,host);
  }
  const f={homes,hosts,sessions,entry,store,authority,fence,policy,state,calls,probes,setTurn:fn=>{turnResult=fn;},setProbe:fn=>{probeResult=fn;}};
  fixtures.push(f);return f;
}
try{
  {
    const h=createFreshProviderHarness(root,'landing-guard','landing-guard');let landingCalls=0,entryCalls=0;
    const entry={mode:'disposable-in-process',turn:async()=>{entryCalls++;return {kind:'denied',reason:'fixture'};},
      probe:async()=>{entryCalls++;return {kind:'denied',reason:'fixture'};}};
    try{
      const before=h.db.get('SELECT total_changes() AS n').n;
      assert.throws(()=>new Host(h,{coordinated:entry,landingTick:()=>{landingCalls++;}}),/landing adapter is not qualified/);
      assert.equal(landingCalls,0);assert.equal(entryCalls,0);assert.equal(h.db.get('SELECT total_changes() AS n').n,before);
      const cli=readFileSync(new URL('../src/cli.ts',import.meta.url),'utf8');
      assert.ok(cli.indexOf('if (isProviderHome(h))')<cli.indexOf('let landings:'));
      assert.ok(cli.indexOf('if (landingSource && landingBoot?.target')<cli.indexOf("await import('./harness.ts')"));
    }finally{h.db.raw.close();}
    pass('coordinated landing adapter rejects before construction effects; CLI source gate precedes coordinator and preload remains before imports');
  }
  {
    const f=fixture({cap:1});const a=f.homes.get('alpha'),b=f.homes.get('beta');
    await f.hosts.get('alpha').runTurn(f.sessions.get('alpha'));
    assert.equal(a.session(f.sessions.get('alpha')).turns,1);
    for(let i=0;i<2;i++)await f.hosts.get('beta').runTurn(f.sessions.get('beta'));
    const denied=b.session(f.sessions.get('beta'));
    assert.equal(denied.status,'queued');assert.equal(denied.turns,0);assert.equal(denied.active_prompt,null);
    assert.equal((denied.prompt.match(/original beta/g)||[]).length,1);assert.deepEqual(JSON.parse(denied.prompt_convs),[7]);
    assert.equal(f.state().reservations.filter(r=>r.phase!=='released').length,1);
    assert.equal(f.state().queues.length,1);
    await assert.rejects(f.hosts.get('alpha').stop(0,20),/unproven/);
    pass('shared sign-in/global cap holds after application completion; repeated denial retains work once without counting a turn');
  }
  {
    const f=fixture();f.setTurn(async()=>({kind:'uncertain',reason:'Start acknowledgement lost'}));
    const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');
    h.emit({type:'fixture.notice',entity:['session',sid],actor:h.staff('operator').id,notify:[h.staff('agent').id],summary:'Retained notice'});
    h.takeNotices(h.staff('agent').id,sid);
    await host.runTurn(sid);const before=h.session(sid),claims=h.db.all('SELECT id,claimed_session,delivered_at FROM notices WHERE claimed_session=?',sid);
    assert.ok(claims.length);assert.ok(claims.every(n=>n.delivered_at===null));
    assert.equal(before.status,'running');assert.equal(before.turns,0);assert.ok(before.active_prompt.includes('original alpha'));
    await host.runTurn(sid);assert.deepEqual(h.session(sid),before);assert.equal(f.calls.length,1);
    assert.throws(()=>host.start(fixtureHostOwnership(h.context)),/reconciliation/);
    assert.throws(()=>new Host(h),/no legacy fallback/);
    assert.throws(()=>new Host(h,{coordinated:f.entry}),/enrollment|enrolled/);
    await assert.rejects(host.stop(0,20),/running sessions/);
    assert.equal(f.state().reservations[0].phase,'running');assert.ok(hasUnprovenProviderEntry(h));
    pass('uncertain start retains active prompt/claims/occupancy; direct retry, recovery and legacy/re-enrollment bypass denied');
  }
  {
    const f=fixture({runtime:'claude'});const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');
    const target=h.defineAccount({name:'target',provider:'codex',kind:'default'});
    h.setAccountUsage(target.id,{ok:true,checked_at:new Date().toISOString(),models:[{id:'gpt-6-sol'}],windows:[]});
    f.policy.identities[accountKey('alpha',String(target.id))]='shared';f.authority.policy(f.fence,f.policy);
    h.requestSwitch(h.staff('operator').id,sid,{account:'target',model:'gpt-6-sol'});
    await host.runTurn(sid);
    const pin=f.calls[0];assert.equal(pin.account,target.id);assert.equal(pin.runtime,'codex');assert.equal(pin.model,'gpt-6-sol');
    const count=f.calls.length;
    await enterProviderTurn(h,pin,{signal:new AbortController().signal,onLive:()=>{}});
    assert.equal(f.calls.length,count);assert.equal(f.state().reservations.length,1);
    pass('post-switch execution tuple pinned before shared entry; repeated completed request uses retained result without dispatch');
  }
  {
    const f=fixture();const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');
    let release,ready;const started=new Promise(resolve=>{ready=resolve;});const steers=[];
    f.setTurn(async(_pin,controls)=>{
      controls.onLive({abort:()=>release({kind:'uncertain',reason:'Stopped without proof'}),steer:async(_t,_u,prompt,convs)=>{steers.push({prompt,convs});return true;}});
      const pending=new Promise(resolve=>{release=resolve;});ready();return pending;
    });
    const task=host.runTurn(sid);await started;
    h.emit({type:'fixture.notice',entity:['session',sid],actor:h.staff('operator').id,notify:[h.staff('agent').id],summary:'In-process steer',urgent:true});
    host.tick();await Promise.resolve();assert.ok(steers.length);
    assert.ok(h.db.all('SELECT id FROM notices WHERE claimed_session=?',sid).length);
    release({kind:'completed',value:{}});await task;
    assert.equal(h.session(sid).active_prompt,null);assert.equal(h.session(sid).turns,1);
    assert.equal(h.db.all('SELECT id FROM notices WHERE claimed_session=?',sid).length,0);
    assert.ok(h.db.all('SELECT id FROM notices WHERE delivered_at IS NOT NULL').length);
    pass('coordinated live control uses existing T66 claim/steer/ack settlement and local completed-turn bookkeeping');
  }
  {
    const f=fixture();const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');let ready;
    const started=new Promise(resolve=>{ready=resolve;});
    f.setTurn(async(_pin,controls)=>new Promise(resolve=>{controls.onLive({abort:()=>resolve({kind:'uncertain',reason:'Aborted, exit unproven'})});ready();}));
    const task=host.runTurn(sid);await started;
    await assert.rejects(host.stop(0,100),/running sessions/);await task;
    assert.equal(h.session(sid).turns,0);assert.ok(h.session(sid).active_prompt);assert.ok(!existsSync(h.context.hostAlivePath));
    assert.equal(f.state().reservations[0].phase,'running');
    pass('stubbed drain abort is uncertainty, not exit proof or a clean restart marker');
  }
  {
    const f=fixture({unknownQuota:true});const h=f.homes.get('alpha'),a=h.account('fixture');
    const [one,two]=await Promise.all([refreshAccount(h,a),refreshAccount(h,a)]);
    assert.equal(one.ok,false);assert.deepEqual(one,two);assert.equal(f.probes.length,1);
    assert.equal(f.probes[0].reason,'probe');assert.equal(f.state().reservations.length,0);
    const host=f.hosts.get('alpha');host.usageDue=0;host.tick();
    // Host's existing tracked refresh batch is in-process and uses the same installed binding.
    await Promise.all([...host.background]);assert.ok(f.probes.length>=3);
    assert.ok(f.probes.every(pin=>pin.reason==='probe'));
    pass('explicit/concurrent/periodic refresh uses the coordinated probe boundary; unknown quota never self-authorizes a launch');
  }
  {
    const f=fixture();const h=f.homes.get('alpha');f.setProbe(async()=>{throw Error('Ambiguous probe');});
    const first=await refreshAccounts(h,'fixture');assert.equal(first[0].ok,false);
    await refreshAccounts(h,'fixture');assert.equal(f.probes.length,1);assert.equal(f.state().reservations.length,1);
    pass('ambiguous probe retains shared occupancy and suppresses redispatch; no legacy probe fallback');
  }
  {
    const f=fixture();f.setTurn(async(_pin,controls)=>{controls.onLive({abort:()=>{}});return {kind:'denied',reason:'Invalid no-start claim'};});
    const h=f.homes.get('alpha'),sid=f.sessions.get('alpha');await f.hosts.get('alpha').runTurn(sid);
    assert.equal(h.session(sid).status,'running');assert.equal(h.session(sid).turns,0);
    assert.ok(h.session(sid).active_prompt);assert.equal(f.state().reservations.length,1);
    pass('an exposed runtime cannot downgrade to no-admission denial and requeue uncertain work');
  }
  {
    const f=fixture({runtime:'claude'});const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');
    await host.runTurn(sid);const original=f.calls[0];
    h.setStaff('agent',{account:'codex',model:'gpt-6-sol'});h.queuePrompt(h.staff('agent').id,'Resume the same token');
    await host.runTurn(sid);
    assert.equal(f.calls.length,2);assert.equal(f.calls[1].runtime,'claude');assert.equal(f.calls[1].account,original.account);
    assert.equal(f.calls[1].model,original.model);assert.equal(h.session(sid).turns,2);
    assert.equal(f.state().reservations.filter(r=>r.phase!=='released').length,2);
    pass('Claude and token-based resume converge on the same coordinated boundary without reranking changed defaults');
  }
  {
    const f=fixture();f.policy.signIns.shared.holdUntil=200;f.authority.policy(f.fence,f.policy);
    const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');
    await host.runTurn(sid);assert.equal(h.session(sid).status,'queued');assert.equal(h.session(sid).turns,0);
    assert.equal(f.state().reservations.length,0);assert.equal(f.calls.length,1);
    pass('canonical sign-in hold denies a validated explicit local tuple before simulated start');
  }
  {
    const f=fixture();const h=f.homes.get('alpha'),home=h.context.home;
    const reopened=new Harness(new DB(new CompanyContext(home,'alpha')));
    try{
      const before=reopened.db.all('SELECT * FROM sessions');
      assert.throws(()=>new Host(reopened,{coordinated:f.entry}),/enrollment/);
      assert.throws(()=>new Host(reopened),/no legacy fallback/);
      const observation=await refreshAccount(reopened,reopened.account('fixture'));assert.equal(observation.ok,false);
      assert.deepEqual(reopened.db.all('SELECT * FROM sessions'),before);assert.equal(f.probes.length,0);
      assert.throws(()=>createFreshProviderHarness(join(root,String(fixtures.length-1)),'alpha','alpha'),/consumed|exist/);
      assert.throws(()=>createFreshProviderHarness(root,'../alias','alpha'),/directory name/);
      assert.throws(()=>createFreshProviderHarness(root,'failed-init',''),/identity/);
      assert.throws(()=>createFreshProviderHarness(root,'failed-init','alpha'),/consumed/);
    }finally{reopened.db.raw.close();}
    pass('exclusive one-use fresh enrollment rejects reopen/existing/alias/partial-init paths without recovery, probes or row mutation');
  }
  {
    const f=fixture();const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');let late,aborts=0;
    f.setTurn(async(_pin,controls)=>{late=controls.onLive;return {kind:'completed',value:{}};});
    await host.runTurn(sid);assert.equal(h.session(sid).turns,1);
    late({abort:()=>{aborts++;}});assert.equal(aborts,1);assert.equal(host.busy,0);
    h.queuePrompt(h.staff('agent').id,'Second attempt');let ready,release;
    const started=new Promise(resolve=>{ready=resolve;});
    f.setTurn(async(_pin,controls)=>new Promise(resolve=>{release=resolve;controls.onLive({abort:()=>{}});ready();}));
    const task=host.runTurn(sid);await started;const current=host.running.get(sid);
    late({abort:()=>{aborts++;}});assert.equal(aborts,2);assert.equal(host.running.get(sid),current);
    release({kind:'completed',value:{}});await task;assert.equal(h.session(sid).turns,2);
    pass('late old-attempt controls are aborted and cannot overwrite the current runtime or its bookkeeping');
  }
  {
    const f=fixture();const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');let aborted=0;
    f.setTurn(async(_pin,controls)=>{controls.onLive({abort:()=>{}});controls.onLive({abort:()=>{aborted++;}});return {kind:'completed',value:{}};});
    await host.runTurn(sid);assert.equal(aborted,1);assert.equal(h.session(sid).turns,0);assert.equal(h.session(sid).status,'running');
    pass('duplicate runtime registration quarantines the attempt instead of accepting a terminal application response');
  }
  {
    const f=fixture();const h=f.homes.get('alpha'),host=f.hosts.get('alpha'),sid=f.sessions.get('alpha');let ready,release;
    const started=new Promise(resolve=>{ready=resolve;});
    f.setTurn(async(_pin,controls)=>new Promise(resolve=>{release=resolve;controls.onLive({abort:()=>{},steer:async()=>false});ready();}));
    const task=host.runTurn(sid);await started;
    h.emit({type:'fixture.notice',entity:['session',sid],actor:h.staff('operator').id,notify:[h.staff('agent').id],summary:'Untransferred notice',urgent:true});
    const queuePrompt=h.queuePrompt;h.queuePrompt=()=>{throw Error('Injected claim handoff failure');};
    host.tick();await Promise.resolve();release({kind:'completed',value:{}});await task;h.queuePrompt=queuePrompt;
    assert.equal(h.session(sid).status,'running');assert.equal(h.session(sid).turns,0);assert.ok(h.session(sid).active_prompt);
    const claims=h.db.all('SELECT * FROM notices WHERE claimed_session=?',sid);assert.ok(claims.length);assert.ok(claims.every(n=>n.delivered_at===null));
    assert.equal(host.busy,0);
    pass('refused-steer queue-write failure preserves active input and unacknowledged claims rather than committing a turn');
  }
  assert.equal(unexpectedProcessCalls,0);
  console.log(`PASS ${cases} coordinated provider groups; process API calls=${unexpectedProcessCalls}; retained ${root}`);
}finally{
  for(const f of fixtures){for(const h of f.homes.values())h.db.raw.close();f.store.close();}
  for(const [name,fn]of originals)childProcess[name]=fn;syncBuiltinESMExports();
}
