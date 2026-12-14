// Actual latest-preview function; DOM double verifies literal text and authorized refs, not browser layout.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
class Node {
  constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.text='';}
  append(...nodes){for(const n of nodes.flat(Infinity)){if(n!=null)this.children.push(n);}}
  replaceChildren(...nodes){this.children=[];this.text='';this.append(...nodes);}
  set textContent(v){this.text=v;this.children=[];}get textContent(){return this.text+this.children.map(n=>typeof n==='string'?n:n.textContent).join('');}
  get lastElementChild(){return this.children.at(-1);}
}
const el=(tag,attrs={},...children)=>{const n=new Node(tag);Object.assign(n,attrs);n.append(...children);return n;};
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('function workerProgressLine('),html.indexOf('async function viewStaff('));
const create=new Function('el','ago','hrefFor',source+';return workerProgressLine;')(el,()=> 'just now',ref=>'#/tickets/'+ref);
const preview=create(true),entry={summary:'Checking <script>literal</script> and T-999',refs:['T-7'],at:'2026-12-13T00:00:00Z'};
preview.update(entry,[entry]);
assert.equal(preview.node.hidden,false);assert.match(preview.node.textContent,/Latest update Checking <script>literal<\/script> and T-999 T-7/);
function all(node){return [node,...node.children.filter(n=>typeof n!=='string').flatMap(all)];}
let anchors=all(preview.node).filter(n=>n.tag==='a');assert.equal(anchors.length,2);assert.ok(anchors.every(n=>n.textContent==='T-7'));
assert.ok(!all(preview.node).some(n=>n.tag==='script'));
const copy=preview.node.children[0].children[0].children.at(-1),first=copy.children[1];preview.update(entry,[entry]);assert.equal(copy.children[1],first);
preview.update({summary:'T-8 now: complete',refs:['T-8'],at:entry.at},[]);anchors=all(preview.node).filter(n=>n.tag==='a');assert.equal(anchors.length,1);assert.equal(anchors[0].textContent,'T-8');
for(const [mentioned,allowed] of [['T-70','T-7'],['T-7','T-70'],['C-70','C-7'],['kb:alpha','kb:a']]){
  const collision={summary:'Checking '+mentioned,refs:[allowed],at:entry.at};preview.update(collision,[collision]);
  anchors=all(preview.node).filter(n=>n.tag==='a');assert.equal(anchors.length,2);
  assert.ok(anchors.every(n=>n.textContent===allowed));assert.ok(preview.node.textContent.includes('Checking '+mentioned+' '+allowed));
}
preview.update({summary:'Checking T-70',refs:['T-7','T-70','T-7'],at:entry.at},[]);
anchors=all(preview.node).filter(n=>n.tag==='a');assert.deepEqual(anchors.map(n=>n.textContent),['T-70','T-7']);
preview.update(null);assert.equal(preview.node.hidden,true);
console.log('PASS actual latest/history preview: terse literal text, exact allowlisted refs despite prefix collisions, unchanged identity, update/clear; no browser claim');
