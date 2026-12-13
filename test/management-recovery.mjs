// Synthetic trusted callbacks, actual V473 adapter. No production-auth/browser claim.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCompanyMessageState,createCompanyToolTransport,createCompanyMessageTransport} from '../src/web/company-message-transport.js';
import {createManagementRecoverySource} from '../src/web/management-recovery.js';
import {createDestinationStore} from '../src/web/message-state.js';
import {mountMessageOutcomes} from '../src/web/message-workspace.js';
import {createCompanyBinding} from '../src/web/company-binding.js';
import {documentModel} from './message-dom-model.js';

const alpha={companyId:'alpha',companyName:'Alpha',activationEpoch:1,destination:{kind:'role',id:'engineer',label:'Engineer'},key:'role:engineer'};
const beta={...alpha,companyId:'beta',companyName:'Beta'};
const args={slug:'engineer',title:'Engineer'};
const deferred=()=>{let resolve,reject;const promise=new Promise((ok,bad)=>{resolve=ok;reject=bad;});return {promise,resolve,reject};};
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
async function until(fn){for(let i=0;i<100;i++){if(fn())return;await tick();}throw Error('Recovery did not settle');}
function fixture({ack=true,ackHold}={}) {
  const state=createCompanyMessageState(),submitted=[],available=new Map();let checks=0,readOverride;
  const callbacks={readResource:async(company)=>({company,value:{}}),submitAction:async(company,command)=>{
    const origin={company,companyLabel:company,registryRevision:'r1',principal:'synthetic-grant',request:String(submitted.length+1)};
    submitted.push({origin,command});if(ackHold)await ackHold.promise;if(!ack)throw Error('ACK lost');return {origin};
  },readOutcomes:async()=>readOverride?readOverride():{outcomes:[...available.values()]}};
  const tools=createCompanyToolTransport({state,...callbacks}),messages=createCompanyMessageTransport({state,...callbacks});
  const source=createManagementRecoverySource({observations:tools.observations,reconcile:origin=>{checks++;return tools.reconcile(origin);}});
  const result=(index,ok=true)=>{const origin=submitted[index].origin;available.set(origin.request,{...origin,ok,value:'Saved',error:'permission revoked'});};
  return {state,tools,messages,source,submitted,available,result,checks:()=>checks,overrideRead:fn=>{readOverride=fn;}};
}

test('pending/no ACK checks stay local; late ACK success/rejection/unknown is explicitly recoverable',async()=>{
  for(const final of ['succeeded','failed','unknown']) {
    const hold=deferred(),f=fixture({ackHold:hold}),writing=f.tools.write(alpha,'position_define',args).catch(error=>error);
    f.source.refresh();const id=f.source.uncertainties()[0].recoveryId;
    await assert.rejects(f.source.check(id),/pending/);assert.equal(f.checks(),0);assert.equal(f.submitted.length,1);
    if(final!=='unknown')f.result(0,final!=='failed');hold.resolve();await writing;
    if(final==='unknown')f.result(0);
    assert.equal(await f.source.check(id),final==='failed'?'failed':'succeeded');
    assert.equal(f.checks(),final==='unknown'?1:0);assert.equal(f.submitted.length,1);assert.equal(f.source.uncertainties().length,0);
  }
});

test('genuine missing ACK and unavailable/revoked outcome remain interlocked without replay',async()=>{
  for(const ack of [false,true]) {
    const f=fixture({ack});await assert.rejects(f.tools.write(alpha,'staff_set',{handle:'riley',name:'Riley'}),{code:'OUTCOME_UNKNOWN'});
    f.source.refresh();const id=f.source.uncertainties()[0].recoveryId;
    if(ack)f.overrideRead(()=>{throw Error('Outcome permission revoked');});
    await assert.rejects(f.source.check(id));await assert.rejects(f.source.check(id));
    assert.equal(f.source.uncertainties().length,1);assert.equal(f.checks(),ack?2:0);assert.equal(f.submitted.length,1);
    await assert.rejects(f.tools.write(alpha,'staff_set',{handle:'riley',name:'New'}),{code:'OUTCOME_UNKNOWN'});assert.equal(f.submitted.length,1);
  }
});

test('concurrent explicit checks coalesce to one origin-bound reconcile',async()=>{
  const f=fixture();await assert.rejects(f.tools.write(alpha,'project_define',{slug:'shared',title:'First'}),{code:'OUTCOME_UNKNOWN'});
  f.source.refresh();const id=f.source.uncertainties()[0].recoveryId,hold=deferred();f.overrideRead(()=>hold.promise);
  const first=f.source.check(id),second=f.source.check(id);assert.equal(first,second);
  await until(()=>f.checks()===1);assert.equal(f.source.uncertainties()[0].checking,true);f.result(0);hold.resolve({outcomes:[...f.available.values()]});
  assert.deepEqual(await Promise.all([first,second]),['succeeded','succeeded']);assert.equal(f.checks(),1);assert.equal(f.submitted.length,1);
});

test('same IDs in two companies, full origin/command mismatch and replacement fail closed',async()=>{
  const f=fixture();
  for(const origin of [alpha,beta])await assert.rejects(f.tools.write(origin,'seat_assign',{position:'engineer',person:'riley'}),{code:'OUTCOME_UNKNOWN'});
  f.source.refresh();const [a,b]=f.source.uncertainties();assert.notEqual(a.recoveryId,b.recoveryId);
  f.result(0);await f.source.check(a.recoveryId);assert.equal(f.source.uncertainties()[0].origin.companyId,'beta');
  let mutation='command';const guarded=createManagementRecoverySource({observations:()=>f.tools.observations().filter(o=>o.origin.companyId==='beta').map(o=>mutation==='capture'?o:mutation==='command'?{...o,command:{...o.command,args:{changed:true}}}:{...o,origin:{...o.origin,activationEpoch:99}}),reconcile:()=>{throw Error('must not reconcile mismatched operation');}});
  mutation='capture';guarded.refresh();const id=guarded.uncertainties()[0].recoveryId;
  for(mutation of ['command','origin'])await assert.rejects(guarded.check(id),/Matching operation/);
  assert.equal(guarded.uncertainties().length,1);assert.equal(f.submitted.length,2);
});

test('a newer same-key operation cannot receive an older Check success or rejection',async()=>{
 for(const ok of [true,false]) {
  const f=fixture();await assert.rejects(f.tools.write(alpha,'position_define',args),{code:'OUTCOME_UNKNOWN'});f.result(0,ok);
  let newer;const replace=()=>{newer=f.tools.write(alpha,'position_define',{...args,title:'Newer'}).catch(error=>error);};
  const source=createManagementRecoverySource({observations:f.tools.observations,reconcile:origin=>f.tools.reconcile(origin).then(value=>{replace();return value;},error=>{replace();throw error;})});
  source.refresh();const oldId=source.uncertainties()[0].recoveryId;
  await assert.rejects(source.check(oldId),/Matching operation/);await newer;source.refresh();
  const active=source.uncertainties();assert.equal(active.length,2);assert.notEqual(active[0].recoveryId,active[1].recoveryId);assert.equal(active[1].state,'unknown');assert.equal(f.submitted.length,2);
  await assert.rejects(source.check(oldId),/Matching operation/);assert.equal(f.submitted.length,2);
 }
});

test('the shared outcome view retains origin/action labels after disposal and never changes chat drafts',async()=>{
  const f=fixture(),doc=documentModel(),host=doc.createElement('aside');doc.body.append(host);
  const store=createDestinationStore(),draft=store.draft({id:'alpha'},{kind:'worker',id:'riley'}),file={name:'retained'};draft.setText('New chat draft');draft.state.files.push(file);
  const mounted=mountMessageOutcomes({host,store,recoverySources:[f.source]});
  await assert.rejects(f.tools.write(alpha,'position_define',args),{code:'OUTCOME_UNKNOWN'});f.source.refresh();
  assert.ok(host.textContent.includes('Alpha'));assert.ok(host.textContent.includes('position_define'));const button=host.querySelector('button');assert.equal(button.disabled,false);
  mounted.dispose();f.result(0);const id=f.source.uncertainties()[0].recoveryId;await f.source.check(id);
  const again=mountMessageOutcomes({host,store,recoverySources:[f.source]});
  try {assert.ok(host.textContent.includes('Alpha'));assert.ok(host.textContent.includes('Action confirmed'));assert.equal(host.querySelectorAll('button').length,0);assert.equal(draft.state.text,'New chat draft');assert.deepEqual(draft.state.files,[file]);assert.equal(draft.state.busy,false);assert.equal(draft.state.uncertain,null);}
  finally {again.dispose();}
});

test('message observations are filtered; subscribers cannot mutate retained recovery identity',async()=>{
  const f=fixture();await assert.rejects(f.messages.write({...alpha,destination:{kind:'worker',id:'riley'},key:'dm:riley'},'conv_open',{members:['riley'],message:'hello',images:[]}),{code:'OUTCOME_UNKNOWN'});
  f.source.refresh();assert.equal(f.source.uncertainties().length,0);
  f.source.subscribe(value=>{value.origin.companyId='wrong';throw Error('observer');});
  await assert.rejects(f.tools.write(alpha,'position_define',args),{code:'OUTCOME_UNKNOWN'});f.source.refresh();
  const view=f.source.uncertainties()[0];view.origin.companyId='tampered';f.result(1);await f.source.check(view.recoveryId);
  assert.equal(f.source.outcomes().at(-1).origin.companyId,'alpha');assert.equal(f.submitted.length,2);
});

test('accepted management write and original-company recovery survive binding switch/disposal',async()=>{
 const hold=deferred(),server={company:'alpha',companyLabel:'Alpha',registryRevision:'r',principal:'synthetic',request:'r1'};
 let source,writes=0,known=false;
 const binding=createCompanyBinding({companies:[{id:'alpha',name:'Alpha'},{id:'beta',name:'Beta'}],readPaths:[],read:async company=>({company,value:{}}),onContext:()=>{},onOutcome:()=>source.refresh(),request:async request=>{
  if(request.method==='POST'){writes++;await hold.promise;return {origin:server};}
  return {outcomes:known?[{...server,ok:true,value:'Saved'}]:[]};
 }});
 source=createManagementRecoverySource({observations:binding.tools.observations,reconcile:binding.tools.reconcile});
 await binding.context.select('alpha');
 const scope=binding.scope({kind:'project',id:'same',label:'Shared project'}),writing=scope.tool('project_define',{slug:'same',title:'Alpha project'}).catch(error=>error);
 source.refresh();await binding.context.select('beta');binding.dispose();hold.resolve();await writing;
 const item=source.uncertainties()[0];assert.equal(item.origin.companyId,'alpha');assert.equal(item.origin.destination.label,'Shared project');assert.equal(item.state,'unknown');
 known=true;assert.equal(await source.check(item.recoveryId),'succeeded');assert.equal(writes,1);assert.equal(source.outcomes().at(-1).origin.companyName,'Alpha');
});

test('shared view gives replaced and newer operations separate controls; old Check cannot target new operation',async()=>{
 const f=fixture(),doc=documentModel(),host=doc.createElement('aside');doc.body.append(host);
 await assert.rejects(f.tools.write(alpha,'position_define',args),{code:'OUTCOME_UNKNOWN'});f.source.refresh();
 const view=mountMessageOutcomes({host,recoverySources:[f.source]});const old=host.querySelector('button');
 try {
  f.result(0);await f.tools.reconcile(alpha);
  await assert.rejects(f.tools.write(alpha,'position_define',{...args,title:'Newer'}),{code:'OUTCOME_UNKNOWN'});f.source.refresh();
  assert.equal(host.querySelectorAll('button').length,2);old.dispatchEvent({type:'click'});await tick();await tick();
  assert.equal(f.checks(),0);assert.equal(f.source.uncertainties().length,2);assert.equal(f.submitted.length,2);assert.ok(host.textContent.includes('replaced'));
  const newer=host.querySelectorAll('button')[1];f.result(1);newer.dispatchEvent({type:'click'});await until(()=>f.source.uncertainties().length===1);
  assert.equal(f.checks(),1);assert.equal(f.submitted.length,2);assert.equal(host.querySelectorAll('button')[0],old);
 } finally {view.dispose();}
});

test('management recovery in a mixed view leaves an uncertain chat snapshot and its lock untouched',async()=>{
 const f=fixture(),store=createDestinationStore(),destination={kind:'worker',id:'riley'},company={id:'alpha',name:'Alpha'};
 const origin={companyId:'alpha',companyName:'Alpha',destination,key:'dm:riley'},draft=store.draft(company,destination),file={name:'chat image'};
 draft.setText('submitted chat');draft.state.files.push(file);
 const command={name:'conv_open',args:{members:['riley'],message:'submitted chat',images:[]}};
 await assert.rejects(draft.submit(()=>f.messages.write(origin,command.name,command.args),undefined,{origin,command:()=>command,operationFloor:()=>0}),{code:'OUTCOME_UNKNOWN'});
 draft.setText('new chat text');const oldUncertainty=draft.state.uncertain;
 await assert.rejects(f.tools.write(alpha,'position_define',args),{code:'OUTCOME_UNKNOWN'});f.source.refresh();
 const doc=documentModel(),host=doc.createElement('aside');doc.body.append(host);
 const view=mountMessageOutcomes({host,store,reconcile:ui=>store.reconcile(ui,f.messages),recoverySources:[f.source]});
 try {
  assert.equal(host.querySelectorAll('button').length,2);f.result(1);await f.source.check(f.source.uncertainties()[0].recoveryId);
  assert.equal(draft.state.uncertain,oldUncertainty);assert.equal(draft.state.text,'new chat text');assert.deepEqual(draft.state.files,[file]);assert.equal(draft.state.conversation,null);assert.equal(host.querySelectorAll('button').length,1);
 } finally {view.dispose();}
});

test('raw project result/error markers never enter Check, projected history or shared view',async()=>{
 const marker='PRIVATE_PROJECT_DESCRIPTION_AND_TICKET_T-999_MARKER';
 for(const ok of [true,false]) {
  const f=fixture();await assert.rejects(f.tools.write(alpha,'project_define',{slug:'shared',name:'Shared'}),{code:'OUTCOME_UNKNOWN'});f.source.refresh();
  f.result(0,ok);const result=f.available.values().next().value;result.value={text:marker,tickets:[marker]};result.error=marker;
  const doc=documentModel(),host=doc.createElement('aside');doc.body.append(host);const view=mountMessageOutcomes({host,recoverySources:[f.source]});
  try {
   const state=await f.source.check(f.source.uncertainties()[0].recoveryId);assert.equal(state,ok?'succeeded':'failed');
   assert.ok(!host.textContent.includes(marker));assert.ok(!JSON.stringify(f.source.outcomes()).includes(marker));assert.ok(!JSON.stringify(f.source.uncertainties()).includes(marker));assert.ok(host.textContent.includes(ok?'Action confirmed':'Action rejected'));assert.ok(host.textContent.includes('project_define'));
  } finally {view.dispose();}
  const later=createManagementRecoverySource({observations:f.tools.observations,reconcile:f.tools.reconcile});later.refresh();assert.ok(!JSON.stringify(later.outcomes()).includes(marker));
 }
});
