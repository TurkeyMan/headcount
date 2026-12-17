// T108 assertions on combined preparation's actual helpers and guarded pane loaders.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { codeRefFor, createRefLabels, linkPaths, renderMarkdown, retitleTicket } from '../src/web/markdown.js';
import { linkPrRefs } from '../src/web/pr-ref.js';
const html = readFileSync(process.env.T95_HTML || new URL('../src/web/index.html',import.meta.url),'utf8');
class Node {
  constructor(tag='fragment',valueText='') { Object.assign(this,{tag,valueText,nodeType:1,children:[],attrs:{},isConnected:true,style:{},listeners:{},scrollHeight:100,scrollTop:0,clientHeight:100,value:''}); }
  append(...kids) { this.children.push(...kids.map(k=>typeof k==='string'?new Node('#text',k):k)); }
  replaceChildren(...kids) { this.children=[];this.append(...kids); }
  setAttribute(k,v) { this.attrs[k]=v; }
  addEventListener(k,v) { this.listeners[k]=v; }
  focus() {}
  get textContent() { return this.valueText+this.children.map(n=>n.textContent).join(''); }
}
const requests=[],timers=[];
const doc={createElement:t=>new Node(t),createTextNode:t=>new Node('#text',t),querySelector:()=>null, createDocumentFragment:()=>new Node()};
globalThis.document=doc;   // the real markdown renderer builds nodes on the global document
const context=vm.createContext({codeRefFor,createRefLabels,linkPaths,renderMarkdown,retitleTicket,linkPrRefs,contextReadAbort:new AbortController(),document:doc,
 api:path=>new Promise(resolve=>requests.push({path,resolve})),location:{hash:'#/conversations/C-1'},S:{me:'tester'},when:()=>'',
 keepDraft(){},chatDraft:()=>({}),watchDraft(){},imageTray:()=>({strip:new Node()}),postDraft:async()=>({}),refresh(){},
 sendsOnEnter:()=>false,setInterval:fn=>{timers.push(fn);return timers.length;},clearInterval(){}});
const js=html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)[1];
vm.runInContext(js.slice(js.indexOf('function el('),js.indexOf('async function api('))+
 js.slice(js.indexOf('const hrefFor'),js.indexOf('/** Pending files'))+
 js.slice(js.indexOf('function chatPane('),js.indexOf('// ── team member'))+
 js.slice(js.indexOf('function sideChat('),js.indexOf('/** A decision someone')),context);
const links=n=>[...(n.tag==='a'?[n]:[]),...n.children.flatMap(links)];
const payload=label=>({total_messages:2,messages:[{id:1,author:'@alice',at:'now',body:'request'}, {id:2,author:'@alice',at:'now',body:'See T-1'}],ticket_refs:{'T-1':{short:label,title:`Full title ${label}`}}});
const check=(node,label)=>{const a=links(node).find(n=>n.attrs.href==='#/tickets/T-1');assert.ok(a);assert.equal(a.textContent,`T-1 ${label}`);assert.equal(a.attrs.title,`T-1 Full title ${label}`);};
const pane=context.chatPane('C-1',async()=>{},'conv:C-1');
let load=pane.load();requests.shift().resolve(payload('initial'));await load;check(pane.node,'initial');
load=pane.load();requests.shift().resolve(payload('renamed'));await load;check(pane.node,'renamed');
// Same message IDs/body/count in every response: only metadata differs.
let old=pane.load(),oldReq=requests.shift(),fresh=pane.load(),freshReq=requests.shift();
freshReq.resolve(payload('newest'));await fresh;oldReq.resolve(payload('obsolete'));await old;check(pane.node,'newest');
load=pane.load();context.location.hash='#/conversations/C-9';requests.shift().resolve(payload('wrong-route'));await load;check(pane.node,'newest');
context.location.hash='#/decisions';
const side=context.sideChat({side_chat:'C-2',from:'@alice',to:'@tester'});
requests.shift().resolve(payload('initial'));await new Promise(r=>setImmediate(r));check(side,'initial');
load=timers[0]();requests.shift().resolve(payload('renamed'));await load;await new Promise(r=>setImmediate(r));check(side,'renamed');
old=timers[0]();oldReq=requests.shift();fresh=timers[0]();freshReq=requests.shift();
freshReq.resolve(payload('newest'));await fresh;oldReq.resolve(payload('obsolete'));await old;await new Promise(r=>setImmediate(r));check(side,'newest');
load=timers[0]();context.location.hash='#/team/alice/chat';requests.shift().resolve(payload('wrong-route'));await load;await new Promise(r=>setImmediate(r));check(side,'newest');
console.log('PASS combined actual helpers/chatPane/sideChat: same-message metadata-only label+full-title refresh; late old-map and navigation-map responses discarded in both panes');
