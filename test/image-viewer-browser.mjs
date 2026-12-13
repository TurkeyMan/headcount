// Disposable Edge/CDP browser verification; never retry a policy-denied launch.
// Real HTTP fixture + Edge. Synthetic file paste and delayed fetch scheduling are disclosed.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
const out = resolve(process.env.T117_OUT || 'test/t117-evidence'); mkdirSync(out, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 't117-edge-'));
const log = [], checks = [], attempts = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fixture, edge, ws;
let sequence = 0; const pending = new Map();
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence, timeout = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: ' + method)); }, 15000);
  pending.set(id, { resolve, reject, timeout }); ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expression => {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw Error(r.exceptionDetails.text + ': ' + JSON.stringify(r.exceptionDetails.exception));
  return r.result.value;
};
async function waitFor(expression) {
  const until = Date.now() + 12000;
  while (Date.now() < until) { if (await evaluate(expression)) return; await sleep(80); }
  throw Error('Timed out: ' + expression);
}
async function check(name, expression) {
  const result = await evaluate(expression);
  const state = await evaluate(`({focus:document.activeElement?.outerHTML,keys:window.keyTrace?.slice(-8),title:document.querySelector('.iv-title')?.textContent,status:document.querySelector('.iv-status')?.textContent})`);
  attempts.push({ name, pass: result === true, state });
  writeFileSync(join(out, 'partial-results.json'), JSON.stringify(attempts, null, 2));
  assert.equal(result, true, name); checks.push(name); console.log('PASS ' + name);
}
async function click(selector) {
  const p = await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control');e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...p, button: 'left', clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...p, button: 'left', clickCount: 1 });
}
async function key(key, code, modifiers = 0) {
  const vk = { Escape: 27, Tab: 9, ArrowLeft: 37, ArrowRight: 39 }[key];
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code: code || key, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code: code || key, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  log.push('KEY ' + JSON.stringify({ sent: { key, modifiers }, observed: await evaluate('({event:window.keyTrace?.at(-1),focus:document.activeElement?.outerHTML})') }));
}
async function shot(name) {
  await waitFor('!document.querySelector(".iv-stage img") || document.querySelector(".iv-stage img").complete');
  const s = await cdp('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(out, name + '.png'), Buffer.from(s.data, 'base64'));
}
let navigation = 0;
async function navigate(conv) {
  await cdp('Page.navigate', { url: fixture.base + '/?case=' + ++navigation + '#/conversations/C-' + conv });
  await waitFor(`document.querySelector('.list .row.on')?.getAttribute('href')==='#/conversations/C-${conv}' && !!document.querySelector('.chat textarea') && !!document.querySelector('.msgs .msg')`);
}
async function openFirst() {
  await evaluate(`document.querySelector('.msgs .att-open').scrollIntoView({block:'nearest'});if(window.beforeViewer)beforeViewer.scroll=document.querySelector('.msgs').scrollTop`);
  await click('.msgs .att-open'); await waitFor('!!document.querySelector("dialog.image-viewer[open]")');
}
const titleIs = name => `document.querySelector('.iv-title')?.textContent===${JSON.stringify(name)}`;
const closeModal = async () => { await key('Escape'); await waitFor('!document.querySelector("dialog.image-viewer")'); };
try {
  fixture = await import('./fixtures/image-viewer.ts');
  const edgePath = process.env.T117_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  edge = spawn(edgePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let launchError; edge.on('error', e => { launchError = e; }); edge.stderr.on('data', b => log.push(b.toString()));
  const limit = Date.now() + 15000;
  while (!existsSync(join(profile, 'DevToolsActivePort')) && Date.now() < limit && !launchError) await sleep(100);
  if (launchError) throw launchError;
  const debugPort = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = event => {
    const m = JSON.parse(event.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.timeout); m.error ? p.reject(Error(JSON.stringify(m.error))) : p.resolve(m.result); }
    if (m.method === 'Runtime.exceptionThrown') log.push(JSON.stringify(m));
  };
  await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Network.enable'); await cdp('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `window.keyTrace=[];document.addEventListener('keydown',e=>{keyTrace.push({key:e.key,shiftKey:e.shiftKey,altKey:e.altKey,ctrlKey:e.ctrlKey,metaKey:e.metaKey,target:e.target?.outerHTML});if(keyTrace.length>80)keyTrace.shift()},true)` });
  for (const width of [1280, 400]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 860, deviceScaleFactor: 1, mobile: false });
    await navigate(fixture.multi);
    await waitFor('document.querySelectorAll(".msgs .att-open").length===3');
    await click('.chat textarea'); await cdp('Input.insertText', { text: 'Unsent draft survives viewer ' + width });
    await evaluate(`(()=>{const box=document.querySelector('.chat textarea'),dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(fixture.blue.bytes.toString('base64'))}),c=>c.charCodeAt(0))],'draft.png',{type:'image/png'}));box.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true}));window.beforeViewer={draft:box.value,chat:box,scroll:document.querySelector('.msgs').scrollTop,href:location.href};})()`);
    await shot(width + '-chat-draft');
    await openFirst(); await waitFor('document.querySelector(".iv-stage img")?.complete');
    await check(width + ' selected chronological first image', titleIs('Newest green.png'));
    await check(width + ' modal is labelled and close focused', 'document.querySelector("dialog").getAttribute("aria-labelledby")==="image-viewer-title" && document.activeElement.textContent==="Close"');
    await check(width + ' image and controls fit viewport', '(()=>{const d=document.querySelector("dialog"),r=d.getBoundingClientRect();return r.x>=0&&r.right<=innerWidth&&r.y>=0&&r.bottom<=innerHeight&&[...d.querySelectorAll("button")].filter(b=>!b.hidden).every(b=>b.getBoundingClientRect().height>=44)})()');
    await shot(width + '-viewer');
    await key('Tab'); await check(width + ' tab enters previous', 'document.activeElement.textContent==="Previous"');
    // CDP modifier bits: Alt=1, Ctrl=2, Meta=4, Shift=8.
    await key('Tab', 'Tab', 8);
    await check(width + ' actual Shift+Tab received', 'keyTrace.at(-1).key==="Tab"&&keyTrace.at(-1).shiftKey&&!keyTrace.at(-1).altKey');
    await check(width + ' shift tab returns close', 'document.activeElement.textContent==="Close"');
    for (let i = 0; i < 6; i++) await key('Tab');
    await check(width + ' focus contained', 'document.querySelector("dialog").contains(document.activeElement)');
    await key('ArrowRight'); await check(width + ' duplicate occurrence and escaped name', titleIs('Duplicate <script>.png'));
    await check(width + ' no markup injection', '!document.querySelector("dialog script")');
    await key('ArrowRight'); await waitFor('!document.querySelector(".iv-controls button:last-child").hidden');
    await check(width + ' missing image feedback', 'document.querySelector(".iv-status").textContent.includes("unavailable")'); await shot(width + '-missing');
    await key('ArrowLeft'); await key('ArrowLeft');
    await key('ArrowLeft'); await waitFor(titleIs('Green study.png'));
    await key('ArrowLeft'); await check(width + ' marker order within older message', titleIs('Blue study.png'));
    await key('ArrowLeft'); await waitFor(titleIs('Oldest blue.png'));
    await check(width + ' full accessible history reached', 'document.querySelector(".iv-controls button").disabled'); await shot(width + '-oldest');
    await closeModal();
    await check(width + ' focus and chat state preserved', `document.activeElement===document.querySelector('.msgs .att-open')&&beforeViewer.chat===document.querySelector('.chat textarea')&&beforeViewer.draft===beforeViewer.chat.value&&document.querySelector('.attbar img')&&beforeViewer.href===location.href&&beforeViewer.scroll===document.querySelector('.msgs').scrollTop ? true:false`);
    // Hold a real response after fetch completes, so abort plus stale-application guards are both exercised.
    await evaluate(`window.originalFetch=window.fetch;window.fetch=async(...args)=>{const r=await originalFetch(...args);if(String(args[0]).includes('before_id=')){window.olderHeld=true;await new Promise(ok=>window.releaseOlder=ok);}return r;}`);
    await openFirst(); await key('ArrowLeft'); await waitFor('window.olderHeld===true');
    const initialTitle = await evaluate('document.querySelector(".iv-title").textContent');
    const pollMessage = fixture.h.post(fixture.multi, fixture.me, 'Poll arrived while viewer history held ' + width);
    await waitFor(`document.querySelector('.msgs').textContent.includes('Poll arrived while viewer history held ${width}')`);
    await check(width + ' live poll retains viewer snapshot and composer', `document.querySelector('.iv-title').textContent===${JSON.stringify(initialTitle)}&&document.querySelector('.chat textarea')===beforeViewer.chat&&beforeViewer.chat.value===beforeViewer.draft`);
    await evaluate('releaseOlder()'); await waitFor(titleIs('Green study.png'));
    await closeModal();
    await evaluate('window.olderHeld=false'); await openFirst(); await key('ArrowLeft'); await waitFor('window.olderHeld');
    await closeModal(); await evaluate('releaseOlder();window.fetch=originalFetch');
    await check(width + ' closed delayed page cannot reopen viewer', '!document.querySelector("dialog.image-viewer")');
    // Explicit history failure then retry; native controls remain usable.
    await evaluate(`window.fetch=async(...args)=>{if(String(args[0]).includes('before_id=')){window.fetch=originalFetch;throw Error('fixture transient read failure')}return originalFetch(...args)}`);
    await openFirst(); await key('ArrowLeft'); await waitFor('document.querySelector(".iv-status").textContent.includes("Could not load older")');
    await key('ArrowLeft'); await waitFor(titleIs('Green study.png')); await closeModal();
    await evaluate(`window.olderHeld=false;window.fetch=async(...args)=>{const r=await originalFetch(...args);if(String(args[0]).includes('before_id=')){window.olderHeld=true;await new Promise(ok=>window.releaseOlder=ok)}return r;}`);
    await openFirst(); await key('ArrowLeft'); await waitFor('window.olderHeld');
    await evaluate(`location.hash='#/conversations/C-${fixture.empty}'`); await waitFor('!document.querySelector("dialog.image-viewer")');
    await evaluate('releaseOlder();window.fetch=originalFetch');
    await check(width + ' navigation invalidates held response', '!document.querySelector("dialog.image-viewer")');
    await navigate(fixture.single); await openFirst();
    await check(width + ' single image boundaries', '[...document.querySelectorAll(".iv-controls button")].slice(0,2).every(b=>b.disabled)');
    await shot(width + '-single'); await closeModal();
    // Pane-disposal and abort integration hooks on the actual viewer function.
    await openFirst(); await evaluate('document.querySelector(".chat").remove()'); await waitFor('!document.querySelector("dialog.image-viewer")');
    checks.push(width + ' origin disposal closes viewer');
    // Module-scoped context-abort hooks are covered separately; no globals are added for tests.
    await navigate(fixture.empty); await check(width + ' no image controls in text-only chat', 'document.querySelectorAll(".msgs .att-open").length===0');
    await check(width + ' narrow controls stay in viewport', 'document.documentElement.scrollWidth<=innerWidth');
    await navigate(fixture.sparse); await openFirst(); await key('ArrowLeft');
    await waitFor('document.querySelector(".iv-status").textContent.includes("No images in that page")');
    await check(width + ' text-only page preserves selected occurrence', titleIs('Blue study.png'));
    await key('ArrowLeft'); await waitFor('document.querySelector(".iv-status").textContent.includes("No images in that page")');
    await key('ArrowLeft'); await waitFor('document.querySelector(".iv-controls button").disabled && document.querySelector(".iv-controls span").textContent==="1 of 2"');
    await check(width + ' repeated bounded searches reach oldest', 'document.querySelector(".iv-controls span").textContent==="1 of 2"'); await closeModal();
    // File loss simulates a removed attachment; Retry performs another same-endpoint read.
    const attachment = fixture.h.attachment(5); const saved = readFileSync(attachment.file); rmSync(attachment.file);
    await navigate(fixture.single); await openFirst();
    await waitFor('document.querySelector(".iv-status").textContent.includes("unavailable")');
    writeFileSync(attachment.file, saved); await click('.iv-controls button:last-child');
    await waitFor('document.querySelector(".iv-stage img").naturalWidth===900'); checks.push(width + ' deleted image error and restored retry'); await closeModal();
    await cdp('Page.navigate', { url: fixture.base + '#/decisions' });
    await waitFor('document.querySelectorAll(".side-msgs .att-open").length===2');
    await click('.side-msgs .att-open'); await check(width + ' decision side-chat image selection', titleIs('Blue study.png'));
    await key('ArrowRight'); await check(width + ' decision side-chat ordering', titleIs('Green study.png'));
    await shot(width + '-side-chat'); await closeModal();
    if (width === 400) {
      await click('.drawer-toggle');
      // Programmatic thumbnail activation places a native modal over the open drawer.
      await evaluate(`document.querySelector('.side-msgs .att-open').click()`);
      await waitFor('!!document.querySelector("dialog[open]")');
      await key('Tab'); await check('400 modal owns Tab above drawer', 'document.querySelector("dialog").contains(document.activeElement)');
      await closeModal(); await check('400 modal Escape leaves drawer open', 'document.querySelector("#app-shell").classList.contains("drawer-open")');
      await key('Escape'); await check('400 drawer Escape works after modal closes', '!document.querySelector("#app-shell").classList.contains("drawer-open")');
    }
    // Restore the fixture to make the second width identical.
    fixture.h.db.tx(() => { fixture.h.db.run('DELETE FROM messages_fts WHERE rowid=?', pollMessage); fixture.h.db.run('DELETE FROM messages WHERE id=?', pollMessage); });
  }
  writeFileSync(join(out, 'PASS.json'), JSON.stringify({ checks, count: checks.length }, null, 2));
} catch (error) {
  log.push(error.stack); writeFileSync(join(out, 'FAIL.txt'), error.stack); process.exitCode = 1;
  if (ws?.readyState === WebSocket.OPEN) { try { await shot('failure'); } catch {} }
} finally {
  if (ws?.readyState === WebSocket.OPEN) { try { await cdp('Browser.close'); } catch {} ws.close(); }
  if (edge?.pid) { try { execFileSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {} }
  for (const p of pending.values()) clearTimeout(p.timeout);
  fixture?.web.close(); fixture?.h.db.raw.close();
  // Only directories freshly created by this runner; retain failures if cleanup is refused.
  for (const dir of [profile, fixture?.home].filter(Boolean)) { try {
    assert.equal(dirname(resolve(dir)).toLowerCase(), resolve(tmpdir()).toLowerCase());
    assert.ok(/^(t117-edge-|harness-t117-)/.test(basename(dir)));
    rmSync(dir, { recursive: true, force: true }); log.push('Removed owned ' + dir);
  } catch (e) { log.push('Cleanup pending ' + dir + ': ' + e.message); } }
  const hashes = {};
  for (const path of ['src/web/index.html','src/web.ts','src/web-message-resources.ts','test/fixtures/image-viewer.ts','test/image-viewer-browser.mjs']) hashes[path] = createHash('sha256').update(readFileSync(path)).digest('hex');
  writeFileSync(join(out, 'source-hashes.json'), JSON.stringify(hashes, null, 2));
  writeFileSync(join(out, 'runner.log'), log.join('\n')); console.log('Evidence: ' + out);
}
