// DOM-model lifetime/confirmation tests; real layout is exercised by browser runner.
import assert from 'node:assert/strict';
import {documentModel} from './message-dom-model.js';
import {mountCompanySettings} from '../src/web/company-guidance.js';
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
console.log('PASS guidance view: first-save confirmation, literal identity, stale load/save/disposal, locked unknown outcome and denied read');
