// Explicitly invoked disposable Edge/CDP check; never part of automatic Node suite discovery.
// Launch/cleanup pattern: T104 V373 verify-attention.mjs. No browser dependencies.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {startFixture} from './fixture.ts';

assert.ok(process.argv.includes('--permitted-browser-run'),'Explicit browser-run authorization required');
const output=resolve(process.argv.find(a=>a.startsWith('--output='))?.slice(9)||'../member-activity-evidence');
await mkdir(output,{recursive:true});
const profile=await mkdtemp(join(output,'owned-edge-'));
const report={started:new Date().toISOString(),checks:[],errors:[],sourceHashes:{},cleanup:{profile},authorization:'Morgan13Dec explicit own Edge/CDP verification instruction; native-app path not retried'};
for(const file of ['src/web.ts','src/web/index.html','src/web/member-activity.js','src/web/member-activity.css','test/member-activity/browser.mjs','test/member-activity/fixture.ts'])report.sourceHashes[file]=createHash('sha256').update(await readFile(file)).digest('hex');
let edge,ws,fixture,seq=0,edgeLog='',width;
const pending=new Map(),waiters=[],policy={mode:'pass',pending:[]};
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const send=(method,params={})=>new Promise((resolve,reject)=>{
  const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method));},12000);
  pending.set(id,message=>{clearTimeout(timer);message.error?reject(Error(JSON.stringify(message.error))):resolve(message.result);});
  ws.send(JSON.stringify({id,method,params}));
});
const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value;};
const wait=async expression=>{for(let i=0;i<100;i++){const r=await evaluate(expression);if(r)return r;await pause(100);}throw Error('DOM timeout '+expression);};
const screenshot=async name=>{const r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,`${width}-${name}.png`),Buffer.from(r.data,'base64'));};
const click=async selector=>{
  const p=await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)throw Error('Missing/disabled '+${JSON.stringify(selector)});e.scrollIntoView({block:'center',inline:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,text:e.textContent,href:e.getAttribute('href')};})()`);
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:p.x,y:p.y});
  await send('Input.dispatchMouseEvent',{type:'mousePressed',x:p.x,y:p.y,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:p.x,y:p.y,button:'left',clickCount:1});return p;
};
const key=async(key,code,vk,modifiers=0)=>{await send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode:vk,modifiers,...(key==='Enter'?{text:'\r',unmodifiedText:'\r'}:{})});await send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:vk,modifiers});};
const navigate=async hash=>{await evaluate(`location.hash=${JSON.stringify('#/'+hash)}`);await wait(`location.hash.includes(${JSON.stringify('#/'+hash)})&&!!document.querySelector('#main .tabs')`);};
const check=async(name,fn)=>{try{const evidence=await fn();report.checks.push({width,name,status:'PASS',evidence});console.log('PASS',width,name);}catch(e){report.checks.push({width,name,status:'FAIL',error:String(e.stack||e)});await screenshot('FAIL-'+report.checks.length).catch(()=>{});console.log('FAIL',width,name,String(e));}await writeFile(join(output,'report.json'),JSON.stringify(report,null,2));};

try{
  fixture=await startFixture();report.fixture={url:fixture.url,home:fixture.home,pid:process.pid};
  let spawnError;
  edge=spawn('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',['--headless=new','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'--no-first-run','about:blank'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  edge.on('error',e=>spawnError=e);for(const s of [edge.stdout,edge.stderr])s.on('data',data=>edgeLog+=data);
  report.cleanup.ownedPid=edge.pid;
  let port;
  for(let i=0;i<50;i++){if(spawnError)throw spawnError;if(edge.exitCode!==null)throw Error('Owned Edge exited before CDP');try{port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{}if(port)break;await pause(200);}
  if(!port)throw Error('Owned Edge/CDP unavailable; stop, no alternate route');
  const targets=await(await fetch('http://127.0.0.1:'+port+'/json')).json(),target=targets.find(t=>t.type==='page');assert.ok(target);
  ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((ok,bad)=>{ws.addEventListener('open',ok,{once:true});ws.addEventListener('error',bad,{once:true});});
  ws.addEventListener('message',async event=>{
    const m=JSON.parse(event.data);if(m.id){const cb=pending.get(m.id);if(cb){pending.delete(m.id);cb(m);}return;}
    if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params);
    if(m.method==='Fetch.requestPaused'){
      const id=m.params.requestId;
      try{if(policy.mode==='fail')await send('Fetch.fulfillRequest',{requestId:id,responseCode:503,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(JSON.stringify({error:'Synthetic activity outage'})).toString('base64')});
        else if(policy.mode==='delay')policy.pending.push(id);else await send('Fetch.continueRequest',{requestId:id});
      }catch(e){report.interceptionNote=String(e);}
    }
  });
  await send('Page.enable');await send('Runtime.enable');report.browser=await send('Browser.getVersion');
  await send('Fetch.enable',{patterns:[{urlPattern:'*/api/staff/worker/activity*',requestStage:'Request'}]});
  for(width of [1280,400]){
    await send('Emulation.setDeviceMetricsOverride',{width,height:860,deviceScaleFactor:1,mobile:false});
    await send('Page.navigate',{url:fixture.url+'/?width='+width+'#/team/worker'});await wait('!!document.querySelector(".activity-line")');
    await evaluate('localStorage.removeItem("harness:member-tab")');
    await send('Page.reload');await wait('!!document.querySelector(".activity-line")');
    await check('default Activity, pin and measured bounds',async()=>{
      const d=await evaluate(`(()=>{const a=document.querySelector('.member-activity-host').getBoundingClientRect(),c=document.querySelector('.member-chat-host').getBoundingClientRect();return {hash:location.hash,width:innerWidth,scrollWidth:document.documentElement.scrollWidth,feed:document.querySelector('.activity-lines').clientHeight,activity:a.toJSON(),chat:c.toJSON(),pin:document.querySelector('.activity-current').textContent};})()`);
      assert.match(d.hash,/\/activity$/);assert.equal(d.width,width);assert.ok(d.scrollWidth<=width+1);assert.ok(d.chat.top>=d.activity.bottom-1);assert.ok(d.feed>=96);assert.match(d.pin,/T-1/);await screenshot('activity');return d;
    });
    await check('literal text and nonexistent refs',async()=>{const d=await evaluate(`({images:document.querySelectorAll('.member-activity img').length,bad:[...document.querySelectorAll('.activity-lines a')].filter(a=>/999999|missing-article/.test(a.textContent)).length,text:document.querySelector('.activity-lines').textContent.includes('<img src=x')})`);assert.equal(d.images,0);assert.equal(d.bad,0);assert.ok(d.text);return d;});
    await check('trusted draft survives real status poll with caret/focus',async()=>{
      await evaluate(`(()=>{const n=document.querySelector('.member-chat-host textarea');window.__box=n;n.addEventListener('input',e=>window.__trusted=e.isTrusted);})()`);
      await click('.member-chat-host textarea');await send('Input.insertText',{text:'draft-'+width});
      const marker='progress-'+width+'-'+Date.now();fixture.addProgress(marker);await wait(`document.querySelector('.activity-lines').textContent.includes(${JSON.stringify(marker)})`);
      const d=await evaluate(`({same:window.__box===document.querySelector('.member-chat-host textarea'),value:window.__box.value,caret:window.__box.selectionStart,focused:document.activeElement===window.__box,trusted:window.__trusted})`);
      assert.ok(d.same&&d.focused&&d.trusted);assert.equal(d.value,'draft-'+width);assert.equal(d.caret,d.value.length);return d;
    });
    await check('Activity/Chat toggles preserve exact composer',async()=>{await click('.tabs a[href$="/chat"]');await wait('document.querySelector(".member-activity-host").hidden');await screenshot('chat-draft');await click('.tabs a[href$="/activity"]');await wait('!document.querySelector(".member-activity-host").hidden');assert.ok(await evaluate('window.__box===document.querySelector(".member-chat-host textarea")&&window.__box.value.startsWith("draft-")'));return true;});
    await check('Older/Latest and pinned ticket',async()=>{
      const first=await evaluate('document.querySelector(".activity-lines").textContent');await click('.activity-controls button:nth-child(2)');await wait('document.querySelector(".activity-controls .activity-note").textContent==="Earlier activity"');
      assert.notEqual(await evaluate('document.querySelector(".activity-lines").textContent'),first);await screenshot('older');assert.match(await evaluate('document.querySelector(".activity-current").textContent'),/T-1/);
      await click('.activity-controls button:nth-child(1)');await wait('document.querySelector(".activity-controls .activity-note").textContent==="Newest first"');assert.equal(await evaluate('document.querySelector(".activity-lines").textContent'),first);return true;
    });
    await check('keyboard reaches composer and sends once',async()=>{
      await click('.activity-controls button:nth-child(2)');await wait('!document.querySelector(".activity-controls button:nth-child(1)").hidden');
      let reached=false;for(let i=0;i<35;i++){await key('Tab','Tab',9);if(await evaluate('document.activeElement===window.__box')){reached=true;break;}}assert.ok(reached);
      await key('a','KeyA',65,2);const text='sent-'+width+'-'+Date.now();await send('Input.insertText',{text});await key('Enter','Enter',13);
      await wait(`[...document.querySelectorAll('.member-chat-host .msg .text')].filter(n=>n.textContent===${JSON.stringify(text)}).length===1`);
      assert.equal(await evaluate('window.__box.value'),'');await screenshot('sent');return {reached,text};
    });
    await check('T/C/KB pointer reference navigation',async()=>{
      const clicks=[];
      for(const prefix of ['T-','C-','kb:']){
        await navigate('team/worker/activity');await wait('!!document.querySelector(".activity-lines a")');
        const selector=await evaluate(`(()=>{const a=[...document.querySelectorAll('.activity-lines a')].find(a=>a.textContent.startsWith(${JSON.stringify(prefix)}));if(!a)throw Error('Missing ref');return '.activity-lines a[href="'+a.getAttribute('href')+'"]';})()`);
        const p=await click(selector);clicks.push(p);report.referenceClicks=clicks;await wait(prefix==='T-'?'location.hash.startsWith("#/tickets/")':prefix==='C-'?'location.hash.startsWith("#/conversations/")':'location.hash.startsWith("#/kb/")');
      }return clicks;
    });
    await check('rapid Context intent, next member and separate Session',async()=>{
      await navigate('team/worker/activity');await wait('!!document.querySelector(".activity-line")');await click('.tabs a[href$="/context"]');await evaluate('location.hash="#/team/other"');await wait('location.hash==="#/team/other/context"');
      await navigate('team/worker/session');await wait('!!document.querySelector(".sesshead")');assert.equal(await evaluate('!!document.querySelector(".member-chat-host")'),false);await screenshot('session');return true;
    });
    await check('empty activity remains usable',async()=>{await navigate('team/silent/activity');await wait('document.querySelector(".activity-lines")?.textContent.includes("No recorded activity yet.")');assert.equal(await evaluate('document.querySelector(".activity-current").textContent'),'No current ticket.');await screenshot('empty');return true;});
    await check('activity failure/retry keeps composer',async()=>{
      await navigate('team/worker/activity');await wait('!!document.querySelector(".activity-line")');await evaluate('window.__retryBox=document.querySelector(".member-chat-host textarea")');policy.mode='fail';await wait('document.querySelector(".activity-controls .activity-note")?.textContent.includes("Synthetic activity outage")');await screenshot('error');policy.mode='pass';await wait('document.querySelector(".activity-controls .activity-note")?.textContent==="Newest first"');assert.ok(await evaluate('window.__retryBox===document.querySelector(".member-chat-host textarea")'));return true;
    });
    await check('delayed old read cannot repaint new member',async()=>{
      policy.mode='delay';for(let i=0;i<60&&!policy.pending.length;i++)await pause(100);assert.ok(policy.pending.length);
      await navigate('team/other/activity');await wait('document.querySelector(".activity-lines")?.textContent.includes("OTHER_ACTOR_SENTINEL")');policy.mode='pass';
      for(const requestId of policy.pending.splice(0))await send('Fetch.fulfillRequest',{requestId,responseCode:200,body:Buffer.from(JSON.stringify({member:'worker',current:null,events:[{id:999,summary:'STALE-REPLY',at:new Date().toISOString(),refs:[]}],older:null})).toString('base64')}).catch(()=>{});
      await pause(200);assert.ok(!await evaluate('document.querySelector(".activity-lines").textContent.includes("STALE-REPLY")'));await screenshot('navigation');return true;
    });
  }
  assert.deepEqual(report.errors,[],'No unhandled page runtime exceptions');
  report.pass=report.checks.every(c=>c.status==='PASS');
}catch(e){report.fatal=String(e.stack||e);report.pass=false;console.error(e);}
finally{
  policy.mode='pass';
  if(ws?.readyState===WebSocket.OPEN){await send('Browser.close').catch(()=>{});ws.close();}
  if(edge){for(let i=0;i<50&&edge.exitCode===null;i++)await pause(100);if(edge.exitCode===null){edge.kill();for(let i=0;i<30&&edge.exitCode===null;i++)await pause(100);}report.cleanup.browserExit=edge.exitCode;report.cleanup.ownedPidExited=edge.exitCode!==null;}
  if(fixture){await fixture.close();report.cleanup.fixtureClosed=true;}
  report.finished=new Date().toISOString();await writeFile(join(output,'edge.log'),edgeLog);await writeFile(join(output,'report.json'),JSON.stringify(report,null,2));
}
if(!report.pass)process.exitCode=1;
