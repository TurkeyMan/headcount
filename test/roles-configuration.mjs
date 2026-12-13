// Actual viewRoles async boundaries; this bounded DOM model does not prove browser layout.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const code=html.match(/^async function viewRoles\([\s\S]*?^\}/m)?.[0];assert.ok(code);
const node=(tag,attrs={},...children)=>({tag,attrs,children:children.flat(Infinity).filter(Boolean),append(...n){this.children.push(...n);},replaceChildren(...n){this.children=n;}});
for(const bound of [false,true])for(const change of ['route','context','null','ABA']){
 let resolve,paints=0,sidebar=0;
 const binding=bound?{isCurrent:()=>true}:undefined;
 const env={companyBinding:binding,contextEpoch:1,routeEpoch:1,injectedContext:bound?{id:'A'}:undefined,
  managementCalls:()=>({api:()=>new Promise(r=>resolve=r),tool(){},origin:{companyId:'A'}}),
  el:node,shell:{setSidebar(){sidebar++;}},main:{replaceChildren(){paints++;}}};
 const render=new vm.Script(code+'\nviewRoles').runInNewContext(env);const pending=render();
 if(change==='route')env.routeEpoch++;if(change==='context')env.contextEpoch++;if(change==='null')env.injectedContext=null;if(change==='ABA')env.contextEpoch+=2;
 resolve([{slug:'one',title:'One',kind:'standing'}]);await pending;assert.equal(paints,0);assert.equal(sidebar,1,'obsolete reply cannot replace loading/destination sidebar');
}
for(const stage of ['access','runtime']){
 let reply,paints=0,unavailable=0;
 const binding=stage==='access'?{isCurrent:()=>true}:undefined;
 const env={companyBinding:binding,contextEpoch:1,routeEpoch:1,injectedContext:undefined,el:node,
  managementCalls:()=>({api:path=>path==='positions'?Promise.resolve([{slug:'one',title:'One',kind:'standing'}]):path==='accounts'?new Promise(r=>reply=r):Promise.resolve({}),tool(){},origin:{companyId:'A'}}),
  loadRoleAccess:()=>new Promise(r=>reply=r),shell:{setSidebar(){}},main:{replaceChildren(){paints++;}},renderRoleUnavailable(){unavailable++;}};
 const render=new vm.Script(code+'\nviewRoles').runInNewContext(env);const pending=render('one');await new Promise(setImmediate);
 env.routeEpoch++;const before=paints;reply(stage==='access'?{allowed:false}:{accounts:[]});await pending;assert.equal(paints,before);assert.equal(unavailable,0);
}
const shell=readFileSync(new URL('../src/web/shell.js',import.meta.url),'utf8');
assert.ok(!shell.includes("['roles', 'Roles', 'Roles']"));assert.ok(shell.includes("['roles','Roles']"));
console.log('PASS actual Roles: ordinary/scoped route/context/null/ABA stale list rejection, deferred access/runtime rejection; category-only navigation source seam');
