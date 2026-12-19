import assert from 'node:assert/strict';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { startWeb } from './fixtures/web-authenticated.ts';
import { seedKnowledgeFixture } from './knowledge-fixture-data.ts';
const h = new Harness(new DB(':memory:'));
const { ticket } = seedKnowledgeFixture(h);
const app = await new Promise<ReturnType<typeof startWeb>>(ready => {
  const app = startWeb(h, { me: 'tester', port: 0, onListening: () => ready(app) });
});
try {
  const base = app.url;
  const html = await fetch(base).then(r => r.text());
  assert.ok(html.includes("import('/knowledge-base.mjs')"));
  assert.ok(html.includes('kbActive?.dispose()'));
  const asset = await fetch(base + '/knowledge-base.mjs');
  assert.match(asset.headers.get('content-type')!, /javascript/);
  assert.match(await asset.text(), /createKnowledgeList/);
  const res = await fetch(base + '/api/tool/knowledge_query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ types: ['tickets'], tags: ['shared'], query: 'Retry' }) });
  const result = await res.json();
  assert.equal(result.ok, true);
  assert.deepEqual(result.result.tickets.map((r: { ref: string }) => r.ref), [`T-${ticket}`]);
  assert.equal(result.result.complete, true);
  const detail = await fetch(base + '/api/ticket/' + `T-${ticket}`);
  assert.equal(detail.status, 200);
  assert.match(await detail.text(), /Retry implementation/);
  const denied = await fetch(base + '/api/tool/knowledge_query', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://example.invalid' }, body: '{}' });
  assert.equal(denied.status, 403, 'existing same-origin mutation/tool boundary retained');
  const invalid = await fetch(base + '/api/tool/knowledge_query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ types: ['secrets'] }) });
  assert.equal(invalid.status, 400);
  console.log('PASS: actual ordinary HTML/asset route, HTTP query, actual ticket detail target, origin boundary, invalid type validation.');
} finally { app.close(); h.db.raw.close(); }
