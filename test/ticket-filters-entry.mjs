// Executes actual ordinary viewTickets and real shared controller with minimal
// DOM/transport spies. Real keyboard, native editors and viewport proof remain separate.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createTicketFilters,ticketFilterParams,filterTickets} from '../src/web/ticket-filters.js';
class Element {
 constructor(tag='div',text=null){this.tag=tag;this.nodeType=text==null?1:3;this.attrs={};this.nodes=[];this.handlers={};this.parent=null;this.value='';this.text=text;}
 setAttribute(k,v){this.attrs[k]=String(v);}getAttribute(k){return this.attrs[k]??null;}
 append(...nodes){for(let n of nodes){if(typeof n!=='object')n=new Element('#text',String(n));n.parent=this;this.nodes.push(n);}}
 replaceChildren(...nodes){for(const n of this.nodes)n.parent=null;this.nodes=[];this.append(...nodes);}
 get textContent(){return this.nodeType===3?this.text:this.nodes.map(n=>n.textContent).join('');}set textContent(value){if(this.nodeType===3)this.text=String(value);else this.replaceChildren(String(value));}
 contains(n){return this===n||this.nodes.some(child=>child.contains(n));}
 addEventListener(name,fn){(this.handlers[name]||=[]).push(fn);}dispatch(name){for(const fn of this.handlers[name]||[])fn({target:this,preventDefault(){}});}
 focus(){document.activeElement=this;}click(){this.focus();this.dispatch('click');}
 querySelectorAll(selector){const result=[];const attr=/^\[([^\]]+)\]$/.exec(selector);for(const child of this.nodes){if(child.nodeType===1&&(attr?child.getAttribute(attr[1])!=null:child.tag===selector))result.push(child);result.push(...child.querySelectorAll(selector));}return result;}
}
globalThis.document={activeElement:null,createElement:tag=>new Element(tag),createTextNode:text=>new Element('#text',String(text))};
const el=(tag,attrs={},...kids)=>{const n=new Element(tag);for(const[k,v]of Object.entries(attrs))n.setAttribute(k,v);n.append(...kids.flat(Infinity).filter(x=>x!=null));return n;};
const html=fs.readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('const ticketFilterStates=new Map();'),html.indexOf('// ── knowledge base'));
assert.equal((source.match(/await import\('\/assets\/ticket-filters.js'\)/g)||[]).length,1);
const pending=[],main=el('main'),sidebar=el('aside'),root=el('div',{},main,sidebar),polls=[],renders=[];
const factory=new Function('filterModule','el','main','document','fetch','every','ticketRow','renderTicket','shell','withPrContext',
 `let contextEpoch=0,routeEpoch=1,injectedContext,COMPANY=null,ticketView=null;const editTicket=()=>{};const api=(path,body,signal)=>fetch('/api/'+path,{signal}).then(async response=>{const value=await response.json();if(!response.ok)throw Error(value.error);return value;});${source.replace("await import('/assets/ticket-filters.js')",'await Promise.resolve(filterModule)')}
 return {viewTickets,dispose:()=>invalidateTicketFilters(),snapshot:()=>ticketFilterStates.get('legacy')};`);
const control=factory({createTicketFilters,ticketFilterParams},el,main,document,
 (url,options)=>new Promise(resolve=>pending.push({url,signal:options.signal,resolve,done:false})),fn=>polls.push(fn),
 (t,on,href)=>el('a',{href,'data-ticket-ref':t.ref},t.ref),
 t=>{const node=el('article',{},t.ref),draft=el('input');draft.value='unsaved selected detail';node.append(draft);renders.push(node);return node;},{setSidebar:(_view,node)=>sidebar.replaceChildren(node)},(_ticket,render)=>render());
let rows=[{ref:'T-1',title:'One',status:'open',tags:['alpha','beta']},{ref:'T-2',title:'Two',status:'done',tags:['beta']},{ref:'T-3',title:'Three',status:'cancelled',tags:['alpha','beta']}],paged=false;
const detail={ref:'T-1',title:'One'},flush=()=>new Promise(ok=>setImmediate(ok));
const isList=request=>request.url.startsWith('/api/tickets?');
const byKey=key=>root.querySelectorAll('[data-filter-key]').find(n=>n.getAttribute('data-filter-key')===key);
const shown=()=>root.querySelectorAll('[data-ticket-ref]').map(n=>n.getAttribute('data-ticket-ref'));
function reply(request,value){request.done=true;request.resolve({ok:true,json:async()=>structuredClone(value)});}
function response(request){
 if(!isList(request))return detail;
 const params=new URL(request.url,'http://fixture').searchParams;
 const found=filterTickets(rows,{states:params.getAll('state'),tags:params.getAll('tag')}).visible;
 const tickets=paged&&!params.has('state')&&!params.has('tag')?(params.has('cursor')?[found[1],found[2]]:found.slice(0,2)):found;
 return {tickets,total:found.length,limit:200,next_cursor:paged&&!params.has('state')&&!params.has('tag')&&!params.has('cursor')?'next-2':null,consistency:'live',as_of:'fixture-time'};
}
async function drain(){for(const request of pending.filter(p=>!p.done))reply(request,response(request));await flush();}
async function select(key){const node=byKey(key);assert.ok(node&&!node.hidden&&!node.disabled,'available control '+key);node.click();await drain();}
const initial=control.viewTickets('T-1');await flush();assert.equal(pending[0].url,'/api/tickets?filters=1');await drain();await initial;
assert.deepEqual(shown(),['T-1','T-2','T-3']);assert.equal(root.querySelectorAll('[data-filter-key]').filter(n=>n.getAttribute('data-filter-key').startsWith('state:')).length,8);
assert.ok(byKey('state:signed_off'));
assert.equal(root.querySelectorAll('input').filter(n=>n.getAttribute('type')==='search').length,0);
const selected=renders[0],draft=selected.nodes.find(n=>n.tag==='input');
await select('state:done');assert.deepEqual(shown(),['T-2']);assert.equal(renders.length,1);assert.equal(draft.value,'unsaved selected detail');assert.ok(main.textContent.includes('Selected ticket is outside these filters'));
assert.equal(document.activeElement.getAttribute('data-filter-key'),'state:done');
await select('state:open');await select('tag:alpha');await select('tag:beta');assert.deepEqual(shown(),['T-1']);assert.deepEqual(control.snapshot().states,['done','open']);assert.deepEqual(control.snapshot().tags,['alpha','beta']);
assert.ok(!new URL(pending.filter(isList).at(-1).url,'http://fixture').searchParams.has('cursor'));
rows=structuredClone(rows);rows[0].tags=['beta'];rows[2].tags=['beta'];await select('refresh');
assert.deepEqual(shown(),[]);assert.equal(byKey('tag:alpha').textContent,'alpha 0');assert.equal(byKey('tag:beta').textContent,'beta 0');assert.equal(renders.length,1);assert.equal(draft.value,'unsaved selected detail');
await select('tag:alpha');assert.deepEqual(shown(),['T-1','T-2']);await select('clear');assert.deepEqual(shown(),['T-1','T-2','T-3']);assert.deepEqual(control.snapshot().states,[]);assert.deepEqual(control.snapshot().tags,[]);
let poll=polls[0]();await flush();await drain();await poll;assert.equal(renders.length,1);assert.equal(draft.value,'unsaved selected detail');
paged=true;await select('refresh');assert.deepEqual(shown(),['T-1','T-2']);await select('more');assert.deepEqual(shown(),['T-1','T-2','T-3']);
assert.equal(new URL(pending.filter(isList).at(-1).url,'http://fixture').searchParams.get('cursor'),'next-2');
await select('state:done');assert.deepEqual(shown(),['T-2']);assert.ok(!new URL(pending.filter(isList).at(-1).url,'http://fixture').searchParams.has('cursor'));
paged=false;byKey('refresh').click();const old=pending.at(-1);byKey('state:open').click();const fresh=pending.at(-1);reply(fresh,response(fresh));await flush();reply(old,{tickets:[],total:0,next_cursor:null});await flush();assert.deepEqual(shown(),['T-1','T-2']);
byKey('refresh').click();const failed=pending.at(-1);failed.done=true;failed.resolve({ok:false,json:async()=>({error:'Fixture read failure'})});await flush();assert.ok(root.textContent.includes('Fixture read failure'));assert.equal(draft.value,'unsaved selected detail');await select('refresh');
const abandoned=polls[0]();await flush();const abandonedRead=pending.at(-1);control.dispose();main.replaceChildren(el('p',{},'OTHER VIEW'));reply(abandonedRead,detail);await abandoned;assert.equal(main.textContent,'OTHER VIEW');assert.ok(abandonedRead.signal.aborted);
const revisit=control.viewTickets('T-1');await flush();await drain();await revisit;assert.deepEqual(control.snapshot().states,['done','open']);assert.deepEqual(shown(),['T-1','T-2']);control.dispose();
console.log('PASS actual current shell ordinary Tickets/shared controller: all states, query-before-cap transport, OR/AND, zero tags, paging/dedup/reset, detail/input identity, focused chips, stale/error guards and route-state restore. Nonbrowser spies only.');
