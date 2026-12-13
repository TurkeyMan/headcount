import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDestinationStore,destinationKey} from '../src/web/message-state.js';
// Unmodified frozen T92 7789eb9/V471 adapter; fixture only, never a second production module.
import {createCompanyMessageState,createCompanyMessageTransport} from './fixtures/company-message-transport-v471.js';
const company={id:'alpha',name:'Alpha'},destination={kind:'worker',id:'riley'};
const origin={companyId:company.id,companyName:company.name,destination,key:destinationKey(company,destination)};
function fixture({ack=true}={}) {
 const state=createCompanyMessageState(),store=createDestinationStore(),draft=store.draft(company,destination);
 let writes=0,outcome;
 const server={company:'alpha',companyLabel:'Alpha',registryRevision:'r1',principal:'synthetic-grant',request:'request1'};
 const callbacks={readResource:async()=>({company:'alpha',value:{}}),submitAction:async()=>{writes++;if(!ack)throw Error('lost ACK');return {origin:server};},readOutcomes:async()=>({outcomes:outcome?[{...server,...outcome}]:[]})};
 const transport=()=>createCompanyMessageTransport({state,...callbacks});
 const adapter=transport();
 async function submit(name='conv_open') {
  const command={name,args:name==='conv_open'?{members:['riley'],message:draft.state.text.trim(),images:[]}:{session:'S-1',text:draft.state.text.trim()}};
  const floor=Math.max(0,...adapter.observations().map(o=>o.operation));
  return draft.submit(async()=>{const value=await adapter.write(origin,name,command.args);return name==='conv_open'?String(value).replace(/^Opened /,''):null;},undefined,{origin,command:()=>command,operationFloor:()=>floor});
 }
 return {store,draft,adapter,transport,submit,setOutcome:value=>{outcome=value;},writes:()=>writes};
}
test('unknown snapshot survives adapter recreation and later text/files; concurrent reconciliation never dispatches',async()=>{
 const f=fixture(),submitted={name:'image'},later={name:'later'};
 f.draft.setText('submitted');f.draft.state.files.push(submitted);
 await assert.rejects(f.submit(),{code:'OUTCOME_UNKNOWN'});
 assert.equal(f.draft.state.uncertain.owned,true);
 f.draft.setText('later text');f.draft.state.files.push(later);
 assert.equal(await f.draft.submit(()=>{throw Error('replay');}),false);
 const recovered=f.transport();f.setOutcome({ok:true,value:'Opened C-9'});
 assert.deepEqual(await Promise.all([f.store.reconcile(origin,recovered),f.store.reconcile(origin,recovered)]),['succeeded','succeeded']);
 assert.equal(f.writes(),1);assert.equal(f.draft.state.conversation,'C-9');assert.equal(f.draft.state.text,'later text');assert.deepEqual(f.draft.state.files,[later]);
 assert.equal(f.store.uncertainties().length,0);assert.equal(f.store.outcomes().length,1);assert.equal(f.store.outcomes()[0].origin.companyId,'alpha');
});
test('still unknown and lost ACK retain snapshot/interlock without mutation replay',async()=>{
 for(const ack of [true,false]) {
  const f=fixture({ack});f.draft.setText('retain');await assert.rejects(f.submit(),{code:'OUTCOME_UNKNOWN'});
  let checks=0;const transport=f.transport();
  await assert.rejects(f.store.reconcile(origin,{...transport,reconcile:ui=>{checks++;return transport.reconcile(ui);}}));
  assert.equal(checks,ack?1:0);
  assert.equal(f.store.uncertainties()[0].checking,false);assert.equal(f.draft.state.text,'retain');assert.ok(f.draft.state.uncertain);
  assert.equal(await f.submit(),false);assert.equal(f.writes(),1);
 }
});
test('known tool rejection retains draft and releases lock only for deliberate later send',async()=>{
 const f=fixture();f.draft.setText('retain');await assert.rejects(f.submit('session_input'),{code:'OUTCOME_UNKNOWN'});
 f.setOutcome({ok:false,error:'permission revoked'});
 assert.equal(await f.store.reconcile(origin,f.adapter),'failed');assert.equal(f.draft.state.text,'retain');assert.equal(f.draft.state.uncertain,null);assert.equal(f.draft.state.error,'permission revoked');assert.equal(f.writes(),1);
 await assert.rejects(f.submit('session_input'),{code:'TOOL_REJECTED'});assert.equal(f.writes(),2);assert.equal(f.draft.state.text,'retain');
});
test('older identical interlock cannot own or clear a later draft snapshot',async()=>{
 const f=fixture();const args={members:['riley'],message:'same',images:[]};
 await assert.rejects(f.adapter.write(origin,'conv_open',args),{code:'OUTCOME_UNKNOWN'});
 f.draft.setText('same');await assert.rejects(f.submit(),{code:'OUTCOME_UNKNOWN'});
 assert.equal(f.draft.state.uncertain.owned,false);f.setOutcome({ok:true,value:'Opened C-9'});
 await f.store.reconcile(origin,f.adapter);assert.equal(f.draft.state.text,'same');assert.equal(f.draft.state.conversation,null);assert.equal(f.writes(),1);
});
test('wrong company/operation and malformed conv_open results never clear uncertain drafts',async()=>{
 const f=fixture();f.draft.setText('retain');await assert.rejects(f.submit(),{code:'OUTCOME_UNKNOWN'});
 await assert.rejects(f.store.reconcile({...origin,companyId:'beta'},f.adapter));
 await assert.rejects(f.store.reconcile(origin,{observations:()=>f.adapter.observations().map(o=>({...o,operation:o.operation+1})),reconcile:()=>{throw Error('must not reconcile other operation');}}));
 await assert.rejects(f.store.reconcile(origin,{observations:()=>f.adapter.observations().map(o=>({...o,command:{...o.command,args:{tampered:true}}})),reconcile:()=>{throw Error('must not reconcile changed command');}}),/Matching operation/);
 f.setOutcome({ok:true,value:'unexpected'});await assert.rejects(f.store.reconcile(origin,f.adapter),/Unrecognized/);
 assert.equal(f.draft.state.text,'retain');assert.ok(f.draft.state.uncertain);assert.equal(f.writes(),1);
});

import {documentModel} from './message-dom-model.js';
import {installMessageWorkspace,mountMessageOutcomes} from '../src/web/message-workspace.js';
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
async function until(fn){for(let i=0;i<100;i++){if(fn())return;await tick();}throw Error('UI did not settle');}
test('existing renderer interlocks unknown send and app-owned controls reconcile after full disposal/ABA',async()=>{
 const doc=documentModel(),paneHost=doc.createElement('main'),viewHost=doc.createElement('section'),host=doc.createElement('aside');doc.body.append(paneHost,viewHost,host);
 const state=createCompanyMessageState(),store=createDestinationStore();let writes=0,known=false;
 const server={company:'alpha',companyLabel:'Alpha',registryRevision:'r1',principal:'synthetic',request:'r1'};
 const adapter=createCompanyMessageTransport({state,readResource:async(company,path)=>({company,value:path.startsWith('staff')?{dm:null,sessions:[]}:{messages:[],members:[]}}),submitAction:async()=>{writes++;return {origin:server};},readOutcomes:async()=>{return {outcomes:known?[{...server,ok:true,value:'Opened C-8'}]:[]};}});
 const workspace=installMessageWorkspace({shell:{paneHost,viewHost},company,store,transport:adapter,pollMs:100000});
 const output=mountMessageOutcomes({host,store,reconcile:workspace.reconcile});
 try {
  workspace.openDestination(destination);const draft=store.draft(company,destination);draft.setText('submitted');
  let send=paneHost.querySelectorAll('button').find(n=>n.textContent==='Send');send.dispatchEvent({type:'click'});
  await until(()=>draft.state.uncertain);assert.equal(send.disabled,true);assert.ok(host.textContent.includes('Alpha'));assert.ok(host.textContent.includes('Outcome unknown'));
  send.dispatchEvent({type:'click'});await tick();assert.equal(writes,1);
  draft.setText('later edit');workspace.setContext({id:'beta',name:'Beta'});workspace.setContext(company);workspace.setVisible(true);
  assert.equal(paneHost.querySelector('textarea').value,'later edit');assert.equal(paneHost.querySelectorAll('button').find(n=>n.textContent==='Send').disabled,true);
  workspace.dispose();assert.equal(paneHost.children.length,0);
  known=true;const check=host.querySelectorAll('button').find(n=>n.textContent==='Check outcome');check.focus();check.dispatchEvent({type:'click'});check.dispatchEvent({type:'click'});
  await until(()=>!draft.state.uncertain);assert.equal(writes,1);assert.equal(draft.state.text,'later edit');assert.equal(draft.state.conversation,'C-8');assert.ok(host.textContent.includes('Write confirmed'));assert.equal(host.querySelectorAll('button').length,0);assert.ok(doc.activeElement.textContent.includes('Write confirmed'));
 } finally {workspace.dispose();output.dispose();}
});

test('identical destination IDs in two companies reconcile only their original operation',async()=>{
 const state=createCompanyMessageState(),store=createDestinationStore(),servers=[],results=[];
 let writes=0;
 const transport=createCompanyMessageTransport({state,readResource:async()=>({}),submitAction:async company=>{const server={company,companyLabel:company,registryRevision:'r',principal:'p',request:String(++writes)};servers.push(server);return {origin:server};},readOutcomes:async()=>({outcomes:results})});
 const beta={id:'beta',name:'Beta'},other={companyId:beta.id,companyName:beta.name,destination,key:destinationKey(beta,destination)};
 for(const ui of [origin,other]) {
  const draft=store.draft({id:ui.companyId},destination);draft.setText(ui.companyName);
  const command={name:'session_input',args:{session:'S-1',text:ui.companyName}},floor=Math.max(0,...transport.observations().map(o=>o.operation));
  await assert.rejects(draft.submit(()=>transport.write(ui,command.name,command.args),undefined,{origin:ui,command:()=>command,operationFloor:()=>floor}),{code:'OUTCOME_UNKNOWN'});
 }
 results.push({...servers[0],ok:true,value:'Sent'});await store.reconcile(origin,transport);
 assert.equal(store.draft(company,destination).state.text,'');assert.equal(store.draft(beta,destination).state.text,'Beta');assert.ok(store.draft(beta,destination).state.uncertain);assert.equal(writes,2);
 await assert.rejects(store.reconcile(other,transport),{code:'OUTCOME_UNKNOWN'});assert.equal(writes,2);
});

test('write becoming unknown after full controller disposal remains recoverable at original company',async()=>{
 const doc=documentModel(),paneHost=doc.createElement('main'),viewHost=doc.createElement('section'),host=doc.createElement('aside');doc.body.append(paneHost,viewHost,host);
 const state=createCompanyMessageState(),store=createDestinationStore();let release,writes=0,known=false;
 const server={company:'alpha',companyLabel:'Alpha',registryRevision:'r',principal:'synthetic',request:'r1'};
 const adapter=createCompanyMessageTransport({state,readResource:async company=>({company,value:{messages:[],members:[]}}),submitAction:async()=>{writes++;await new Promise(resolve=>{release=resolve;});return {origin:server};},readOutcomes:async()=>({outcomes:known?[{...server,ok:true,value:'Posted'}]:[]})});
 const workspace=installMessageWorkspace({shell:{paneHost,viewHost},company,store,transport:adapter,pollMs:100000}),output=mountMessageOutcomes({host,store,reconcile:workspace.reconcile});
 const conv={kind:'conversation',id:'C-2'},draft=store.draft(company,conv);
 try {
  workspace.openDestination(conv);draft.setText('submitted');paneHost.querySelectorAll('button').find(n=>n.textContent==='Send').dispatchEvent({type:'click'});
  await until(()=>writes===1);draft.setText('later');workspace.setContext({id:'beta',name:'Beta'});workspace.dispose();release();
  await until(()=>draft.state.uncertain&&!draft.state.busy);assert.equal(store.outcomes()[0].status,'unknown');assert.equal(store.outcomes()[0].origin.companyId,'alpha');
  known=true;host.querySelector('button').dispatchEvent({type:'click'});await until(()=>!draft.state.uncertain);
  assert.equal(writes,1);assert.equal(draft.state.text,'later');assert.equal(store.outcomes().at(-1).status,'success');assert.ok(host.textContent.includes('Alpha'));
 } finally {workspace.dispose();output.dispose();}
});

test('an older pending interlock can gain ACK later without owning or resending the newer draft',async()=>{
 for(const terminal of ['succeeded','failed','unknown']) {
  const state=createCompanyMessageState(),store=createDestinationStore(),draft=store.draft(company,destination);
  let release,writes=0,checks=0,available=terminal!=='unknown';
  const server={company:'alpha',companyLabel:'Alpha',registryRevision:'r',principal:'synthetic',request:'held'};
  const adapter=createCompanyMessageTransport({state,readResource:async()=>({}),submitAction:async()=>{writes++;await new Promise(resolve=>{release=resolve;});return {origin:server};},readOutcomes:async()=>({outcomes:available?[{...server,ok:terminal!=='failed',value:'Opened C-7',error:'denied'}]:[]})});
  const transport={...adapter,reconcile:ui=>{checks++;return adapter.reconcile(ui);}};
  const command={name:'conv_open',args:{members:['riley'],message:'same',images:[]}};
  const older=adapter.write(origin,command.name,command.args).catch(error=>error);
  draft.setText('same');const floor=Math.max(0,...adapter.observations().map(o=>o.operation));
  await assert.rejects(draft.submit(()=>adapter.write(origin,command.name,command.args),undefined,{origin,command:()=>command,operationFloor:()=>floor}),{code:'OUTCOME_UNKNOWN'});
  assert.equal(draft.state.uncertain.owned,false);assert.equal(draft.state.uncertain.reconcilable,false);
  await assert.rejects(store.reconcile(origin,transport));assert.equal(checks,0);assert.ok(draft.state.uncertain);
  release();await older;available=true;
  assert.equal(await store.reconcile(origin,transport),terminal==='failed'?'failed':'succeeded');
  assert.equal(checks,terminal==='unknown'?1:0);assert.equal(writes,1);assert.equal(draft.state.text,'same');assert.equal(draft.state.conversation,null);assert.equal(draft.state.uncertain,null);
 }
});

test('both UI checks reassess a pending no-ACK record; late ACK recovers externally once after disposal',async()=>{
 const doc=documentModel(),paneHost=doc.createElement('main'),viewHost=doc.createElement('section'),host=doc.createElement('aside');doc.body.append(paneHost,viewHost,host);
 const state=createCompanyMessageState(),store=createDestinationStore();let release,resolveCheck,writes=0,checks=0,checking=false;
 const server={company:'alpha',companyLabel:'Alpha',registryRevision:'r',principal:'synthetic',request:'r1'};
 const adapter=createCompanyMessageTransport({state,readResource:async company=>({company,value:{dm:null,sessions:[]}}),submitAction:async()=>{writes++;await new Promise(resolve=>{release=resolve;});return {origin:server};},readOutcomes:async()=>checking?new Promise(resolve=>{resolveCheck=resolve;}):{outcomes:[]}});
 const transport={...adapter,reconcile:ui=>{checks++;return adapter.reconcile(ui);}};
 const command={name:'conv_open',args:{members:['riley'],message:'same',images:[]}};
 const older=adapter.write(origin,command.name,command.args).catch(error=>error);
 const workspace=installMessageWorkspace({shell:{paneHost,viewHost},company,store,transport,pollMs:100000}),output=mountMessageOutcomes({host,store,reconcile:workspace.reconcile});
 try {
  workspace.openDestination(destination);const draft=store.draft(company,destination);draft.setText('same');paneHost.querySelectorAll('button').find(n=>n.textContent==='Send').dispatchEvent({type:'click'});
  await until(()=>draft.state.uncertain&&!draft.state.busy);assert.equal(draft.state.uncertain.reconcilable,false);
  const local=paneHost.querySelectorAll('button').find(n=>n.textContent==='Check outcome'),external=host.querySelector('button');assert.equal(local.disabled,false);assert.equal(external.disabled,false);
  local.dispatchEvent({type:'click'});external.dispatchEvent({type:'click'});await until(()=>draft.state.error.includes('pending')&&!draft.state.uncertain.checking);assert.equal(checks,0);assert.equal(writes,1);
  draft.setText('later');workspace.setContext({id:'beta',name:'Beta'});workspace.dispose();release();await older;checking=true;
  external.dispatchEvent({type:'click'});external.dispatchEvent({type:'click'});await until(()=>checks===1&&resolveCheck);assert.equal(external.disabled,true);
  resolveCheck({outcomes:[{...server,ok:true,value:'Opened C-7'}]});await until(()=>!draft.state.uncertain);
  assert.equal(checks,1);assert.equal(writes,1);assert.equal(draft.state.text,'later');assert.equal(draft.state.conversation,null);assert.ok(host.textContent.includes('Earlier write confirmed; current draft retained'));
 } finally {workspace.dispose();output.dispose();}
});

test('private exact-command fallback works without WebCrypto and rejects changed args',async()=>{
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'crypto');
 try {
  Object.defineProperty(globalThis,'crypto',{configurable:true,value:undefined});
  const f=fixture();f.draft.setText('retain');await assert.rejects(f.submit(),{code:'OUTCOME_UNKNOWN'});
  await assert.rejects(f.store.reconcile(origin,{observations:()=>f.adapter.observations().map(o=>({...o,command:{...o.command,args:{changed:true}}})),reconcile:()=>{throw Error('wrong command');}}),/Matching operation/);
  f.setOutcome({ok:true,value:'Opened C-7'});assert.equal(await f.store.reconcile(origin,f.adapter),'succeeded');assert.equal(f.draft.state.text,'');
 } finally {if(descriptor)Object.defineProperty(globalThis,'crypto',descriptor);else delete globalThis.crypto;}
});
