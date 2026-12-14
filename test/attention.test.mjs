import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAttention, countLabel, createSingleHomeAttentionAdapter } from '../src/web/attention.js';
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const scope = (companyId='a',recipient='@manu',companyName='Alpha Company') => ({companyId,recipient,companyName});
test('unknown and capped counts; authoritative request lifecycle; no implicit read', async () => {
  let data = { requests: [{id:'D-1',status:'open',question:'first'}], alerts: [], unreadAlerts: 50, scope:scope() }, writes=0;
  const c = createAttention({context:{id:'a'},adapter:{read:async()=>data,markAllRead:async()=>{writes++;}}});
  assert.equal(c.snapshot().requests,null); assert.equal(countLabel(null),'Unknown'); assert.equal(countLabel(50),'50+');
  await c.refresh(); assert.equal(c.snapshot().requests.length,1); assert.equal(writes,0);
  data.requests[0].question='revised'; await c.refresh(); assert.equal(c.snapshot().requests[0].question,'revised');
  data.requests=[{id:'D-1',status:'withdrawn'},{id:'D-2',status:'answered'},{id:'D-3',kind:'assistance',status:'open'}];
  await c.refresh(); assert.deepEqual(c.snapshot().requests.map(r=>r.id),['D-3']);
  await c.markAllRead(); assert.equal(writes,1); assert.equal(c.snapshot().requests.length,1); c.dispose();
});
test('ABA context switch, stale success/error, suspension and disposal suppress reads', async () => {
  const reads=[]; const c=createAttention({context:{id:'a'},adapter:{read:()=>{const d=deferred();reads.push(d);return d.promise;}}});
  const first=c.refresh(), second=c.setContext({id:'b'}), third=c.setContext({id:'a'});
  reads[2].resolve({requests:[],alerts:[],unreadAlerts:0}); await third;
  reads[0].resolve({requests:[{id:'old',status:'open'}]}); reads[1].reject(Error('stale')); await Promise.all([first,second]);
  assert.equal(c.snapshot().requests.length,0); assert.equal(c.snapshot().error,null);
  const pending=c.refresh(); c.suspend(); reads[3].resolve({unreadAlerts:99}); await pending; assert.equal(c.snapshot().unreadAlerts,0);
  c.dispose(); await c.refresh(); assert.equal(reads.length,4);
});
test('failed reads are unknown; accepted all-read writes report original context after disposal', async()=>{
  const write=deferred(), outcomes=[];
  const c=createAttention({context:{id:'a'},adapter:{read:async()=>({requests:[],alerts:[],unreadAlerts:3,scope:scope()}),markAllRead:()=>write.promise},onOutcome:o=>outcomes.push(o)});
  await c.refresh(); const pending=c.markAllRead(); await c.setContext({id:'b'}); c.dispose(); write.resolve(); await pending;
  assert.equal(outcomes[0].context.id,'a'); assert.equal(outcomes[0].ok,true);
  const broken=createAttention({context:{id:'x'},adapter:{read:async()=>{throw Error('offline');}}}); await broken.refresh();
  assert.equal(broken.snapshot().unreadAlerts,null); assert.equal(broken.snapshot().requests,null); broken.dispose();
});
test('all-read failure is labelled at origin and recovers after suspend without resolving requests',async()=>{
  const write=deferred(),outcomes=[];
  const c=createAttention({context:{id:'a'},adapter:{read:async()=>({requests:[{id:'D-1',status:'open'}],alerts:[],unreadAlerts:3,scope:scope()}),markAllRead:()=>write.promise},onOutcome:o=>outcomes.push(o)});
  await c.refresh();const pending=c.markAllRead();c.suspend();write.reject(Error('denied'));await pending;
  assert.equal(outcomes[0].ok,false);assert.equal(outcomes[0].context.id,'a');assert.equal(c.snapshot().reading,false);
  await c.resume();assert.equal(c.snapshot().requests.length,1);assert.equal(c.snapshot().unreadAlerts,3);c.dispose();
});
test('explicit current-home adapter rejects another company and retains body references only',async()=>{
  let writes=0;
  const adapter=createSingleHomeAttentionAdapter({context:{id:'home',name:'Home'},readState:async()=>({me:'manu',decisions:[],unread:50}),readInbox:async()=>[{id:1,type:'session.failed',body:'See T-12 and C-4, @riley, kb:example. T-12'}],markAllRead:async()=>writes++});
  const data=await adapter.read({id:'home'});assert.equal(data.unreadAlerts,50);assert.deepEqual(data.alerts[0].origins,['T-12','C-4','@riley','kb:example']);
  await assert.rejects(adapter.read({id:'other'}));await assert.rejects(adapter.markAllRead({id:'other'},data.scope));assert.equal(writes,0);
  await adapter.markAllRead({id:'home'},data.scope);assert.equal(writes,1);
});
test('scope unknown or company changed before click cannot write',async()=>{
  let data={requests:[],alerts:[],unreadAlerts:3},writes=0;const destinations=[];
  const c=createAttention({context:{id:'a'},adapter:{read:async()=>data,markAllRead:async(origin,shown)=>{destinations.push([origin.id,shown.companyId]);writes++;}}});
  await c.refresh();await c.markAllRead();assert.equal(writes,0);
  data.scope=scope();await c.refresh();
  data={requests:[],alerts:[],unreadAlerts:2,scope:scope('b')};const switching=c.setContext({id:'b'});
  await c.markAllRead();assert.equal(writes,0);await switching;await c.markAllRead();assert.equal(writes,1);assert.deepEqual(destinations,[['b','b']]);
  data.scope=scope('a');await c.refresh();await c.markAllRead();assert.equal(writes,1);assert.equal(c.snapshot().scope,null);c.dispose();
});
test('recipient/company scope revalidated at adapter invocation before authoritative write',async()=>{
  let me='manu',writes=0;
  const binding={id:'a',name:'Alpha Company'};
  const adapter=createSingleHomeAttentionAdapter({context:binding,readState:async()=>({me,decisions:[],unread:2}),readInbox:async()=>[],markAllRead:async(origin,displayed)=>{assert.equal(origin.id,'a');assert.equal(displayed.recipient,'@manu');writes++;}});
  const shown=await adapter.read({id:'a'});me='riley';await assert.rejects(adapter.markAllRead({id:'a'},shown.scope),/scope changed/);assert.equal(writes,0);
  me='manu';await assert.rejects(adapter.markAllRead({id:'b'},shown.scope),/another home/);
  await assert.rejects(adapter.markAllRead({id:'a'},{...shown.scope,companyName:'Other Company'}),/scope changed/);
  await adapter.markAllRead({id:'a'},shown.scope);assert.equal(writes,1);
});
test('null context never reads or writes and stays unknown',async()=>{
  let reads=0;const c=createAttention({context:null,adapter:{read:async()=>{reads++;return{};}}});
  await c.refresh();await c.setContext(null);assert.equal(reads,0);assert.equal(c.snapshot().requests,null);c.dispose();
});

test('collaboration uses one authoritative chat origin and fails closed; ordinary origins are unchanged', async()=>{
  const rows=[{id:1,type:'collaboration.requested',body:'See C-999 and @other',origin:{type:'conversation',id:7}},
    ...[undefined,{type:'ticket',id:7},{type:'conversation',id:0},{type:'conversation',id:'7'},{type:'conversation',id:1.5}]
      .map((origin,i)=>({id:i+2,type:'collaboration.requested',body:'C-999',origin})),
    {id:9,type:'message.posted',body:'See C-8 and T-4'}];
  const adapter=createSingleHomeAttentionAdapter({context:{id:'a',name:'Alpha'},readState:async()=>({me:'human',decisions:[],unread:rows.length}),readInbox:async()=>rows,markAllRead:async()=>{}});
  const data=await adapter.read({id:'a'});
  assert.deepEqual(data.alerts[0].origins,['C-7']);
  for(const row of data.alerts.slice(1,-1))assert.deepEqual(row.origins,[]);
  assert.deepEqual(data.alerts.at(-1).origins,['C-8','T-4']);
});
