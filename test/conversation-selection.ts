import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const text=readFileSync(new URL('../src/web/personal-conversations.js',import.meta.url),'utf8');
const start=text.indexOf('  function setSelected(id) {'),end=text.indexOf('  return { setContext',start);assert.ok(start>0&&end>start);
let draws=0;const older=new Map([['C-1',{title:'Retained older row'}]]),state={selected:null as string|null,older};
const scope:any={state,disposed:false,draw:()=>draws++};runInNewContext(text.slice(start,end),scope);
scope.setSelected('C-2');assert.equal(state.selected,'C-2');assert.equal(draws,1);assert.equal(state.older,older);
scope.setSelected('C-2');assert.equal(draws,1);
for(const invalid of ['',undefined,'elsewhere',123]){scope.setSelected(invalid);assert.equal(state.selected,null);}
scope.disposed=true;const before=draws;scope.setSelected('C-7');assert.equal(state.selected,null);assert.equal(draws,before);
console.log('PASS selected conversation API: canonical IDs/null, retained older rows, same-id draw suppression and disposed guard.');
