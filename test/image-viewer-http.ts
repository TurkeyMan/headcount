import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import vm from 'node:vm';
const f = await import('./fixtures/image-viewer.ts');
try {
  const get = async (suffix: string) => { const r = await fetch(f.base + suffix); return { status: r.status, json: await r.json() }; };
  let page = await get('/api/conversation/' + f.multi);
  assert.equal(page.json.messages.length, 200); assert.equal(page.json.messages[0].body, 'Message 207');
  let cursor = page.json.messages[0].id;
  page = await get('/api/conversation/' + f.multi + '?before_id=' + cursor);
  assert.equal(page.json.messages.length, 200); assert.equal(page.json.messages[0].body, 'Message 7');
  assert.ok(page.json.messages.every((m: any) => m.id < cursor)); cursor = page.json.messages[0].id;
  page = await get('/api/conversation/' + f.multi + '?before_id=' + cursor);
  assert.equal(page.json.messages.length, 6); assert.match(page.json.messages[0].body, /Oldest blue/);
  for (const raw of ['0', '-1', '1.5', 'NaN', '9007199254740992', '']) assert.equal((await get('/api/conversation/' + f.multi + '?before_id=' + raw)).status, 400);
  assert.equal((await fetch(f.base + '/api/attachment/1')).headers.get('content-type'), 'image/png');
  assert.equal((await fetch(f.base + '/api/attachment/999999')).status, 400);
  const html = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
  new vm.Script(html.match(/<script[^>]*>([\s\S]*?)<\/script>/)![1].replace(/^import .*;$/gm, ''));
  const extract = html.slice(html.indexOf('function chatImages('), html.indexOf('let activeImageViewer'));
  const images = vm.runInNewContext(extract + ';chatImages')([{ id: 9, body: '[image A-4: x]\n[image A-4: x]\n[image A-5: <script>]' }, { id: 10, body: '[image A-1: z]' }]);
  assert.equal(JSON.stringify(images.map((x: any) => [x.key, x.id])), JSON.stringify([['9:0','4'],['9:1','4'],['9:2','5'],['10:0','1']]));
  console.log('PASS real HTTP: bounded chronological history, strict cursor validation, image/missing endpoint; inline JS syntax and duplicate occurrence ordering');
} finally { f.web.close(); f.h.db.raw.close(); rmSync(f.home, { recursive: true, force: true }); }
