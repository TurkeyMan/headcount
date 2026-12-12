// PREPARED, NOT RUN by the author. Run only in a session permitted to launch this browser.
// Uses the actual T-86 disposable backend + actual committed HTML; no API mocks or product CSS overlays.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)), out = join(root, 'evidence');
mkdirSync(out, { recursive: true });
const log = [], sleep = ms => new Promise(r => setTimeout(r, ms));
const say = text => { console.log(text); log.push(String(text)); };
const base = 'http://127.0.0.1:18886';
let fixture, edge, ws, seq = 0, fixtureLog = '';
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: ' + method)); }, 10000);
  pending.set(id, message => { clearTimeout(timer); message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result); });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expression => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
};
const waitFor = async expression => {
  for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await sleep(100); }
  throw Error('Timed out waiting for ' + expression);
};
const shot = async name => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(out, name + '.png'), Buffer.from(r.data, 'base64'));
};
const click = async selector => {
  const point = await evaluate(`(() => {
    const e = document.querySelector(${JSON.stringify(selector)});
    if (!e || e.disabled) throw Error('Missing/disabled click target ' + ${JSON.stringify(selector)});
    e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect();
    return [r.x+r.width/2,r.y+r.height/2];
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point[0], y: point[1], button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point[0], y: point[1], button: 'left', clickCount: 1 });
};
const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
  // Enter must carry its character to exercise Chromium's native keypress/default button activation.
  const text = key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {};
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, modifiers, ...text });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode, modifiers });
};
const fill = async (selector, text) => {
  await click(selector); await key('a', 'KeyA', 65, 2); await key('Backspace', 'Backspace', 8);
  await send('Input.insertText', { text });
};
const box = '.chat textarea', thumbs = '.chat .attbar .thumb';
const route = async (hash, selector = box) => {
  await evaluate(`location.hash=${JSON.stringify(hash)}`);
  await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`);
  // Wait for the async route's replacement, including when the old view had the same selector.
  await sleep(250);
};
const count = async (selector = thumbs) => evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
const attach = async (name, { selector = box, type = 'image/png', drop = false, bad = false, oversize = false, text = false } = {}) => {
  await evaluate(`(async () => {
    const type=${JSON.stringify(type)}, c=document.createElement('canvas');c.width=8;c.height=8;
    c.getContext('2d').fillStyle='red';c.getContext('2d').fillRect(0,0,8,8);
    const blob=type==='image/gif'?new Blob([Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),x=>x.charCodeAt(0))],{type}):await new Promise(ok=>c.toBlob(ok,type));
    const f=new File([${bad ? "'invalid image bytes'" : oversize ? 'new Uint8Array(5*1024*1024+1)' : 'blob'}],${JSON.stringify(name)},{type});
    const dt=new DataTransfer();dt.items.add(f);${text ? "dt.setData('text/plain','Text wins');" : ''}
    const target=document.querySelector(${JSON.stringify(selector)});
    target.dispatchEvent(${drop ? "new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true})" : "new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true})"});
  })()`);
};
try {
  for (const url of [base, 'http://127.0.0.1:9386']) {
    let occupied = false;
    try { await fetch(url, { signal: AbortSignal.timeout(700) }); occupied = true; } catch {}
    if (occupied) throw Error('Refusing occupied fixture/debug port: ' + url);
  }
  fixture = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'test/draft-fixture.ts'], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [fixture.stdout, fixture.stderr]) stream.on('data', d => { fixtureLog += d; });
  for (let i = 0; i < 100 && !fixtureLog.includes('T86 READY'); i++) { if (fixture.exitCode !== null) throw Error(fixtureLog); await sleep(100); }
  if (!fixtureLog.includes('T86 READY')) throw Error('Fixture readiness timeout: ' + fixtureLog);
  const manifest = JSON.parse(fixtureLog.match(/T86 READY (.*)/)[1]);
  edge = spawn(process.env.T86_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', [
    '--headless=new', '--remote-debugging-port=9386', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + join(out, 'edge-profile-' + Date.now()), '--no-first-run', 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  edge.on('error', e => say('Browser launch error: ' + e.message));
  let target;
  for (let i = 0; i < 40 && !target; i++) { await sleep(200); try { target = (await (await fetch('http://127.0.0.1:9386/json')).json()).find(t => t.type === 'page'); } catch {} }
  if (!target) throw Error('Permitted browser unavailable; do not retry a policy rejection');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.addEventListener('open', ok, { once: true }); ws.addEventListener('error', bad, { once: true }); });
  ws.addEventListener('message', e => { const m = JSON.parse(e.data), resolve = pending.get(m.id); if (resolve) { pending.delete(m.id); resolve(m); } });
  await send('Page.enable'); say(JSON.stringify(await send('Browser.getVersion')));
  say('Actual source/backend, disposable data. Attachment events use synthetic DataTransfer/ClipboardEvent; click and text use trusted CDP. No product CSS/API mocks.');
  for (const width of [1280, 400]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: base + '/#/team/alice' }); await waitFor('!!document.querySelector(".chat textarea")');
    await fill(box, 'Alice draft ' + width); await attach('alice.png');
    assert.equal(await count(), 1);
    await route('#/team/bob'); assert.equal(await count(), 0); assert.equal(await evaluate(`document.querySelector('${box}').value`), '');
    await fill(box, 'Bob draft'); await attach('bob.jpg', { type: 'image/jpeg', drop: true, selector: '.chat' });
    await route('#/conversations/' + manifest.group); assert.equal(await count(), 0);
    await fill(box, 'Group draft'); await attach('group.webp', { type: 'image/webp' });
    await route('#/team/alice'); assert.equal(await count(), 1); assert.equal(await evaluate(`document.querySelector('${box}').value`), 'Alice draft ' + width);
    await sleep(3300); assert.equal(await count(), 1); await shot('width-' + width + '-restored-dm');
    await click(thumbs + ' button'); await route('#/team/bob'); assert.equal(await count(), 1);
    await route('#/team/alice'); assert.equal(await count(), 0);
    // Decision side-chat and ordinary conversation intentionally use one conv:C-n draft.
    await route('#/decisions', '.side .composer input');
    await fill('.side .composer input', 'Decision chat draft'); await attach('decision.gif', { selector: '.side .composer input', type: 'image/gif' });
    await route('#/conversations/' + manifest.side); assert.equal(await count(), 1); assert.equal(await evaluate(`document.querySelector('${box}').value`), 'Decision chat draft');
    await route('#/decisions', '.side .composer input'); assert.equal(await count('.side .thumb'), 1);
    await sleep(2800); await shot('width-' + width + '-decision-draft');
    await click('.side .thumb button'); await fill('.side .composer input', '');
    await route('#/team/alice');
    // Real backend rejects claimed image MIME with invalid magic; pending draft must survive.
    await fill(box, 'Rejected image'); await attach('invalid.png', { bad: true });
    await click('.chat .composer button'); await waitFor('!!document.querySelector(".chat .attbar .err")?.textContent');
    await route('#/team/bob'); await route('#/team/alice');
    assert.equal(await count(), 1); assert.equal(await evaluate(`document.querySelector('${box}').value`), 'Rejected image');
    await shot('width-' + width + '-failure-retained'); await click(thumbs + ' button');
    // Type/size/count limits and text/plain precedence remain on the real paste/drop handlers.
    await attach('text.png', { text: true }); assert.equal(await count(), 0);
    await attach('no.txt', { type: 'text/plain', bad: true }); assert.equal(await count(), 0);
    await attach('large.png', { oversize: true }); assert.equal(await count(), 0);
    for (const [name, type] of [['a.png','image/png'],['b.jpg','image/jpeg'],['c.gif','image/gif'],['d.webp','image/webp']]) await attach(name, { type });
    assert.equal(await count(), 4); await attach('fifth.png'); assert.equal(await count(), 4);
    await route('#/team/bob'); await route('#/team/alice'); assert.equal(await count(), 4);
    assert.ok(await evaluate(`[...document.querySelectorAll('${thumbs} img')].every(i=>i.complete&&i.naturalWidth>0)`));
    await shot('width-' + width + '-four-types');
    // Hold actual FileReader starts to expose the navigation/read race deterministically.
    await evaluate(`window.pendingReads=[];window.realRead=FileReader.prototype.readAsDataURL;FileReader.prototype.readAsDataURL=function(f){pendingReads.push(()=>realRead.call(this,f));};`);
    await fill(box, 'Snapshot send'); await click('.chat .composer button'); await click('.chat .composer button');
    await route('#/team/bob'); await route('#/team/alice');
    assert.ok(await evaluate(`document.querySelector('${box}').disabled`));
    await click(thumbs + ' button'); await attach('later.png'); // replace a snapshot image while reads are pending
    await route('#/conversations/' + manifest.group); assert.equal(await count(), 1);
    await evaluate('FileReader.prototype.readAsDataURL=realRead;pendingReads.splice(0).forEach(f=>f());');
    await sleep(500); await route('#/team/alice');
    await waitFor(`!document.querySelector('${box}').disabled`);
    assert.equal(await count(), 1); assert.equal(await evaluate(`document.querySelector('${box}').value`), '');
    const dm = await (await fetch(base + '/api/staff/alice')).json();
    const conversation = await (await fetch(base + '/api/conversation/' + dm.dm)).json();
    const sent = conversation.messages.filter(m => m.body.startsWith('Snapshot send'));
    assert.equal(sent.length, width === 1280 ? 1 : 2, 'duplicate click sends only once');
    assert.equal((sent.at(-1).body.match(/\[image A-/g) || []).length, 4);
    await click('.chat .composer button'); await waitFor(`document.querySelectorAll('${thumbs}').length===0`); // image-only send
    await route('#/team/bob'); assert.equal(await evaluate(`document.querySelector('${box}').value`), 'Bob draft');
    await route('#/conversations/' + manifest.group); assert.equal(await count(), 1); assert.equal(await evaluate(`document.querySelector('${box}').value`), 'Group draft');
    // Empty draft from successful send, independent unsent destinations remain.
    await shot('width-' + width + '-group-retained');
    say('PASS width ' + width + ': separate DM/group/decision drafts, shared side-chat key, polling, removal, failures, four types/limits, async navigation snapshot, duplicate guard, later additions and image-only send');
  }
  say('PASS all requested assertions. Screenshots need visual inspection. Reload retains text only; file persistence is page-lifetime by design.');
} catch (e) {
  say('FAIL ' + e.stack); process.exitCode = 1;
  try { if (ws?.readyState === 1) await shot('failure'); } catch {}
} finally {
  writeFileSync(join(out, 'browser.log'), log.join('\n')); writeFileSync(join(out, 'fixture.log'), fixtureLog);
  if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: ++seq, method: 'Browser.close' })); await sleep(300); ws.close(); }
  for (const child of [edge, fixture]) if (child?.pid && child.exitCode === null) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}
