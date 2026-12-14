import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const start=html.indexOf('function ensureNormalConversationIndex() {'),end=html.indexOf('shell.viewHost.append(main);',start);
assert.ok(start>0&&end>start);const source=html.slice(start,end);
function fixture(company:string|null,known=true){
 const calls:any[]=[],events=new Map<string,Function>();let options:any,installed=0,suspends=0,resumes=0,disposed=0;
 let release:((value:object)=>void)|undefined;
 const scope:any={personalConversationIndex:undefined,COMPANY:company,companyNames:new Map(known&&company?[[company,'Name']]:[]),companyBinding:undefined,injectedContext:undefined,contextEpoch:1,
  URLSearchParams,location:{hash:'#/conversations/C-1'},parts:()=>['conversations'],
  addEventListener:(type:string,handler:Function)=>events.set(type,handler),removeEventListener:(type:string)=>events.delete(type),
  api:async(path:string,body:unknown,signal:AbortSignal)=>{calls.push({path,body,signal});return new Promise(done=>release=done);},
  configurePersonalConversationIndex(value:any){installed++;options=value;scope.personalConversationIndex={suspend(){suspends++;},resume(){resumes++;},dispose(){disposed++;}};return scope.personalConversationIndex;}};
 runInNewContext(source+';ensureNormalConversationIndex();',scope);
 return {scope,calls,events,get options(){return options;},get installed(){return installed;},get suspends(){return suspends;},get resumes(){return resumes;},get disposed(){return disposed;},release(value:object){release!(value);}};
}
for(const id of [null,'unknown'])assert.equal(fixture(id,false).installed,0,'legacy/unknown keeps its existing path');
for(const id of ['alpha','beta']){
 const f=fixture(id);assert.equal(f.installed,1);runInNewContext('ensureNormalConversationIndex()',f.scope);assert.equal(f.installed,1);
 const signal=new AbortController().signal;
 const reading=f.options.adapter.page({id},{mode:'mine',query:'literal & text',status:'',limit:40,member:999,as:'primary'},signal);
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].signal,signal);assert.equal(f.calls[0].body,undefined);
 const params=new URLSearchParams(f.calls[0].path.split('?')[1]);assert.equal(params.get('mode'),'mine');assert.equal(params.get('query'),'literal & text');assert.equal(params.has('member'),false);assert.equal(params.has('as'),false);
 f.release({rows:[],hasMore:false,nextCursor:null});await reading;
 await assert.rejects(f.options.adapter.page({id:'elsewhere'},{},signal),/unavailable/);
 assert.equal(f.options.openConversation({kind:'conversation',id:'C-2'},{id,companyId:id}),true);assert.equal(f.scope.location.hash,'#/conversations/C-2');
 assert.equal(f.options.openConversation({kind:'conversation',id:'C-8'},{id:'other',companyId:'other'}),false);
 const held=f.options.adapter.page({id},{mode:'mine'},signal);f.events.get('pagehide')!({persisted:true});assert.equal(f.suspends,1);
 f.scope.contextEpoch++;f.release({rows:[{id:'C-99'}]});await assert.rejects(held,/Obsolete/);
 f.events.get('pagehide')!({persisted:false});assert.equal(f.disposed,1);
}
const cached=fixture('alpha');cached.events.get('pagehide')!({persisted:true});cached.events.get('pageshow')!({persisted:true});assert.equal(cached.resumes,1);
console.log('PASS actual ordinary entry: registry binding, query allowlist/no client member, signal and stale origin, canonical callback, page lifetime; legacy/unknown fallback untouched.');
