// Component lifecycle tests using a small DOM model. No layout, browser or trusted-input claims.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDestinationStore} from '../src/web/message-state.js';
import {installMessageWorkspace,mountMessageOutcomes} from '../src/web/message-workspace.js';

class Node {
  constructor(doc,tag) {this.ownerDocument=doc;this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;this.style={};this.attrs={};this.listeners=new Map();this.className='';this.hidden=false;this.value='';this._text='';this.scrollTop=0;this.scrollHeight=0;this.clientHeight=0;}
  get isConnected(){return this===this.ownerDocument.body||Boolean(this.parentElement?.isConnected);}
  get textContent(){return this._text+this.children.map(n=>n.textContent).join('');}
  set textContent(value){this.replaceChildren();this._text=String(value??'');}
  get classList(){return {add:(name)=>{this.className=[...new Set(this.className.split(' ').filter(Boolean).concat(name))].join(' ');},toggle:(name,on)=>{const set=new Set(this.className.split(' ').filter(Boolean));if(on)set.add(name);else set.delete(name);this.className=[...set].join(' ');}};}
  setAttribute(name,value){this.attrs[name]=String(value);}
  getAttribute(name){return this.attrs[name]??null;}
  append(...nodes){for(const n of nodes){n.remove();n.parentElement=this;this.children.push(n);}}
  replaceChildren(...nodes){for(const n of this.children)n.parentElement=null;this.children=[];this._text='';this.append(...nodes);}
  insertBefore(node,before){node.remove();node.parentElement=this;const i=this.children.indexOf(before);this.children.splice(i<0?this.children.length:i,0,node);}
  remove(){if(this.parentElement){const i=this.parentElement.children.indexOf(this);if(i>=0)this.parentElement.children.splice(i,1);this.parentElement=null;}}
  matches(selector){const match=/^([a-z]+)?(?:\[([^=]+)=["']?([^"'\]]+)["']?\])?$/.exec(selector);return Boolean(match&&(!match[1]||this.tagName===match[1].toUpperCase())&&(!match[2]||String(this[match[2]]??this.attrs[match[2]])===match[3]));}
  querySelectorAll(selector){return this.children.flatMap(n=>[...(n.matches(selector)?[n]:[]),...n.querySelectorAll(selector)]);}
  querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
  addEventListener(type,fn,options={}){if(options.signal?.aborted)return;if(!this.listeners.has(type))this.listeners.set(type,new Set());this.listeners.get(type).add(fn);options.signal?.addEventListener('abort',()=>this.removeEventListener(type,fn),{once:true});}
  removeEventListener(type,fn){this.listeners.get(type)?.delete(fn);}
  dispatchEvent(event){event.target??=this;for(const fn of this.listeners.get(event.type)||[])fn(event);if(event.bubbles)this.parentElement?.dispatchEvent(event);}
  focus(){this.ownerDocument.activeElement=this;this.dispatchEvent({type:'focusin',bubbles:true});}
}
function documentModel(){const doc={createElement(tag){return new Node(doc,tag);},activeElement:null};doc.body=doc.createElement('body');doc.activeElement=doc.body;return doc;}
const alpha={id:'alpha',name:'Alpha'},beta={id:'beta',name:'Beta'},destination={kind:'conversation',id:'C-1',label:'Project'};
const deferred=()=>{let resolve,reject;const promise=new Promise((ok,bad)=>{resolve=ok;reject=bad;});return {promise,resolve,reject};};
async function until(predicate){for(let i=0;i<100;i++){if(predicate())return;await new Promise(ok=>setTimeout(ok,1));}throw new Error('Lifecycle test did not settle');}
const transcript=text=>({id:'C-1',title:'Project',members:['@manu'],messages:[{author:'@riley',body:text}]});
function fixture(transport){const doc=documentModel(),paneHost=doc.createElement('main'),viewHost=doc.createElement('section'),outcomes=doc.createElement('aside');doc.body.append(paneHost,viewHost,outcomes);const store=createDestinationStore();const output=mountMessageOutcomes({host:outcomes,store});const workspace=installMessageWorkspace({shell:{paneHost,viewHost},company:alpha,store,transport,me:'manu',pollMs:100000});return {doc,paneHost,viewHost,outcomes,store,workspace,dispose(){workspace.dispose();output.dispose();}};}

test('null invalidation retains origin draft, stops reads and exposes only caller-cleared neutral view',async()=>{
 const reads=[];const f=fixture({read(origin,path,signal){const hold=deferred();reads.push({origin,path,signal,...hold});return hold.promise;},write(){throw new Error('Unexpected write');}});
 try{
  f.workspace.openDestination(destination);await until(()=>reads.length===1);const draft=f.store.draft(alpha,destination);draft.setText('Alpha unsent');
  f.viewHost.textContent='OLD ALPHA DETAIL';f.workspace.setContext(null);f.viewHost.hidden=true;f.viewHost.textContent='No company selected';f.workspace.setVisible(false);
  assert.equal(reads[0].signal.aborted,true);assert.equal(f.paneHost.hidden,true);assert.equal(f.paneHost.textContent,'');assert.equal(f.viewHost.hidden,false);assert.equal(f.viewHost.textContent,'No company selected');assert.equal(f.workspace.openDestination(destination),false);
  reads[0].resolve(transcript('OLD READ'));await new Promise(ok=>setTimeout(ok,0));assert.ok(!f.doc.body.textContent.includes('OLD READ'));
  f.workspace.setContext(alpha);f.workspace.setVisible(true);await until(()=>reads.length===2);reads[1].resolve(transcript('CURRENT ALPHA'));await until(()=>f.paneHost.textContent.includes('CURRENT ALPHA'));
  assert.equal(f.workspace.controller.snapshot().company.id,'alpha');assert.equal(f.paneHost.hidden,false);assert.equal(f.viewHost.hidden,true);assert.equal(f.paneHost.querySelector('textarea').value,'Alpha unsent');
 }finally{f.dispose();}
});

for(const staleResult of ['success','error'])test('ABA activation suppresses held '+staleResult+' from the previous Alpha lifetime',async()=>{
 const reads=[];const f=fixture({read(origin,path,signal){const hold=deferred();reads.push({origin,path,signal,...hold});return hold.promise;},write(){throw new Error('Unexpected write');}});
 try{
  f.workspace.openDestination(destination);await until(()=>reads.length===1);
  f.workspace.setContext(beta);f.workspace.openDestination(destination);await until(()=>reads.length===2);
  f.workspace.setContext(alpha);f.workspace.setVisible(true);await until(()=>reads.length===3);
  reads[2].resolve(transcript('CURRENT ALPHA'));await until(()=>f.paneHost.textContent.includes('CURRENT ALPHA'));
  if(staleResult==='success')reads[0].resolve(transcript('STALE ALPHA'));else reads[0].reject(new Error('STALE ALPHA ERROR'));
  reads[1].reject(new Error('STALE BETA ERROR'));await new Promise(ok=>setTimeout(ok,0));
  assert.equal(reads[0].signal.aborted,true);assert.equal(reads[1].signal.aborted,true);assert.ok(!f.paneHost.textContent.includes('STALE'));assert.ok(f.paneHost.textContent.includes('CURRENT ALPHA'));assert.equal(f.workspace.controller.snapshot().company.id,'alpha');
 }finally{f.dispose();}
});

test('accepted write completes once at origin after switch and full workspace disposal',async()=>{
 const writes=[],hold=deferred();const f=fixture({read(){return Promise.resolve(transcript('Loaded'));},write(origin,name,args){writes.push({origin,name,args});return hold.promise;}});
 try{
  f.workspace.openDestination(destination);await until(()=>f.paneHost.textContent.includes('Loaded'));const draft=f.store.draft(alpha,destination);draft.setText('submitted');
  const send=f.paneHost.querySelector('textarea').parentElement.querySelector('button');send.dispatchEvent({type:'click'});send.dispatchEvent({type:'click'});await until(()=>writes.length===1);
  draft.setText('later edit');f.workspace.setContext(beta);f.workspace.dispose();hold.resolve('Posted');await until(()=>!draft.state.busy&&f.store.outcomes().length===1);
  assert.equal(writes.length,1);assert.equal(writes[0].origin.companyId,'alpha');assert.equal(writes[0].args.message,'submitted');assert.equal(draft.state.text,'later edit');assert.equal(f.store.draft(beta,destination).state.text,'');assert.ok(f.outcomes.textContent.includes('Alpha'));assert.equal(f.store.outcomes()[0].status,'success');
 }finally{f.dispose();}
});
