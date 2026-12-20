// Archiving retired workers' Codex threads, against disposable profiles and a fixture app-server. No real Codex profile is touched.
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodexServer } from '../src/accounts.ts';
const fixture = mkdtempSync(join(import.meta.dirname, 'codex-archive-fixture-'));
process.env.HARNESS_HOME = fixture;
delete process.env.HARNESS_WORKER_WORKDIRS;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { ARCHIVE_ATTEMPTS, ARCHIVE_DELAY_MS, ThreadArchiver } = await import('../src/thread-archive.ts');
const { nativeSessionProfile } = await import('../src/native-session-profile.ts');
type Row = { id: number; thread_id: string; staff_id: number; account_id: number; profile: string; archive: string | null; generation: number; attempts: number; next_at: string | null; error: string | null };

const h = new Harness(new DB(join(fixture, 'main.db')));
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
const profileA = join(fixture, 'profile-a'), profileB = join(fixture, 'profile-b'), elsewhere = join(fixture, 'profile-moved');
for (const dir of [profileA, profileB, elsewhere]) mkdirSync(dir);
h.defineAccount({ name: 'codex-a', provider: 'codex', kind: 'config_dir', value: profileA });
h.defineAccount({ name: 'codex-b', provider: 'codex', kind: 'config_dir', value: profileB });
seedModelCatalog(h, 'codex-a', 'gpt-6.1-sol');
seedModelCatalog(h, 'codex-b', 'gpt-6.1-sol');
h.hire({ handle: 'lead', kind: 'human' });

let count = 0, nonce = 0;
async function test(name: string, fn: () => void | Promise<void>) { await fn(); console.log(`PASS ${++count} ${name}`); }

/** A fixture app-server: records every request with the CODEX_HOME it was started in, and answers archive as told. */
type Call = { method: string; params: any; home: string | undefined };
function fakeCodex(calls: Call[], archive: (thread: string, home: string | undefined) => unknown = () => ({}), thread = () => `thread-${++nonce}`) {
  return (options: { env: Record<string, string | undefined> }) => {
    const home = options.env.CODEX_HOME;
    let exit!: () => void, current = '';
    const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
      async request(method: string, params: any) {
        calls.push({ method, params, home });
        if (method === 'thread/start') return { thread: { id: current = thread() } };
        if (method === 'thread/resume') return { thread: { id: current = params.threadId } };
        if (method === 'turn/start') { setTimeout(() => mock.onNotify('turn/completed', { threadId: current, turn: { id: 'turn', status: 'completed' } }), 0); return { turn: { id: 'turn' } }; }
        if (method === 'thread/archive') return archive(params.threadId, home);
        return { data: [] };
      } };
    return mock as unknown as CodexServer;
  };
}

function worker(account = 'codex-a') {
  const staff = h.hire({ handle: `w-${++nonce}`, kind: 'agent', position: 'coder', manager: 'lead' });
  h.setStaff(staff.handle, { account, model: 'gpt-6.1-sol' });
  return staff;
}
function queueTurn(staffId: number, account = 'codex-a') {
  const id = h.queuePrompt(staffId, 'Disposable archive fixture', { position: 'coder' });
  const home = join(fixture, `session-${id}`); mkdirSync(home);
  h.db.run('UPDATE sessions SET home_dir=?,runtime=?,account_id=?,model=?,token=? WHERE id=?', home, 'codex', h.account(account).id, 'gpt-6.1-sol', `t-${id}`, id);
  return id;
}
const rows = (staffId: number) => h.db.all<Row>('SELECT * FROM native_threads WHERE staff_id=? ORDER BY id', staffId);
const dueNow = (staffId?: number) => h.db.run("UPDATE native_threads SET next_at=? WHERE archive='pending' AND (? IS NULL OR staff_id=?)", new Date(0).toISOString(), staffId ?? null, staffId ?? null);
/** Let the retirement delay pass, then run every archive that is due. */
async function drain(archiver: InstanceType<typeof ThreadArchiver>) {
  h.db.run("UPDATE native_threads SET next_at=? WHERE archive='pending' AND attempts=0", new Date(0).toISOString());
  for (let work = archiver.tick(); work; work = archiver.tick()) await work;
}
function archived(profile: string, thread: string, metaId = thread) {
  const dir = join(profile, 'archived_sessions'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-2026-12-20T00-00-00-${thread}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: metaId } }) + '\n');
}

await test('a Host turn records the thread it starts with its account and profile; session end queues it and the Host archives it there', async () => {
  const calls: Call[] = [], logs: string[] = [];
  const host = new Host(h, { accountProbes: false, log: line => logs.push(line), backends: { codex: fakeCodex(calls) } });
  const w = worker(), sid = queueTurn(w.id);
  await host.runTurn(sid);
  assert.equal(h.session(sid).error, null);
  const [row] = rows(w.id);
  assert.equal(row.thread_id, h.session(sid).sdk_session_id);
  assert.equal(row.account_id, h.account('codex-a').id);
  assert.equal(row.profile, nativeSessionProfile(h.account('codex-a')));
  assert.equal(row.archive, null, 'a working thread is not queued');

  h.closeSession(sid);   // session_end of a temporary worker retires it
  assert.equal(h.staff(w.id).status, 'retired');
  assert.equal(rows(w.id)[0].archive, 'pending');
  host.tick();
  dueNow();
  host.tick();
  await host.stop(5_000);
  const archive = calls.filter(c => c.method === 'thread/archive');
  assert.deepEqual(archive.map(c => [c.params.threadId, c.home]), [[row.thread_id, profileA]]);
  assert.equal(rows(w.id)[0].archive, 'archived');
  assert.ok(logs.some(l => l.includes(`archived Codex thread ${row.thread_id}`)));
});

await test('retirement waits out the prompt-cache lifetime, and a worker revived meanwhile keeps its threads', async () => {
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls) });
  const w = worker(), sid = queueTurn(w.id);
  await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(sid);
  const before = Date.now();
  h.closeSession(sid);
  const [row] = rows(w.id);
  assert.equal(row.archive, 'pending');
  assert.ok(Date.parse(row.next_at!) >= before + ARCHIVE_DELAY_MS, 'queued for after the delay');
  assert.equal(archiver.tick(), undefined, 'nothing runs during the delay');
  // A human's direct message revives the worker within the delay.
  h.openConversation({ by: h.staff('lead').id, members: [w.handle], message: 'How did the job go?' });
  assert.equal(h.staff(w.id).status, 'active');
  assert.deepEqual(rows(w.id).map(r => [r.archive, r.next_at]), [[null, null]]);
  dueNow(); assert.equal(archiver.tick(), undefined);
  assert.equal(calls.length, 0);
});

await test('retiring again leaves archived threads alone; a revived worker’s new thread is archived at its next retirement', async () => {
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls) });
  const w = worker(), first = queueTurn(w.id);
  await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(first);
  h.closeSession(first);
  await drain(archiver);
  h.retireWorker(h.staff('lead').id, w.handle);
  h.retireWorker(h.staff('lead').id, w.handle);   // already administratively retired: idempotent
  await drain(archiver);
  assert.equal(calls.filter(c => c.method === 'thread/archive').length, 1, 'the archived thread is not archived twice');

  // Revival (administrative retirement is sticky, so revive a plain-retired worker by hand as a DM would).
  const v = worker(), a = queueTurn(v.id);
  await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(a);
  h.closeSession(a);
  await drain(archiver);
  h.db.run("UPDATE staff SET status='active' WHERE id=?", v.id); h.seat(v.id, 'coder');
  const b = queueTurn(v.id);
  await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(b);
  assert.deepEqual(rows(v.id).map(r => r.archive), ['archived', null]);
  h.closeSession(b);
  await drain(archiver);
  assert.deepEqual(rows(v.id).map(r => r.archive), ['archived', 'archived']);
  assert.equal(calls.filter(c => c.method === 'thread/archive').length, 3);
});

await test('a failing archive backs off and retries, gives up visibly after its attempts, and retiring again retries it', async () => {
  let fail = true;
  const calls: Call[] = [], logs: string[] = [];
  const archiver = new ThreadArchiver(h, { log: line => logs.push(line), server: fakeCodex(calls, () => { if (fail) throw new Error('thread/archive: disk is busy'); return {}; }) });
  const w = worker(), sid = queueTurn(w.id);
  await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(sid);
  h.retireWorker(h.staff('lead').id, w.handle);
  await drain(archiver);
  let [row] = rows(w.id);
  assert.equal(row.archive, 'pending');
  assert.equal(row.attempts, 1);
  assert.match(row.error!, /disk is busy/);
  assert.ok(Date.parse(row.next_at!) > Date.now(), 'the retry waits');
  assert.equal(archiver.tick(), undefined, 'nothing is due before the backoff');

  for (let i = 1; i < ARCHIVE_ATTEMPTS; i++) { dueNow(); await drain(archiver); }
  [row] = rows(w.id);
  assert.equal(row.archive, 'failed');
  assert.equal(row.attempts, ARCHIVE_ATTEMPTS);
  const event = h.db.get<{ summary: string; id: number }>("SELECT id, summary FROM events WHERE type='codex.archive_failed' AND entity_id=?", sid)!;
  assert.match(event.summary, new RegExp(`Could not archive Codex thread ${row.thread_id} of retired worker @${w.handle}.*disk is busy.*Retire @${w.handle} again`));
  assert.ok(h.db.get('SELECT 1 FROM notices WHERE event_id=? AND staff_id=?', event.id, h.staff('lead').id), 'the manager is told');
  dueNow(); await drain(archiver);
  assert.equal(calls.filter(c => c.method === 'thread/archive').length, ARCHIVE_ATTEMPTS, 'a failed archive is not retried on its own');

  fail = false;
  assert.equal(h.retireWorker(h.staff('lead').id, w.handle).already_retired, true);
  assert.equal(rows(w.id)[0].archive, 'pending');
  await drain(archiver);
  assert.equal(rows(w.id)[0].archive, 'archived');
});

await test('only the retiring worker’s threads are archived, each in its own profile', async () => {
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls) });
  const a = worker('codex-a'), b = worker('codex-b'), c = worker('codex-a');
  const run = async (s: { id: number }, account: string) => { const id = queueTurn(s.id, account); await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(id); return id; };
  await run(a, 'codex-a'); await run(b, 'codex-b'); await run(c, 'codex-a');
  h.retireWorker(h.staff('lead').id, a.handle);
  h.retireWorker(h.staff('lead').id, b.handle);
  await drain(archiver);
  const archives = calls.filter(x => x.method === 'thread/archive').map(x => [x.params.threadId, x.home]);
  assert.deepEqual(archives, [[rows(a.id)[0].thread_id, profileA], [rows(b.id)[0].thread_id, profileB]]);
  assert.equal(rows(c.id)[0].archive, null, 'a working colleague keeps its thread');
});

await test('a thread is never archived from a profile its account no longer points to', async () => {
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls) });
  const w = worker('codex-b'), sid = queueTurn(w.id, 'codex-b');
  await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(sid);
  h.db.run('UPDATE accounts SET value=? WHERE name=?', elsewhere, 'codex-b');
  try {
    h.retireWorker(h.staff('lead').id, w.handle);
    for (let i = 0; i < ARCHIVE_ATTEMPTS; i++) { dueNow(); await drain(archiver); }
    assert.equal(calls.length, 0, 'no app-server is started in the other profile');
    const [row] = rows(w.id);
    assert.equal(row.archive, 'failed');
    assert.match(row.error!, /different Codex profile/);
  } finally { h.db.run('UPDATE accounts SET value=? WHERE name=?', profileB, 'codex-b'); }
  // Back on its own profile, retiring again archives it there.
  h.retireWorker(h.staff('lead').id, w.handle);
  await drain(archiver);
  assert.deepEqual(calls.map(c => [c.method, c.home]), [['thread/archive', profileB]]);
});

await test('an eager import archives its fork, never the external original or the historical copies of its ancestors', async () => {
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls) });
  const w = worker(), account = h.account('codex-a');
  const sid = h.queuePrompt(w.id, 'Imported', { position: 'coder' });
  // Recorded by a build that did not record threads yet: only the bound import columns prove the fork.
  h.db.run(`UPDATE sessions SET status='idle', prompt=NULL, runtime='codex', account_id=?, import_provider='codex', import_source='external-original',
    import_fork='imported-fork', import_account_id=?, import_profile=?, sdk_session_id='imported-fork', import_pending=0 WHERE id=?`,
    account.id, account.id, nativeSessionProfile(account), sid);
  h.db.insertSession(`INSERT INTO sessions (staff_id,status,runtime,account_id,import_ancestor,created_at,updated_at,ended_at)
    VALUES (?,'done','codex',?,1,?,?,?)`, w.id, account.id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
  h.closeSession(sid);
  await drain(archiver);
  assert.deepEqual(calls.filter(c => c.method === 'thread/archive').map(c => c.params.threadId), ['imported-fork']);
  assert.deepEqual(rows(w.id).map(r => [r.thread_id, r.archive]), [['imported-fork', 'archived']]);
});

await test('a thread made live again is kept, even by a job that was already queued', async () => {
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls) });
  const w = worker(), sid = queueTurn(w.id);
  await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(sid);
  h.closeSession(sid);
  const [row] = rows(w.id);
  // An operator points a live session at the thread after the job was queued.
  const other = worker(), live = queueTurn(other.id);
  h.db.run("UPDATE sessions SET status='idle', prompt=NULL, sdk_session_id=? WHERE id=?", row.thread_id, live);
  await drain(archiver);
  assert.equal(calls.length, 0);
  assert.equal(rows(w.id)[0].archive, 'pending');
  assert.match(rows(w.id)[0].error!, /live session/);
  // A session reopened meanwhile keeps its threads until the worker retires again.
  h.db.run("UPDATE sessions SET status='done', sdk_session_id=NULL WHERE id=?", live);
  h.db.run("UPDATE sessions SET status='idle' WHERE id=?", sid);
  dueNow(); await drain(archiver);
  assert.equal(calls.length, 0);
  assert.equal(rows(w.id)[0].archive, null);
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", sid);
});

await test('a worker revived into a fresh session after the hold still has its old threads archived', async () => {
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls) });
  const host = new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } });
  const w = worker(), sid = queueTurn(w.id);
  await host.runTurn(sid);
  h.closeSession(sid);
  const [old] = rows(w.id);
  // The hold has passed but the archiver has not run yet (a backlog or downtime) when a DM revives the worker.
  const late = new Date(Date.now() - ARCHIVE_DELAY_MS - 60_000).toISOString();
  h.db.run('UPDATE sessions SET ended_at=? WHERE id=?', late, sid);
  h.db.run('UPDATE native_threads SET next_at=? WHERE id=?', late, old.id);
  h.openConversation({ by: h.staff('lead').id, members: [w.handle], message: 'One more thing.' });
  const fresh = h.activeSession(w.id)!;
  assert.notEqual(fresh.id, sid, 'too late to continue: a fresh session');
  h.db.run('UPDATE sessions SET home_dir=?, token=? WHERE id=?', join(fixture, `session-${fresh.id}`), `t-${fresh.id}`, fresh.id);
  await host.runTurn(fresh.id);
  for (let work = archiver.tick(); work; work = archiver.tick()) await work;
  assert.deepEqual(calls.filter(c => c.method === 'thread/archive').map(c => c.params.threadId), [old.thread_id]);
  assert.deepEqual(rows(w.id).map(r => [r.thread_id, r.archive]), [[old.thread_id, 'archived'], [h.session(fresh.id).sdk_session_id, null]]);
});

/** An archive job whose app-server start is held until release(), so state can change while it starts. */
function pausedJob(calls: Call[]) {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(r => { release = r; }), starting = new Promise<void>(r => { started = r; });
  const inner = fakeCodex(calls);
  const archiver = new ThreadArchiver(h, { log: () => {}, server: options => {
    const srv = inner(options);
    return Object.assign(srv, { init: async () => { started(); await gate; } });
  } });
  return { archiver, release, starting };
}
async function retiredWithThread(account = 'codex-a') {
  const w = worker(account), sid = queueTurn(w.id, account);
  await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(sid);
  h.closeSession(sid);
  dueNow(w.id);
  return w;
}

await test('a job that went stale while Codex started never archives: revival and re-retirement, a changed or removed account, a live session', async () => {
  // Revived and retired again while the job's app-server starts: the new retirement keeps its full delay.
  {
    const calls: Call[] = [], { archiver, release, starting } = pausedJob(calls);
    const w = await retiredWithThread(), [old] = rows(w.id);
    const work = archiver.tick()!;
    await starting;
    h.openConversation({ by: h.staff('lead').id, members: [w.handle], message: 'One more question.' });
    const revived = h.activeSession(w.id)!;
    const retiredAgain = Date.now();
    h.closeSession(revived.id);
    assert.equal(h.staff(w.id).status, 'retired');
    release(); await work;
    assert.deepEqual(calls.filter(c => c.method === 'thread/archive'), [], 'the stale job sends nothing');
    const [row] = rows(w.id);
    assert.equal(row.archive, 'pending');
    assert.ok(row.generation > old.generation);
    assert.equal(row.attempts, 0);
    assert.ok(Date.parse(row.next_at!) >= retiredAgain + ARCHIVE_DELAY_MS, 'the new retirement waits its full delay');
    assert.equal(archiver.tick(), undefined);
  }
  // The account is pointed at another profile while the job starts.
  {
    const calls: Call[] = [], { archiver, release, starting } = pausedJob(calls);
    const w = await retiredWithThread('codex-b');
    const work = archiver.tick()!;
    await starting;
    h.db.run('UPDATE accounts SET value=? WHERE name=?', elsewhere, 'codex-b');
    try { release(); await work; }
    finally { h.db.run('UPDATE accounts SET value=? WHERE name=?', profileB, 'codex-b'); }
    assert.deepEqual(calls.filter(c => c.method === 'thread/archive'), []);
    assert.match(rows(w.id)[0].error!, /different Codex profile/);
  }
  // The account is removed while the job starts.
  {
    const calls: Call[] = [], { archiver, release, starting } = pausedJob(calls);
    h.defineAccount({ name: 'codex-gone', provider: 'codex', kind: 'config_dir', value: profileA });
    seedModelCatalog(h, 'codex-gone', 'gpt-6.1-sol');
    const w = await retiredWithThread('codex-gone');
    const work = archiver.tick()!;
    await starting;
    h.db.raw.exec('PRAGMA foreign_keys=OFF');   // the fixture removes the account row outright
    try { h.db.run("DELETE FROM accounts WHERE name='codex-gone'"); } finally { h.db.raw.exec('PRAGMA foreign_keys=ON'); }
    release(); await work;
    assert.deepEqual(calls.filter(c => c.method === 'thread/archive'), []);
    assert.deepEqual([rows(w.id)[0].archive, rows(w.id)[0].error], ['failed', 'Its account no longer exists.']);
  }
  // A session is pointed at the thread while the job starts.
  {
    const calls: Call[] = [], { archiver, release, starting } = pausedJob(calls);
    const w = await retiredWithThread(), [row] = rows(w.id);
    const work = archiver.tick()!;
    await starting;
    const other = worker(), live = queueTurn(other.id);
    h.db.run("UPDATE sessions SET status='idle', prompt=NULL, sdk_session_id=? WHERE id=?", row.thread_id, live);
    release(); await work;
    assert.deepEqual(calls.filter(c => c.method === 'thread/archive'), []);
    assert.match(rows(w.id)[0].error!, /live session/);
    h.db.run("UPDATE sessions SET status='done', sdk_session_id=NULL WHERE id=?", live);
  }
});

await test('a late result from an earlier generation cannot overwrite the job that replaced it', async () => {
  let answer!: () => void;
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls, () => new Promise(r => { answer = () => r({}); })) });
  const w = await retiredWithThread();
  const work = archiver.tick()!;
  while (!calls.some(c => c.method === 'thread/archive')) await new Promise(r => setTimeout(r, 5));
  // Revived and retired again while the request is in flight.
  h.openConversation({ by: h.staff('lead').id, members: [w.handle], message: 'Quick follow-up.' });
  h.closeSession(h.activeSession(w.id)!.id);
  answer(); await work;
  assert.equal(rows(w.id)[0].archive, 'pending', 'the replacement job is left queued');
  assert.equal(rows(w.id)[0].attempts, 0);
});

await test('“no rollout found” is archived only when this profile’s archive holds that exact thread', async () => {
  const calls: Call[] = [];
  const archiver = new ThreadArchiver(h, { log: () => {}, server: fakeCodex(calls, thread => { throw new Error(`thread/archive: no rollout found for thread id ${thread}`); }) });
  const w = worker(), sid = queueTurn(w.id), x = worker(), xid = queueTurn(x.id);
  for (const id of [sid, xid]) await new Host(h, { accountProbes: false, log: () => {}, backends: { codex: fakeCodex([]) } }).runTurn(id);
  const done = rows(w.id)[0].thread_id, gone = rows(x.id)[0].thread_id;
  archived(profileA, done);
  archived(profileA, gone, 'someone-else');   // the file name matches but its metadata names another thread
  archived(profileB, gone);                   // another profile's archive does not count
  h.closeSession(sid); h.closeSession(xid);
  await drain(archiver);
  assert.equal(rows(w.id)[0].archive, 'archived');
  assert.equal(rows(x.id)[0].archive, 'missing');
});

await test('deleting a worker removes its thread records', () => {
  const w = worker();
  h.db.run(`INSERT INTO native_threads (thread_id,session_id,staff_id,account_id,profile,created_at) VALUES ('t-del',0,?,?,'p',?)`, w.id, h.account('codex-a').id, new Date().toISOString());
  h.deleteWorker(h.staff('lead').id, w.handle);
  assert.deepEqual(rows(w.id), []);
});

h.db.raw.close();
rmSync(fixture, { recursive: true, force: true });
console.log(`Codex archive: ${count} model-free groups PASS. Real Codex archive is exercised by a separate disposable-profile probe, not here.`);
