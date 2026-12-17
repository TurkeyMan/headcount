// Real tool -> transaction -> recipient inbox -> Attention adapter; disposable databases only.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { callTool } from '../src/tools.ts';
import { startWeb } from './fixtures/web-authenticated.ts';
const { createSingleHomeAttentionAdapter } = await import(new URL('../src/web/attention.js', import.meta.url).href);
import { LAZY_TYPES, QUIET_TYPES } from '../src/notices.ts';

const home = mkdtempSync(join(tmpdir(), 'collaboration-'));
const context = new CompanyContext(home, 'collaboration-test');
let db = new DB(context), h = new Harness(db);
const workers: Worker[] = [];
try {
  for (const [handle, kind] of [['human','human'],['other','human'],['worker','agent'],['peer','agent']] as const) h.hire({ handle, kind });
  const by = h.staff('worker').id, human = h.staff('human').id, other = h.staff('other').id;
  const open = (args: Record<string, unknown>) => callTool({ h, staffId: by }, 'conv_open', args);
  const args = { members: ['human'], title: 'Test cable arrangements', message: 'Goal: restore link. Need you to move cables. First try port 3. See C-999.', collaboration_id: 'cable-test', urgent: true };
  const ordinary = h.openConversation({ by, members: ['human'], message: 'Existing ordinary DM' });
  h.markRead(human);
  h.subscribe(human, 'event_type', '*');
  h.subscribe(other, 'event_type', 'message.posted');
  h.subscribe(other, 'event_type', 'collaboration.requested');
  const result = open(args), id = Number(/C-(\d+)/.exec(String(result))![1]);
  assert.notEqual(id, ordinary);
  assert.equal(h.members(id).length, 2);
  const inbox = h.inbox(human);
  assert.equal(inbox.length, 1, 'human wildcard subscriber still gets exactly one notice');
  assert.equal(inbox[0].type, 'collaboration.requested');
  assert.equal(inbox[0].urgent, 1);
  assert.deepEqual(inbox[0].origin, { type: 'conversation', id });
  const event = db.get<any>("SELECT * FROM events WHERE type='collaboration.requested'")!;
  assert.equal(event.actor_id, by);
  assert.equal(JSON.parse(event.payload).lazyFor, undefined);
  assert.ok(![...QUIET_TYPES, ...LAZY_TYPES].includes(event.type));
  assert.equal(h.inbox(other).filter(n => ['message.posted', 'collaboration.requested'].includes(n.type)).length, 2, 'other subscribers unchanged');
  assert.equal(h.inbox(by).length, 0);
  const counts = () => ['conversations','messages','events','notices'].map(t => db.get<any>(`SELECT COUNT(*) n FROM ${t}`)!.n);
  const before = counts();
  assert.equal(open(args), result);
  assert.deepEqual(counts(), before);
  for (const patch of [{ message: 'changed' }, { urgent: false }, { title: 'changed' }, { members: ['other'] }, { about: [`C-${ordinary}`] }])
    assert.throws(() => open({ ...args, ...patch }), /different intent/);
  assert.deepEqual(counts(), before);
  // Reopen the database: dedup is not tied to a process/session object or a memory map.
  db.raw.close(); db = new DB(context); h = new Harness(db);
  assert.equal(open(args), result);
  assert.deepEqual(counts(), before);
  const plan = db.all<any>("EXPLAIN QUERY PLAN SELECT entity_id FROM events WHERE type='collaboration.requested' AND actor_id=? AND json_extract(payload,'$.collaboration_id')=?", by, args.collaboration_id);
  assert.match(JSON.stringify(plan), /events_collaboration_actor/);
  for (const patch of [{ title: '' }, { message: ' ' }, { members: ['peer'] }, { members: ['human','other'] }, { collaboration_id: ' ' }])
    assert.throws(() => open({ ...args, ...patch }));
  assert.throws(() => h.openConversation({ ...args, by: human, members: ['other'] }), /active agent/);
  // Abort after both the collaboration notice and message exist: all writes must roll back together.
  db.raw.exec("CREATE TRIGGER abort_collaboration BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END");
  assert.throws(() => open({ ...args, collaboration_id: 'rollback' }), /fixture rollback/);
  assert.deepEqual(counts(), before);
  db.raw.exec('DROP TRIGGER abort_collaboration');
  const newResult = open({ ...args, collaboration_id: 'new-key' });
  assert.notEqual(newResult, result);
  const peerResult = callTool({ h, staffId: h.staff('peer').id }, 'conv_open', args);
  assert.notEqual(peerResult, result, 'retry key is scoped to authenticated actor');
  h.markRead(human);
  h.post(id, by, 'Ordinary follow-up');
  assert.equal(h.inbox(human)[0].type, 'message.posted');
  assert.equal(h.inbox(human)[0].origin, undefined);
  // Separate connections competing for the same retry key serialize via BEGIN IMMEDIATE.
  const source = `import { parentPort, workerData } from 'node:worker_threads';
    const {DB}=await import(workerData.dbModule); const {Harness}=await import(workerData.harnessModule);
    const db=new DB(workerData.file), h=new Harness(db); parentPort.postMessage('ready');
    parentPort.once('message',()=>{try{parentPort.postMessage({id:h.openConversation(workerData.args)});}catch(e){parentPort.postMessage({error:String(e)});}finally{db.raw.close();}});`;
  const spawn = () => {
    const w = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), { workerData: {
      dbModule: new URL('../src/db.ts', import.meta.url).href, harnessModule: new URL('../src/harness.ts', import.meta.url).href,
      file: context.dbPath, args: { ...args, by, collaboration_id: 'concurrent' } } }); workers.push(w);
    return new Promise<{w: Worker; done: Promise<any>}>((resolve, reject) => { w.once('error', reject); w.once('message', () => {
      const done = new Promise(r => w.once('message', r)); resolve({ w, done }); }); });
  };
  const racers = await Promise.all([spawn(), spawn()]);
  racers.forEach(r => r.w.postMessage('go'));
  const raced = await Promise.all(racers.map(r => r.done));
  assert.ok(raced.every(r => r.id && !r.error), JSON.stringify(raced));
  assert.equal(raced[0].id, raced[1].id);
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM events WHERE type='collaboration.requested' AND json_extract(payload,'$.collaboration_id')='concurrent'")!.n, 1);

  // Actual HTTP returns only the caller's rows and authoritative event origin.
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'human', port: 0, onListening }); });
  try {
    const read = async (path: string) => (await fetch(web.url + '/api/' + path)).json();
    const adapter = createSingleHomeAttentionAdapter({ context: { id: 'test', name: 'Test' },
      readState: () => read('state'), readInbox: () => read('inbox'), markAllRead: async () => {} });
    const data = await adapter.read({ id: 'test' });
    const alert = data.alerts!.find((n: any) => n.type === 'collaboration.requested')!;
    assert.deepEqual(alert.origins, [`C-${alert.origin.id}`]);
    assert.ok(!alert.origins.includes('C-999'));
    assert.equal(db.get<any>('SELECT read_at FROM notices WHERE id=?', alert.id)!.read_at, null, 'read/open do not acknowledge');
    assert.equal((await read('state')).decisions.length, 0);
    for (let i = 0; i < 65; i++) open({ ...args, collaboration_id: `overflow-${i}` });
    const allBefore = h.inbox(human, { collaborations_only: true, limit: -1 });
    const displayed = await read('inbox?collaborations_only=1');
    assert.equal(displayed.length, 60);
    assert.ok(displayed.every((n: any) => n.type === 'collaboration.requested' && !n.read));
    const through = Math.max(...displayed.map((n: any) => n.id));
    const from = Math.min(...displayed.map((n: any) => n.id));
    const hidden = allBefore.filter(n => n.id < from).map(n => n.id);
    assert.ok(hidden.length > 0, 'fixture has older undisplayed alerts');
    open({ ...args, collaboration_id: 'after-render' });
    const later = h.inbox(human, { collaborations_only: true })[0];
    const otherBefore = h.inbox(other);
    const postMark = (body: unknown) => fetch(web.url + '/api/inbox/read', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    for (const through_id of [undefined, '1', -1, 1.5]) {
      const response = await postMark({ collaborations_only: true, from_id: from, through_id });
      assert.equal(response.status, 400); await response.text();
    }
    for (const from_id of [undefined, '1', -1, 1.5, through + 1]) {
      const response = await postMark({ collaborations_only: true, from_id, through_id: through });
      assert.equal(response.status, 400); await response.text();
    }
    assert.equal((await postMark({ collaborations_only: true, from_id: from, through_id: through })).status, 200);
    assert.deepEqual(h.inbox(human, { collaborations_only: true, limit: -1 }).map(n => n.id), [later.id, ...hidden], 'older hidden and newer collaboration stay unread');
    assert.deepEqual(h.inbox(other), otherBefore, 'other recipient is untouched');
    assert.ok(h.inbox(human).some(n => n.type === 'message.posted'), 'ordinary notice remains unread');
  } finally { await web.close(); }
  console.log('PASS collaboration: tool validation, intent/restart/concurrent dedup, atomic rollback, recipients, query plan, HTTP and Attention origin');
} finally {
  await Promise.all(workers.map(w => w.terminate()));
  if (db.raw.isOpen) db.raw.close();
  rmSync(home, { recursive: true, force: true });
}
