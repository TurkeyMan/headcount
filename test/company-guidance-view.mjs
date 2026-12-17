// DOM-model lifetime/confirmation tests; real layout is exercised by browser runner.
import assert from 'node:assert/strict';
import {documentModel} from './message-dom-model.js';
import {mountCompanySettings} from '../src/web/company-guidance.js';
import {mountReviewCriteria} from '../src/web/review-criteria.js';
const tick=()=>new Promise(ok=>setImmediate(ok));
const trigger=async(node,type)=>{for(const fn of node.listeners.get(type)||[])await fn({preventDefault(){}});};
function fixture(options={}) {
  const doc=documentModel();doc.createTextNode=text=>{const n=doc.createElement('text');n.textContent=text;return n;};
  const host=doc.createElement('section');doc.body.append(host);
  let active=true;const writes=[];
  const view=mountCompanySettings({host,company:{id:'alpha',name:'Registered Alpha'},read:async()=>({exists:false,company:null,can_edit:true}),
    write:async args=>writes.push(args),isCurrent:()=>active,...options});
  return {host,view,writes,invalidate(){active=false;}};
}
{
  const f=fixture();await tick();const form=f.host.querySelector('form');form.reportValidity=()=>true;
  const name=f.host.querySelector('input[data-company-guidance="name"]'),confirm=f.host.querySelector('input[data-company-guidance="confirm"]');
  name.value='Guidance label';await trigger(form,'submit');assert.equal(f.writes.length,0,'confirmation required even programmatic submit');
  confirm.checked=true;await trigger(form,'submit');assert.deepEqual(f.writes,[{company:{name:'Guidance label',text:''}}]);
  assert.match(f.host.textContent,/Registered Alpha/);f.view.dispose();assert.equal(f.host.children.length,0);
}
{
  let resolve;const f=fixture({read:()=>new Promise(ok=>resolve=ok)});await tick();f.invalidate();
  resolve({exists:true,company:{name:'Late',text:'Secret'},can_edit:true});await tick();assert.equal(f.host.querySelector('form'),null);
}
{
  let resolve;const f=fixture({write:()=>new Promise(ok=>resolve=ok)});await tick();const form=f.host.querySelector('form');form.reportValidity=()=>true;
  f.host.querySelector('input[data-company-guidance="name"]').value='Label';f.host.querySelector('input[data-company-guidance="confirm"]').checked=true;
  const saving=trigger(form,'submit');f.invalidate();f.view.dispose();resolve({saved:true});await saving;assert.equal(f.host.children.length,0);
}
{
  const f=fixture({write:async()=>{throw Error('Outcome unknown');}});await tick();const form=f.host.querySelector('form');form.reportValidity=()=>true;
  f.host.querySelector('input[data-company-guidance="name"]').value='Label';f.host.querySelector('input[data-company-guidance="confirm"]').checked=true;
  await trigger(form,'submit');assert.equal(f.host.querySelector('button').disabled,true);assert.match(f.host.textContent,/nothing was resent/);
}
{
  const f=fixture({read:async()=>{throw Error('Only a manager');}});await tick();assert.equal(f.host.querySelector('form'),null);assert.match(f.host.textContent,/Only a manager/);
}
{
  // T-245: review criteria lists edit, reorder and save in full per scope; invalid ids never reach the tool.
  const doc=documentModel();doc.createTextNode=text=>{const n=doc.createElement('text');n.textContent=text;return n;};
  const host=doc.createElement('section');doc.body.append(host);const writes=[];
  const coreHost=doc.createElement('section');doc.body.append(coreHost);
  const options={isCurrent:()=>true,write:async args=>writes.push(args),
    read:async()=>({company:[{id:'a',text:'First'},{id:'b',text:'Second'}],projects:[{slug:'core',name:'Core',criteria:[]}]})};
  const view=mountReviewCriteria({host,...options});
  const projectView=mountReviewCriteria({host:coreHost,project:'core',...options});
  await tick();
  const company=host.querySelector('form[data-review-criteria="company"]'),core=coreHost.querySelector('form[data-review-criteria="project:core"]');
  assert.ok(company&&core);
  assert.equal(host.querySelector('form[data-review-criteria="project:core"]'),null);
  assert.equal(coreHost.querySelector('form[data-review-criteria="company"]'),null);
  await trigger(company.querySelectorAll('button[data-action="down"]')[0],'click');
  await trigger(company,'submit');
  assert.deepEqual(writes.pop(),{review_criteria:{company:[{id:'b',text:'Second'},{id:'a',text:'First'}]}});
  await trigger(core.querySelector('button[data-action="add"]'),'click');
  const id=core.querySelector('input[data-field="id"]'),text=core.querySelector('textarea[data-field="text"]');
  id.value='Bad Id';await trigger(id,'input');text.value='Tests cover it';await trigger(text,'input');
  await trigger(core,'submit');assert.equal(writes.length,0);assert.match(core.textContent,/needs an id/);
  id.value='tests';await trigger(id,'input');await trigger(core,'submit');
  assert.deepEqual(writes.pop(),{review_criteria:{projects:[{slug:'core',criteria:[{id:'tests',text:'Tests cover it'}]}]}});
  await trigger(company.querySelectorAll('button[data-action="remove"]')[0],'click');await trigger(company,'submit');
  assert.deepEqual(writes.pop(),{review_criteria:{company:[{id:'a',text:'First'}]}});
  view.dispose();projectView.dispose();assert.equal(host.children.length,0);assert.equal(coreHost.children.length,0);
}
console.log('PASS guidance view: first-save confirmation, literal identity, stale load/save/disposal, locked unknown outcome and denied read');
