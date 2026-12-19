// Actual ordinary renderTicket with a small DOM double. Native layout/editor behavior is a separate gate.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
class Node {
  constructor(tag,text=''){this.tag=tag;this.text=text;this.children=[];this.parent=null;this.listeners={};this.open=false;}
  get isConnected(){return this.tag==='body'||!!this.parent?.isConnected;}
  append(...nodes){for(let n of nodes.flat(Infinity)){if(n==null||n===false)continue;if(typeof n!=='object')n=new Node('#text',String(n));n.parent=this;this.children.push(n);}}
  replaceChildren(...nodes){for(const n of this.children)n.parent=null;this.children=[];this.text='';this.append(...nodes);if(doc.activeElement&&!doc.activeElement.isConnected)doc.activeElement=doc.body;}
  get textContent(){return this.text+this.children.map(n=>n.textContent).join('');}
  addEventListener(name,fn){(this.listeners[name]??=[]).push(fn);}
  emit(name){for(const fn of this.listeners[name]??[])fn({target:this,preventDefault(){}});}
  scrollIntoView(){this.scrolled=true;}
  getAttribute(key){return this[key]??null;}
  closest(selector){for(let n=this;n;n=n.parent)if(selector==='.tk'&&has(n,'tk'))return n;return null;}
  querySelectorAll(){return all(this).filter(n=>n['data-ticket-focus']);}
  focus(){doc.activeElement=this;}
}
const all=node=>[node,...node.children.flatMap(all)];
const has=(node,name)=>(node.className||'').split(' ').includes(name);
const visible=node=>node.tag==='details'&&!node.open?visible(node.children[0]):node.text+node.children.map(visible).join('');
const doc={body:new Node('body'),activeElement:null,getElementById:id=>all(doc.body).find(n=>n.id===id)};
const el=(tag,attrs={},...children)=>{const n=new Node(tag);for(const[k,v]of Object.entries(attrs)){if(k==='class')n.className=v;else if(k.startsWith('on'))n.addEventListener(k.slice(2),v);else if(v!=null)n[k]=v;}n.append(...children);return n;};
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const editors=html.slice(html.indexOf('function ticketForm('),html.indexOf('const ticketUi ='));
assert.equal(createHash('sha256').update(editors.replaceAll('\r\n','\n')).digest('hex'),'bb881f405ecb7272efa925571fbbb73c11456c1b920d11eb76c76e8aee16d2c0','canonical ticket/item/signoff/code-reference editor block changed');
const cost=html.slice(html.indexOf('const tok ='),html.indexOf('/** T-78:',html.indexOf('const tok =')));
const renderer=html.slice(html.indexOf('const ticketUi ='),html.indexOf('async function viewTickets('));
const calls=[],API='/api/company/alpha/';
const refChip=(ref,kids=ref)=>el('a',{href:'#/'+ref},kids),tChip=(t,cap='')=>refChip(t.ref,cap+' '+t.ref+' '+t.status),metaChip=(cap,ref)=>refChip(ref,cap+' '+ref);
const render=new Function('el','ITEM_KINDS','linkify','statusChip','prioChip','metaChip','refChip','tChip','ticketRef','codeReferenceRow','ticketActions','editTicket','editTicketItem','signOffTicket','when','hrefFor','API','document','md',cost+renderer+'return renderTicket;')(
  el,[['scope','Scope'],['risk','Risks'],['consideration','Considerations'],['check','Checklist']],text=>new Node('#text',String(text)),s=>el('span',{class:'st '+s},s),p=>['urgent','high'].includes(p)?el('span',{class:'st '+p},p):null,
  metaChip,refChip,tChip,ref=>refChip(ref),t=>{calls.push(['refs',t.ref]);return el('div',{class:'code-refs'},'Declared branch/main PR#11');},(...nodes)=>el('div',{class:'ticket-actions'},...nodes),
  t=>calls.push(['edit',t.ref]),(t,i)=>calls.push(['item',t.ref,i?.id]),t=>calls.push(['signoff',t.ref]),()=> 'time',ref=>'#/'+ref,API,doc,text=>new Node('#text',String(text)));
const make=(ref,kind,status)=>({ref,kind,status,title:'Specific current ticket',label:'Secondary label',priority:'normal',assignee:'@worker',assignee_paused:false,owner:'@owner',project:'P:test',milestone:'M-1',due_at:'2030-01-01',parent:null,origin:null,tags:['tag'],
  brief:'Brief remains available',now:'Current step visible',result:status==='done'?'Completed result saved':'',review:{round:2,outcome:'Required review finding',result:{verdict:'changes_requested'},report_link:'/api/tickets/1/reviews/2/report'},
  items:[{id:1,kind:'scope',state:'open',text:'Required action must stay visible',outcome:'Open outcome'}, {id:2,kind:'scope',state:'done',text:'Completed proof',outcome:'Retained done outcome'}, {id:3,kind:'scope',state:'struck',text:'Abandoned work',outcome:'Retained struck reason'}, {id:4,kind:'risk',state:'open',text:'BLOCKER MUST STAY VISIBLE',outcome:'Blocking reason'}, {id:5,kind:'check',state:'pending',text:'Unknown nonterminal remains visible'}],
  depends_on:[{ref:'T-9',status:'blocked'}],links:[{ref:'T-8',title:'Linked work'}],workdirs:['D:/synthetic'],
  command_results:[{id:7,item_id:1,exit_code:0,command:'synthetic command',by:'@worker',session_id:3,started_at:'start',ended_at:'end',cwd:'D:/synthetic',retained_bytes:10,original_bytes:20,tail:'<script>literal tail</script>',screenshot_mime:'image/png'}],
  log:{total:1,entries:[{at:'2030-01-01',by:'@worker',body:'Retained log reason'}]},
  spend:{turns:2,unpriced:1,uncounted:1,cost_usd:.1,tokens_in:100,tokens_out:50,cache_read:40,cache_write:20,api_estimate:{scope:ref,turns:2,usd:.04,covered_turns:1,assumptions:'Rates only estimate',rate_version:'v1',unsupported_turns:1,missing_token_turns:0,omitted_write_tokens:20,models:[],subscription_source:'https://example.test/rates'}}});
for(const [index,kind,status]of [[1,'task','open'],[2,'epic','in_progress'],[3,'task','blocked'],[4,'task','done'],[5,'task','signed_off']]){
  const t=make('T-'+index,kind,status),root=render(t);doc.body.replaceChildren(root);
  let text=visible(root);assert.ok(text.includes(t.ref)&&text.includes(t.title)&&text.includes(status));
  for(const phrase of ['Current step visible','Required action must stay visible','Open outcome','BLOCKER MUST STAY VISIBLE','Blocking reason','Unknown nonterminal remains visible','Required review finding','Declared branch/main PR#11'])assert.ok(text.includes(phrase),phrase);
  assert.ok(!text.includes('Completed proof')&&!text.includes('Retained done outcome')&&!text.includes('Secondary label')&&!text.includes('reported'));
  const metadata=all(root).find(n=>has(n,'ticket-secondary')),history=all(root).find(n=>has(n,'ticket-history'));
  assert.equal(metadata.open,false);assert.equal(history.open,false);assert.ok(root.children.indexOf(metadata)>root.children.findIndex(n=>has(n,'ticket-actions')));
  const headings=all(root).filter(n=>n.tag==='h2').map(n=>n.textContent);assert.ok(headings.indexOf('Brief')>headings.findIndex(n=>n.startsWith('Risks')));
  assert.equal(all(root).some(n=>n.tag==='button'&&n.textContent==='Mark complete'),status!=='done');if(status==='done')assert.ok(text.includes('Completed result saved'));
  all(root).find(n=>n.tag==='button'&&n.textContent==='Edit ticket').emit('click');assert.deepEqual(calls.at(-1),['edit',t.ref]);
  const evidence=all(root).find(n=>n.id==='command-result-7');all(root).find(n=>n.tag==='a'&&n.textContent==='R-7').emit('click');assert.equal(evidence.open,true);assert.equal(evidence.scrolled,true);
  assert.equal(all(root).find(n=>n.download==='R-7.txt').href,API+'command-result/7/log');assert.equal(all(root).find(n=>n.tag==='img').src,API+'command-result/7/screenshot');
  assert.equal(all(root).find(n=>n.textContent==='Full review report').href,API+'tickets/1/reviews/2/report');
  history.open=true;history.emit('toggle');metadata.open=true;metadata.emit('toggle');text=visible(root);
  for(const phrase of ['Completed proof','Retained done outcome','Abandoned work','Retained struck reason','Secondary label','reported','writes excluded'])assert.ok(text.includes(phrase),phrase);
  const estimate=all(metadata).find(n=>has(n,'apiestimate'));estimate.open=true;estimate.emit('toggle');
  metadata.children[0].focus();const fresh=render({...t,now:'Changed current step'});doc.body.replaceChildren(fresh);await Promise.resolve();assert.equal(doc.activeElement.getAttribute('data-ticket-focus'),'metadata');assert.equal(doc.activeElement.isConnected,true);
  assert.equal(all(fresh).find(n=>has(n,'ticket-secondary')).open,true);assert.equal(all(fresh).find(n=>has(n,'ticket-history')).open,true);assert.equal(all(fresh).find(n=>has(n,'apiestimate')).open,true);
  history.open=false;history.emit('toggle');const again=render(t);doc.body.replaceChildren(again);assert.equal(all(again).find(n=>has(n,'ticket-history')).open,true,'detached toggle must not clobber retained state');
}
const focusTicket=make('T-99','task','open'),focusRoot=render(focusTicket);doc.body.replaceChildren(focusRoot);all(focusRoot).find(n=>has(n,'ticket-secondary')).children[0].focus();
const obsolete=render({...focusTicket,now:'Late update'});doc.body.replaceChildren(obsolete);const elsewhere=new Node('button');doc.body.replaceChildren(elsewhere);elsewhere.focus();await Promise.resolve();assert.equal(doc.activeElement,elsewhere,'obsolete disclosure render must not steal destination focus');
console.log('PASS actual ordinary hierarchy: four ticket states, visible identity/blockers/actions/review/result, metadata/history state, canonical editor parity, scoped evidence/review links and real cost disclosures. DOM double; native matrix NOT RUN.');
