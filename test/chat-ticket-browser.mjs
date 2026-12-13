// Normal-entry verification. Explicitly authorized browser runs only; never attaches to an existing browser.
// CDP ownership/cleanup follows T104 V373 verify-attention.mjs (C672).
import assert from 'node:assert/strict';
import {spawn,spawnSync,execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {createFixture} from './chat-ticket-fixture.mjs';
if(!process.argv.includes('--permitted-browser-run'))throw Error('Use --permitted-browser-run only for an authorized browser check');
const out=resolve(process.env.T108_BROWSER_OUT||join(import.meta.dirname,'../t108-browser-evidence'));
await mkdir(out,{recursive:true});
const checks=[],log=[],errors=[],pause=ms=>new Promise(r=>setTimeout(r,ms));
let fixture,edge,ws,edgeLog='',seq=0,width,spawnError;
const cleanup={browserPid:null,browserExitObserved:false,serverClosed:false,profileRemoved:false};
const pending=new Map();
const send=(method,params={})=>new Promise((ok,bad)=>{const id=++seq;const timer=setTimeout(()=>{pending.delete(id);bad(Error('CDP timeout '+method));},10000);pending.set(id,{ok,bad,timer});ws.send(JSON.stringify({id,method,params}));});
const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value;};
const wait=async expression=>{for(let n=0;n<100;n++){if(await evaluate(expression))return;await pause(100);}throw Error('DOM timeout: '+expression);};
const check=async(name,expression)=>{const value=await evaluate(expression);assert.ok(value,name);checks.push({width,name,pass:true});console.log('PASS '+width+' '+name);};
const key=async(key,code,windowsVirtualKeyCode,modifiers=0)=>{const text=key==='Enter'?{text:'\r',unmodifiedText:'\r'}:{};await send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode,modifiers,...text});await send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode,modifiers});};
const click=async selector=>{const p=await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('missing target');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);await send('Input.dispatchMouseEvent',{type:'mousePressed',...p,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',...p,button:'left',clickCount:1});};
const shot=async name=>{const r=await send('Page.captureScreenshot',{format:'png'});await writeFile(join(out,`${width}-${name}.png`),Buffer.from(r.data,'base64'));};
const tool=async(name,args)=>{const r=await fetch(fixture.base+'/api/tool/'+name,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(args)});const j=await r.json();assert.ok(r.ok,j.error);return j;};
let profile;
try {
 fixture=await createFixture();profile=await mkdtemp(join(out,'owned-edge-'));
 const executable=process.env.T108_EDGE||'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
 edge=spawn(executable,['--headless=new','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'--no-first-run','about:blank'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
 cleanup.browserPid=edge.pid;edge.on('error',e=>spawnError=e);edge.stdout.on('data',d=>edgeLog+=d);edge.stderr.on('data',d=>edgeLog+=d);
 let port;for(let n=0;n<50;n++){if(spawnError)throw spawnError;if(edge.exitCode!==null)throw Error('Owned browser exited before CDP');try{port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{}if(port)break;await pause(100);}
 assert.ok(port,'Owned CDP readiness');
 const targets=await(await fetch(`http://127.0.0.1:${port}/json`)).json();const target=targets.find(t=>t.type==='page');assert.ok(target);
 ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((ok,bad)=>{ws.addEventListener('open',ok,{once:true});ws.addEventListener('error',bad,{once:true});});
 ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const p=pending.get(m.id);if(p){clearTimeout(p.timer);pending.delete(m.id);m.error?p.bad(Error(JSON.stringify(m.error))):p.ok(m.result);}}else if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails);});
 await send('Page.enable');await send('Runtime.enable');
 for(width of [1280,400,360]) {
  await tool('ticket_update',{ticket:`T-${fixture.ticket}`,title:'Readable full ticket title',label:'ticket titles'});
  await send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:fixture.base+'/#/conversations/'+fixture.conv});
  await wait(`document.querySelector('.msgs')?.textContent.includes('T-${fixture.ticket} ticket titles')`);
  const ref=`.msgs a[href="#/tickets/T-${fixture.ticket}"]`;
  await check('repeated links and original href',`document.querySelectorAll(${JSON.stringify(ref)}).length>=2`);
  await check('full title tooltip',`document.querySelector(${JSON.stringify(ref)}).title==='T-${fixture.ticket} Readable full ticket title'`);
  await check('unknown reference bare',`document.querySelector('.msgs a[href="#/tickets/T-9999"]').textContent==='T-9999'`);
  await check('markup is literal',`!document.querySelector('.msgs img')&&document.querySelector('.msgs a[href="#/tickets/T-${fixture.literal}"]').title.includes('<img src=x onerror=alert(1)>')`);
  await check('fallback readable',`document.querySelector('.msgs a[href="#/tickets/T-${fixture.fallback}"]').textContent.length>4`);
  await check('links wrap inside chat',`(()=>{const box=document.querySelector('.chat').getBoundingClientRect();return [...document.querySelectorAll('.msgs a')].every(a=>[...a.getClientRects()].every(r=>r.left>=box.left-1&&r.right<=box.right+1));})()`);
  await check('viewport has no horizontal overflow',`document.documentElement.scrollWidth<=innerWidth`);
  const ax=await send('Accessibility.getFullAXTree');assert.ok(ax.nodes.some(n=>n.role?.value==='link'&&n.name?.value===`T-${fixture.ticket} ticket titles`));checks.push({width,name:'native AX link name',pass:true});
  await shot('existing');
  await evaluate(`document.querySelector('.msgs .who a').focus()`);await key('Tab','Tab',9);
  await check('Tab reaches title link',`document.activeElement===document.querySelector(${JSON.stringify(ref)})`);
  await check('keyboard focus visible',`document.activeElement.matches(':focus-visible')`);
  await shot('keyboard-focus');
  await key('Enter','Enter',13);await wait(`location.hash==='#/tickets/T-${fixture.ticket}'&&document.querySelector('.tk,.ticket,.brief')`);
  checks.push({width,name:'Enter opens correct ticket',pass:true});
  await evaluate('history.back()');await wait(`document.querySelector('.msgs')?.textContent.includes('T-${fixture.ticket} ticket titles')`);
  await click('.chat .composer textarea');const message=`Browser Enter ${width} T-${fixture.ticket} and T-9999`;await send('Input.insertText',{text:message});await key('Enter','Enter',13);
  await wait(`document.querySelector('.msgs').textContent.includes(${JSON.stringify(`Browser Enter ${width} T-${fixture.ticket} ticket titles`)})`);
  const posted=await(await fetch(fixture.base+'/api/conversation/'+fixture.conv)).json();assert.equal(posted.messages.at(-1).body,message);assert.equal(posted.messages[0].body,fixture.body);checks.push({width,name:'new Enter post preserves raw stored text',pass:true});
  await click('.chat .composer textarea');await send('Input.insertText',{text:`Browser Send ${width} T-${fixture.ticket}`});await click('.chat .composer button');
  await wait(`document.querySelector('.msgs').textContent.includes('Browser Send ${width} T-${fixture.ticket} ticket titles')`);checks.push({width,name:'Send button renders new title link',pass:true});
  const count=posted.total_messages+1;
  await tool('ticket_update',{ticket:`T-${fixture.ticket}`,title:'<b>Changed full title</b>',label:'renamed'});
  await wait(`document.querySelector(${JSON.stringify(ref)})?.textContent==='T-${fixture.ticket} renamed'`);
  await check('title-only poll full tooltip literal',`document.querySelector(${JSON.stringify(ref)}).title==='T-${fixture.ticket} <b>Changed full title</b>'&&!document.querySelector('.msgs b')`);
  const unchanged=await(await fetch(fixture.base+'/api/conversation/'+fixture.conv)).json();assert.equal(unchanged.total_messages,count);checks.push({width,name:'metadata poll changes no message count',pass:true});
  await shot('updated');
  await send('Page.navigate',{url:fixture.base+'/#/decisions'});await wait(`document.querySelector('.side-msgs')?.textContent.includes('T-${fixture.ticket} renamed')`);
  await tool('ticket_update',{ticket:`T-${fixture.ticket}`,label:'side label'});await wait(`document.querySelector('.side-msgs')?.textContent.includes('T-${fixture.ticket} side label')`);
  checks.push({width,name:'side chat existing and metadata-only refresh',pass:true});
  await click('.side .composer input');const sideMessage=`Side Enter ${width} T-${fixture.ticket}`;await send('Input.insertText',{text:sideMessage});await key('Enter','Enter',13);
  await wait(`document.querySelector('.side-msgs')?.textContent.includes('Side Enter ${width} T-${fixture.ticket} side label')`);
  const sideStored=await(await fetch(fixture.base+'/api/conversation/'+fixture.side)).json();assert.equal(sideStored.messages.at(-1).body,sideMessage);checks.push({width,name:'side chat Enter post retains original text',pass:true});await shot('side-chat');
 }
 assert.equal(errors.length,0,'no page runtime errors');
} catch(error) {log.push(error.stack);console.error(error);process.exitCode=1;try{if(ws?.readyState===1)await shot('failure');}catch{}}
finally {
 if(ws?.readyState===1){try{await send('Browser.close');}catch{}for(let n=0;n<20&&edge.exitCode===null&&edge.signalCode===null;n++)await pause(100);ws.close();}
 if(edge?.pid&&edge.exitCode===null&&edge.signalCode===null){const killed=spawnSync('taskkill',['/PID',String(edge.pid),'/T','/F'],{windowsHide:true,encoding:'utf8'});cleanup.taskkillStatus=killed.status;await pause(300);}
 cleanup.browserExitCode=edge?.exitCode??null;cleanup.browserSignal=edge?.signalCode??null;cleanup.browserExitObserved=Boolean(edge?.pid&&(edge.exitCode!==null||edge.signalCode!==null));
 if(fixture){await fixture.close();cleanup.serverClosed=true;}
 if(profile&&cleanup.browserExitObserved){try{await rm(profile,{recursive:true,force:true,maxRetries:3});cleanup.profileRemoved=true;}catch(e){log.push('Profile cleanup: '+e.message);}}
 for(const p of pending.values()){clearTimeout(p.timer);p.bad(Error('Browser closed'));}pending.clear();
 if(!cleanup.browserExitObserved||!cleanup.serverClosed)process.exitCode=1;
 const files=['src/web.ts','src/web/index.html','src/web/message-renderer.js','test/chat-ticket-browser.mjs','test/chat-ticket-fixture.mjs'];
 const hashes={};for(const file of files)hashes[file]=createHash('sha256').update(await readFile(new URL('../'+file,import.meta.url))).digest('hex');
 const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
 await writeFile(join(out,'checks.json'),JSON.stringify({commit,checks,errors,exitCode:process.exitCode||0},null,2));await writeFile(join(out,'source-hashes.json'),JSON.stringify(hashes,null,2));await writeFile(join(out,'cleanup.json'),JSON.stringify(cleanup,null,2));await writeFile(join(out,'edge.log'),edgeLog);await writeFile(join(out,'runner.log'),log.join('\n'));
 console.log(JSON.stringify({checks:checks.length,exitCode:process.exitCode||0,cleanup}));
}
