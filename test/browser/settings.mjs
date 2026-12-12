// Real served-entry Edge/CDP verification, owned disposable processes only.
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
const root = resolve(import.meta.dirname, '../..');
const output = resolve(process.argv[2] ?? join(root, 'browser-evidence'));
await mkdir(output, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'headcount-settings-browser-'));
const profile = join(temp, 'edge-profile');
const pause = ms => new Promise(ok => setTimeout(ok, ms));
const errors = [], results = [], sockets = [];
let fixture, edge, stdout = '', fixtureLog = '', edgeLog = '', ready, spawnError;
const env = { ...process.env, HARNESS_HOME: join(temp, 'data'), SETTINGS_BROWSER_FIXTURE: '1' };
for (const key of ['HARNESS_LAND_SOURCE','HARNESS_FOLLOW_GITHUB','HARNESS_LAND_SYNC_GITHUB','HARNESS_GITHUB_CI_WORKFLOW_BLOB']) delete env[key];
let sequence = 0;
async function page(endpoint) {
  const response = await fetch(endpoint + '/json/new?about:blank', { method: 'PUT' });
  assert.ok(response.ok); const target = await response.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl); sockets.push(ws);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails);
    if (!m.id || !pending.has(m.id)) return;
    const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.timer);
    m.error ? p.bad(Error(JSON.stringify(m.error))) : p.ok(m.result);
  };
  const call = (method, params = {}) => new Promise((ok, bad) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); bad(Error(method + ' timeout')); }, 10000);
    pending.set(id, { ok, bad, timer }); ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  };
  const until = async expression => {
    for (let n = 0; n < 120; n++) { if (await evaluate(expression)) return; await pause(50); }
    throw Error('DOM timeout: ' + expression);
  };
  await call('Page.enable'); await call('Runtime.enable');
  return { call, evaluate, until };
}
try {
  fixture = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root,'test/fixtures/settings-web.ts')], { env, cwd: root, windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  fixture.stdout.on('data', data => { stdout += data; fixtureLog += data; for (const line of stdout.split('\n')) { try { const value=JSON.parse(line); if(value.ready)ready=value; } catch {} } });
  fixture.stderr.on('data', data => { fixtureLog += data; });
  fixture.on('error', e => { spawnError = e; });
  for (let n=0;n<100&&!ready;n++) { if(spawnError)throw spawnError;if(fixture.exitCode!==null)throw Error(fixtureLog);await pause(50); }
  assert.ok(ready, 'Fixture readiness failed: ' + fixtureLog);
  const hashes = {};
  for (const file of ['src/web/index.html','src/web/shell.js','src/web/shell.css','src/settings.ts','src/host.ts','src/web.ts']) {
    const data = await readFile(join(root,file)); hashes[file] = createHash('sha256').update(data).digest('hex');
  }
  const version = execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  await writeFile(join(output,'source.json'),JSON.stringify({head:version,hashes,fixture:'actual candidate HTTP, no Host.start/provider calls'},null,2));
  edge = spawn(process.env.SETTINGS_EDGE_BIN ?? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', ['--headless=new','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'--no-first-run','about:blank'], { windowsHide:true,stdio:['ignore','pipe','pipe'] });
  edge.on('error',e=>{spawnError=e;});
  for(const stream of [edge.stdout,edge.stderr])stream.on('data',data=>{edgeLog+=data;});
  let port;
  for(let n=0;n<60;n++){if(spawnError)throw spawnError;if(edge.exitCode!==null)throw Error('Edge exited before readiness');try{port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{}if(port)break;await pause(100);}
  assert.ok(port,'Owned Edge CDP unavailable');
  const endpoint='http://127.0.0.1:'+port;
  for(const mode of ['unknown','observed']){
    const p=await page(endpoint);
    const data=await (await fetch(ready.urls[mode]+'/api/settings')).json();
    await p.call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    const html=await (await fetch(ready.urls[mode]+'/')).text();
    assert.equal(createHash('sha256').update(html).digest('hex'),hashes['src/web/index.html']);
    await p.call('Page.navigate',{url:ready.urls[mode]+'/#/settings'});
    await p.until(`document.querySelector('main h1')?.textContent==='Settings' && document.querySelectorAll('main .card').length===${data.rows.length}`);
    const content=await p.evaluate(`(()=>{const main=document.querySelector('main');const row=k=>[...main.querySelectorAll('.card')].find(x=>x.querySelector('h3')?.textContent===k)?.innerText;return{max:row('maxConcurrent'),nudge:row('nudgeIdleMs'),text:main.innerText,noEdits:!main.querySelector('input,textarea,button,select,[contenteditable=true]')}})()`);
    assert.equal(content.noEdits,true);assert.match(content.max,/Source default \/ policy: 4/);
    assert.match(content.text,/Read only/);
    if(mode==='unknown'){assert.match(content.max,/Observed: Unknown/);assert.match(content.max,/no in-process host observation/);}else{assert.match(content.max,/Observed: 7/);assert.match(content.max,/HostOptions.maxConcurrent/);assert.match(content.nudge,/Observed: 450000/);}
    const layouts=[];
    for(const [label,width,height]of[['desktop',1440,1000],['narrow',390,844]]){
      await p.call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
      const layout=await p.evaluate(`(()=>{const main=document.querySelector('main'),b=main.querySelector('.body'),nav=document.querySelector('.client-rail a[href="#/settings"]');b.scrollTop=0;nav.scrollIntoView({block:'nearest'});const r=nav.getBoundingClientRect();return{width:innerWidth,noOverflow:document.documentElement.scrollWidth<=innerWidth+1,navUnclipped:r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth,navSelected:nav.getAttribute('aria-current')!==null,cardsFit:[...main.querySelectorAll('.card')].every(x=>x.scrollWidth<=x.clientWidth+1)}})()`);
      assert.equal(layout.width,width);for(const key of ['noOverflow','navUnclipped','navSelected','cardsFit'])assert.equal(layout[key],true,mode+'/'+label+'/'+key);layouts.push(layout);
      for(const position of ['top','bottom']){
        if(position==='bottom')await p.evaluate(`document.querySelector('main .body').scrollTop=document.querySelector('main .body').scrollHeight`);
        const shot=await p.call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,`${mode}-${label}-${position}.png`),Buffer.from(shot.data,'base64'));
      }
    }
    await p.evaluate(`document.querySelector('.client-rail a[href="#/inbox"]').click()`);
    await p.until(`document.querySelector('main h1')?.textContent==='Inbox'`);
    await p.evaluate(`document.querySelector('.client-rail a[href="#/settings"]').click()`);
    await p.until(`document.querySelector('main h1')?.textContent==='Settings'`);
    await p.evaluate('history.back()');await p.until(`document.querySelector('main h1')?.textContent==='Inbox'`);
    await p.evaluate('history.forward()');await p.until(`document.querySelector('main h1')?.textContent==='Settings'`);
    results.push({mode,passed:true,layouts,content});
  }
  assert.deepEqual(errors,[],'Unexpected uncaught browser errors');
  await writeFile(join(output,'result.json'),JSON.stringify({passed:true,results,errors},null,2));
  console.log('PASS actual served Settings desktop/narrow, provenance, no edits, navigation and history; inspect 8 PNGs');
  if(sockets[0]?.readyState===1)sockets[0].send(JSON.stringify({id:++sequence,method:'Browser.close'}));
}catch(error){process.exitCode=1;await writeFile(join(output,'result.json'),JSON.stringify({passed:false,error:String(error.stack??error),results,errors},null,2));console.error(error);}
finally{
  for(const ws of sockets)try{ws.close();}catch{}
  await pause(500);
  if(edge?.pid&&edge.exitCode===null)spawnSync('taskkill',['/PID',String(edge.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
  if(fixture?.stdin.writable)fixture.stdin.end('close\n');
  for(let n=0;n<40&&fixture?.exitCode===null;n++)await pause(50);
  if(fixture?.pid&&fixture.exitCode===null)fixture.kill();
  await pause(200);
  await writeFile(join(output,'fixture.log'),fixtureLog);await writeFile(join(output,'edge.log'),edgeLog);
  const alive=pid=>{if(!pid)return false;try{process.kill(pid,0);return true;}catch{return false;}};
  const cleanup={edgePid:edge?.pid,edgeExit:edge?.exitCode,edgeAbsent:!alive(edge?.pid),fixturePid:fixture?.pid,fixtureExit:fixture?.exitCode,fixtureAbsent:!alive(fixture?.pid),profileRetainedLocally:profile};
  await writeFile(join(output,'cleanup.json'),JSON.stringify(cleanup,null,2));
  if(!cleanup.edgeAbsent||!cleanup.fixtureAbsent)process.exitCode=1;
}
