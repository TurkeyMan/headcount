// Exercise the actual account renderer at each asynchronous paint boundary.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Script} from 'node:vm';
const html=readFileSync(process.argv[2]||new URL('../src/web/index.html',import.meta.url),'utf8');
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
for(const create of [false,true])for(const change of ['success','route','company','null','ABA']){
 let finishRefresh,refreshes=0,routes=0;const actions=new Map();
 const node=(_tag,attrs={})=>({...attrs,style:{},firstChild:{},append(){},replaceChildren(){},addEventListener(){}});
 const payload={accounts:[{name:'alpha',provider:'claude',kind:'default',value:'',note:'',usage:null}],default:'alpha'};
 const location={hash:create?'#/accounts/new':'#/accounts/alpha'};
 const context={contextEpoch:1,routeEpoch:1,injectedContext:undefined,location,
  api:path=>path==='accounts/refresh'?new Promise(ok=>{finishRefresh=ok;}):Promise.resolve(payload),
  usagePanel:()=>Promise.resolve(node()),el:node,field:()=>node(),meter:()=>node(),
  act:(label,run)=>{actions.set(label,run);return node();},tool:()=>Promise.resolve({name:'alpha'}),
  main:{replaceChildren(){}},shell:{setConfigurationAccounts(){}},
  route(){routes++;context.routeEpoch++;},refresh(){refreshes++;}};
 const render=new Script(source+'\nviewAccounts').runInNewContext(context);await render(create?'new':'alpha');
 await actions.get('Save')();assert.equal(typeof finishRefresh,'function');
 if(create)context.routeEpoch++; // normal hash navigation to the saved account
 if(change==='route'){context.routeEpoch++;location.hash='#/settings';}
 if(change==='company')context.contextEpoch++;
 if(change==='null')context.injectedContext=null;
 if(change==='ABA')context.routeEpoch+=2;
 const before=routes;finishRefresh({});await new Promise(setImmediate);
 assert.equal(refreshes,change==='success'?1:0,(create?'create':'edit')+'/'+change+' status refresh');
 assert.equal(routes,before+(change==='success'?1:0),(create?'create':'edit')+'/'+change+' repaint');
}
console.log('PASS deferred Save refresh: edit/create successor repaint; unrelated route/company/null/ABA rejected (10 cases)');
