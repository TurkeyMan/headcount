// Executes actual entry-hook functions with host/controller spies, not a browser DOM.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
const root=path.resolve(process.argv[2]||'.');
const html=fs.readFileSync(path.join(root,'src/web/index.html'),'utf8').replaceAll('\r\n','\n');
const script=html.slice(html.indexOf('>',html.indexOf('<script'))+1,html.lastIndexOf('</script>'));
new vm.Script(script.replace(/^import .*;\s*$/gm,''));
const fn=name=>{const match=new RegExp('^(?:async )?function '+name+'\\b[\\s\\S]*?^\\}', 'm').exec(script);assert.ok(match,name+' exists');return match[0];};
const events=[],controllers=[],calls=[];
const host=()=>({children:[],hidden:false,replaceChildren(...children){this.children=children;},append(...children){this.children.push(...children);},focus(){events.push('neutral-focus');}});
const sandbox={invalidateKb(){},kbEpoch:0,companyBinding:null,ticketView:undefined,ticketSidebar:undefined,ticketDetail:undefined,injectedContext:undefined,contextEpoch:0,routeEpoch:0,contextReadAbort:new AbortController(),viewTimer:null,
  modelDialog:null,personalConversationIndex:null,attentionIndex:null,attentionHost:null,messageWorkspace:null,personDetails:null,personalIndexHost:null,
  main:host(),teamContext:host(),AbortController,clearInterval:()=>events.push('clear-poll'),closeWait:()=>{},closeMenu:()=>{},
  document:{querySelectorAll:()=>[]},el:()=>host(),location:{hash:'#/team/alice'},
  parts:()=>sandbox.location.hash.replace(/^#\/?/,'').split('/'),route:()=>{events.push('route');},
  history:{replaceState(_a,_b,hash){sandbox.location.hash=hash;events.push('replace-route');}},
  shell:{viewHost:host(),setSidebar(view,node){this.sidebar={view,node};events.push('set-sidebar');},clearContext(){events.push('clear-shell');},closeDrawer(){events.push('close-drawer');}},
  api:async p=>{calls.push(p);return [];},editTicket:()=>{},ticketRow:()=>{},renderTicket:()=>{},every:()=>{},renderSide:()=>{},viewAccounts:async()=>events.push('accounts'),
  createTicketsView:options=>{
    let company=options.context.companyId;const states=new Map();const state=()=>{if(!states.has(company))states.set(company,{ticketId:null,includeClosed:false});return states.get(company);};
    const controller={options,disposed:false,snapshot:()=>({...state(),companyId:company}),
      suspend(){events.push('suspend:'+String(sandbox.injectedContext?.id??sandbox.injectedContext));},
      async resume(){events.push('resume');},
      async navigate(next){Object.assign(state(),next);events.push('navigate');},
      setContext(next){assert.ok(next&&next.companyId,'module must never receive null');company=next.companyId;state();events.push('context:'+company);},
      dispose(){this.disposed=true;events.push('dispose');}};
    controllers.push(controller);return controller;
  }};
vm.createContext(sandbox);vm.runInContext(['configureTickets','setInjectedContext','viewTickets'].map(fn).join('\n'),sandbox);
const checks=[];const check=(label,condition)=>{assert.ok(condition,label);checks.push(label);};
check('No ordinary configureTickets call', [...script.matchAll(/\bconfigureTickets\s*\(/g)].length===1&&controllers.length===0);
const adapters={api:async()=>{},tool:async()=>{},reportOutcome:()=>{}};
assert.throws(()=>sandbox.configureTickets({context:{},...adapters}),/Explicit ticket context/);check('Invalid explicit context rejected before installation',controllers.length===0);
const first=sandbox.configureTickets({context:{companyId:'home'},...adapters});
check('Transport and external outcome callbacks passed unchanged',Object.keys(adapters).every(k=>first.options[k]===adapters[k]));
check('Off-view installation suspended without routing',events.at(-1).startsWith('suspend')&&!events.includes('route'));
await first.navigate({ticketId:'T-77',includeClosed:true});sandbox.location.hash='#/tickets/';events.length=0;await sandbox.viewTickets();
check('Tickets re-entry restores saved selection/filter',first.snapshot().ticketId==='T-77'&&first.snapshot().includeClosed&&events.includes('resume')&&!events.includes('navigate'));
check('Stable sidebar/detail supplied to shell/main',sandbox.shell.sidebar.node===sandbox.ticketSidebar&&sandbox.main.children[0]===sandbox.ticketDetail);
sandbox.location.hash='#/tickets/T-2';events.length=0;await sandbox.viewTickets('T-2');
check('Deep link changes route while suspended then resumes',events.indexOf('navigate')>events.findIndex(s=>s.startsWith('suspend'))&&events.indexOf('resume')>events.indexOf('navigate')&&!first.snapshot().includeClosed);
sandbox.ticketSidebar.children=['OLD COMPANY SECRET'];sandbox.ticketDetail.children=['OLD COMPANY SECRET'];events.length=0;sandbox.setInjectedContext(null);
check('Null invalidation suspends before shell clearing',events.findIndex(s=>s.startsWith('suspend:null'))<events.indexOf('clear-shell'));
check('Null invalidation clears both ticket hosts and keeps controller for per-company state',sandbox.ticketSidebar.children.length===0&&sandbox.ticketDetail.children.length===0&&!first.disposed&&sandbox.injectedContext===null);
sandbox.setInjectedContext({id:'B',label:'Company B'});
check('Explicit company.id maps to companyId; new company gets no old ticket',first.snapshot().companyId==='B'&&first.snapshot().ticketId===null&&sandbox.location.hash==='#/tickets/');
await first.navigate({ticketId:'T-B',includeClosed:true});sandbox.setInjectedContext({id:'home'});
check('Original company selection/filter restored before route',first.snapshot().ticketId==='T-2'&&!first.snapshot().includeClosed&&sandbox.location.hash==='#/tickets/T-2');
sandbox.setInjectedContext({id:'B'});check('Second company selection/filter independently restored',first.snapshot().ticketId==='T-B'&&first.snapshot().includeClosed&&sandbox.location.hash==='#/tickets/T-B/all');
assert.throws(()=>sandbox.configureTickets({context:{companyId:'wrong'},...adapters}),/must match/);check('Mismatched reconfiguration preserves old controller',!first.disposed&&controllers.length===1);
sandbox.location.hash='#/team/alice';const second=sandbox.configureTickets({context:{companyId:'B'},...adapters});const savedHash=sandbox.location.hash;
first.options.onNavigate({ticketId:'STALE',includeClosed:false},{companyId:'B'});check('Disposed installer callback cannot navigate newer view',sandbox.location.hash===savedHash&&first.disposed);
second.options.onNavigate({ticketId:'WRONG',includeClosed:false},{companyId:'other'});check('Wrong-company callback ignored',sandbox.location.hash===savedHash);
second.options.onNavigate({ticketId:'T-NEW',includeClosed:true},{companyId:'B'});check('Current callback writes ticket route',sandbox.location.hash==='#/tickets/T-NEW/all');
vm.runInContext(fn('route'),sandbox);sandbox.location.hash='#/accounts';events.length=0;await sandbox.route();
check('Leaving Tickets suspends before other view dispatch',events.findIndex(s=>s.startsWith('suspend'))<events.indexOf('accounts'));
sandbox.ticketView=undefined;sandbox.location.hash='#/tickets/';await sandbox.viewTickets();check('Unconfigured ordinary startup still uses legacy Tickets API',calls.at(-1)==='tickets');
const report={pass:true,checks,scope:'Nonbrowser entry-hook/adapter spies only. Real DOM/poll/browser acceptance NOT RUN.'};
if(process.env.T103_REPORT_PATH)fs.writeFileSync(process.env.T103_REPORT_PATH,JSON.stringify(report,null,2));
console.log(`PASS ${checks.length} nonbrowser optional-entry lifecycle/route/adapter checks; no browser assertion.`);
