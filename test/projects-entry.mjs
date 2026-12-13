// Actual routing/null transaction bodies; spies model ownership, no native layout claims.
import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import vm from 'node:vm';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const route=/^async function route\(\) \{[\s\S]*?^\}/m.exec(html)[0];
const setContext=/^function setInjectedContext\(next\) \{[\s\S]*?^\}/m.exec(html)[0];
const calls=[],host=()=>({hidden:false,replaceChildren(){calls.push('replace');},focus(){calls.push('focus');}});
const project={setVisible:value=>calls.push('visible:'+value),setContext:value=>calls.push('project-context:'+String(value?.id||null))};
let path=['projects'];
const env={invalidateKb(){},kbEpoch:0,companyBinding:{projects:project,projectsHost:host(),projectsSidebar:host()},injectedContext:{id:'openwatt'},contextEpoch:0,routeEpoch:0,
 contextReadAbort:new AbortController(),AbortController,clearInterval(){},viewTimer:null,parts:()=>path,renderSide(){},modelDialog:null,location:{hash:'#/projects',replace(){calls.push('legacy-redirect');}},
 personalConversationIndex:null,attentionIndex:null,messageWorkspace:{setVisible:v=>calls.push('panes:'+v),setContext:c=>calls.push('pane-context:'+String(c?.id||null))},ticketView:null,
 main:host(),viewRoles:async()=>calls.push('roles'),personDetails:null,ticketSidebar:null,ticketDetail:null,
 closeWait(){},closeMenu(){},shell:{viewHost:host(),setSidebar(){},clearContext(){calls.push('clear-shell');}},
 document:{querySelectorAll:()=>[]},teamContext:{},attentionHost:null,personalIndexHost:null,
 el:()=>host(),history:{replaceState(){}},S:{staff:[],me:'actor'}};
vm.createContext(env);vm.runInContext(route+'\n'+setContext,env);
await env.route();assert.equal(env.main.hidden,true);assert.ok(calls.includes('visible:true'));assert.ok(calls.includes('panes:false'));
path=['roles'];env.location.hash='#/roles';await env.route();assert.equal(env.main.hidden,false,'leaving Projects exposes legacy main without Attention installed');assert.ok(calls.includes('roles'));
calls.length=0;env.setInjectedContext(null);
assert.ok(calls.indexOf('project-context:null')<calls.indexOf('clear-shell'),'invalidate project reads/actions before clearing shell');
assert.equal(env.injectedContext,null);assert.equal(env.shell.viewHost.hidden,false);
assert.ok(!/configureCompanyManagement\([^)]*\);/.test(html),'ordinary startup never calls management hook');
console.log('PASS actual Projects route/legacy return, pane visibility and null-before-clear ownership; ordinary activation dormant');
