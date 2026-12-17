// Disposable in-process metadata + real ordinary HTTP; no Host, provider or child execution.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { startWeb } from './fixtures/web-authenticated.ts';
import { checkCompany, readCompany, registerCompany, registerExistingCompany } from '../src/company-registration.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = mkdtempSync(join(tmpdir(),'headcount-company-record-'));
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
const fixture = (folder: string, id?: string) => {
  const context = new CompanyContext(join(root,folder),id), h = new Harness(new DB(context));
  h.definePosition({slug:'principal',title:'Principal',can_manage:true});
  h.hire({handle:'owner',kind:'human',position:'principal'});
  h.hire({handle:'other',kind:'human',position:'principal'});
  h.hire({handle:'agent',kind:'agent',position:'principal'});
  seedModelCatalog(h,'claude','claude-opus-5-5');
  h.setStaff('agent',{account:'claude'});
  const by = h.staff('owner').id;
  h.defineProject({slug:'existing',name:'Retained project',by});
  const ticket=h.createTicket({by,title:'Retained ticket',project:'existing'});
  h.queuePrompt(h.staff('agent').id,'Retained queued prompt',{ticket_id:ticket});
  mkdirSync(context.recordsDir); writeFileSync(join(context.recordsDir,'retained.json'),'existing record bytes');
  writeFileSync(context.configPath,JSON.stringify({me:'owner'}));
  return {h,context};
};
const snapshot = (db: DB) => db.all<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('company','sqlite_sequence') ORDER BY name")
  .map(({name})=>[name,db.all(`SELECT * FROM "${name}"`).map(row=>JSON.stringify(row)).sort()]);
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const openWeb = async (h: Harness) => {
  let web!:ReturnType<typeof startWeb>;
  await new Promise<void>(onListening=>{web=startWeb(h,{me:'owner',port:0,onListening});});
  return web;
};

const f = fixture('legacy');
try {
  // Simulate a populated pre-company schema without copying any live DB.
  f.h.db.raw.exec('DROP TABLE company');
  const data = snapshot(f.h.db), context = f.context, env = context.childEnv({OTHER:'unchanged'});
  const config = readFileSync(context.configPath), record = readFileSync(join(context.recordsDir,'retained.json'));
  assert.equal(checkCompany(context),null);
  let web=await openWeb(f.h);
  assert.equal((await fetch(web.url+'/api/state')).status,200);
  assert.equal((await fetch(web.url+'/companies')).status,404);
  await web.close();
  pass('populated legacy DB without company schema still serves ordinary primary; read-only preflight is missing');

  const registered=await registerExistingCompany(context,{name:'Headcount',owner:'owner'});
  assert.equal(registered.id,context.id);assert.match(registered.id,/^home-/);
  assert.equal(registered.home,realpathSync.native(context.home));
  assert.equal(registered.owner_id,f.h.staff('owner').id);assert.equal(registered.owner_handle,'owner');
  assert.deepEqual(snapshot(f.h.db),data);
  assert.equal(f.h.context,context);assert.deepEqual(context.childEnv({OTHER:'unchanged'}),env);
  assert.deepEqual(readFileSync(context.configPath),config);
  assert.deepEqual(readFileSync(join(context.recordsDir,'retained.json')),record);
  assert.deepEqual(await registerExistingCompany(context,{name:'Headcount',owner:'owner'}),registered);
  assert.deepEqual(snapshot(f.h.db),data);
  assert.deepEqual(readCompany(f.h.db),registered);
  pass('in-place registration and identical repeat preserve all existing tables, launch ID/env/paths, config and records');

  web=await openWeb(f.h);
  assert.equal((await fetch(web.url+'/api/state')).status,200);
  assert.equal((await fetch(web.url+'/api/company-management')).status,404);
  await web.close();
  assert.deepEqual(readCompany(f.h.db),registered); // web does not own or close the borrowed DB.
  pass('ordinary default-off startup/HTTP/close work after registration; metadata does not enable a mount');

  f.h.db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const beforeRead=hash(context.dbPath);
  assert.deepEqual(checkCompany(context),registered);
  assert.equal(hash(context.dbPath),beforeRead);
  const raw=new DatabaseSync(context.dbPath,{readOnly:true});
  try {assert.throws(()=>raw.exec('DELETE FROM company'),/readonly/i);} finally {raw.close();}
  pass('company-check reads with readOnly SQLite and leaves database bytes unchanged');

  // This omitted schema would be recreated by DB initialization; rejected preflight must not do so.
  f.h.db.raw.exec('DROP TABLE command_results');
  for(const [column,value] of [['name','Wrong name'],['id','wrong-id'],['home',root],['owner_id',f.h.staff('other').id]] as const) {
    f.h.db.run(`UPDATE company SET ${column}=? WHERE singleton=1`,value);
    f.h.db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');const before=hash(context.dbPath);
    await assert.rejects(registerExistingCompany(context,{name:'Headcount',owner:'owner'}));
    assert.equal(hash(context.dbPath),before);
    assert.equal(f.h.db.get("SELECT 1 FROM sqlite_master WHERE name='command_results'"),undefined);
    f.h.db.run('UPDATE company SET id=?,name=?,home=?,owner_id=? WHERE singleton=1',registered.id,registered.name,registered.home,registered.owner_id);
  }
  pass('different name/id/home/owner deny during read-only preflight before unrelated schema initialization');

  for(const owner of ['missing','agent']) await assert.rejects(registerExistingCompany(context,{name:'Headcount',owner}));
  f.h.db.run("UPDATE staff SET status='retired' WHERE handle='owner'");
  await assert.rejects(registerExistingCompany(context,{name:'Headcount',owner:'owner'}));
  f.h.db.run("UPDATE staff SET status='active' WHERE handle='owner'");
  const race=registerExistingCompany(context,{name:'Headcount',owner:'owner'});
  // Preflight has completed; the awaited module import yields before serialized opening/registration.
  f.h.db.run("UPDATE company SET name='Concurrent registration' WHERE singleton=1");
  await assert.rejects(race,/different metadata/);
  assert.equal(f.h.db.get<{name:string}>('SELECT name FROM company')!.name,'Concurrent registration');
  f.h.db.run("UPDATE company SET name='Headcount' WHERE singleton=1");
  pass('missing/agent/inactive owners deny; concurrent metadata change is rechecked and never overwritten');

  const other=fixture('other','explicit-runtime-id');
  try {
    const existingData=snapshot(other.h.db);
    assert.throws(()=>other.h.db.tx(()=>{registerCompany(other.h.db,{name:'Other',owner:'owner'});throw Error('forced rollback');}),/forced rollback/);
    assert.equal(readCompany(other.h.db),null);assert.deepEqual(snapshot(other.h.db),existingData);
    other.h.db.raw.exec("CREATE TRIGGER reject_company BEFORE INSERT ON company BEGIN SELECT RAISE(ABORT,'synthetic constraint'); END");
    assert.throws(()=>registerCompany(other.h.db,{name:'Other',owner:'owner'}),/synthetic constraint/);
    assert.equal(readCompany(other.h.db),null);
    other.h.db.raw.exec('DROP TRIGGER reject_company');
    const own=registerCompany(other.h.db,{name:'Other',owner:'owner'});
    assert.equal(own.id,'explicit-runtime-id');assert.equal(own.owner_id,registered.owner_id);
    assert.equal(checkCompany(context)!.name,'Headcount');assert.equal(checkCompany(other.context)!.name,'Other');
    pass('transaction rollback/insert failure leave no partial row; same local owner IDs remain DB-local');
  } finally {other.h.db.raw.close();}

  assert.throws(()=>checkCompany(new CompanyContext(context.home,'renamed-id')),/does not match/);
  assert.throws(()=>checkCompany(new CompanyContext(join(root,'absent'))));
  assert.equal(existsSync(join(root,'absent')),false);
  const alias=join(root,'alias');symlinkSync(context.home,alias,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>checkCompany(new CompanyContext(alias,context.id)),/canonical/);
  await assert.rejects(registerExistingCompany(new CompanyContext(alias,context.id),{name:'Headcount',owner:'owner'}),/canonical/);
  assert.deepEqual(checkCompany(context),registered);
  pass('unknown paths are not provisioned; aliases and runtime ID changes reject without rewriting identity');
  console.log(`${groups} company registration groups PASS; retained ${root}`);
} finally {f.h.db.raw.close();}
