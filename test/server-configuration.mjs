// Exercise the actual account renderer at each asynchronous paint boundary.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Script} from 'node:vm';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const start=html.indexOf('async function viewAccounts('),end=html.indexOf('// ── stoppages',start);
assert.ok(start>0&&end>start);const source=html.slice(start,end);
assert.match(html,/viewAccounts\(id, epoch, sequence\)/);
for(const stage of ['accounts','history'])for(const change of ['route','company','null','ABA']){
 let reply,paints=0,lists=0,nodes=0;
 const node=()=>{nodes++;return{append(){},addEventListener(){},replaceChildren(){},style:{},firstChild:{}};};
 const account={name:'alpha',provider:'claude',kind:'default',value:'',note:'',usage:null};
 const context={contextEpoch:1,routeEpoch:1,injectedContext:undefined,
  api:()=>stage==='accounts'?new Promise(ok=>{reply=ok;}):Promise.resolve({accounts:[account],default:'alpha'}),
  usagePanel:()=>new Promise(ok=>{reply=ok;}),el:node,act:node,field:node,meter:node,
  main:{replaceChildren(){paints++;}},shell:{setConfigurationAccounts(){lists++;}}};
 const render=new Script(source+'\nviewAccounts').runInNewContext(context);
 const pending=render('alpha');await new Promise(setImmediate);assert.equal(typeof reply,'function');
 if(change==='route')context.routeEpoch++;
 if(change==='company')context.contextEpoch++;
 if(change==='null')context.injectedContext=null;
 if(change==='ABA')context.routeEpoch+=2;
 const before=nodes;reply(stage==='accounts'?{accounts:[account],default:'alpha'}:node());await pending;
 assert.equal(paints,stage==='accounts'?0:1,stage+'/'+change);
 assert.equal(lists,stage==='accounts'?0:1,stage+'/'+change);
 assert.equal(nodes,before+(stage==='history'?1:0),'no stale sign-in/editor construction: '+stage+'/'+change);
}
console.log('PASS actual Accounts renderer: delayed reads/history reject route/company/null/ABA changes (8 cases)');
