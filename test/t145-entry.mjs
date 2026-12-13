// Exact entry hooks/route/null transaction with real reviewed HTTP, DOM-model shell surfaces.
import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import vm from 'node:vm';
import {startRoleCreateBackend} from './t145-backend.mjs';
import {createManagementApplication} from '../src/web/management-application.js';
import {mountRoleCreate} from '../src/web/role-create.js';
import {mountProjects} from '../src/web/projects.js';
import {loadRoleAccess,renderRoleUnavailable,scopedRoleRuntimePicker} from '../src/web/role-access.js';
import {documentModel} from './message-dom-model.js';
const fixture=await startRoleCreateBackend(),doc=documentModel();globalThis.document=doc;
doc.querySelectorAll=selector=>doc.body.querySelectorAll(selector);
const el=(tag,attrs,...kids)=>{const n=doc.createElement(tag);for(const[k,v]of Object.entries(attrs||{})){
 if(k==='value')n.value=v??'';else if(['disabled','checked','selected','hidden'].includes(k))n[k]=Boolean(v);else if(k==='class')n.className=v;else if(k.startsWith('on'))n.addEventListener(k.slice(2),v);else n.setAttribute(k,v);}
 for(const child of kids.flat(Infinity)){if(child==null||child===false)continue;if(typeof child==='object')n.append(child);else{const text=doc.createElement('span');text.textContent=String(child);n.append(text);}}
 if(tag==='select'&&!('value'in(attrs||{}))){const options=n.querySelectorAll('option');n.value=(options.find(o=>o.selected)||options[0])?.value||'';}return n;};
const node=()=>doc.createElement('section'),main=node(),events=[],sidebars=new Map();
const shell={companyHost:node(),projectHost:node(),viewHost:node(),identity:node(),paneHost:node(),
 setViewAvailable(view,on){events.push({view,on});},setSidebar(view,host){sidebars.set(view,host);},clearContext(){this.companyHost.replaceChildren();this.projectHost.replaceChildren();this.identity.textContent='';sidebars.clear();}};
shell.viewHost.append(main);doc.body.append(shell.companyHost,shell.projectHost,shell.viewHost,shell.paneHost);
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const fn=name=>{const m=new RegExp('^(?:async )?function '+name+'\\b[\\s\\S]*?^\\}', 'm').exec(html);assert.ok(m,name);return m[0];};
const env={createManagementApplication,mountProjects,mountRoleCreate,loadRoleAccess,renderRoleUnavailable,scopedRoleRuntimePicker,companyBinding:undefined,managementApplication:undefined,managementOutcomeHost:undefined,
 document:doc,el,shell,main,S:{staff:[],me:'',accounts:null},contextEpoch:0,routeEpoch:0,kbEpoch:0,kbActive:null,injectedContext:undefined,contextReadAbort:new AbortController(),AbortController,clearInterval(){},viewTimer:null,
 modelDialog:null,personDetails:null,messageWorkspace:null,personalConversationIndex:null,personalIndexHost:null,attentionIndex:null,attentionHost:null,ticketView:null,ticketSidebar:null,ticketDetail:null,
 teamContext:node(),closeWait(){},closeMenu(){},location:{hash:'#/projects'},history:{replaceState(_a,_b,hash){env.location.hash=hash;}},
 parts:()=>env.location.hash.replace(/^#\//,'').split('/'),renderSide(){events.push({identity:env.S.me,accounts:env.S.accounts});},fetch(){throw Error('Unscoped fetch forbidden');},
 field:(label,control)=>el('label',{},label,control),list:value=>value.split(',').filter(Boolean),linkify:value=>value,queueMicrotask,
};
vm.createContext(env);vm.runInContext(html.match(/^function invalidateKb\(\)\{[^\n]+\}/m)[0]+'\n'+['api','tool','act','configureCompanyManagement','managementCalls','setInjectedContext','route','viewRoles'].map(fn).join('\n'),env);
const trigger=async(node,type)=>{for(const run of node.listeners.get(type)||[])await run({type,target:node,preventDefault(){}});};
const wait=async fn=>{const end=Date.now()+4000;while(!fn()){if(Date.now()>end)throw Error('Entry readiness failed');await new Promise(r=>setTimeout(r,10));}};
const options={createRoleHint:true,companies:fixture.companies,request:fixture.request,read:fixture.read,readPaths:['state','positions','projects','accounts','role-editor/same-role','role-runtime/same-role','role-account-model/same-role?account=second'],onOutcome(){},onError(error){throw error;}};
let first,second;
try{
 assert.equal(env.managementApplication,undefined,'ordinary source has no application/ledger mount');
 first=env.configureCompanyManagement(options);first.context.select('openwatt');
 await wait(()=>first.projects.snapshot().authorized);
 assert.throws(()=>env.configureCompanyManagement({...options,request:(...args)=>fixture.request(...args)}),/Cannot replace the trusted credential request/);
 assert.equal(env.companyBinding,first,'failed credential replacement leaves active binding intact');
 assert.equal(env.S.accounts,null);assert.equal(env.S.host,null);assert.equal(main.hidden,true);
 const app=env.managementApplication,source=app.recovery,host=env.managementOutcomeHost;
 const row=first.projectsSidebar.querySelectorAll('button').find(n=>n.getAttribute('data-project')==='same');await trigger(row,'click');
 const input=first.projectsHost.querySelector('[name=now]');input.value='Entry pending write';input.dispatchEvent({type:'input'});fixture.setNextAck('hold');
 const form=first.projectsHost.querySelector('form'),pending=trigger(form,'submit');await wait(()=>fixture.pendingAcks===1);
 assert.ok(host.querySelectorAll('button').some(n=>n.textContent==='Check outcome'));
 second=env.configureCompanyManagement(options);assert.equal(env.managementApplication,app);assert.equal(second.tools,first.tools);assert.equal(second.messages,first.messages);assert.equal(second.state,first.state);
 second.context.select('beautifulcode');await wait(()=>second.projects.snapshot().authorized);
 assert.equal(env.managementOutcomeHost,host);assert.equal(env.managementApplication.recovery,source);
 assert.equal(doc.body.children.filter(n=>n===host).length,1,'one app-owned host across binding replacement');
 fixture.releaseAcks();await pending;
 await wait(()=>source.outcomes().some(o=>o.origin.companyId==='openwatt'&&o.status==='success'));
 assert.ok(!second.projectsHost.textContent.includes('Entry pending write'),'old accepted write cannot populate new company form');
 assert.equal(host.querySelectorAll('div').filter(n=>n.className.startsWith('message-outcome ')).length,source.outcomes().length,'no duplicate source subscriptions after rebind');
 env.location.hash='#/roles/same-role';fixture.grant('beautifulcode','role-editor','same-role',false);await env.route();
 assert.equal(main.hidden,false);assert.ok(main.textContent.includes('Role editing unavailable'));assert.ok(main.querySelectorAll('textarea').every(n=>n.disabled));
 env.location.hash='#/create-role';await env.route();await wait(()=>second.roleCreateHost.querySelector('form'));
 assert.equal(main.hidden,true);assert.equal(second.roleCreateHost.hidden,false);
 assert.equal(second.roleCreate,first.roleCreate,'one app-owned form controller across rebind');
 const roleForm=second.roleCreateHost.querySelector('form');
 for(const [key,value]of Object.entries({slug:'entry-created',title:'Created by actual entry'})){
   const input=roleForm.querySelector('[name='+key+']');input.value=value;input.dispatchEvent({type:'input'});
 }
 await trigger(roleForm,'submit');assert.equal(fixture.homes.get('beautifulcode').position('entry-created').title,'Created by actual entry');
 assert.deepEqual(fixture.commands.at(-1).command.expect,{intent:'create'});
 env.location.hash='#/roles';await env.route();assert.equal(second.roleCreateHost.hidden,true);
 assert.ok(main.querySelectorAll('a').some(n=>n.getAttribute('href')==='#/create-role'));
 assert.throws(()=>second.context.select('unknown-company'),/Unknown company/);
 assert.equal(env.injectedContext,null);assert.equal(second.roleCreateHost.querySelector('form'),null);assert.equal(shell.viewHost.hidden,false);
 assert.ok(shell.viewHost.textContent.includes('No company selected'));assert.equal(env.managementOutcomeHost.isConnected,true);
 console.log('PASS actual management entry/app lifetime, shared source/state/rebind, accepted-origin write, scoped-role denial and null transaction (real V524 HTTP + DOM model)');
}finally{fixture.releaseAcks();first?.dispose();second?.dispose();env.managementApplication?.roleCreate?.dispose();env.managementApplication?.disposeView();await fixture.close();delete globalThis.document;}
