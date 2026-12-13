// PREPARED ONLY by author. Run once in a separately permitted helper session.
// Adapted from T-83 V-124; no dependencies and no production services.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = import.meta.dirname, out = join(root, 'evidence');
await mkdir(out, { recursive: true });
const log = [], pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const say = message => { console.log(message); log.push(String(message)); };
const files = new Map([
  ['/', ['test/fixtures/personal-conversations.html', 'text/html; charset=utf-8']],
  ['/src/web/personal-conversations.js', ['src/web/personal-conversations.js', 'text/javascript']],
  ['/src/web/personal-conversations.css', ['src/web/personal-conversations.css', 'text/css']],
]);
const server = createServer(async (request, response) => {
  const file = files.get(request.url);
  if (!file) { response.writeHead(404).end(); return; }
  try { const data = await readFile(join(root, file[0])); response.writeHead(200, { 'content-type': file[1] }).end(data); }
  catch { response.writeHead(500).end(); }
});
let edge, ws, seq = 0, spawnError, edgeLog = '';
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: ' + method)); }, 10000);
  pending.set(id, message => { clearTimeout(timer); message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result); });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expression => {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
};
const waitFor = async expression => {
  for (let n = 0; n < 100; n++) { if (await evaluate(expression)) return; await pause(100); }
  throw Error('DOM timeout: ' + expression);
};
const shot = async name => {
  const result = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(out, name + '.png'), Buffer.from(result.data, 'base64'));
};
const click = async selector => {
  const point = await evaluate(`(() => {
    const e=document.querySelector(${JSON.stringify(selector)});
    if(!e||e.disabled)throw Error('Missing/disabled target');
    e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return [r.x+r.width/2,r.y+r.height/2];
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point[0], y: point[1], button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point[0], y: point[1], button: 'left', clickCount: 1 });
};
const key = async (key, code, windowsVirtualKeyCode) => {
  const text = key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {};
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, ...text });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
};
const selectCompany = async id => {
  // Exercise native focused select with Home/End; disabled placeholder is skipped.
  await evaluate('document.querySelector("select").focus()');
  await key(id === 'alpha' ? 'Home' : 'End', id === 'alpha' ? 'Home' : 'End', id === 'alpha' ? 36 : 35);
  await key('Enter', 'Enter', 13);
  await waitFor(`JSON.parse(document.querySelector('#view').textContent)?.company.id===${JSON.stringify(id)}`);
};
const state = () => evaluate('JSON.parse(document.querySelector("#view").textContent)');
const draft = async text => { await click('#draft'); await send('Input.insertText', { text }); };

try {
  if (!process.argv.includes('--permitted-browser-run')) throw Error('NOT RUN: explicit permitted-helper flag required; see SCRIPTED-CHECK.md');
  // Ephemeral loopback fixture and CDP ports: never attach to an existing server/browser.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  say('Static-only owned fixture ' + base);
  const profile = await mkdtemp(join(root, 'owned-edge-profile-'));
  edge = spawn('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', [
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile, '--no-first-run', 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  edge.on('error', error => { spawnError = error; });
  for (const stream of [edge.stdout, edge.stderr]) stream.on('data', data => { edgeLog += data; });
  say('Owned Edge PID ' + edge.pid + '; owned profile ' + profile);
  let port;
  for (let n = 0; n < 50; n++) {
    if (spawnError) throw spawnError;
    if (edge.exitCode !== null) throw Error('Edge exited before CDP readiness');
    try { port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch {}
    if (port) break;
    await pause(200);
  }
  if (!port) throw Error('Browser/CDP unavailable; do not retry around policy');
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json', { signal: AbortSignal.timeout(5000) })).json();
  const target = targets.find(target => target.type === 'page');
  if (!target) throw Error('Owned CDP has no page');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { const timer=setTimeout(()=>reject(Error('WebSocket timeout')),10000); ws.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true}); ws.addEventListener('error',()=>{clearTimeout(timer);reject(Error('WebSocket error'));},{once:true}); });
  ws.addEventListener('message', event => { const message = JSON.parse(event.data); const callback = pending.get(message.id); if (callback) { pending.delete(message.id); callback(message); } });
  await send('Page.enable');
  say('Browser version ' + JSON.stringify(await send('Browser.getVersion')));
  const reports = [];
  for (const width of [1440, 1280, 400]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: base });
    await waitFor('window.fixtureReady === true');
    assert.equal(await evaluate('innerWidth'), width);
    // Real browser keyboard: Tab onto the existing New conversation route, then tab to Mine.
    await click('#run');
    await waitFor('window.testResult');
    const result = await evaluate('window.testResult');
    reports.push({width,...result});
    assert.equal(result.pass, true, JSON.stringify(result));
    await evaluate('document.querySelector(".personal-conversations>a").focus()');
    await key('Tab','Tab',9);
    assert.equal(await evaluate('document.activeElement.textContent'), 'Mine');
    await key('Enter','Enter',13);
    await pause(100);
    assert.equal(await evaluate('document.activeElement.getAttribute("aria-pressed")'), 'true');
    assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'), 'no horizontal overflow');
    await shot('width-' + width + '-mine');
    await click('.pc-modes button:nth-child(2)');
    await click('input[type=search]');
    await send('Input.insertText',{text:'ancientneedle'});
    await key('Enter','Enter',13);
    await waitFor('document.querySelector(".pc-row")?.textContent.includes("C-1")');
    await shot('width-' + width + '-discover-untagged');
    say('PASS width '+width+': '+result.checks.length+' lifecycle assertions, actual Tab/Enter and search keyboard, geometry');
  }
  await writeFile(join(out,'report.json'),JSON.stringify({pass:true,reports},null,2));
  say('PASS standalone fixture only; actual combined shell/landed integration NOT RUN. Screenshots need visual inspection.');
} catch (error) {
  say('NOT PASS ' + error.stack); process.exitCode = 1;
  try { if (ws?.readyState === 1) await shot('failure'); } catch {}
} finally {
  if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: ++seq, method: 'Browser.close' })); await pause(500); ws.close(); }
  // Only our freshly spawned PID, never port owners or browser image names.
  if (edge?.pid && edge.exitCode === null) {
    const result = spawnSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
    say('Owned PID cleanup status ' + result.status + (result.error ? ': ' + result.error.message : ''));
  }
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await writeFile(join(out, 'browser.log'), log.join('\n'));
  await writeFile(join(out, 'edge.log'), edgeLog);
}
