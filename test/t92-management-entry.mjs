// Exact entry hooks/route/null transaction with real reviewed HTTP, DOM-model shell surfaces.
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import vm from 'node:vm';
import {startManagementBackend} from './t142-backend.mjs';
import {createManagementApplication} from '../src/web/management-application.js';
import {mountProjects} from '../src/web/projects.js';
import {mountRoleCreate} from '../src/web/role-create.js';
import {loadRoleAccess,renderRoleUnavailable,scopedRoleRuntimePicker} from '../src/web/role-access.js';
import {documentModel} from './message-dom-model.js';
const fixture=await startManagementBackend({backendRoot:fileURLToPath(new URL('..',import.meta.url)),strictWrites:true}),doc=documentModel();globalThis.document=doc;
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
vm.createContext(env);vm.runInContext(html.match(/^function invalidateKb\(\)\{[^\n]+\}/m)[0]+'\n'+['api','tool','act','configureCompanyManagement','managementCalls','setInjectedContext','route','viewRoles','runtimePicker'].map(fn).join('\n'),env);
const trigger=async(node,type)=>{for(const run of node.listeners.get(type)||[])await run({type,target:node,preventDefault(){}});};
const wait=async fn=>{const end=Date.now()+4000;while(!fn()){if(Date.now()>end)throw Error('Entry readiness failed');await new Promise(r=>setTimeout(r,10));}};
const options={companies:fixture.companies,request:fixture.request,read:fixture.read,readPaths:['state','positions','projects','accounts','role-editor/same-role','role-runtime/same-role','role-account-model/same-role?account=second'],onOutcome(){},onError(error){throw error;}};
let first,second,third;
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

 // Exercise the resolved role form against strict D67, never a generic DTO writer.
 fixture.grant('beautifulcode','role-editor','same-role');await env.route();
 assert.ok(!main.textContent.includes('Suitable models (optional'));
 const save=main.querySelectorAll('button').find(n=>n.textContent==='Save');assert.ok(save&&!save.disabled);
 await trigger(save,'click');
 assert.ok(fixture.strictGrants.some(g=>g.company==='beautifulcode'&&g.command==='position_define'&&g.phase==='write'));
 assert.ok(fixture.strictGrants.filter(g=>g.command==='position_define').every(g=>!g.fields.includes('worker_models')));
 console.log('PASS actual scoped role form omits worker_models own key and preserves current/valid Save');
 const picked=await env.runtimePicker('','',{account:null,account_source:'fixture',model:null,model_source:'fixture'},['claude-sonnet-5-5'],async()=>({accounts:[]}));
 assert.ok(picked.says.textContent.includes('selected at worker creation'));
 console.log('PASS ordinary T1 suitable-model body and explicit fifth reader preserved');
 env.location.hash='#/projects';await env.route();await second.projects.refresh();
 const row2=second.projectsSidebar.querySelectorAll('button').find(n=>n.getAttribute('data-project')==='same');await trigger(row2,'click');
 const now2=second.projectsHost.querySelector('[name=now]');now2.value='Strict Check after disposal';now2.dispatchEvent({type:'input'});
 fixture.setNextAck('hold');const accepted=trigger(second.projectsHost.querySelector('form'),'submit');await wait(()=>fixture.pendingAcks===1);
 fixture.setWriteAccess({outcome:false});fixture.releaseAcks();await accepted;
 const unknown=source.uncertainties().at(-1);assert.equal(unknown.state,'unknown');assert.ok(unknown.reconcilable);
 const posts=()=>fixture.http.filter(r=>r.method==='POST').length;
 const reads=()=>fixture.http.filter(r=>r.path==='/api/outcomes').length;
 const beforePosts=posts();
 let check=host.querySelectorAll('button').find(n=>n.textContent==='Check outcome');assert.ok(check);await trigger(check,'click');
 assert.ok(source.uncertainties().some(o=>o.recoveryId===unknown.recoveryId));assert.equal(posts(),beforePosts);
 second.dispose();third=env.configureCompanyManagement(options);third.context.select('openwatt');await wait(()=>third.projects.snapshot().authorized);
 assert.equal(env.managementApplication.recovery,source);assert.equal(env.managementOutcomeHost,host);
 fixture.setWriteAccess({outcome:true});check=host.querySelectorAll('button').find(n=>n.textContent==='Check outcome');await trigger(check,'click');
 await wait(()=>source.outcomes().some(o=>o.origin.companyId==='beautifulcode'&&o.status==='success'));
 assert.equal(posts(),beforePosts);assert.ok(host.textContent.includes('BeautifulCode'));
 console.log('PASS actual UI Check obeys current outcome grant and survives full binding disposal/switch without replay');
 const responses=fixture.outcomeResponses.flatMap(r=>r.outcomes||[]);
 assert.ok(responses.some(o=>o.ok===true));assert.ok(responses.filter(o=>o.ok===true).every(o=>JSON.stringify(o.value)==='{"status":"completed"}'));
 assert.ok(!JSON.stringify(responses).includes('PRIVATE_DESCRIPTION_MARKER'));
 const row3=third.projectsSidebar.querySelectorAll('button').find(n=>n.getAttribute('data-project')==='same');await trigger(row3,'click');
 const lead=third.projectsHost.querySelector('[name=lead]');lead.value='RAW_ERROR_MARKER';lead.dispatchEvent({type:'input'});
 fixture.setNextAck('hold');const rejected=trigger(third.projectsHost.querySelector('form'),'submit');await wait(()=>fixture.pendingAcks===1);
 fixture.setWriteAccess({outcome:false});fixture.releaseAcks();await rejected;fixture.setWriteAccess({outcome:true});
 check=host.querySelectorAll('button').find(n=>n.textContent==='Check outcome');await trigger(check,'click');
 await wait(()=>source.outcomes().some(o=>o.origin.companyId==='openwatt'&&o.status==='error'));
 assert.ok(fixture.outcomeResponses.flatMap(r=>r.outcomes||[]).some(o=>o.ok===false&&o.error==='Action failed'));
 assert.ok(!JSON.stringify(fixture.outcomeResponses).includes('RAW_ERROR_MARKER'));
 assert.ok(!host.textContent.includes('RAW_ERROR_MARKER'));assert.equal(posts(),beforePosts+1);
 console.log('PASS server success/error normalization before ledger and actual UI Check, no raw receipt leak');
 await assert.rejects(fixture.request({method:'GET',path:'/api/companies/openwatt/tickets'}),e=>e.status===403);
 await assert.rejects(fixture.request({method:'GET',path:'/api/companies/openwatt/events'}),e=>e.status===403);
 const report=await fixture.app.tick();assert.equal(report.dispatches.length,0);assert.equal(fixture.dispatches,0);assert.equal(fixture.commands.length,0);
 console.log('PASS strict legacy read bypasses deny, dispatch remains zero, injected legacy writer unused');
 assert.throws(()=>env.companyBinding.context.select('unknown-company'),/Unknown company/);
 assert.equal(env.injectedContext,null);assert.equal(shell.viewHost.hidden,false);
 assert.ok(shell.viewHost.textContent.includes('No company selected'));assert.equal(env.managementOutcomeHost.isConnected,true);
 console.log('PASS actual management entry/app lifetime, shared source/state/rebind, accepted-origin write, scoped-role denial and null transaction (merged D67 HTTP + DOM model)');
}finally{fixture.releaseAcks();first?.dispose();second?.dispose();third?.dispose();env.managementApplication?.disposeView();await fixture.close();delete globalThis.document;}
