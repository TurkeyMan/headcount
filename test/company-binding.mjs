// Actual existing tool calls in two disposable DB homes, synthetic trusted bridge envelopes.
// This does not qualify production auth, management projections or browser mounting.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createCompanyBinding} from '../src/web/company-binding.js';
const root=mkdtempSync(join(tmpdir(),'company-entry-'));process.env.HARNESS_HOME=root;
const {Harness}=await import('../src/harness.ts');const {DB}=await import('../src/db.ts');
const {callTool}=await import('../src/tools.ts');
const companies=[{id:'openwatt',name:'OpenWatt'},{id:'beautifulcode',name:'BeautifulCode'}];
const homes=new Map(),records=[],outcomes=[],contexts=[];let requestId=0,release,hold=false,lostAck=false,binding;
try {
 for(const company of companies){const home=join(root,company.id);mkdirSync(home);const h=new Harness(new DB(join(home,'harness.db')));h.hire({handle:'actor',kind:'human'});homes.set(company.id,h);}
 const request=async({method,path,body})=>{
  if(method==='GET'&&path==='/api/outcomes')return {outcomes:structuredClone(records)};
  const match=/^\/api\/companies\/([^/]+)\/actions$/.exec(path);assert.equal(method,'POST');assert.ok(match);
  const company=match[1],h=homes.get(company);assert.ok(h);
  const origin={company,companyLabel:companies.find(c=>c.id===company).name,registryRevision:'fixture-1',principal:'synthetic-actor',request:String(++requestId)};
  let value,error;try{value=callTool({h,staffId:h.staff('actor').id},body.name,body.args);}catch(e){error=e.message;}
  if(lostAck)throw Error('Synthetic lost acknowledgement after accepted tool');
  if(hold)await new Promise(resolve=>{release=resolve;});
  records.push({...origin,ok:!error,...(error?{error}:{value})});return {origin};
 };
 binding=createCompanyBinding({companies,request,readPaths:['state'],
  read:async company=>({company,value:{me:'actor',staff:homes.get(company).db.all('SELECT handle,name FROM staff')}}),
  onContext:value=>contexts.push(value),onOutcome:value=>outcomes.push(value)});
 assert.equal(contexts[0],null);binding.context.select('openwatt');
 const a=binding.scope({kind:'management',id:'roles'});
 assert.equal((await a.read('state')).me,'actor');await assert.rejects(a.read('accounts'),/Unapproved/);
 await a.tool('position_define',{slug:'same',title:'OpenWatt role'});
 await a.tool('staff_hire',{handle:'same',name:'OpenWatt person',kind:'agent',position:'same'});
 await a.tool('project_define',{slug:'same',name:'OpenWatt project'});
 hold=true;const pending=a.tool('position_define',{slug:'same',title:'Delayed OpenWatt role'});
 await Promise.resolve();await Promise.resolve();binding.context.select('beautifulcode');
 const b=binding.scope({kind:'management',id:'roles'});release();await assert.rejects(pending,/Obsolete/);hold=false;
 assert.equal(outcomes.at(-1).origin.companyId,'openwatt');assert.equal(outcomes.at(-1).status,'success');
 await b.tool('position_define',{slug:'same',title:'BeautifulCode role'});
 await b.tool('staff_hire',{handle:'same',name:'BeautifulCode person',kind:'agent',position:'same'});
 await b.tool('project_define',{slug:'same',name:'BeautifulCode project'});
 assert.equal(homes.get('openwatt').staff('same').name,'OpenWatt person');assert.equal(homes.get('beautifulcode').staff('same').name,'BeautifulCode person');
 assert.equal(homes.get('openwatt').db.get('SELECT id FROM staff WHERE handle=?','same').id,homes.get('beautifulcode').db.get('SELECT id FROM staff WHERE handle=?','same').id);
 assert.equal(homes.get('openwatt').db.get('SELECT title FROM positions WHERE slug=?','same').title,'Delayed OpenWatt role');
 assert.equal(homes.get('beautifulcode').db.get('SELECT title FROM positions WHERE slug=?','same').title,'BeautifulCode role');
 assert.equal(homes.get('openwatt').db.get('SELECT name FROM projects WHERE slug=?','same').name,'OpenWatt project');
 assert.equal(homes.get('beautifulcode').db.get('SELECT name FROM projects WHERE slug=?','same').name,'BeautifulCode project');
 binding.context.select('openwatt');await assert.rejects(a.tool('project_define',{slug:'same',name:'stale'}),/Obsolete/);
 await assert.rejects(binding.scope({kind:'management',id:'roles'}).tool('worker_spawn',{}),/disabled/);
 const recovery=binding.scope({kind:'management',id:'project:same'});lostAck=true;
 await assert.rejects(recovery.tool('project_define',{slug:'same',name:'Accepted without ACK'}),error=>error.code==='OUTCOME_UNKNOWN');
 const dispatched=requestId;lostAck=false;
 await assert.rejects(recovery.tool('project_define',{slug:'same',name:'Do not replay'}),error=>error.code==='OUTCOME_UNKNOWN');
 assert.equal(requestId,dispatched,'unknown acceptance interlocks without replay');
 assert.equal(homes.get('openwatt').db.get('SELECT name FROM projects WHERE slug=?','same').name,'Accepted without ACK');
 assert.match(outcomes.at(-1).message,/OpenWatt.*project_define.*do not resend/);
 assert.deepEqual(binding.tools.observations(),binding.messages.observations(),'one shared adapter ledger for both wrappers');
 assert.throws(()=>binding.context.select('unknown'),/Unknown/);assert.equal(contexts.at(-1),null);
 console.log('PASS selector lifecycle, scoped reads, existing role/staff/project actions, same IDs isolated, delayed origin, ABA and dispatch disabled (synthetic bridge envelopes; actual two DB tool layer)');
} finally {binding?.dispose();for(const h of homes.values())h.db.raw.close();rmSync(root,{recursive:true,force:true});}


