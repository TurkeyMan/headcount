// Source-level entry behavior against the explicitly supplied T100 composition tree.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
const path=resolve(process.argv[2] || 'src/web/index.html');
const html=readFileSync(path,'utf8');
const start=html.indexOf('async function viewConversations(id) {');
const end=html.indexOf('// ── tickets',start);
assert(start>0&&end>start);
const source=html.slice(start,end);
for(const configured of [false,true]) {
  let reads=0,sidebars=0;
  const make=(tag,attrs,...kids)=>({tag,attrs,kids,append(...items){this.kids.push(...items);}});
  const sandbox={ensureNormalConversationIndex(){},personalConversationIndex:configured?{setSelected(){}}:undefined,
    api:async path=>{assert.equal(path,'conversations');reads++;return [{id:'C-1',title:'Existing chat',kind:'chat',status:'open',messages:2,members:['@human'],tags:[]}];},
    el:make,main:{replaceChildren(){}},shell:{setSidebar(view,list){assert.equal(view,'conversations');assert.equal(list.attrs.class,'list');sidebars++;}}};
  await runInNewContext(source+'\nviewConversations();',sandbox);
  assert.equal(reads,configured?0:1,'legacy fetch only when unconfigured');
  assert.equal(sidebars,configured?0:1,'injected sidebar remains mounted');
}
console.log('PASS D36 ordinary single-home legacy fallback and configured-index sidebar isolation');
