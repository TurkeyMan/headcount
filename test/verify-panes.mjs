// Prepared, NOT browser-executed by the author. One attempt in a separately permitted session only.
// Uses an owned, fresh profile and kernel-assigned CDP port; no preexisting endpoint required.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import vm from 'node:vm';

const root = path.dirname(fileURLToPath(import.meta.url));
await fs.access(path.join(root,'message-panes.html'));
if(process.argv.includes('--check')) {
  console.log('STATIC PASS: fixture present; launcher not executed; browser checks NOT RUN.');
  process.exit(0);
}
if(!process.argv.includes('--run')) throw Error('Read MESSAGE-PANES-CHECK.md. Use --check for static only, or --run only if this session permits the stated browser launch.');
const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const runRoot = await fs.mkdtemp(path.join(root,'owned-browser-run-'));
const profile = path.join(runRoot,'profile');
await fs.mkdir(profile);
let browser, runner, browserURL, spawnError, browserLog='', driverLog='';
const log = { started:new Date().toISOString(), status:'NOT RUN', expectedBrowserChecks:33, edgePath, profile, ownedPids:[], cleanup:[], note:'A flag is not permission; operator must use only a separately permitted environment.' };
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function track(child,label){
  if(child.pid) log.ownedPids.push({label,pid:child.pid});
  return new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
}
async function gracefulClose(){
  if(!browserURL || browser?.exitCode!==null) return;
  const ws = new WebSocket(browserURL);
  try {
    await Promise.race([new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});}),delay(1500).then(()=>{throw Error('Browser close connection timeout');})]);
    ws.send(JSON.stringify({id:1,method:'Browser.close'}));
    log.cleanup.push('Sent Browser.close to owned-profile browser endpoint');
    await delay(800);
  } finally { ws.close(); }
}
async function stopOwned(child,label){
  if(!child?.pid || child.exitCode!==null || child.signalCode!==null) return;
  // Only this exact still-owned PID tree. Never /IM, wildcard, all Edge, or unrelated processes.
  const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'pipe'});
  let output='';killer.stdout.on('data',d=>output+=d);killer.stderr.on('data',d=>output+=d);
  const result=await new Promise(resolve=>{killer.once('error',e=>resolve({error:e.message}));killer.once('exit',code=>resolve({code}));});
  log.cleanup.push({label,pid:child.pid,result,output});
}
try {
  if(process.platform!=='win32') throw Error('Prepared launcher supports Windows only; do not choose an alternate launcher.');
  await fs.access(edgePath);
  await fs.access(path.join(root,'check-panes.mjs'));
  // Port 0 asks the kernel for an unused port; no port scan or foreign endpoint attach.
  // New exclusive profile means DevToolsActivePort cannot belong to an earlier run.
  browser=spawn(edgePath,['--headless=new','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'--no-first-run','about:blank'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  browser.once('error',error=>{spawnError=error;});
  const browserEnded=track(browser,'Edge'); browserEnded.catch(()=>{});
  browser.stdout.on('data',d=>browserLog+=d);browser.stderr.on('data',d=>browserLog+=d);
  let active;
  for(let i=0;i<80;i++) {
    if(spawnError) throw Error('Browser launch denied/failed; stop without retry: '+spawnError.message);
    if(browser.exitCode!==null || browser.signalCode!==null) throw Error('Owned browser exited before ready; no retry.');
    try {active=(await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);} catch(error){if(error.code!=='ENOENT')throw error;}
    if(active)break;
    await delay(100);
  }
  if(!active || !/^\d+$/.test(active[0]) || !active[1]?.startsWith('/devtools/browser/')) throw Error('Owned browser readiness unavailable; no retry or alternate path.');
  const port=Number(active[0]);if(port<1||port>65535)throw Error('Invalid owned browser port');
  const endpoint='http://127.0.0.1:'+port;
  browserURL='ws://127.0.0.1:'+port+active[1];
  const version=await (await fetch(endpoint+'/json/version',{signal:AbortSignal.timeout(3000)})).json();
  if(new URL(version.webSocketDebuggerUrl).pathname!==active[1])throw Error('Browser identity mismatch; refuse foreign endpoint');
  log.endpoint=endpoint;log.version=version.Browser;log.status='RUNNING';
  runner=spawn(process.execPath,[path.join(root,'check-panes.mjs'),'--endpoint',endpoint],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const driverEnded=track(runner,'assertion driver');
  runner.stdout.on('data',d=>{driverLog+=d;process.stdout.write(d);});runner.stderr.on('data',d=>{driverLog+=d;process.stderr.write(d);});
  let deadline;
  const result=await Promise.race([driverEnded,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error('Driver exceeded 120 seconds; stopping owned run')),120000);})]).finally(()=>clearTimeout(deadline));
  log.status=result.code===0?'SCRIPT PASS — screenshots still require inspection':'SCRIPT FAIL';log.driverResult=result;
  if(result.code!==0)process.exitCode=1;
}catch(error){
  log.error=String(error.stack||error);if(log.status==='RUNNING')log.status='SCRIPT FAIL';process.exitCode=1;
}finally{
  try{await stopOwned(runner,'assertion driver');}catch(e){log.cleanup.push('Driver cleanup error: '+e.message);}
  try{await gracefulClose();}catch(e){log.cleanup.push('Graceful browser cleanup error: '+e.message);}
  try{await stopOwned(browser,'Edge');}catch(e){log.cleanup.push('Owned browser cleanup error: '+e.message);}
  log.finished=new Date().toISOString();
  await fs.writeFile(path.join(runRoot,'browser.log'),browserLog);
  await fs.writeFile(path.join(runRoot,'driver.log'),driverLog);
  await fs.writeFile(path.join(runRoot,'launcher-report.json'),JSON.stringify(log,null,2));
  console.log(JSON.stringify({status:log.status,runRoot,error:log.error||null},null,2));
  // Profile and evidence are retained, not recursively removed. Operator handles later cleanup.
}
