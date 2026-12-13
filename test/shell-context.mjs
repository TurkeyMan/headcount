// Execute actual entry functions with deterministic held reads and presentation observers.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const take=(a,b)=>{
  const start=source.indexOf(a);
  assert.ok(start>=0, `Missing source start: ${a}`);
  const end=source.indexOf(b,start+a.length);
  assert.ok(end>=0, `Missing source end after ${a}: ${b}`);
  return source.slice(start,end);
};
let log=[],installed=0,fetches=[],delayedClose;
const surface=(name)=>({children:['OLD '+name],_hidden:false,replaceChildren(...n){this.children=n;log.push(name+':clear');},set hidden(v){this._hidden=v;log.push(name+':hidden:'+v);if(!v&&this.children.some(x=>typeof x==='string'&&x.startsWith('OLD')))throw Error('revealed stale detail');},get hidden(){return this._hidden;}});
const main=surface('main'),view=surface('view'),project=surface('project');
const shell={viewHost:view,projectHost:project,clearContext(){log.push('chrome:clear');project.replaceChildren();},setSidebar(){log.push('sidebar:attach');}};
const noop=()=>{};
const sandbox={assert,invalidateKb(){log.push('kb:invalidate');},
 document:{body:{classList:{remove:noop}},querySelectorAll:()=>[]},memberPresentation:null,
 shell,main,log,clearInterval:noop,viewTimer:0,teamContext:{},personalIndexHost:{},attentionHost:null,ticketView:null,ticketSidebar:null,ticketDetail:null,modelDialog:null,
 personalConversationIndex:{suspend(){log.push('list:suspend');},setContext(){log.push('list:context');},resume:noop},
 attentionIndex:{suspend(){log.push('attention:suspend');},resumeCounts(){log.push('counts:resume');},setContext(c){if(c)assert.equal(sandbox.entry.context(),null,'synchronous count callbacks cannot expose detached surfaces');log.push('attention:context');}},
 messageWorkspace:{setContext(c){log.push(c?'workspace:valid':'workspace:null');},setVisible(){view.hidden=false;log.push('workspace:visible');},dispose(){installed--;}},
 closeWait:noop,closeMenu:noop,el(tag,props,text){return {text,focus(){log.push('neutral:focus');}};},route(){log.push('route');},
 installMessageWorkspace(){installed++;return {};},personDetails:{dialog:{close(){log.push('dialog:close');}}},
 AbortController,fetch(){return new Promise((resolve,reject)=>fetches.push({resolve,reject}));},Error,Object};
vm.createContext(sandbox);
vm.runInContext('let companyBinding,injectedContext,contextEpoch=0,routeEpoch=0,contextReadAbort=new AbortController();'+take('function setInjectedContext(next)', '// Explicit caller injection only')+take('function configureMessageWorkspace(options)', 'let personalConversationIndex;')+take('async function api(', 'async function tool(')+';globalThis.entry={setInjectedContext,configureMessageWorkspace,api,epoch:()=>contextEpoch,context:()=>injectedContext};',sandbox);
const e=sandbox.entry;
for(const company of [null,undefined,{}, {id:''},{id:7}])assert.throws(()=>e.configureMessageWorkspace({company}),/Valid initial/);
assert.equal(installed,0,'invalid configure must not dispose/install');
e.setInjectedContext(null);assert.equal(installed,0,'initial absent context never installs');
assert.ok(log.indexOf('kb:invalidate')<log.indexOf('workspace:null'));
assert.ok(log.indexOf('workspace:null')<log.indexOf('dialog:close'));
assert.ok(log.indexOf('dialog:close')<log.indexOf('neutral:focus'));
assert.ok(log.indexOf('view:clear')<log.indexOf('view:hidden:false'));
assert.equal(project.children.length,0);assert.equal(main.children.length,0);
assert.equal(view.children[0].text,'No company selected');
e.setInjectedContext({id:'alpha'});
const success=e.api('state');e.setInjectedContext(null);e.setInjectedContext({id:'beta'});e.setInjectedContext({id:'alpha'});
fetches.shift().resolve({ok:true,json:async()=>({old:'alpha'})});
await assert.rejects(success,/Obsolete company read/);
const failure=e.api('state');e.setInjectedContext(null);e.setInjectedContext({id:'alpha'});fetches.shift().reject(Error('held old error'));
await assert.rejects(failure,/held old error/);
// route's guarded catch must not paint either old-company success or error over neutral/new context.
const route=take('async function route()', '// ── transcript pane');
let rejectRoute;const oldError=new Promise((_,reject)=>rejectRoute=reject);
const routeEnv={invalidateKb:noop,kbEpoch:0,companyBinding:null,contextEpoch:1,routeEpoch:0,injectedContext:{id:'alpha'},clearInterval:noop,viewTimer:0,parts:()=>['team','morgan','session'],
 S:{staff:[{handle:'morgan',kind:'agent'}]},local:{set:noop},memberPresentation:null,document:sandbox.document,
 personalConversationIndex:null,attentionIndex:null,messageWorkspace:null,ticketView:null,modelDialog:null,renderSide:noop,viewStaff:()=>oldError,main:surface('route-main'),el:sandbox.el};
vm.createContext(routeEnv);vm.runInContext(route+';globalThis.runRoute=route;',routeEnv);
const pendingRoute=routeEnv.runRoute();routeEnv.contextEpoch++;routeEnv.routeEpoch++;
routeEnv.main.replaceChildren('neutral');rejectRoute(Error('held old route failure'));await pendingRoute;
assert.equal(routeEnv.main.children[0],'neutral','old error must not repaint current neutral detail');
assert.equal(installed,0);console.log('PASS actual entry: initial absent/invalid no install, hide-clear-show/focus order, null→valid, held ABA success/error reads');

// Run the actual person-dialog close callback after an ABA epoch change.
let focused=0,removed=0;
const closeStart=source.indexOf('  const closed=()=>{');
const closeCode=source.slice(closeStart,source.indexOf("  dialog.addEventListener('close'",closeStart));
const dialogEnv={document:{removeEventListener(){}},cycle(){},dialog:{remove(){removed++;}},personDetails:null,epochAtOpen:1,contextEpoch:3,team:{querySelectorAll:()=>[]},handle:'morgan',trigger:{isConnected:true,focus(){focused++;}}};
vm.createContext(dialogEnv);vm.runInContext(closeCode+';closed();',dialogEnv);
assert.equal(focused,0,'delayed old dialog close cannot restore focus after ABA');assert.equal(removed,1);
dialogEnv.contextEpoch=1;vm.runInContext(closeCode+';closed();',vm.createContext({...dialogEnv}));assert.equal(focused,1,'normal same-epoch close still returns focus');
console.log('PASS actual dialog close callback: ABA suppressed, current lifetime focus retained (native browser events still pending)');

// Execute the actual landed model-picker close handler under current/ABA epochs.
const modelStart=source.indexOf('async function openModelDialog(d)');
const callbackStart=source.indexOf("  dialog.addEventListener('close',",modelStart);
const callbackEnd=source.indexOf('\n',callbackStart);
let modelFocus=0,handler;
const modelEnv={epochAtOpen:1,contextEpoch:3,modelDialog:null,dialog:{remove(){},addEventListener(_type,fn){handler=fn;}},origin:{isConnected:true,focus(){modelFocus++;}}};
vm.createContext(modelEnv);vm.runInContext(source.slice(callbackStart,callbackEnd),modelEnv);handler();assert.equal(modelFocus,0);
modelEnv.contextEpoch=1;handler();assert.equal(modelFocus,1);
modelEnv.origin.isConnected=false;handler();assert.equal(modelFocus,1);
console.log('PASS actual model-picker close: old epoch suppressed, connected current focus preserved');
