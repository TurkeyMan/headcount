// Terminating in-process DB/owned HTTP proof; no Host, provider, child or native run.
import assert from 'node:assert/strict';
import { mkdirSync, linkSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { request as httpRequest } from 'node:http';
import { localCompaniesFixture } from './fixtures/local-companies.ts';
import { openLocalCompanyManagement } from '../src/local-company-management.ts';
import { TOOLS } from '../src/tools.ts';
import { Harness } from '../src/harness.ts';
const f = localCompaniesFixture();
let web: Awaited<ReturnType<typeof f.start>> | undefined, count = 0;
const pass = (name: string) => console.log(`PASS ${++count} ${name}`);
const runtime = () => ['openwatt', 'beautifulcode'].map(id => f.inspect(id, db => ({
  queues: db.all<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND (name='sessions' OR name LIKE 'pending%') ORDER BY name")
    .map(({name}) => [name, db.all(`SELECT * FROM ${name}`)]),
  usage: db.all('SELECT id,usage_json,usage_at FROM accounts ORDER BY id'),
})));
const baselineRuntime = runtime();
const action = async (company: string, name: string, args: unknown, headers: Record<string,string> = {}) => {
  const response = await fetch(`${web!.url}/api/companies/${company}/actions`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: web!.url, ...headers }, body: JSON.stringify({name,args}) });
  return { status: response.status, value: await response.json() };
};
try {
  web = await f.start(false);
  assert.ok(!(await (await fetch(web.url)).text()).includes('<body data-local-companies>'));
  for (const path of ['/companies', '/api/company-management', '/api/companies/openwatt/management/projects', '/api/outcomes'])
    assert.equal((await fetch(web.url + path)).status, 404, path);
  assert.equal((await fetch(web.url + '/api/state')).status, 200);
  await web.close(); web = undefined; pass('default off; reserved company paths deny without primary fallback; primary works');

  const invalid = structuredClone(f.config); invalid.companies[1].home = f.primary.context.home;
  assert.throws(() => openLocalCompanyManagement(f.primary, 'operator', () => invalid), /overlapping|registration/);
  const hardlinkHome = join(f.root, 'hardlink'); mkdirSync(hardlinkHome);
  linkSync(f.primary.context.dbPath, join(hardlinkHome, 'harness.db'));
  invalid.companies[1].home = hardlinkHome;
  assert.throws(() => openLocalCompanyManagement(f.primary, 'operator', () => invalid), /distinct/);
  const failed = structuredClone(f.config); failed.companies[1].operator = 'missing';
  assert.throws(() => openLocalCompanyManagement(f.primary, 'operator', () => failed));
  const file = f.contexts.get('openwatt')!.dbPath, moved = file + '.closed-check';
  assert.ok(!relative(f.root, file).startsWith('..')); renameSync(file, moved); renameSync(moved, file);
  assert.equal(f.primary.staff('operator').status, 'active');
  pass('all roots/DB identities validate first; primary alias and hardlink reject; partial startup closes owned handles');

  web = await f.start();
  assert.match(await (await fetch(web.url)).text(), /<\/head>\s*<body data-local-companies>/);
  assert.match(await (await fetch(web.url + '/companies')).text(), /<\/head>\s*<body data-company-management>/);
  const bootstrap = await (await fetch(web.url + '/api/company-management')).json();
  assert.deepEqual(bootstrap.companies, [{id:'openwatt',name:'OpenWatt'},{id:'beautifulcode',name:'BeautifulCode'}]);
  assert.ok(!JSON.stringify(bootstrap).includes(f.root)); assert.ok(!JSON.stringify(bootstrap).includes('operator'));
  const ids = ['openwatt','beautifulcode'].map(id => f.inspect(id, db => db.get<{id:number}>('SELECT id FROM projects WHERE slug=?','same')!.id));
  assert.equal(ids[0], ids[1]); pass('same listener serves safe company bootstrap and separate management page; colliding IDs retained');

  const saved = await action('openwatt','project_define',{slug:'new-project',name:'Created OpenWatt'});
  assert.equal(saved.status,200); assert.equal(saved.value.origin.company,'openwatt');
  assert.equal((await action('beautifulcode','project_define',{slug:'new-project',name:'Created BeautifulCode'})).status,200);
  assert.equal((await action('openwatt','project_define',{slug:'new-project',name:'Edited OpenWatt'})).status,200);
  assert.equal(f.inspect('openwatt',db=>db.get<{name:string}>('SELECT name FROM projects WHERE slug=?','new-project')!.name),'Edited OpenWatt');
  assert.equal(f.inspect('beautifulcode',db=>db.get<{name:string}>('SELECT name FROM projects WHERE slug=?','new-project')!.name),'Created BeautifulCode');
  assert.equal(f.primary.db.get('SELECT id FROM projects WHERE slug=?','new-project'),undefined);
  pass('project create/edit uses selected company only, with exact configured target/field grants');

  const original = f.config.companies[0].writes; f.config.companies[0].writes=[]; f.save();
  assert.equal((await action('openwatt','project_define',{slug:'new-project',name:'REVOKED'})).status,403);
  const hidden = await (await fetch(web.url+'/api/outcomes')).json();
  assert.ok(!hidden.outcomes.some((o: any)=>o.request===saved.value.origin.request));
  f.config.companies[0].writes=original; f.save();
  const restored = await (await fetch(web.url+'/api/outcomes')).json();
  assert.ok(restored.outcomes.some((o: any)=>o.request===saved.value.origin.request&&o.company==='openwatt'&&o.value.status==='completed'));
  f.config.companies[0].reads=[]; f.save();
  assert.equal((await fetch(web.url+'/api/companies/openwatt/management/projects')).status,403);
  f.config.companies[0].reads=['state','positions','projects']; f.save();
  pass('file policies reload per write/read/outcome; revocation hides original-company results and restores without replay');

  // Normal project inbox records remain durable, without scheduling any secondary runtime.
  for (const id of ['openwatt','beautifulcode']) f.inspect(id, db => {
    const h = new Harness(db), agent = h.hire({handle:'subscriber',kind:'agent',position:'manager'});
    h.subscribe(agent.id,'project','same');
    h.defineProject({slug:'same',lead:agent.handle,by:h.staff('operator').id});
  });
  const inbox = (id: string) => f.inspect(id, db => ({
    events:db.all("SELECT * FROM events WHERE type='project.status' ORDER BY id"),
    notices:db.all('SELECT n.* FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type=? ORDER BY n.id','project.status'),
  }));
  const otherInbox = inbox('beautifulcode'), primaryInbox = f.primary.db.all("SELECT * FROM events WHERE type='project.status'");
  const ownBefore = inbox('openwatt');
  f.config.companies[0].writes.forEach(grant => grant.relatedStaff.push('subscriber')); f.save();
  assert.equal((await action('openwatt','project_define',{slug:'same',health:'red',now:'Owned project update'})).status,200);
  const ownAfter = inbox('openwatt');
  assert.equal(ownAfter.events.length,ownBefore.events.length+1);
  assert.equal(ownAfter.notices.length,ownBefore.notices.length+1);
  const notice = ownAfter.notices.at(-1)! as {staff_id:number;delivered_at:string|null};
  assert.equal(notice.staff_id,f.inspect('openwatt',db=>db.get<{id:number}>('SELECT id FROM staff WHERE handle=?','subscriber')!.id));
  assert.equal(notice.delivered_at,null);
  assert.deepEqual(inbox('beautifulcode'),otherInbox);
  assert.deepEqual(f.primary.db.all("SELECT * FROM events WHERE type='project.status'"),primaryInbox);
  assert.deepEqual(runtime(),baselineRuntime);
  pass('agent lead/subscriber receives owning-company event and notice only; no session/prompt queue or usage changes');

  let handlerCalls=0;
  const kb = ['knowledge_query','kb_read','kb_write','kb_history','kb_archive'].map(name=>{const d=TOOLS.find(t=>t.name===name)!;return {d,run:d.run};});
  try { for(const {d} of kb)d.run=()=>{handlerCalls++;throw Error('unreachable');};
    for(const name of [...kb.map(({d})=>d.name),'session_input','staff_hire','host_restart'])assert.equal((await action('openwatt',name,{})).status,403,name);
  } finally {for(const {d,run} of kb)d.run=run;}
  assert.equal(handlerCalls,0);
  assert.equal((await action('unknown','project_define',{slug:'same',name:'WRONG'})).status,403);
  for(const path of ['/api/companies/openwatt/tickets','/api/companies/openwatt/events','/api/companies/openwatt/api/tool/project_define','/api/outcomes/extra'])
    assert.ok([403,404].includes((await fetch(web.url+path)).status),path);
  assert.equal((await action('openwatt','project_define',{slug:'same',name:'WRONG'},{origin:'http://example.invalid'})).status,403);
  const forgedHost=await new Promise<number|undefined>((resolve,reject)=>{
    const request=httpRequest(web!.url+'/api/company-management',{headers:{host:'example.invalid'}},response=>{
      response.resume();resolve(response.statusCode);
    });request.on('error',reject);request.end();
  });
  assert.equal(forgedHost,403);
  const primaryChange=await fetch(web.url+'/api/tool/project_define',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({slug:'same',name:'Legacy primary'})});
  assert.equal(primaryChange.status,200);assert.equal(f.primary.project('same').name,'Legacy primary');
  assert.equal(f.inspect('openwatt',db=>db.get<{name:string}>('SELECT name FROM projects WHERE slug=?','same')!.name),'openwatt project');
  assert.deepEqual(runtime(),baselineRuntime);
  pass('strict denial has no runtime/queue/usage effects; forged/legacy paths cannot select secondary via primary');

  writeFileSync(f.configPath,'{}');assert.equal((await fetch(web.url+'/api/company-management')).status,403);f.save();
  await web.close();web=await f.start(false);
  assert.equal((await fetch(web.url+'/api/companies/openwatt/management/projects')).status,404);
  await web.close();web=await f.start();
  assert.equal(f.inspect('openwatt',db=>db.get<{name:string}>('SELECT name FROM projects WHERE slug=?','new-project')!.name),'Edited OpenWatt');
  assert.deepEqual(runtime(),baselineRuntime);
  pass('disable/re-enable reuses Serve close and preserves committed rows; malformed policy fails closed');

  let entered!:()=>void,release!:()=>void,settled=false,closed=false;
  const admitted=new Promise<void>(resolve=>{entered=resolve;}),hold=new Promise<void>(resolve=>{release=resolve;});
  const actual=web.mount!.handle.bind(web.mount);
  // Test-only asynchronous application delay: a disconnected socket alone must not close DBs.
  web.mount!.handle=async(req,res,origin)=>{entered();await hold;try{return await actual(req,res,origin);}finally{settled=true;}};
  const abort=new AbortController(),disconnected=fetch(web.url+'/api/companies/openwatt/management/projects',{signal:abort.signal});
  await admitted;abort.abort();await assert.rejects(disconnected);
  const draining=web.close().then(()=>{closed=true;});
  try {await new Promise(resolve=>setTimeout(resolve,30));assert.equal(closed,false);}
  finally {release();await draining;web=undefined;}
  assert.equal(settled,true);assert.equal(closed,true);
  pass('Serve shutdown waits admitted application settlement after client disconnect before owned DB close');

  const factory=readFileSync(new URL('../src/local-company-management.ts',import.meta.url),'utf8');
  assert.ok(!/from ['"].*(?:host\.ts|accounts\.ts|company-application\.ts|provider-entry\.ts)/.test(factory));
  assert.ok(!/new Host|setInterval|refreshAccounts|queuePrompt/.test(factory));
  console.log(`${count} local Serve company groups PASS; retained ${f.root}`);
} finally { await web?.close(); f.primary.db.raw.close(); }
