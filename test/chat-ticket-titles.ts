import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
const home = mkdtempSync(join(tmpdir(), 'harness-t108-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { chatTicketRefs, startWeb } = await import('./fixtures/web-authenticated.ts');
const h = new Harness();
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'manu', kind: 'human', position: 'principal' });
h.hire({ handle: 'other', kind: 'human' });
const by = h.staff('manu').id;
const id = h.createTicket({ by, title: 'Readable full ticket title', label: 'ticket titles' });
const literal = h.createTicket({ by, title: '<img src=x onerror=alert(1)> literal title' });
const unlabeled = h.createTicket({ by, title: 'Long title fallback that remains readable on a narrow viewport' });
const body = `Existing T-${id}, repeated T-${id}, unknown T-9999. Literal T-${literal}. Fallback T-${unlabeled}. C-1 @other kb:example`;
const conv = h.openConversation({ by, members: ['other'], message: body });
const rows = [{ body }];
const refs = chatTicketRefs(h, rows);
assert.equal(rows[0].body, body);
assert.equal(refs[`T-${id}`].short, 'ticket titles');
assert.equal(refs[`T-${literal}`].title, '<img src=x onerror=alert(1)> literal title');
assert.equal(refs[`T-${unlabeled}`].short.endsWith('…'), true);
assert.equal(Object.keys(refs).length, 3);
assert.deepEqual(chatTicketRefs(h, [{body:`xT-${id} T-${id}suffix T-01 T-9007199254740993`}]), {});
assert.deepEqual(chatTicketRefs(h, [{body:'x'.repeat(1_000_000) + ` T-${id}`}]), {});
assert.deepEqual(chatTicketRefs(h, [{body:`T-${id} `.repeat(10_000)}]), { [`T-${id}`]: refs[`T-${id}`] });
// Count the batched query; extraction stops after 256 distinct IDs.
const all = h.db.all.bind(h.db); let queries = 0;
h.db.all = ((...args: any[]) => { queries++; assert.equal(args.length, 257); return all(...args as [string, ...any[]]); }) as typeof h.db.all;
chatTicketRefs(h, [{body:Array.from({length:300}, (_,i)=>`T-${i+1}`).join(' ')}]);
assert.equal(queries, 1); h.db.all = all;
const { DB } = await import('../src/db.ts');
const otherHarness = new Harness(new DB(':memory:'));
otherHarness.hire({handle:'isolated',kind:'human'});
const otherId = otherHarness.createTicket({by:otherHarness.staff('isolated').id,title:'Separate database title',label:'separate'});
assert.equal(otherId,id);
assert.equal(chatTicketRefs(otherHarness,[{body:`T-${id}`}])[`T-${id}`].short,'separate');
assert.equal(chatTicketRefs(h,[{body:`T-${id}`}])[`T-${id}`].short,'ticket titles');
otherHarness.db.raw.close();
const deleted = h.createTicket({by,title:'Temporary deleted ref'});
h.db.run('DELETE FROM tickets WHERE id=?',deleted);
assert.deepEqual(chatTicketRefs(h,[{body:`T-${deleted}`}]),{});
console.log('PASS API extraction, duplicates, bounds, unknown/deleted IDs, literal/fallback metadata and isolated database ID collisions');

const html = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
const inline = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)![1];
new vm.Script(inline.replace(/^import .+;\r?\n/gm, ''));
// Minimal DOM runs the actual helpers and pane load functions, no mirrored renderer.
class Node {
  nodeType = 1; children: any[] = []; attrs: Record<string,any> = {}; isConnected = true;
  scrollHeight=100; scrollTop=0; clientHeight=100; value=''; disabled=false; style:any={}; listeners:any={};
  tag:string; valueText:string;
  constructor(tag='fragment', valueText='') { this.tag=tag; this.valueText=valueText; }
  append(...kids:any[]) { for(const k of kids) this.children.push(typeof k === 'string' ? new Node('#text',k) : k); }
  replaceChildren(...kids:any[]) { this.children=[]; this.append(...kids); }
  setAttribute(k:string,v:any) { this.attrs[k]=v; }
  addEventListener(k:string,v:any) { this.listeners[k]=v; }
  focus() {}
  get textContent():string { return this.valueText + this.children.map(c=>c.textContent).join(''); }
}
const document = {createElement:(tag:string)=>new Node(tag), createTextNode:(s:string)=>new Node('#text',s), querySelector:()=>null, createDocumentFragment:()=>new Node()};
// Chat text goes through the real markdown renderer, which builds nodes on the global document.
(globalThis as any).document = document;
const { codeRefFor, createRefLabels, linkPaths, renderMarkdown, retitleTicket } = await import(new URL('../src/web/markdown.js', import.meta.url).href);
const { linkPrRefs } = await import(new URL('../src/web/pr-ref.js', import.meta.url).href);
let payload:any = {messages:[{id:1,author:'@other',at:'now',body}],ticket_refs:structuredClone(refs)};
const pending: (()=>void)[]=[];
const context = vm.createContext({codeRefFor,createRefLabels,linkPaths,renderMarkdown,retitleTicket,linkPrRefs,contextReadAbort:new AbortController(),document, console, location:{hash:'#/conversations/C-1'}, S:{me:'manu'},
  api:async()=>structuredClone(payload), when:()=>'', keepDraft:()=>()=>{}, chatDraft:()=>({}), watchDraft:()=>{}, imageTray:()=>({strip:new Node(),count:()=>0}),
  setInterval:(fn:()=>void)=>{pending.push(fn);return 1;}, clearInterval:()=>{}, refresh:()=>{}, sendsOnEnter:()=>false });
const script = inline;
vm.runInContext(script.slice(script.indexOf('function el('),script.indexOf('async function api(')) +
 script.slice(script.indexOf('const hrefFor'),script.indexOf('/** Pending files')) +
 script.slice(script.indexOf('function chatPane('),script.indexOf('// ── team member')) +
 script.slice(script.indexOf('function sideChat('),script.indexOf('/** A decision someone')),context);
const links = (n:any):any[] => [ ...(n.tag==='a'?[n]:[]), ...n.children.flatMap(links) ];
const result = vm.runInContext('richText('+JSON.stringify(body)+','+JSON.stringify(refs)+')',context);
assert.equal(links(result).filter(n=>n.attrs.href===`#/tickets/T-${id}`).length,2);
assert.equal(links(result)[0].textContent, `T-${id} ticket titles`);
assert.equal(links(result)[0].attrs.title, `T-${id} Readable full ticket title`);
assert.equal(links(result).find(n=>n.attrs.href==='#/tickets/T-9999').textContent,'T-9999');
assert.equal(links(result).find(n=>n.attrs.href===`#/tickets/T-${literal}`).children.every((n:any)=>n.tag==='#text'),true);
assert.equal(links(vm.runInContext('linkify('+JSON.stringify(`T-${id}`)+')',context))[0].textContent,`T-${id}`);
assert.equal(links(vm.runInContext('richText('+JSON.stringify(`T-${id}suffix`)+','+JSON.stringify(refs)+')',context))[0].textContent,`T-${id}`);
const pane=vm.runInContext("chatPane('C-1',async()=>{},'conv:C-1')",context);
await pane.load(); assert.match(pane.node.textContent,/ticket titles/);
payload.ticket_refs[`T-${id}`].short='new label'; await pane.load(); assert.match(pane.node.textContent,/new label/);
payload.messages=[{id:2,author:'@other',at:'now',body:`New T-${id}`}]; await pane.load(); assert.match(pane.node.textContent,/New T-1 new label/);
delete payload.ticket_refs[`T-${id}`]; await pane.load(); assert.doesNotMatch(pane.node.textContent,/new label/);
payload={messages:[{id:1,body:'request'}, {id:2,author:'@other',body:`Side T-${id}`}],ticket_refs:refs};
const side=vm.runInContext("sideChat({side_chat:'C-1',from:'@other',to:'@manu'})",context);
await new Promise(r=>setImmediate(r)); assert.match(side.textContent,/ticket titles/);
payload.ticket_refs= {[`T-${id}`]:{short:'side update',title:'updated'}};
await pending[0](); await new Promise(r=>setImmediate(r)); assert.match(side.textContent,/side update/);
console.log('PASS actual renderer/panes: native anchors, literal text, original href, missing metadata, chat-only enrichment, title-only and new-message refresh');

const port = Number(process.env.HARNESS_T108_PORT || (process.argv.includes('--serve') ? 18708 : 0));
const server = await new Promise<ReturnType<typeof startWeb>>(ready => {
  const app = startWeb(h, { me: 'manu', port, onListening: () => ready(app) });
});
try {
 const url=`${server.url}/api/conversation/C-${conv}`;
 const response=await fetch(url).then(r=>r.json()) as any;
 assert.equal(response.messages[0].body,body); assert.deepEqual(response.ticket_refs,refs);
 h.db.run('UPDATE tickets SET label=? WHERE id=?','changed',id);
 const changed=await fetch(url).then(r=>r.json()) as any;
 assert.equal(changed.messages[0].body,body);assert.equal(changed.ticket_refs[`T-${id}`].short,'changed');
 h.post(conv,by,`New message T-${id}`);
 const fresh=await fetch(url).then(r=>r.json()) as any;
 assert.equal(fresh.messages.at(-1).body,`New message T-${id}`);
 assert.equal(fresh.ticket_refs[`T-${id}`].short,'changed');
 console.log('PASS real HTTP response: unchanged stored bodies, title updates and new posts');
 if(process.argv.includes('--serve')) {
   console.log(`FIXTURE ${server.url}/#/conversations/C-${conv} (throwaway ${home})`);
   await new Promise(()=>{});
 }
} finally {server.close();h.db.raw.close();rmSync(home,{recursive:true,force:true});}
