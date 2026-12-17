import assert from 'node:assert/strict';
import {createPrFixture} from './fixtures/pr-status-server.ts';
const fixture=await createPrFixture();
try {
  const state=async()=>fetch(fixture.url+'/api/state',{headers:{connection:'close'}}).then(r=>r.json()) as Promise<any>;
  await state();await new Promise(resolve=>setImmediate(resolve));const value=await state();
  for(const name of ['draft','open','failed','merged','unknown']) {
    const row=value.staff.find((p:any)=>p.handle===name);assert.equal(row.pr_links[0].state,name);assert.equal(row.pr_links[0].stale,name==='unknown');
    assert.deepEqual(Object.keys(row.pr_links[0]).sort(),['age_seconds','label','number','stale','state','url']);
  }
  const multiple=value.staff.find((p:any)=>p.handle==='multiple');assert.equal(multiple.pr_links.length,2);
  const human=value.staff.find((p:any)=>p.handle==='human');assert.equal(human.pr_links.length,0);
  assert.ok(!JSON.stringify(value).includes('private details stay hidden'));
  const before=fixture.observations();await state();await state();assert.equal(fixture.observations(),before);
  fixture.set('open','merged');await state();await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await state()).staff.find((p:any)=>p.handle==='open').pr_links[0].state,'merged');
  for(const asset of ['pr-status.js','octicons.js']){const r=await fetch(fixture.url+'/assets/'+asset,{headers:{connection:'close'}});assert.equal(r.status,200);assert.match(r.headers.get('content-type')||'',/javascript/);}
  console.log('PASS actual state projection/status refresh/dedup, safe field envelope, ambiguity and served UI assets');
}finally{await fixture.dispose();}
const disabled=await createPrFixture('fixture-disabled',false);
try {
  const value=await fetch(disabled.url+'/api/state',{headers:{connection:'close'}}).then(r=>r.json()) as any;
  assert.equal(disabled.observations(),0);assert.ok(value.staff.flatMap((p:any)=>p.pr_links).every((p:any)=>p.state==='unknown'&&p.stale));
  assert.ok(value.staff.some((p:any)=>p.pr_links.length));console.log('PASS ordinary default has neutral usable declared links and zero observation calls');
}finally{await disabled.dispose();}
