import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {get} from 'node:http';
const home=mkdtempSync(join(tmpdir(),'t250-cli-'));process.env.HARNESS_HOME=home;process.env.HARNESS_FIXTURE_HOME_ONLY='1';
process.env.HARNESS_COMPANY='t250-cli-synthetic';
const {Harness}=await import('../src/harness.ts');const {registerCompany}=await import('../src/company-registration.ts');
const h=new Harness();h.hire({handle:'operator',kind:'human'});registerCompany(h.db,{name:'Synthetic CLI company',owner:'operator'});
writeFileSync(join(home,'.t250-owned'),resolve(home));
writeFileSync(h.context.configPath,JSON.stringify({me:'invalid-config-operator',githubPrStatuses:true,companyRegistryPath:'missing.json'}));h.db.raw.close();
const reserve=createServer();await new Promise<void>(done=>reserve.listen(0,'127.0.0.1',done));const port=(reserve.address() as any).port;await new Promise<void>(done=>reserve.close(()=>done()));
const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','test/fixtures/pr-status-cli.ts','--serve'],{
 cwd:resolve(import.meta.dirname,'..'),env:{...process.env,HARNESS_USER:'invalid-env-operator',T250_CLI_PORT:String(port)},stdio:['pipe','pipe','pipe'],windowsHide:true});
let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
const exited=new Promise<number|null>((done,bad)=>{child.once('exit',done);child.once('error',bad);});
try{
 const deadline=Date.now()+15000;
 while(!stdout.includes('[web] http://127.0.0.1:')&&Date.now()<deadline){if(child.exitCode!==null)throw Error(stderr);await new Promise(done=>setTimeout(done,25));}
 assert.match(stdout,/GitHub PR status off: company identity mismatch/);assert.match(stdout,/acting as @operator/);
 assert.match(stderr,/using Headcount only/);
 const value:any=await new Promise((done,bad)=>{get('http://127.0.0.1:'+port+'/api/state',{headers:{connection:'close'}},response=>{
  try{assert.equal(response.statusCode,200);}catch(error){response.resume();bad(error);return;}
  let body='';response.setEncoding('utf8');response.on('data',data=>body+=data);response.once('error',bad);response.once('end',()=>{try{done(JSON.parse(body));}catch(error){bad(error);}});
 }).once('error',bad);});assert.ok(value.staff.some((row:any)=>row.handle==='operator'));
 console.log('PASS real ordinary CLI web: --as wins env/config operator, missing registry fallback, copied true setting stays off under trusted source identity; outbound fetch forbidden.');
}finally{
 child.stdin.end('stop\n');const timeout=new Promise<never>((_,bad)=>{const timer=setTimeout(()=>bad(Error('Owned CLI fixture shutdown timeout PID '+child.pid)),10000);timer.unref();});
 assert.equal(await Promise.race([exited,timeout]),0);rmSync(home,{recursive:true,force:true});assert.equal(existsSync(home),false);
}
