import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDestinationStore,destinationKey,draftIdentity} from '../src/web/message-state.js';
const a={id:'a',name:'Alpha'},b={id:'b',name:'Beta'},dm={kind:'worker',id:'riley'},conv={kind:'conversation',id:'C-1'};
const deferred=()=>{let resolve,reject;const promise=new Promise((ok,bad)=>{resolve=ok;reject=bad;});return {promise,resolve,reject};};
test('draft identities remain company/destination scoped and legacy import is current-home only',()=>{
  const values=new Map([['harness:draft:dm:riley','legacy']]);
  const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)};
  const store=createDestinationStore({storage,legacyCompanyId:'a'});
  assert.equal(store.draft(b,dm).state.text,'');assert.equal(store.draft(a,dm).state.text,'legacy');
  store.draft(a,dm).setText('');
  assert.equal(createDestinationStore({storage,legacyCompanyId:'a'}).draft(a,dm).state.text,'');
  assert.notEqual(store.draft(a,dm),store.draft(a,conv));
  assert.equal(store.draft(a,conv),store.draft(a,{...conv,label:'Decision sidechat'}));
  assert.notEqual(destinationKey(a,dm),destinationKey(a,{...dm,view:'session',sessionId:'S-1'}));
  assert.notEqual(destinationKey(a,dm),destinationKey(b,dm));
  assert.throws(()=>draftIdentity({...dm,view:'session'}));
});
test('a pending file read owns its submitted text revision/files and destination busy lock',async()=>{
  const store=createDestinationStore(),draft=store.draft(a,dm),hold=deferred(),file={name:'first'},later={name:'later'};
  draft.setText('first');draft.state.files.push(file);
  let calls=0;
  const sending=draft.submit(async(text,files)=>{calls++;assert.equal(text,'first');assert.deepEqual(files,[file]);return 'C-7';},async files=>{await hold.promise;return files;});
  assert.equal(await store.draft(a,dm).submit(()=>{throw new Error('duplicate');}),false);
  draft.setText('later edit');draft.state.files.push(later);
  hold.resolve();assert.equal(await sending,true);
  assert.equal(calls,1);assert.equal(draft.state.text,'later edit');assert.deepEqual(draft.state.files,[later]);assert.equal(draft.state.conversation,'C-7');
  assert.equal(store.draft(b,dm).state.conversation,null);
});
test('file read/write failures retain text/files and permit retry without replacing original error',async()=>{
  const draft=createDestinationStore().draft(a,conv),file={name:'image'};
  draft.setText('retain');draft.state.files.push(file);
  await assert.rejects(draft.submit(()=>{},async()=>{throw new Error('read failed');}),/read failed/);
  assert.equal(draft.state.text,'retain');assert.deepEqual(draft.state.files,[file]);assert.equal(draft.state.busy,false);
  await assert.rejects(draft.submit(()=>{throw new Error('post failed');}),/post failed/);
  assert.equal(draft.state.error,'post failed');assert.equal(await draft.submit(()=>{}),true);
  assert.equal(draft.state.text,'');assert.equal(draft.state.files.length,0);
});
test('origin outcomes survive listener removal and observer exceptions',()=>{
  const store=createDestinationStore(),origin={companyId:'a',destination:conv},seen=[];
  const off=store.subscribe(value=>seen.push(value));
  store.subscribe(()=>{throw new Error('observer');});
  store.report(origin,'success','Sent');off();store.report(origin,'error','Failed at Alpha');
  assert.equal(seen.length,1);assert.equal(store.outcomes().length,2);
  assert.ok(Object.isFrozen(store.outcomes()));assert.ok(Object.isFrozen(store.outcomes()[0].origin));
});
