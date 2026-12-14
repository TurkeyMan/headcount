// Preserve the actual landed single-home entry while configured shell wiring stays T100-owned.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const start=html.indexOf('async function viewConversations(id) {');
const end=html.indexOf('// ── tickets',start);
assert(start>0&&end>start);
const source=html.slice(start,end);
for(const selected of [undefined,'C-1']) {
  const reads=[],drafts=[],polls=[];let rendered,sidebar;
  const make=(tag,attrs,...kids)=>({tag,attrs,kids,append(...items){this.kids.push(...items);}});
  const conversation={id:'C-1',title:'Existing chat',kind:'chat',status:'open',messages:2,members:['@human'],tags:[],about:[],agenda:null,summary:null};
  const sandbox={id:selected,personalConversationIndex:undefined,ensureNormalConversationIndex(){},api:async path=>{reads.push(path);return path==='conversations'?[conversation]:conversation;},
    el:make,main:{replaceChildren(...nodes){rendered=nodes;}},shell:{setSidebar(_view,node){sidebar=node;}},linkify:value=>value,spendChip:()=>make('span',{}),
    chatPane(id,send,key){drafts.push({id,key});return {node:make('div',{}),async load(){polls.push(id);}};},
    every:load=>{assert.equal(typeof load,'function');polls.push('scheduled');}};
  await runInNewContext(source+'\nviewConversations(id);',sandbox);
  assert.equal(reads[0],'conversations');
  assert(JSON.stringify(sidebar).includes('Existing chat'));
  assert(JSON.stringify(sidebar).includes('#/conversations/new'));
  if(selected) {
    assert.deepEqual(reads,['conversations','conversation/C-1']);
    assert.deepEqual(drafts,[{id:'C-1',key:'conv:C-1'}]);
    assert.deepEqual(polls,['C-1','scheduled']);
  } else {assert.equal(reads.length,1);assert.equal(drafts.length,0);}
}
console.log('PASS landed ordinary conversation index/New link and stable selected composer destination/draft key');
