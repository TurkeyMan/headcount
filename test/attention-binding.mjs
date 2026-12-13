import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createAttentionBinding} from '../src/web/attention-binding.js';
import {createAttention} from '../src/web/attention.js';
const A={id:'alpha',name:'Alpha',activationEpoch:1},B={id:'beta',name:'Beta',activationEpoch:2};
let current=A,held=false,writeHeld=false,writeRelease,posts=0,mounts=0,detailResumes=0,opens=0;
const timers=new Map(),pending=[],reads=[],changes=[],outcomes=[];let nextTimer=0,viewOptions;
const data=new Map([['alpha',{unread:51}],['beta',{unread:7}]]);
const dto=origin=>({requests:[{id:'D-1',status:'open'},{id:'D-2',kind:'assistance',status:'open'}],alerts:[],unreadAlerts:data.get(origin.id).unread,scope:{recipient:'@actor',companyId:origin.id,companyName:origin.name}});
const binding=createAttentionBinding({host:{},context:A,pollMs:3000,
 schedule:fn=>{timers.set(++nextTimer,fn);return nextTimer;},unschedule:id=>timers.delete(id),
 adapter:{read(origin,signal){reads.push({origin,signal});const result=dto(origin);return held?new Promise((resolve,reject)=>pending.push({resolve,reject,result,signal})):Promise.resolve(result);},async markAllRead(origin,scope){assert.equal(scope.companyId,origin.id);assert.equal(scope.recipient,'@actor');posts++;if(writeHeld)await new Promise(resolve=>writeRelease=resolve);data.get(origin.id).unread=0;}},
 onCounts:c=>changes.push(c),onOutcome:o=>outcomes.push(o),openOrigin:()=>opens++,isCurrent:origin=>origin.id===current.id&&origin.activationEpoch===current.activationEpoch,
 createView:opts=>{mounts++;viewOptions=opts;const view=createAttention(opts);const resume=view.resume;view.resume=()=>{detailResumes++;return resume();};return view;}
});
const settle=()=>new Promise(resolve=>setImmediate(resolve));
await binding.resumeCounts();assert.equal(changes.at(-1).requests,2);assert.equal(changes.at(-1).unreadAlerts,51);assert.equal(posts,0);assert.equal(timers.size,1);
await binding.resume();assert.equal(reads.length,1,'view and counts share the same read');binding.suspend();
data.get('alpha').unread=49;timers.values().next().value();await settle();assert.equal(changes.at(-1).unreadAlerts,49);assert.equal(changes.at(-1).requests,2);assert.equal(mounts,1);assert.equal(detailResumes,1);assert.equal(posts,0);
await binding.resumeCounts();assert.equal(timers.size,1,'repeated activation cannot duplicate pollers');
held=true;const late=binding.refreshCounts();await settle();assert.equal(pending.length,1);
binding.setContext(null);assert.equal(changes.at(-1).requests,null);assert.equal(changes.at(-1).unreadAlerts,null);assert.equal(timers.size,0);assert.ok(pending[0].signal.aborted);
held=false;current=B;binding.setContext(B);await binding.resumeCounts();current={...A,activationEpoch:3};binding.setContext(current);await binding.resumeCounts();
pending.shift().resolve({requests:[],alerts:[],unreadAlerts:999});await late;assert.equal(changes.at(-1).unreadAlerts,49);assert.equal(binding.countsSnapshot().context.activationEpoch,3);
held=true;const bad=binding.refreshCounts();await settle();held=false;binding.setContext(null);current={...B,activationEpoch:4};binding.setContext(current);await binding.resumeCounts();current={...A,activationEpoch:5};binding.setContext(current);await binding.resumeCounts();pending.shift().reject(Error('old Alpha error'));await bad;assert.equal(changes.at(-1).unreadAlerts,49);assert.equal(binding.countsSnapshot().error,null);
viewOptions.openOrigin({context:A,ref:'C-1'});assert.equal(opens,0);viewOptions.openOrigin({context:current,ref:'C-1'});assert.equal(opens,1);
await binding.resume();writeHeld=true;const write=binding.markAllRead();const duplicate=binding.markAllRead();await settle();assert.equal(posts,1);binding.setContext(B);binding.dispose();assert.equal(timers.size,0);writeRelease();await Promise.all([write,duplicate]);assert.equal(outcomes.length,1);assert.equal(outcomes[0].context.id,'alpha');assert.equal(outcomes[0].scope.recipient,'@actor');assert.equal(data.get('alpha').unread,0);assert.equal(data.get('beta').unread,7);viewOptions.openOrigin({context:current,ref:'C-1'});assert.equal(opens,1);
// Check the exact caller's instance + activation-origin gates without a browser DOM.
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');const source=/^function configureAttentionIndex\b[\s\S]*?^\}/m.exec(html)[0];
const options=[],env={injectedContext:{id:'alpha'},contextEpoch:1,attentionIndex:undefined,attentionHost:undefined,attentionCounts:{},shell:{viewHost:{append(){}}},el:()=>({remove(){}}),renderSide(){},createAttentionBinding:opts=>{options.push(opts);return {dispose(){},resumeCounts(){}};}};
vm.createContext(env);vm.runInContext(source,env);env.configureAttentionIndex({context:A});const old=options[0];assert.equal(old.isCurrent(A),true);env.contextEpoch=2;env.injectedContext=B;assert.equal(old.isCurrent(A),false);env.contextEpoch=3;env.injectedContext=A;assert.equal(old.isCurrent(A),false);assert.equal(old.isCurrent({...A,activationEpoch:3}),true);env.configureAttentionIndex({context:A});assert.equal(old.isCurrent({...A,activationEpoch:3}),false);options[0].onCounts({requests:999,unreadAlerts:999});assert.notEqual(env.attentionCounts.requests,999);
console.log('PASS app count lifecycle: off-view refresh, distinct counts, null, ABA success/error, one poller/shared read, epoch+instance origins, accepted scoped outcome after dispose; synthetic decrement only');
