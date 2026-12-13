import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prControl,prChoices,prLinks} from '../src/web/pr-status.js';
import {octicon} from '../src/web/octicons.js';
import {documentModel} from './message-dom-model.js';
const doc=documentModel();
doc.createElementNS=(_ns,name)=>doc.createElement(name);
doc.createDocumentFragment=()=>doc.createElement('fragment');
doc.createTextNode=value=>{const n=doc.createElement('text');n.textContent=value;return n;};
const value={url:'https://github.com/Example/repo/pull/3',number:3,state:'open',age_seconds:12,stale:false};
const event=(type='click')=>({type,prevented:false,preventDefault(){this.prevented=true;},stopPropagation(){}});
test('single PR is a guarded new-tab link with a literal accessible state and age',()=>{
  let current=true;const link=prControl([value],{doc,current:()=>current});
  assert.equal(link.tagName,'A');assert.equal(link.href,value.url);assert.equal(link.target,'_blank');assert.equal(link.rel,'noopener noreferrer');
  assert.match(link.getAttribute('aria-label'),/Open; observed 12 seconds ago/);
  assert.equal(link.querySelectorAll('svg').length,1);assert.equal(link.querySelector('svg').getAttribute('aria-hidden'),'true');
  const active=event();link.dispatchEvent(active);assert.equal(active.prevented,false);
  current=false;for(const type of ['click','auxclick']){const e=event(type);link.dispatchEvent(e);assert.equal(e.prevented,true);}
});
test('ambiguous references produce a chooser button, never a guessed destination',()=>{
  let selected=0;const values=[value,{...value,url:value.url.replace('/3','/4')}];
  const button=prControl(values,{doc,current:()=>true,choose:()=>selected++});assert.equal(button.tagName,'BUTTON');
  assert.equal(button.href,undefined);assert.match(button.getAttribute('aria-label'),/2 declared/);assert.equal(button.getAttribute('aria-haspopup'),'dialog');
  button.dispatchEvent({...event(),currentTarget:button});assert.equal(selected,1);
  const links=prChoices(values,{doc}).querySelectorAll('a');assert.equal(links.length,2);assert.ok(links.every(a=>a.target==='_blank'));
});
test('stale/unknown status stays neutral; draft, merged and failure have explicit labels and SVG cues',()=>{
  const unknown=prControl([{...value,state:'failed',stale:true}],{doc});assert.match(unknown.className,/pr-unknown/);assert.match(unknown.title,/Status unavailable/);assert.equal(unknown.href,value.url);
  for(const [state,label] of [['draft','Draft'],['open','Open'],['merged','Merged'],['failed','CI failed']]) {
    const link=prControl([{...value,state}],{doc});assert.match(link.title,new RegExp(label));assert.match(link.className,new RegExp('pr-'+state));
    assert.equal(link.querySelectorAll('svg').length,state==='failed'?2:1);
  }
});
test('unsafe URLs and arbitrary projected metadata do not reach links or labels',()=>{
  assert.deepEqual(prLinks([{...value,url:'javascript:alert(1)'},{...value,url:value.url+'?secret=x'}]),[]);
  const link=prControl([{...value,error:'secret provider text',head:'private metadata',title:'<script>oops</script>'}],{doc});
  assert.ok(!link.title.includes('secret'));assert.ok(!link.title.includes('<script>'));assert.equal(prControl([],{doc}),null);
});
test('info/waiting use static currentColor SVG geometry without text glyphs or user markup',()=>{
  for(const name of ['info','hourglass']){const icon=octicon(name,doc);assert.equal(icon.tagName,'SVG');assert.equal(icon.getAttribute('viewBox'),'0 0 16 16');assert.equal(icon.getAttribute('fill'),'currentColor');assert.ok(icon.querySelector('path').getAttribute('d'));assert.equal(icon.textContent,'');}
  assert.throws(()=>octicon('__proto__',doc));
});
