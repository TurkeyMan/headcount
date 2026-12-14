// Deterministic read-lifetime checks. This DOM double does not prove browser layout/input.
import assert from 'node:assert/strict';
class Node {
  constructor(tag = '#text', text = '') { this.tagName = tag; this.children = []; this.text = text; this.listeners = {}; this.scrollTop = 0; }
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return this.text + this.children.map(n=>n.textContent).join(''); }
  append(...nodes) { for (let n of nodes) { if (typeof n === 'string') n = new Node('#text',n); n.parent = this; this.children.push(n); } }
  replaceChildren(...nodes) { this.text = ''; this.children = []; this.append(...nodes); }
  setAttribute(key,value) { this[key] = value; }
  addEventListener(key, fn) { this.listeners[key] = fn; }
  remove() { this.parent.children = this.parent.children.filter(n=>n!==this); }
  click() { this.listeners.click?.(); }
}
globalThis.document = {createElement:tag=>new Node(tag), createDocumentFragment:()=>new Node('#fragment')};
const timers = new Set();
globalThis.setInterval = fn => { timers.add(fn); return fn; };
globalThis.clearInterval = fn => timers.delete(fn);
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const { mountMemberActivity } = await import('../src/web/member-activity.js');
const host = new Node('host'), composer = new Node('textarea'); composer.value = 'draft kept';
const parent = new AbortController(), reads = [];
let current = true;
const origin = {home:'injected-A', company:'company-A'};
const mount = mountMemberActivity({host, handle:'worker', origin, signal:parent.signal, isCurrent:()=>current,
  read:(source,path,signal)=>new Promise((resolve,reject)=>reads.push({source,path,signal,resolve,reject}))});
const page = (text, older = null) => ({member:'worker',current:{ref:'T-1',short:'Current work',status:'in_progress',now:text},events:[{id:10,type:'worker.progress',at:'2026-12-12T08:00:00Z',summary:text,refs:[]}],older});
assert.equal(reads.length,1); assert.equal(timers.size,1);
origin.company = 'changed'; assert.equal(reads[0].source.company,'company-A');
mount.setVisible(false); assert.equal(reads[0].signal.aborted,true); assert.equal(timers.size,0);
reads[0].resolve(page('STALE-HIDDEN')); await tick(); assert.ok(!host.textContent.includes('STALE-HIDDEN'));
mount.setVisible(true); assert.equal(reads.length,2);
reads[1].resolve(page('<img src=x onerror=alert(1)> literal',5)); await tick();
assert.ok(host.textContent.includes('<img')); assert.ok(!JSON.stringify(host.children, (key,v)=>key==='parent'?undefined:v).includes('"tagName":"img"'));
const [region] = host.children, controls = region.children.at(-1), [latest,older,note] = controls.children;
older.click(); assert.match(reads[2].path,/before=5$/);
mount.setVisible(false); reads[2].reject(new Error('STALE-HIDDEN-ERROR')); await tick(); assert.ok(!note.textContent.includes('STALE-HIDDEN-ERROR'));
mount.setVisible(true); reads[3].resolve(page('resumed',5)); await tick();
for (const fn of timers) fn(); assert.equal(reads.length,5);
current = false; reads[4].resolve(page('STALE-COMPANY')); await tick(); assert.ok(!host.textContent.includes('STALE-COMPANY'));
current = true; mount.setVisible(false); mount.setVisible(true);
const final = reads.at(-1); parent.abort(); assert.equal(final.signal.aborted,true); assert.equal(timers.size,0);
final.resolve(page('STALE-DISPOSED')); await tick(); assert.equal(host.children.length,0);
mount.setVisible(true); mount.dispose(); assert.equal(timers.size,0); assert.equal(composer.value,'draft kept');
// Same-epoch out-of-order success cannot overwrite the newest cursor request.
const h2 = new Node('host'), r2=[];
const m2=mountMemberActivity({host:h2,handle:'worker',origin:{home:'B'},read:(o,p,s)=>new Promise(resolve=>r2.push({resolve,p,s}))});
r2[0].resolve(page('first',5)); await tick();
const buttons=h2.children[0].children.at(-1).children;
buttons[1].click(); buttons[1].click(); assert.equal(r2[1].s.aborted,true);
r2[2].resolve(page('new cursor')); await tick(); r2[1].resolve(page('STALE-OVERLAP')); await tick();
assert.ok(h2.textContent.includes('new cursor')); assert.ok(!h2.textContent.includes('STALE-OVERLAP'));
m2.dispose(); assert.equal(timers.size,0);
// A substring is not a linked reference: retain the short authorized link alongside plain longer text.
const collisionHost=new Node('host'),collisionReads=[];
const collisionMount=mountMemberActivity({host:collisionHost,handle:'worker',read:()=>new Promise(resolve=>collisionReads.push(resolve))});
function descendants(node){return [node,...node.children.flatMap(descendants)];}
const collisions=[['T-70','T-7'],['T-7','T-70'],['C-70','C-7'],['kb:alpha','kb:a'],['@riley-team','@riley'],['D-70','D-7']];
for(let i=0;i<collisions.length;i++){
  if(i)for(const fn of timers)fn();
  const [mentioned,allowed]=collisions[i];
  collisionReads[i]({member:'worker',current:null,older:null,events:[{id:i+1,at:'2026-12-13T00:00:00Z',summary:'Checking '+mentioned,refs:[allowed]}]});await tick();
  const anchors=descendants(collisionHost).filter(n=>n.tagName==='a');assert.equal(anchors.length,1);assert.equal(anchors[0].textContent,allowed);
  assert.ok(collisionHost.textContent.includes('Checking '+mentioned+' '+allowed));
}
collisionMount.dispose();assert.equal(timers.size,0);
console.log('PASS activity lifecycle: immutable origin, hide/resume, stale success/error, company guard, parent abort/dispose, out-of-order requests, literal text and exact reference-prefix collisions');
