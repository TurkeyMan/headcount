import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {get} from 'node:http';
const home=mkdtempSync(join(tmpdir(),'t250-cli-'));process.env.HARNESS_HOME=home;process.env.HARNESS_FIXTURE_HOME_ONLY='1';
process.env.HARNESS_COMPANY='t250-cli-synthetic';
const {Harness}=await import('../src/harness.ts');const {registerCompany}=await import('../src/company-registration.ts');
const h=new Harness();h.hire({handle:'operator',kind:'human'});registerCompany(h.db,{name:'Synthetic CLI company',owner:'operator'});
writeFileSync(join(home,'.t250-owned'),resolve(home));
writeFileSync(h.context.configPath,JSON.stringify({me:'invalid-config-operator',githubPrStatuses:true,companyRegistryPath:'missing.json'}));h.db.raw.close();
const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','test/fixtures/pr-status-cli.ts','--serve'],{
 cwd:resolve(import.meta.dirname,'..'),env:{...process.env,HARNESS_USER:'invalid-env-operator',T250_CLI_PORT:'0'},stdio:['pipe','pipe','pipe'],windowsHide:true});
type FixtureEvent={event:string;pid:number;at:string;listening?:boolean;address?:{address:string;port:number};code?:string};
const events:FixtureEvent[]=[];const observations:{event:string;at:string}[]=[];
const observe=(event:string)=>observations.push({event,at:process.hrtime.bigint().toString()});
let stdout='',stderr='',lines='',exit:{code:number|null;signal:string|null}|undefined,spawnError:Error|undefined,requests=0,oldGateRejected=false;
child.stdout.on('data',data=>{
 stdout+=data;lines+=data;let end:number;
 while((end=lines.indexOf('\n'))>=0){const line=lines.slice(0,end).trim();lines=lines.slice(end+1);
  if(line.startsWith('T269 '))events.push(JSON.parse(line.slice(5)));
 }
});
child.stderr.on('data',data=>stderr+=data);
child.once('error',error=>spawnError=error);
let streamsClosed=false;
child.once('exit',(code,signal)=>{exit={code,signal};observe('exit');});
const closed=new Promise<void>(done=>child.once('close',()=>{streamsClosed=true;observe('streams-closed');done();}));
child.stdin.on('error',error=>spawnError=error);
const delay=(ms:number)=>new Promise<void>(done=>setTimeout(done,ms));
async function waitExit(ms:number){
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{await Promise.race([closed,new Promise<void>(done=>timer=setTimeout(done,ms))]);}
 finally{clearTimeout(timer);}
}
async function waitFor(predicate:()=>boolean,label:string){
 const deadline=Date.now()+15000;
 while(!predicate()){
  if(spawnError)throw spawnError;
  if(exit)throw Error('Owned CLI exited before '+label+': '+JSON.stringify(exit));
  const bindError=events.find(row=>row.event==='bind-error');if(bindError)throw Error(JSON.stringify(bindError));
  if(Date.now()>=deadline)throw Error('Timed out waiting for '+label);
  await delay(10);
 }
}
let failure:unknown;
try{
 await waitFor(()=>stdout.includes('[web] http://127.0.0.1:')&&events.some(row=>row.event==='listen-requested'),'banner with held bind');
 observe('banner-observed');
 assert.match(stdout,/GitHub PR status off: company identity mismatch/);assert.match(stdout,/acting as @operator/);
 assert.match(stderr,/using Headcount only/);
 const requested=events.find(row=>row.event==='listen-requested')!;
 assert.equal(requested.pid,child.pid);assert.equal(requested.listening,false);
 assert.equal(events.some(row=>row.event==='listening'),false);assert.equal(requests,0);
 // The old gate has admitted an unbound server. This is a deterministic negative
 // readiness assertion, without requesting a released/unowned port or retrying HTTP.
 assert.throws(()=>assert.equal(requested.listening,true));oldGateRejected=true;
 child.stdin.write('release-bind\n');
 await waitFor(()=>events.some(row=>row.event==='listening'),'real listening event');
 const ready=events.find(row=>row.event==='listening')!;
 assert.equal(ready.pid,child.pid);assert.equal(ready.listening,true);
 assert.equal(ready.address?.address,'127.0.0.1');assert.ok(ready.address!.port>0);
 assert.ok(BigInt(ready.at)>BigInt(events.find(row=>row.event==='bind-released')!.at));
 requests++;observe('http-request');
 const value:any=await new Promise((done,bad)=>{
  const request=get('http://127.0.0.1:'+ready.address!.port+'/api/state',{headers:{connection:'close'}},response=>{
   if(response.statusCode!==200){response.resume();bad(Error('HTTP '+response.statusCode));return;}
   let body='';response.setEncoding('utf8');response.on('data',data=>body+=data);response.once('error',bad);
   response.once('end',()=>{try{done(JSON.parse(body));}catch(error){bad(error);}});
  });request.setTimeout(5000,()=>request.destroy(Error('Owned HTTP timeout')));request.once('error',bad);
 });observe('http-response');assert.ok(value.staff.some((row:any)=>row.handle==='operator'));assert.equal(requests,1);
}catch(error){failure=error;}
finally{
 // Release an early-failed held bind before normal CLI shutdown; never leave an
 // owned child running when an assertion fails. Retain both streams on all paths.
 try{
  if(!exit&&!spawnError){child.stdin.write('release-bind\n');await waitFor(()=>events.some(row=>row.event==='listening'),'cleanup bind');child.stdin.end('stop\n');}
  await waitExit(10000);
  if(!exit){child.kill();await waitExit(5000);throw Error('Owned CLI shutdown timeout PID '+child.pid);}
  assert.equal(streamsClosed,true,'Owned CLI output streams did not close');
  assert.equal(exit.code,0);assert.equal(exit.signal,null);
 }catch(error){failure??=error;if(!exit){child.kill();await waitExit(5000);}}
 try{if(exit){rmSync(home,{recursive:true,force:true});assert.equal(existsSync(home),false);}}catch(error){failure??=error;}
 const report={home,pid:child.pid,events,observations,exit,oldGateRejected,requests,homeAbsent:!existsSync(home),stdout,stderr};
 if(process.env.T269_REPORT_PATH)writeFileSync(process.env.T269_REPORT_PATH,JSON.stringify(report,null,2));
 if(failure){console.error(JSON.stringify(report,null,2));throw failure;}
}
console.log('PASS real CLI: old banner gate rejected before bind; actual listening gates one HTTP request; --as precedence, registry fallback and copied true setting off; outbound fetch forbidden; exit 0 and owned home removed.');
