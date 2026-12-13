import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const home = mkdtempSync(join(tmpdir(),'t7-cache-cost-api-'));
process.env.HARNESS_HOME=home;
const {Harness}=await import('../src/harness.ts');
const {startWeb}=await import('../src/web.ts');
const records=await import('../src/records.ts');
const h=new Harness();
seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
h.definePosition({slug:'manager',title:'Manager',can_manage:true});
h.hire({handle:'tester',kind:'human',position:'manager'});
h.hire({handle:'agent',kind:'agent',position:'manager'});
const sid=h.queuePrompt(h.staff('agent').id,'fixture');
h.db.run("UPDATE sessions SET status='idle',runtime='codex',model='gpt-6.1-sol',sdk_session_id='fixture',prompt=NULL,switch_json=? WHERE id=?",
  JSON.stringify({pending:{model:'gpt-6-sol'},handover:{model:'gpt-6-astra'},from_session:42,to_session:43}),sid);
records.appendClaude(sid,'prior-segment',[{type:'user',uuid:'fixture-user',message:{role:'user',content:'Synthetic prior-runtime record'}}]);
h.recordTurn(h.session(sid),{cost_usd:null,tokens_in:1000000,cache_read:2000000,tokens_out:100000,cache_write:0},[]);
const port=await new Promise<number>((resolve,reject)=>{
  const probe=createServer();probe.once('error',reject);probe.listen(0,'127.0.0.1',()=>{
    const address=probe.address();assert.ok(address&&typeof address!=='string');const value=address.port;probe.close(()=>resolve(value));
  });
});
const web=startWeb(h,{me:'tester',port});
try {
  const get=async(path:string)=>{const r=await fetch(web.url+'/api/'+path);assert.equal(r.status,200);return r.json();};
  const staff=await get('staff/agent'),session=await get(`session/S-${sid}`);
  assert.ok(!Object.hasOwn(staff.sessions[0], 'progress'));
  assert.ok(!Object.hasOwn(staff.sessions[0], 'home'));
  assert.deepEqual(session,{...staff.sessions[0],home:null,progress:null});
  assert.deepEqual(session.switching,{pending:{model:'gpt-6-sol',account:null},handover:{model:'gpt-6-astra',account:null},from:'S-42',to:'S-43'});
  assert.ok(session.record_bytes>0);
  assert.equal(session.cache.cache_read,2000000);assert.equal(session.cache.scope,'turn aggregate');
  assert.equal(session.resumable,'resumable');assert.equal(session.spend.api_estimate.usd,3.2);assert.equal(session.spend.cost_usd,null);
  assert.ok(Array.isArray(await get(`session/S-${sid}/log`)));
  const record=await get(`session/S-${sid}/record`);assert.ok(record.total>0&&record.entries.length>0);
  const agentId=h.staff('agent').id;
  const {event}=h.statusUpdate({by:agentId,session_id:sid,text:'Checking the session API'});
  const {created_at:at}=h.db.get<{created_at:string}>('SELECT created_at FROM events WHERE id=?',event)!;
  const recordedHome=join(home,'homes','S-42-agent');
  h.db.run('UPDATE sessions SET home_dir=? WHERE id=?',recordedHome,sid);
  assert.deepEqual(await get(`session/S-${sid}`),{
    ...staff.sessions[0],home:recordedHome,progress:{summary:'@agent: Checking the session API',at},
  });
  assert.deepEqual((await get('staff/agent')).sessions,staff.sessions);
  h.protectBroadcastRecord(sid,agentId);
  const privateSession=await get(`session/S-${sid}`);
  assert.equal(privateSession.private_record,true);
  assert.equal(privateSession.progress,null);
  assert.equal(privateSession.home,null);
  h.db.run("UPDATE sessions SET private_broadcast=0,status='done',keep_home=0 WHERE id=?",sid);
  assert.equal((await get(`session/S-${sid}`)).home,null);
  h.db.run('UPDATE sessions SET keep_home=1 WHERE id=?',sid);
  assert.equal((await get(`session/S-${sid}`)).home,recordedHome);
  console.log('PASS combined real HTTP: shared session fields, detail-only authorized progress and home, switching, records, cache, resumability and cost');
} finally {web.close();await new Promise(resolve=>setTimeout(resolve,100));h.db.raw.close();rmSync(home,{recursive:true,force:true});}
