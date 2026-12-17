import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createMessageRenderer} from '../src/web/message-renderer.js';
import {codeRefFor,createRefLabels,linkPaths,renderMarkdown,retitleTicket} from '../src/web/markdown.js';
import {linkPrRefs} from '../src/web/pr-ref.js';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const js=html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
class Node {
 constructor(doc,tag='fragment',text=''){Object.assign(this,{ownerDocument:doc,tag,nodeType:1,children:[],attrs:{},listeners:{},style:{},_text:text,isConnected:true,scrollHeight:100,scrollTop:0,clientHeight:100,value:''});}
 append(...items){for(const x of items)this.children.push(typeof x==='string'?new Node(this.ownerDocument,'#text',x):x);}
 replaceChildren(...items){this.children=[];this._text='';this.append(...items);}
 setAttribute(k,v){this.attrs[k]=v;}
 addEventListener(k,v){this.listeners[k]=v;}
 focus(){}
 get textContent(){return this._text+this.children.map(n=>n.textContent).join('');}
 set textContent(v){this.replaceChildren();this._text=String(v);}
}
const doc={createElement:t=>new Node(doc,t),createTextNode:t=>new Node(doc,'#text',t),querySelector:()=>null, createDocumentFragment:()=>new Node(doc)};
globalThis.document=doc;   // the real markdown renderer builds nodes on the global document
let captured;
const context=vm.createContext({codeRefFor,createRefLabels,linkPaths,renderMarkdown,retitleTicket,linkPrRefs,document:doc,installMessageWorkspace:options=>{captured=options;return {dispose(){}};}});
const extract=(a,b)=>js.slice(js.indexOf(a),js.indexOf(b,js.indexOf(a)));
vm.runInContext('let messageWorkspace;const shell={};'+extract('function el(','async function api(')+extract('const hrefFor','/** Pending files')+extract('function renderTranscriptMessage(','let personalConversationIndex;'),context);
context.configureMessageWorkspace({company:{id:'alpha'}});
assert.equal(typeof captured.renderMessage,'function');
const render=captured.renderMessage;
const custom=()=>new Node(doc);
context.configureMessageWorkspace({company:{id:'alpha'},renderMessage:custom});assert.equal(captured.renderMessage,custom,'caller override retained');
const walk=n=>[n,...n.children.flatMap(walk)];
const anchor=n=>walk(n).find(x=>x.tag==='a'&&x.attrs.href==='#/tickets/T-1');
const payload=label=>({id:'C-1',title:'Chat',members:['@manu'],messages:[{author:'@other',body:'See T-1 and T-1. [image A-1: picture]'}],ticket_refs:{'T-1':{short:label,title:'Full '+label}}});
const textNode=render(payload('literal <b>').messages[0],{view:'chat'},payload('literal <b>'));
assert.equal(anchor(textNode).textContent,'T-1 literal <b>');assert.equal(anchor(textNode).attrs.title,'T-1 Full literal <b>');
assert.equal(walk(textNode).filter(n=>n.tag==='a'&&n.attrs.href==='#/tickets/T-1').length,2);
assert.equal(walk(textNode).filter(n=>n.tag==='img').length,1,'existing image marker remains an image');
const session=render({kind:'THINKS',text:'Session T-1'}, {view:'session'},payload('should not appear'));
assert.equal(anchor(session).textContent,'T-1');assert.ok(!session.textContent.includes('should not appear'));
let current=true;const reads=[],timers=[];
const oldInterval=globalThis.setInterval,oldClear=globalThis.clearInterval;
globalThis.setInterval=fn=>{timers.push(fn);return 1;};globalThis.clearInterval=()=>{};
const controller=new AbortController();const host=new Node(doc);
const draft={state:{text:'',busy:false,error:'',files:[]},subscribe:()=>()=>{}};
const flush=()=>new Promise(r=>setImmediate(r));
let mounted;
try {
 const mount=createMessageRenderer({read:()=>new Promise(resolve=>reads.push(resolve)),write:()=>assert.fail('unexpected write'),me:'manu',renderMessage:render});
 mounted=mount({element:host,destination:{kind:'conversation',id:'C-1',view:'chat'},origin:{companyId:'alpha'},signal:controller.signal,isCurrent:()=>current,action:f=>f(),draft});
 reads.shift()(payload('initial'));await flush();assert.equal(anchor(host).textContent,'T-1 initial');
 let load=timers[0]();reads.shift()(payload('renamed'));await load;assert.equal(anchor(host).textContent,'T-1 renamed');
 const old=timers[0](),oldRead=reads.shift(),fresh=timers[0](),freshRead=reads.shift();
 freshRead(payload('newest'));await fresh;oldRead(payload('obsolete'));await old;assert.equal(anchor(host).textContent,'T-1 newest');
 load=timers[0]();current=false;reads.shift()(payload('wrong company epoch'));await load;assert.equal(anchor(host).textContent,'T-1 newest');
}finally{mounted?.dispose();globalThis.setInterval=oldInterval;globalThis.clearInterval=oldClear;}
console.log('PASS actual product workspace default+module: metadata-only labels, native targets/literal title/images, caller override, Session separation, late old-map and invalid-context suppression');
