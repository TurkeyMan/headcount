// Actual landed HTTP API against disposable databases. No host/provider/browser runs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { createServer as reserveServer } from 'node:net';
import { once } from 'node:events';
import { createAttention, createSingleHomeAttentionAdapter, countLabel } from '../src/web/attention.js';

const tempRoot = resolve(tmpdir()), home = mkdtempSync(join(tempRoot, 't104-http-'));
process.env.HARNESS_HOME = home;
const { DB, DATA_DIR } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
assert.equal(DATA_DIR, resolve(home));
const checks = [], servers = [], databases = [], controllers = [];
const report = { base: 'current checkout', checks, cleanup: {} };
const check = (name, fn) => { fn(); checks.push({ name, pass: true }); console.log('PASS ' + name); };
const alpha = Object.freeze({ id: 'disposable-alpha', name: 'Disposable Alpha Company' });
const beta = Object.freeze({ id: 'disposable-beta', name: 'Disposable Beta Company' });
let postCount = 0;
async function json(base, path, options = {}) {
  const response = await fetch(base + '/api/' + path, { ...options, headers: { connection: 'close', ...options.headers } });
  const result = await response.json();
  if (!response.ok) throw Error(`HTTP ${response.status}: ${result.error || 'Request failed'}`);
  return result;
}
function seed(name) {
  const db = new DB(join(home, name + '.db')); databases.push(db);
  const h = new Harness(db);
  h.hire({ handle: 'first-human', name: 'First Human', kind: 'human' });
  h.hire({ handle: 'second-human', name: 'Second Human', kind: 'human' });
  h.hire({ handle: 'worker', kind: 'agent' });
  const by = h.staff('worker').id, recipient = h.staff('first-human').id, other = h.staff('second-human').id;
  const decision = h.askDecision({ by, to: 'first-human', working_on: 'Disposable Attention HTTP compatibility', why_yours: 'Fixture recipient owns this choice.', situation: 'Disposable fixture only.', question: 'Use this test choice?', options: ['Proceed', 'Wait'] });
  const help = h.askAssistance({ by, to: 'first-human', working_on: 'Disposable Attention HTTP compatibility', summary: 'Inspect the fixture', instructions: 'Read the disposable output.' });
  h.askDecision({ by, to: 'second-human', working_on: 'Disposable other recipient filtering', why_yours: 'Other fixture recipient owns this choice.', situation: 'Disposable fixture only.', question: 'Other recipient choice?', options: ['Proceed', 'Wait'] });
  for (let i = 0; i < 65; i++) h.emit({ type: i % 2 ? 'message.mentioned' : 'session.failed', entity: ['staff', by], actor: by, notify: [recipient], summary: `Disposable notice ${i}: ${decision.side_chat} @worker` });
  h.emit({ type: 'message.mentioned', entity: ['staff', by], actor: by, notify: [other], summary: 'Other recipient notice' });
  return { h, recipient, other, decision, help };
}
async function web(h, me) {
  // startWeb does not expose the actual bound port when given0. Reserve/release
  // an ephemeral loopback port, then launch exactly one owned disposable server.
  const reservation = reserveServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolveClose => reservation.close(resolveClose));
  const server = startWeb(h, { me, port }); servers.push(server);
  await json(server.url, 'state'); return server.url;
}
function adapter(base, context) {
  return createSingleHomeAttentionAdapter({ context,
    readState: signal => json(base, 'state', { signal }),
    readInbox: signal => json(base, 'inbox', { signal }),
    markAllRead: () => { postCount++; return json(base, 'inbox/read', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); }
  });
}
const unread = (h, id) => h.db.get('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND read_at IS NULL', id).n;
try {
  const a = seed('alpha'), b = seed('beta');
  const baseA = await web(a.h, 'first-human'), baseOther = await web(a.h, 'second-human'), baseB = await web(b.h, 'first-human');
  const transport = adapter(baseA, alpha), otherRecipient = adapter(baseOther, alpha), companyB = adapter(baseB, beta);
  const before = { alpha: unread(a.h, a.recipient), other: unread(a.h, a.other), beta: unread(b.h, b.recipient) };
  const initial = await transport.read(alpha);
  check('landed request and notice API shapes with actual recipient/company', () => {
    assert.equal(initial.requests.length, 2); assert.ok(initial.requests.some(r => r.kind === 'assistance'));
    assert.ok(initial.requests.every(r => r.to === '@first-human' && r.status === 'open'));
    assert.deepEqual(initial.scope, { recipient: '@first-human', companyId: alpha.id, companyName: alpha.name });
  });
  check('capped50 counts and latest60 notices remain honest', () => { assert.equal(initial.unreadAlerts, 50); assert.equal(countLabel(initial.unreadAlerts), '50+'); assert.equal(initial.alerts.length, 60); assert.ok(before.alpha > 60); });
  check('actual event types and body references retained', () => { assert.ok(initial.alerts.some(n => n.type === 'session.failed')); assert.ok(initial.alerts.some(n => n.origins.includes('@worker') && n.origins.includes(a.decision.side_chat))); });
  const outcomes = [], c = createAttention({ context: alpha, adapter: transport, onOutcome: o => outcomes.push(o) }); controllers.push(c); await c.refresh();
  check('opening HTTP index neither marks notices read nor resolves requests', () => { assert.equal(unread(a.h, a.recipient), before.alpha); assert.equal(c.snapshot().requests.length, 2); assert.equal(postCount, 0); });
  await assert.rejects(otherRecipient.markAllRead(alpha, initial.scope), /scope changed/);
  check('changed actual HTTP recipient rejects displayed prior scope before POST', () => { assert.equal(postCount, 0); assert.equal(unread(a.h, a.other), before.other); });
  await assert.rejects(transport.markAllRead(beta, initial.scope), /another home/);
  await assert.rejects(transport.markAllRead(alpha, { ...initial.scope, companyName: beta.name }), /scope changed/);
  check('company context/name mismatch rejected before POST', () => assert.equal(postCount, 0));
  await c.setContext(beta); await c.markAllRead();
  check('rebound incompatible home is unknown and cannot write', () => { assert.equal(c.snapshot().requests, null); assert.equal(c.snapshot().scope, null); assert.equal(postCount, 0); });
  await c.setContext(alpha);
  const wrongOrigin = await fetch(baseA + '/api/inbox/read', { method: 'POST', headers: { origin: 'http://unrelated.invalid', 'content-type': 'application/json', connection: 'close' }, body: '{}' });
  check('existing server same-origin guard retained', () => { assert.equal(wrongOrigin.status, 403); assert.equal(unread(a.h, a.recipient), before.alpha); });
  await wrongOrigin.text();
  const firstWrite = c.markAllRead(), duplicate = c.markAllRead(); await Promise.all([firstWrite, duplicate]);
  check('one explicit full-scope POST clears unseen unread without resolving requests', () => {
    assert.equal(postCount, 1); assert.equal(unread(a.h, a.recipient), 0); assert.equal(c.snapshot().unreadAlerts, 0);
    assert.equal(c.snapshot().requests.length, 2); assert.equal(outcomes.at(-1).ok, true); assert.equal(outcomes.at(-1).scope.recipient, '@first-human');
  });
  check('other recipient and separate company remain unchanged', () => { assert.equal(unread(a.h, a.other), before.other); assert.equal(unread(b.h, b.recipient), before.beta); });
  const otherData = await companyB.read(beta);
  check('separate explicit company adapter reads its own actual data', () => { assert.equal(otherData.scope.companyId, beta.id); assert.equal(otherData.scope.companyName, beta.name); assert.equal(otherData.unreadAlerts, 50); });
  const emptyName = createAttention({ context: { id: alpha.id }, adapter: adapter(baseA, { id: alpha.id }) }); controllers.push(emptyName); await emptyName.refresh(); await emptyName.markAllRead();
  check('unknown bound company display cannot issue HTTP write', () => { assert.equal(emptyName.snapshot().scope, null); assert.equal(postCount, 1); });
  const entry = await (await fetch(baseA, { headers: { connection: 'close' } })).text();
  check('owned HTTP serves exact combined entry with uncalled optional Attention hook', () => { assert.match(entry, /<meta name="serve-user" content="\d+">/); assert.equal(entry.replace(/<meta name="serve-user" content="\d+">/, '<!--serve-user-->'), readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8')); assert.equal((entry.match(/configureAttentionIndex\(/g)||[]).length,1,'only hook declaration, no automatic binding');assert.ok(!entry.includes('fixture-alpha')); });
} catch (error) { report.error = error.stack; process.exitCode = 1; console.error(error.stack); }
finally {
  controllers.forEach(c => c.dispose());
  for (const webServer of servers) await webServer.close();
  databases.forEach(db => db.raw.close());
  report.cleanup = { serversClosed: servers.length, databasesClosed: databases.length, onlyDisposableHome: true };
  if (dirname(resolve(home)) !== tempRoot || !basename(home).startsWith('t104-http-')) throw Error('Unexpected cleanup target');
  rmSync(home, { recursive: true, force: true }); report.cleanup.disposableHomeRemoved = true;
  if (process.env.T104_HTTP_REPORT) writeFileSync(process.env.T104_HTTP_REPORT, JSON.stringify(report, null, 2));
}
