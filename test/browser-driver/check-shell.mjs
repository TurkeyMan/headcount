// Explicit D36 fixture composition. No browser launch here; separately permitted helper only.
import fs from 'node:fs/promises';import path from 'node:path';import {fileURLToPath} from 'node:url';import {createHash} from 'node:crypto';
import {startFixture} from './shell-fixture.mjs';
import {captureNullSurface,nullSurfaceValid} from './null-surface.mjs';
import {createRuntimeDiagnostics} from './runtime-diagnostics.mjs';
import {fixtureImage} from './fixture-image.mjs';
const root=path.dirname(fileURLToPath(import.meta.url)),hashes={};
for(const file of (await fs.readdir(root)).filter(f=>/\.(?:html|css|js|mjs)$/.test(f)))hashes[file]=createHash('sha256').update(await fs.readFile(path.join(root,file))).digest('hex');
const sourceIdentity=JSON.parse(await fs.readFile(path.join(root,'source-correspondence.json'),'utf8'));
for(const file of sourceIdentity.files)if(hashes[file.kit]!==file.sha256)throw Error('Source/fixture hash mismatch: '+file.kit);
if(process.argv.includes('--check')){console.log(JSON.stringify({status:'STATIC ONLY',hashes},null,2));process.exit(0);}
const ei=process.argv.indexOf('--endpoint');if(ei<0)throw Error('Owned helper endpoint required');const endpoint=new URL(process.argv[ei+1]);
if(endpoint.protocol!=='http:'||!['127.0.0.1','localhost'].includes(endpoint.hostname))throw Error('Loopback only');
const out=path.join(root,'results','run-'+Date.now());await fs.mkdir(out,{recursive:true});
const report={hashes,checks:[],screenshots:[],error:null,limits:['D36 fixture only; production context/transport absent','No real touch hardware','Reviewed T101/T102/T103/T104/T108 composed with explicit synthetic adapters only; optional follow-ons excluded']};
let viewport={width:null,height:null},stablePhase={id:0,name:'setup',at:new Date().toISOString()},tearingDown=false;
const diagnostics=createRuntimeDiagnostics({file:path.join(out,'runtime-events.jsonl'),context:()=>({sourcePin:sourceIdentity.pin,viewport,stablePhase,lastCheck:report.phase||null})});
function setPhase(name){stablePhase={id:stablePhase.id+1,name,at:new Date().toISOString()};diagnostics.phase(stablePhase);}
async function saveReport(){diagnostics.attach(report);if(report.error)process.exitCode=1;try{await fs.writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));}catch(error){diagnostics.protocolFailure(error,{where:'report-write'});process.exitCode=1;console.error('Diagnostic report write failed',error);}}
setPhase('fixture-setup');
diagnostics.lifecycle('run-identity',{sourcePin:sourceIdentity.pin,hashes});
diagnostics.assertHealthy();
const fixture=await startFixture(root,{composition:true});
let socket, target;
let sequence = 0;
const pending = new Map();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function command(method, params = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) throw Error('CDP connection is not open');
  const id = ++sequence;
  diagnostics.beginCommand(id,method,params);
  report.lastCommand={method,params,at:new Date().toISOString()};
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id);diagnostics.endCommand(id);diagnostics.protocolFailure(Error(`CDP timeout: ${method}`),{commandId:id});reject(Error(`CDP timeout: ${method}`)); }, 10000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails){diagnostics.evaluationException(r.exceptionDetails);throw Error(r.exceptionDetails.text + ': ' + (r.exceptionDetails.exception?.description || expression));}
  return r.result.value;
}
async function assertion(condition, message) { if (!await evaluate(condition)) throw Error(message); }
async function click(selector) {
  const b = await evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); if(!e) throw Error('Missing click target'); e.scrollIntoView({block:'nearest',inline:'nearest'}); const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height}; })()`);
  if (!b.w || !b.h) throw Error('Hidden click target: ' + selector);
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x, y: b.y });
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x, y: b.y, button: 'left', clickCount: 1 });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 });
}
async function key(key, code, virtualKeyCode) {
  await command('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtualKeyCode });
  await command('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKeyCode });
}
async function shot(label, w, h) {
  const file = `${w}x${h}-${label}.png`;
  const r = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true });
  await fs.writeFile(path.join(out, file), Buffer.from(r.data, 'base64'));
  report.screenshots.push({ file, viewport: `${w}x${h}` });
}


async function check(name,condition){report.phase=name;console.log('CHECK '+name);await assertion(condition,name);report.checks.push({name,status:'PASS'});}
async function waitFor(condition,timeout=4000){const end=Date.now()+timeout;while(Date.now()<end){if(await evaluate(condition))return;await delay(40);}throw Error('Readiness: '+condition);}
async function showSidebar(w){if(w<=760&&!await evaluate(`document.querySelector('#app-shell').classList.contains('drawer-open')`))await click('.drawer-toggle');}
async function enterSearch(){await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'});await command('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});}
async function beginSearchTrace(){
  // Reset the background polling schedule through its real lifecycle API so a
  // legitimate periodic refresh cannot be mistaken for a duplicate submission.
  await evaluate(`window.compositionFixture.index.suspend();window.compositionFixture.index.resume()`);
  await waitFor(`!!window.compositionFixture.listRequests.at(-1)?.finished`);
  await evaluate(`window.searchTrace=[];window.searchBaseline=window.compositionFixture.listRequests.length;window.searchStarted=performance.now();if(!window.searchObserverInstalled){window.searchObserverInstalled=true;for(const type of ['keydown','keypress','keyup','submit'])document.addEventListener(type,e=>{if(!e.target.closest('.personal-conversations'))return;window.searchTrace.push({type,key:e.key,trusted:e.isTrusted,phase:'capture',query:window.compositionFixture.index.snapshot().query});if(type==='submit'){queueMicrotask(()=>window.searchTrace.push({type,trusted:e.isTrusted,phase:'capture-microtask',prevented:e.defaultPrevented,query:window.compositionFixture.index.snapshot().query}));setTimeout(()=>window.searchTrace.push({type,trusted:e.isTrusted,phase:'post-dispatch',prevented:e.defaultPrevented,query:window.compositionFixture.index.snapshot().query}),0)}},true)}`);
}
async function checkSearchTrace(w,label){
  await waitFor(`window.searchTrace.some(e=>e.type==='submit'&&e.phase==='post-dispatch') && window.compositionFixture.index.snapshot().query==='Review' && document.querySelectorAll('.pc-row').length===1`);
  const trace=await evaluate(`({events:window.searchTrace,requests:window.compositionFixture.listRequests.slice(window.searchBaseline),duration:performance.now()-window.searchStarted,state:window.compositionFixture.index.snapshot()})`);
  report.search??=[];report.search.push({viewport:w,label,...trace});
  await check(w+' '+label+' real submit and one query',JSON.stringify(trace.duration<4000&&trace.events.filter(e=>e.type==='submit'&&e.phase==='capture').length===1&&trace.events.filter(e=>e.type==='submit'&&e.phase==='capture'&&e.trusted).length===1&&trace.events.filter(e=>e.type==='submit'&&e.phase==='post-dispatch'&&e.trusted&&e.prevented).length===1&&trace.state.query==='Review'&&trace.state.rows.length===1&&trace.state.rows[0].id==='C-2'&&trace.requests.length===1&&trace.requests[0].query==='Review'&&trace.requests[0].finished!==undefined&&trace.requests[0].rowIds.length===1&&trace.requests[0].rowIds[0]==='C-2'));
}
async function openDM(w){
  await click('.client-rail a[href="#/team"]');await waitFor(`!document.querySelector('#message-pane-host').hidden`);
  await showSidebar(w);await click('.person[data-handle=morgan] .person-name');
  await waitFor(`!!document.querySelector('.message-pane.active textarea')`);
}
try{
  const response=await fetch(new URL('/json/new?'+encodeURIComponent('about:blank'),endpoint),{method:'PUT'});target=await response.json();
  const wsURL=new URL(target.webSocketDebuggerUrl);if(!['127.0.0.1','localhost'].includes(wsURL.hostname))throw Error('Foreign endpoint');socket=new WebSocket(wsURL);
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  socket.addEventListener('message',e=>{try{const m=JSON.parse(e.data);diagnostics.observe(m);const p=pending.get(m.id);if(!p)return;clearTimeout(p.timer);pending.delete(m.id);diagnostics.endCommand(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);}catch(error){diagnostics.protocolFailure(error,{where:'CDP-message',raw:String(e.data)});for(const p of pending.values()){clearTimeout(p.timer);p.reject(error);}pending.clear();}});
  socket.addEventListener('close',()=>{diagnostics.lifecycle('socket-closed');if(!tearingDown)diagnostics.protocolFailure(Error('Unexpected CDP close'));for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('CDP closed'));}pending.clear();});
  // Capture listeners exist before Runtime.enable can emit its initial events.
  await command('Page.enable');await command('Runtime.enable');
  for(const [w,h] of [[1440,900],[1280,900],[400,860]]){
    viewport={width:w,height:h};setPhase('viewport-start');
    await command('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:false});
    const before=await(await fetch(fixture.url+'/fixture/metrics')).json();
    setPhase('ordinary-entry');
    await command('Page.navigate',{url:fixture.url+'/#/conversations'});
    await waitFor(`!!document.querySelector('#context-sidebar .list a[href="#/conversations/C-1"]')`);
    const after=await(await fetch(fixture.url+'/fixture/metrics')).json();
    await check(w+' ordinary legacy entry',JSON.stringify(after.legacyConversationReads===before.legacyConversationReads+1));
    await check(w+' unconfigured has no injected list',`!document.querySelector('.personal-conversations') && document.querySelector('#message-pane-host').hidden`);
    await showSidebar(w);await shot('legacy',w,h);
    await command('Page.navigate',{url:fixture.url+'/#/conversations/new'});
    await waitFor(`document.querySelectorAll('#main input[type=checkbox]').length===28`);
    await check(w+' legacy New chooser retained',`document.querySelector('#main').textContent.includes('Opening message') && !window.compositionFixture`);
    setPhase('composed-entry');
    await command('Page.navigate',{url:fixture.url+'/?composed=1#/team/morgan/chat'});
    await waitFor(`!!window.compositionFixtureReady`);
    await check(w+' initial absent context defers installation',`window.compositionFixture.installations===0 && window.compositionFixture.workspace===null && !document.querySelector('.message-pane') && (${nullSurfaceValid.toString()})((${captureNullSurface.toString()})(document))`);
    await check(w+' invalid factory input has no DOM side effects',`(async()=>{const {installMessageWorkspace}=await import('/assets/message-workspace.js');const host=document.querySelector('#message-pane-host'),before=host.innerHTML;try{installMessageWorkspace({shell:{paneHost:host},company:null,store:{}});return false;}catch(error){return /Valid initial/.test(error.message)&&host.innerHTML===before;}})()`);
    await evaluate(`window.compositionFixture.select('fixture-alpha')`);
    await waitFor(`document.querySelector('#message-pane-host .msgs')?.textContent.includes('Alpha fixture')`);
    const configuredBaseline=await(await fetch(fixture.url+'/fixture/metrics')).json();
    await waitFor(`document.querySelector('.client-rail a[href="#/decisions"]').getAttribute('aria-label')==='Attention: 1 open requests, 50+ unread alerts'`);
    await check(w+' rail counts available with Attention detail suspended',`window.compositionFixture.attention.countsSnapshot().unreadAlerts===51 && document.querySelector('.attention').closest('[hidden]')`);
    await check(w+' default message renderer receives ticket title metadata',`document.querySelector('.message-pane .msgs a[href="#/tickets/T-73"]')?.textContent.includes('Alpha fixture ticket')`);
    await check(w+' configured identity',`window.compositionFixture.workspace.controller.snapshot().company.id==='fixture-alpha'`);
    await check(w+' complementary visible hosts',`!document.querySelector('#message-pane-host').hidden && document.querySelector('#view-host').hidden`);
    await check(w+' exact viewport/no page overflow',`innerWidth===${w}&&innerHeight===${h}&&document.documentElement.scrollWidth<=innerWidth+1`);
    setPhase('picker-lifecycle');
    await command('Page.navigate',{url:fixture.url+'/?composed=1#/team/morgan/session'});
    await waitFor(`!!window.compositionFixtureReady`);await evaluate(`window.compositionFixture.select('fixture-alpha')`);
    await waitFor(`document.querySelector('#main').textContent.includes('Morgan')`);
    await waitFor(`!!document.querySelector('.model-action:not(:disabled)')`);
    await click('.model-action');await waitFor(`!!document.querySelector('.model-dialog .model-options button')`);
    await key('Escape','Escape',27);await waitFor(`!document.querySelector('.model-dialog')&&document.activeElement.classList.contains('model-action')`);
    await check(w+' picker native Escape completes close before focus return',`document.activeElement.isConnected&&document.activeElement.classList.contains('model-action')`);
    await click('.model-action');await waitFor(`!!document.querySelector('.model-dialog .model-options button')`);
    await click('.model-dialog > button');await waitFor(`!document.querySelector('.model-dialog')&&document.activeElement.classList.contains('model-action')`);
    await check(w+' picker native Cancel closes without mutation',JSON.stringify((await(await fetch(fixture.url+'/fixture/metrics')).json()).modelActionWrites===0));
    await click('.model-action');await waitFor(`!!document.querySelector('.model-dialog .model-options button')`);
    await evaluate(`location.hash='#/team/morgan/chat'`);await waitFor(`!document.querySelector('.model-dialog')&&!document.querySelector('#message-pane-host').hidden`);
    await check(w+' picker hash navigation closes before pane dispatch',`!document.querySelector('.model-dialog')&&!document.activeElement.classList.contains('model-action')`);
    await evaluate(`location.hash='#/team/morgan/session'`);await waitFor(`!!document.querySelector('.model-action:not(:disabled)')&&!document.querySelector('#view-host').hidden`);
    await click('.model-action');await waitFor(`!!document.querySelector('.model-dialog .model-options button')`);
    await click('.model-dialog .model-options button');
    await evaluate(`window.oldModelAction=document.querySelector('.model-dialog .actions button');window.modelMain=document.querySelector('#main');window.compositionFixture.select('not-a-company');window.modelNullSurface=(${captureNullSurface.toString()})(document,window.modelMain);window.compositionFixture.select('fixture-alpha');window.oldModelAction.click()`);
    await waitFor(`!document.querySelector('.model-dialog')`);
    const modelStats=await(await fetch(fixture.url+'/fixture/metrics')).json();
    await check(w+' picker null ABA closes and suppresses synthetic stale action',JSON.stringify(modelStats.modelActionWrites===0));
    await check(w+' picker close cannot restore old company focus',`(${nullSurfaceValid.toString()})(window.modelNullSurface,true)&&!window.oldModelAction.isConnected&&!document.activeElement.classList.contains('model-action')`);
    await showSidebar(w);await click('.person[data-handle=riley] .row-info');
    setPhase('person-null-ABA');
    await evaluate(`window.nullMain=document.querySelector('#main');window.oldDetailTrigger=document.querySelector('.person[data-handle=riley] .row-info');document.querySelector('#project-slot').textContent='Alpha project';window.compositionFixture.select('not-a-company');window.nullSurface=(${captureNullSurface.toString()})(document,window.nullMain);window.compositionFixture.select('fixture-alpha');window.compositionFixture.select('fixture-beta');window.compositionFixture.select('fixture-alpha')`);
    await waitFor(`!document.querySelector('dialog.person-details')`);
    await check(w+' detail dialog null transaction clears chrome and suppresses ABA focus return',`(${nullSurfaceValid.toString()})(window.nullSurface,true)&&document.activeElement!==window.oldDetailTrigger&&!document.activeElement.classList.contains('row-info')`);
    setPhase('composed-entry');
    await command('Page.navigate',{url:fixture.url+'/?composed=1#/team/morgan/chat'});await waitFor(`!!window.compositionFixtureReady`);await evaluate(`window.compositionFixture.select('fixture-alpha')`);await waitFor(`document.querySelector('#message-pane-host .msgs')?.textContent.includes('Alpha fixture')`);
    await showSidebar(w);await click('.person[data-handle=riley] .row-info');
    await evaluate(`window.compositionFixture.select('fixture-beta')`);await waitFor(`!document.querySelector('dialog.person-details')`);
    await check(w+' company change closes old dialog without focusing new row',`window.compositionFixture.workspace.controller.snapshot().company.id==='fixture-beta' && !document.activeElement.classList.contains('row-info')`);
    await evaluate(`window.compositionFixture.select('fixture-alpha')`);await waitFor(`document.querySelector('#message-pane-host .msgs')?.textContent.includes('Alpha fixture')`);
    if(w<=760&&await evaluate(`document.querySelector('#app-shell').classList.contains('drawer-open')`))await click('.drawer-close');
    setPhase('pane-draft-attachment');
    await evaluate(`window.originalComposer=document.querySelector('.message-pane textarea')`);
    await click('.message-pane.active textarea');await command('Input.insertText',{text:'Unsent Alpha '+w});
    const attachmentText=await evaluate(`document.querySelector('.message-pane.active textarea').value`);
    const pasteFixture=`(()=>{const dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(fixtureImage.base64)}),c=>c.charCodeAt(0))],'draft.png',{type:'image/png'}));document.querySelector('.message-pane.active textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}))})()`;
    await evaluate(pasteFixture);
    const usableAttachment=`(async()=>{const image=document.querySelector('.message-pane.active .attbar img'),remove=document.querySelector('.message-pane.active .attbar .thumb button');if(!image||!remove)return false;await image.decode();const tray=remove.closest('.attbar'),r=remove.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return window.compositionFixture.store.draft(window.compositionFixture.company,{kind:'worker',id:'morgan'}).state.files.length===1&&image.complete&&image.naturalWidth===${fixtureImage.width}&&image.naturalHeight===${fixtureImage.height}&&remove.getAttribute('aria-label')==='Remove draft.png'&&tray.scrollWidth<=tray.clientWidth+1&&r.width>=44&&r.height>=${w<=759?44:32}&&r.x>=0&&r.y>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&(hit===remove||remove.contains(hit));})()`;
    await assertion(usableAttachment,'Valid decoded attachment and visible hit-testable Remove');
    await click('.message-pane.active textarea');
    await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',modifiers:1,windowsVirtualKeyCode:9});
    await command('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',modifiers:1,windowsVirtualKeyCode:9});
    await assertion(`document.activeElement===document.querySelector('.message-pane.active .attbar .thumb button')`,'Remove reachable by native ShiftTab');
    await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'});
    await command('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await waitFor(`window.compositionFixture.store.draft(window.compositionFixture.company,{kind:'worker',id:'morgan'}).state.files.length===0`);
    await assertion(`document.querySelector('.message-pane.active textarea').value===${JSON.stringify(attachmentText)}`,'Remove retains draft text');
    await evaluate(pasteFixture);
    await check(w+' pasted attachment in composed renderer',usableAttachment);
    setPhase('list-search');
    await click('.client-rail a[href="#/conversations"]');await waitFor(`document.querySelectorAll('.pc-row').length===2`);
    await showSidebar(w);
    await check(w+' sidebar source does not remount composer',`window.originalComposer===document.querySelector('.message-pane textarea')`);
    await check(w+' Mine selected strong',`(()=>{const a=document.querySelector('.pc-modes [aria-pressed=true]'),b=document.querySelector('.pc-modes [aria-pressed=false]');return a.textContent==='Mine'&&getComputedStyle(a).backgroundColor!==getComputedStyle(b).backgroundColor})()`);
    await beginSearchTrace();await click('.personal-conversations input[type=search]');await command('Input.insertText',{text:'Review'});await enterSearch();
    await checkSearchTrace(w,'Enter search');
    await beginSearchTrace();await click('.personal-conversations form button');await checkSearchTrace(w,'visible Search button');
    await click('.pc-modes button:last-child');await waitFor(`window.compositionFixture.index.snapshot().mode==='discover'`);
    await check(w+' Discover selected strong',`(()=>{const a=document.querySelector('.pc-modes [aria-pressed=true]'),b=document.querySelector('.pc-modes [aria-pressed=false]');return a.textContent==='Discover'&&getComputedStyle(a).backgroundColor!==getComputedStyle(b).backgroundColor})()`);
    await click('.personal-conversations input[type=search]');await command('Input.insertText',{text:' pending'});
    const pollStart=await evaluate('window.compositionFixture.listRequests.length');
    await waitFor(`window.compositionFixture.listRequests.length>${pollStart} && !!window.compositionFixture.listRequests.at(-1).finished`,6500);
    await check(w+' normal live poll retains query rows and focused search',`window.compositionFixture.index.snapshot().query==='Review'&&window.compositionFixture.index.snapshot().rows.length===1&&window.compositionFixture.index.snapshot().rows[0].id==='C-2'&&document.activeElement===document.querySelector('.personal-conversations input')&&document.activeElement.value==='Review pending'`);
    await command('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});await command('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});await command('Input.insertText',{text:'Review'});
    await shot('conversations',w,h);await click('.pc-row');
    await waitFor(`window.compositionFixture.workspace.controller.snapshot().panes.length===2`);
    await check(w+' narrow list selection closes drawer',`!document.querySelector('#app-shell').classList.contains('drawer-open')`);
    await check(w+' duplicate list open uses panes',`window.compositionFixture.workspace.controller.snapshot().panes.some(p=>p.destination.id==='C-2')`);
    await shot('panes',w,h);
    setPhase('tickets-editor-origin');
    await click('.client-rail a[href="#/tickets"]');await waitFor(`document.querySelector('#message-pane-host').hidden && !document.querySelector('#view-host').hidden`);
    const readCount=await evaluate('window.compositionFixture.reads.length');await delay(260);
    await check(w+' non-message navigation suspends pane reads',JSON.stringify(readCount===await evaluate('window.compositionFixture.reads.length')));
    await check(w+' list suspends while hidden',`window.compositionFixture.index.snapshot().suspended`);
    await showSidebar(w);await waitFor(`!!document.querySelector('.ticket-list a[href="#/tickets/T-73"]')`);await click('.ticket-list a[href="#/tickets/T-73"]');
    await waitFor(`document.querySelector('.ticket-detail h1')?.textContent.includes('Alpha fixture ticket')`);
    await check(w+' configured Tickets host restores selection',`window.compositionFixture.tickets.snapshot().companyId==='fixture-alpha'&&window.compositionFixture.tickets.snapshot().ticketId==='T-73'`);
    await click('.ticket-detail header .ticket-actions button');await waitFor(`!!document.querySelector('dialog.ticket-editor')`);
    await evaluate(`window.nativeTicketDialog=document.querySelector('dialog.ticket-editor')`);
    await click('dialog.ticket-editor input[name=title]');await command('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});await command('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});await command('Input.insertText',{text:'Uncommitted ticket '+w});
    const ticketPoll=await evaluate('window.compositionFixture.ticketReads.length');await waitFor(`window.compositionFixture.ticketReads.length>${ticketPoll}`,6500);
    await check(w+' ticket draft survives actual module poll',`document.querySelector('dialog.ticket-editor')===window.nativeTicketDialog&&document.querySelector('dialog.ticket-editor input[name=title]').value===${JSON.stringify('Uncommitted ticket '+w)}`);
    const beforeCancel=await evaluate('window.compositionFixture.writes.length');await key('Escape','Escape',27);await waitFor(`!document.querySelector('dialog.ticket-editor')`);
    await check(w+' ticket Escape is nonmutating',JSON.stringify(beforeCancel===await evaluate('window.compositionFixture.writes.length')));
    await click('.ticket-detail header .ticket-actions button');await waitFor(`!!document.querySelector('dialog.ticket-editor')`);await click('dialog.ticket-editor input[name=title]');
    await command('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});await command('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});await command('Input.insertText',{text:'Edited Alpha native '+w});
    await evaluate(`window.compositionFixture.holdWrites(true)`);const beforeTicketOutcome=await evaluate('window.compositionFixture.store.outcomes().length');await click('dialog.ticket-editor button[type=submit]');await waitFor(`window.compositionFixture.writes.at(-1)?.name==='ticket_update'`);
    await evaluate(`window.compositionFixture.select('fixture-beta');window.compositionFixture.releaseWrites()`);await waitFor(`window.compositionFixture.store.outcomes().length>${beforeTicketOutcome}`);
    await check(w+' accepted ticket write outcome remains at origin',`window.compositionFixture.store.outcomes().at(-1).origin.companyId==='fixture-alpha'&&!document.querySelector('dialog.ticket-editor')`);
    await shot('tickets-origin',w,h);await evaluate(`window.compositionFixture.select('fixture-alpha')`);await waitFor(`document.querySelector('.ticket-detail h1')?.textContent===${JSON.stringify('Edited Alpha native '+w)}`);
    await check(w+' ticket return reveals saved original-company result',`window.compositionFixture.tickets.snapshot().ticketId==='T-73'`);
    await shot('tickets',w,h);

    await openDM(w);
    await check(w+' navigation preserves text/files',`document.querySelector('.message-pane.active textarea').value===${JSON.stringify('Unsent Alpha '+w)} && window.compositionFixture.store.draft(window.compositionFixture.company,{kind:'worker',id:'morgan'}).state.files.length===1`);
    await click('.message-pane.active .message-pane-header button:last-child');
    await openDM(w);
    await check(w+' same-route reopen retains draft',`document.querySelector('.message-pane.active textarea').value===${JSON.stringify('Unsent Alpha '+w)}`);
    await click('.client-rail a[href="#/conversations"]');await showSidebar(w);
    await check(w+' filter survives view navigation',`document.querySelector('.personal-conversations input').value==='Review' && window.compositionFixture.index.snapshot().mode==='discover'`);
    setPhase('attention-counts-read');
    await click('.client-rail a[href="#/decisions"]');await waitFor(`!!document.querySelector('.attention') && !document.querySelector('.attention').closest('[hidden]') && document.querySelector('.attention').textContent.includes('@manu')`);
    await check(w+' Attention actual pane draft retained while suspended',`window.compositionFixture.store.draft(window.compositionFixture.company,{kind:'worker',id:'morgan'}).state.text===${JSON.stringify('Unsent Alpha '+w)}&&window.compositionFixture.store.draft(window.compositionFixture.company,{kind:'worker',id:'morgan'}).state.files.length===1 && document.querySelector('.client-rail a[href="#/decisions"]').getAttribute('aria-label')==='Attention: 1 open requests, 50+ unread alerts'&&[...document.querySelectorAll('.attention-row > p:first-child')].some(n=>n.textContent==='fixture · unread')`);
    await shot('attention',w,h);
    await evaluate(`window.compositionFixture.holdWrites(true)`);await click('.attention > button');await waitFor(`window.compositionFixture.writes.at(-1)?.name==='markAllRead'`);
    await evaluate(`window.compositionFixture.select('fixture-beta');window.compositionFixture.releaseWrites()`);await waitFor(`window.compositionFixture.store.outcomes().some(o=>o.origin.companyId==='fixture-alpha')`);
    await waitFor(`window.compositionFixture.attention.countsSnapshot().context.id==='fixture-beta'&&window.compositionFixture.attention.countsSnapshot().unreadAlerts===51`);
    await check(w+' other-company rail unaffected by original write',`window.compositionFixture.unread.get('fixture-alpha')===0&&window.compositionFixture.attention.countsSnapshot().unreadAlerts===51`);
    await check(w+' Attention accepted write reports displayed origin scope',`window.compositionFixture.writes.at(-1).scope.recipient==='@manu'&&window.compositionFixture.writes.at(-1).scope.companyId==='fixture-alpha'`);
    await evaluate(`window.compositionFixture.select('fixture-alpha')`);await click('.client-rail a[href="#/conversations"]');await showSidebar(w);await waitFor(`document.querySelector('.pc-row')?.textContent.includes('Review')`);
    await waitFor(`window.compositionFixture.attention.countsSnapshot().unreadAlerts===0`);
    await check(w+' original-company rail reflects synthetic scoped read result',`document.querySelector('.client-rail a[href="#/decisions"]').getAttribute('aria-label')==='Attention: 1 open requests, 0 unread alerts'`);
    await check(w+' Attention return reaches retained list and pane draft',`window.compositionFixture.index.snapshot().query==='Review'&&window.compositionFixture.store.draft(window.compositionFixture.company,{kind:'worker',id:'morgan'}).state.text===${JSON.stringify('Unsent Alpha '+w)}`);
    const metrics=await(await fetch(fixture.url+'/fixture/metrics')).json();
    await check(w+' configured index avoids legacy fetch',JSON.stringify(metrics.legacyConversationReads===configuredBaseline.legacyConversationReads));
    setPhase('held-list-null');
    await evaluate(`window.compositionFixture.holdLists(true);void window.compositionFixture.index.refresh()`);
    await waitFor(`window.compositionFixture.pendingListCount>0`);
    if(w<=760)await click('.drawer-close');
    await evaluate(`window.nullListMain=document.querySelector('#main');window.compositionFixture.select('not-a-company')`);
    await check(w+' null company fail closed',`window.compositionFixture.workspace.controller.snapshot().company===null && document.querySelector('#message-pane-host').hidden && !document.querySelector('.pc-row') && (${nullSurfaceValid.toString()})((${captureNullSurface.toString()})(document,window.nullListMain),true)`);
    await shot('no-company',w,h);
    await evaluate(`window.compositionFixture.holdLists(false);window.compositionFixture.select('fixture-beta');window.compositionFixture.releaseLists()`);await waitFor(`window.compositionFixture.workspace.controller.snapshot().company?.id==='fixture-beta'`);
    await waitFor(`document.querySelector('.pc-row')?.textContent.includes('Beta fixture')`);
    await check(w+' null invalidates stale list response',`![...document.querySelectorAll('.pc-row')].some(n=>n.textContent.includes('Alpha fixture')||n.textContent.includes('DELAYED LIST'))`);
    await openDM(w);
    await check(w+' colliding IDs isolate drafts',`document.querySelector('.message-pane.active textarea').value==='' && document.querySelector('#message-pane-host .msgs').textContent.includes('Beta fixture')`);
    await evaluate(`window.compositionFixture.select('fixture-alpha')`);await openDM(w);
    await check(w+' return company restores draft',`document.querySelector('.message-pane.active textarea').value===${JSON.stringify('Unsent Alpha '+w)}`);
    setPhase('held-read-ABA');
    await evaluate(`window.compositionFixture.holdReads(true)`);await waitFor(`window.compositionFixture.pendingReadCount>0`);
    await evaluate(`window.compositionFixture.select('fixture-beta');window.compositionFixture.holdReads(false);window.compositionFixture.select('fixture-alpha');window.compositionFixture.releaseReads()`);
    await waitFor(`document.querySelector('#message-pane-host .msgs')?.textContent.includes('Alpha fixture')`);await delay(180);
    await check(w+' ABA stale reads suppressed',`!document.querySelector('#message-pane-host').textContent.includes('DELAYED BEFORE SWITCH')`);
    await click('.client-rail a[href="#/conversations"]');await waitFor(`!window.compositionFixture.index.snapshot().suspended`);
    setPhase('held-list-null');
    await evaluate(`window.compositionFixture.holdLists(true);void window.compositionFixture.index.refresh()`);await waitFor(`window.compositionFixture.pendingListCount>0`);
    await evaluate(`window.compositionFixture.select('fixture-beta');window.compositionFixture.holdLists(false);window.compositionFixture.select('fixture-alpha');window.compositionFixture.releaseLists()`);
    await waitFor(`document.querySelector('.pc-row')?.textContent.includes('Alpha fixture')`);
    await check(w+' ABA stale lists suppressed',`![...document.querySelectorAll('.pc-row')].some(n=>n.textContent.includes('DELAYED LIST')||n.textContent.includes('Beta fixture'))`);
    await openDM(w);await evaluate(`window.compositionFixture.failReads(true);window.compositionFixture.holdReads(true)`);await waitFor(`window.compositionFixture.pendingReadCount>0`);
    await evaluate(`window.compositionFixture.select('fixture-beta');window.compositionFixture.failReads(false);window.compositionFixture.holdReads(false);window.compositionFixture.select('fixture-alpha');window.compositionFixture.releaseReads()`);
    await waitFor(`document.querySelector('#message-pane-host .msgs')?.textContent.includes('Alpha fixture')`);
    await check(w+' ABA old error cannot replace active pane',`!document.querySelector('#message-pane-host').textContent.includes('OLD COMPANY READ ERROR')`);
    await click('.client-rail a[href="#/conversations"]');await evaluate(`window.compositionFixture.failLists(true);window.compositionFixture.holdLists(true);void window.compositionFixture.index.refresh()`);await waitFor(`window.compositionFixture.pendingListCount>0`);
    await evaluate(`window.compositionFixture.select('fixture-beta');window.compositionFixture.failLists(false);window.compositionFixture.holdLists(false);window.compositionFixture.select('fixture-alpha');window.compositionFixture.releaseLists()`);
    await waitFor(`document.querySelector('.pc-row')?.textContent.includes('Alpha fixture')`);
    await check(w+' ABA old error cannot replace active list',`!document.querySelector('.personal-conversations').textContent.includes('OLD COMPANY LIST ERROR')`);
    await openDM(w);
    setPhase('origin-write-outcomes');
    await evaluate(`window.compositionFixture.holdWrites(true);window.compositionFixture.store.draft(window.compositionFixture.company,{kind:'worker',id:'morgan'}).setText('Origin-labelled write')`);
    const outcomeCount=await evaluate('window.compositionFixture.store.outcomes().length');
    await click('.message-pane.active textarea');await key('Enter','Enter',13);
    await waitFor(`window.compositionFixture.store.draft(window.compositionFixture.company,{kind:'worker',id:'morgan'}).state.busy`);
    await evaluate(`window.compositionFixture.select('fixture-beta');window.compositionFixture.releaseWrites()`);
    await waitFor(`window.compositionFixture.store.outcomes().length>${outcomeCount}`);
    await check(w+' accepted write remains origin bound',`window.compositionFixture.writes.at(-1).origin.companyId==='fixture-alpha' && window.compositionFixture.store.outcomes().at(-1).origin.companyId==='fixture-alpha' && document.querySelector('#fixture-outcomes').textContent.includes('Alpha fixture')`);
    await evaluate(`for(let i=0;i<12;i++)window.compositionFixture.store.report({companyId:'fixture-alpha',companyName:'Alpha fixture',destination:{id:'morgan'}},'success','Outcome '+i);document.querySelector('#fixture-outcomes').scrollTop=100000`);
    await check(w+' outcome log scrolls in viewport',`(()=>{const n=document.querySelector('#fixture-outcomes'),r=n.getBoundingClientRect(),last=n.lastElementChild.getBoundingClientRect();return n.scrollHeight>n.clientHeight&&r.bottom<=innerHeight&&last.bottom<=r.bottom+1})()`);
    await shot('outcomes',w,h);
    setPhase('exception-gate');
    await check(w+' no browser exceptions',JSON.stringify(diagnostics.exceptions.length===0&&diagnostics.failures.length===0));
  }
}catch(error){report.error=String(error.stack||error);report.failedCommand=report.lastCommand;process.exitCode=1;try{report.state=await evaluate(`({company:window.compositionFixture?.workspace.controller.snapshot().company,hash:location.hash,active:document.activeElement?.outerHTML?.slice(0,600),paneHidden:document.querySelector('#message-pane-host')?.hidden,viewHidden:document.querySelector('#view-host')?.hidden,index:window.compositionFixture?.index.snapshot(),searchTrace:window.searchTrace,listRequests:window.compositionFixture?.listRequests})`);const size=await evaluate('({w:innerWidth,h:innerHeight})');await shot('failure',size.w,size.h);}catch{}}
finally{
  tearingDown=true;setPhase('teardown');await saveReport();
  const socketClosed=new Promise(resolve=>{if(!socket||socket.readyState===WebSocket.CLOSED)return resolve();const timer=setTimeout(()=>{diagnostics.protocolFailure(Error('CDP teardown close timeout'));resolve();},2000);socket.addEventListener('close',()=>{clearTimeout(timer);resolve();},{once:true});});
  if(target?.id)try{await fetch(new URL('/json/close/'+encodeURIComponent(target.id),endpoint),{signal:AbortSignal.timeout(2000)});}catch(error){diagnostics.protocolFailure(error,{where:'target-close'});}
  socket?.close();await socketClosed;
  try{await fixture.close();}catch(error){diagnostics.protocolFailure(error,{where:'fixture-close'});}
  report.finished=new Date().toISOString();diagnostics.lifecycle('teardown-complete');await saveReport();console.log(JSON.stringify({out,pass:report.checks.length,error:report.error}));
}
