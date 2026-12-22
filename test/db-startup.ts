import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DB } from '../src/db.ts';

if (!isMainThread) {
  const { path, gate, observe, pause } = workerData;
  let closes = 0;
  const close = DatabaseSync.prototype.close;
  DatabaseSync.prototype.close = function() { closes++; return close.call(this); };
  if (pause) {
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql: string) {
      const statement = prepare.call(this, sql);
      if (sql === 'PRAGMA table_info(staff)') {
        const all = statement.all;
        statement.all = function() {
          const rows = Reflect.apply(all, this, []) as ReturnType<typeof all>;
          if (!rows.some(row => row.name === 'model')) {
            parentPort!.postMessage('snapshot');
            Atomics.wait(new Int32Array(pause), 0, 0, 10000);
          }
          return rows;
        };
      }
      return statement;
    };
  }
  if (observe) {
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql: string) {
      if (sql.includes('journal_mode')) parentPort!.postMessage('entering');
      return exec.call(this, sql);
    };
  }
  parentPort!.postMessage('ready');
  Atomics.wait(new Int32Array(gate), 0, 0);
  try {
    const db = new DB(path);
    assert.equal(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')!.foreign_keys, 1);
    db.raw.close();
    parentPort!.postMessage('ok');
  } catch (e) {
    parentPort!.postMessage({ error: String(e), closes });
  }
} else {
  const root = mkdtempSync(join(tmpdir(), 'harness-db-startup-'));
  function launch(path: string, gate: SharedArrayBuffer, observe = false, pause?: SharedArrayBuffer) {
    const worker = new Worker(new URL(import.meta.url), { workerData: { path, gate, observe, pause } });
    let ready!: () => void, entering!: () => void, snapshot!: () => void;
    const readyPromise = new Promise<void>(r => { ready = r; });
    const enteringPromise = new Promise<void>(r => { entering = r; });
    const snapshotPromise = new Promise<void>(r => { snapshot = r; });
    let outcome: unknown;
    const done = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { void worker.terminate(); reject(new Error('worker exceeded 12s')); }, 12000);
      worker.on('message', m => { if (m === 'ready') ready(); else if (m === 'entering') entering(); else if (m === 'snapshot') snapshot(); else outcome = m; });
      worker.on('error', reject);
      worker.on('exit', code => { clearTimeout(timer); code ? reject(new Error(`worker exit ${code}`)) : resolve(outcome); });
    });
    return { ready: readyPromise, entering: enteringPromise, snapshot: snapshotPromise, done };
  }
  function release(gate: SharedArrayBuffer) { Atomics.store(new Int32Array(gate), 0, 1); Atomics.notify(new Int32Array(gate), 0); }
  async function concurrent(paths: string[]) {
    const gate = new SharedArrayBuffer(4);
    const workers = paths.map(path => launch(path, gate));
    await Promise.all(workers.map(w => w.ready));
    release(gate);
    assert.deepEqual(await Promise.all(workers.map(w => w.done)), paths.map(() => 'ok'));
  }
  function inspect(path: string, sentinel = false) {
    const db = new DB(path);
    assert.equal(db.get<{ integrity_check: string }>('PRAGMA integrity_check')!.integrity_check, 'ok');
    assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
    if (sentinel) assert.equal(db.get<{ name: string }>('SELECT name FROM staff WHERE id=1')!.name, 'Preserved');
    db.raw.close();
  }
  try {
    const path = join(root, 'held.db');
    let db = new DB(path);
    db.run("INSERT INTO staff(id,handle,name,kind,created_at) VALUES(1,'sentinel','Preserved','human','fixture')");
    db.raw.exec('ALTER TABLE staff DROP COLUMN model; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE');
    const gate = new SharedArrayBuffer(4), worker = launch(path, gate, true);
    await worker.ready; release(gate); await worker.entering;
    // The lock stays held after the worker reaches the real WAL pragma.
    await new Promise(r => setTimeout(r, 250));
    db.raw.exec('COMMIT'); db.raw.close();
    assert.equal(await worker.done, 'ok');
    inspect(path, true);
    console.log('ok - held DELETE-journal writer waits before WAL and legacy migration');

    for (const kind of ['fresh', 'current', 'legacy']) {
      const path = join(root, `${kind}.db`);
      if (kind !== 'fresh') {
        db = new DB(path);
        db.run("INSERT INTO staff(id,handle,name,kind,created_at) VALUES(1,'sentinel','Preserved','human','fixture')");
        db.run("INSERT INTO positions(slug,title,created_at) VALUES('sentinel','Preserved role','fixture')");
        if (kind === 'legacy') db.raw.exec(`ALTER TABLE staff DROP COLUMN model;
          ALTER TABLE positions DROP COLUMN worker_models; ALTER TABLE sessions DROP COLUMN active_prompt;
          ALTER TABLE positions DROP COLUMN review_criteria;
          DROP INDEX sessions_record_handover; ALTER TABLE sessions DROP COLUMN switch_json; ALTER TABLE notices DROP COLUMN claimed_session;`);
        db.raw.close();
      }
      for (let round = 0; round < 4; round++) await concurrent(Array(4).fill(path));
      inspect(path, kind !== 'fresh');
      const migrated = new DB(path);
      for (const [table, column] of [['positions', 'worker_models'], ['sessions', 'active_prompt'], ['sessions', 'switch_json'], ['notices', 'claimed_session']])
        assert.ok(migrated.all<{ name: string }>(`PRAGMA table_info(${table})`).some(c => c.name === column));
      if (kind !== 'fresh')
        assert.equal(migrated.get<{ review_criteria: string }>("SELECT review_criteria FROM positions WHERE slug='sentinel'")?.review_criteria, '[]');
      migrated.raw.close();
      console.log(`ok - four concurrent ${kind} constructors and repeated reopen`);
    }
    const homes = ['a', 'b'].map(name => { const home = join(root, name); mkdirSync(home); return join(home, 'harness.db'); });
    await concurrent(homes); homes.forEach(path => inspect(path));
    console.log('ok - distinct-home control');

    // Pause after reading missing columns. A second initializer must wait for
    // the first transaction rather than act on the same stale schema snapshot.
    const racePath = join(root, 'schema-race.db');
    db = new DB(racePath); db.raw.exec('ALTER TABLE staff DROP COLUMN model'); db.raw.close();
    const firstGate = new SharedArrayBuffer(4), pause = new SharedArrayBuffer(4);
    const first = launch(racePath, firstGate, false, pause);
    await first.ready; release(firstGate); await first.snapshot;
    const secondGate = new SharedArrayBuffer(4), second = launch(racePath, secondGate, true);
    await second.ready; release(secondGate); await second.entering;
    let secondFinished = false;
    void second.done.then(() => { secondFinished = true; });
    await new Promise(r => setTimeout(r, 250));
    const waitedForMigration = !secondFinished;
    release(pause);
    const results = await Promise.all([first.done, second.done]);
    assert.ok(waitedForMigration, 'second initializer passed a paused schema inspection');
    assert.deepEqual(results, ['ok', 'ok']); inspect(racePath);
    console.log('ok - paused schema snapshot serializes competing migration');

    // A failed initializer must roll back earlier ALTERs and release its handle.
    const failurePath = join(root, 'failure.db');
    db = new DB(failurePath);
    db.raw.exec('ALTER TABLE staff DROP COLUMN model; ALTER TABLE staff DROP COLUMN account_id');
    const before = db.all('SELECT name,sql FROM sqlite_master ORDER BY name');
    db.raw.close();
    const exec = DatabaseSync.prototype.exec, close = DatabaseSync.prototype.close;
    let closes = 0;
    try {
      DatabaseSync.prototype.exec = function(sql: string) {
        if (sql.includes('ALTER TABLE staff ADD COLUMN account_id')) throw new Error('injected migration failure');
        return exec.call(this, sql);
      };
      DatabaseSync.prototype.close = function() { closes++; return close.call(this); };
      assert.throws(() => new DB(failurePath), /injected migration failure/);
      assert.equal(closes, 1);
    } finally { DatabaseSync.prototype.exec = exec; DatabaseSync.prototype.close = close; }
    const raw = new DatabaseSync(failurePath);
    assert.deepEqual(raw.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(), before);
    raw.close(); inspect(failurePath);
    console.log('ok - mid-migration failure rolls back schema and closes connection');

    // T-92 composition: an error after worker_models must roll back that ALTER,
    // then reopen/repeat without changing existing account identity/history.
    const combinedPath = join(root, 'combined-migrations.db');
    db = new DB(combinedPath);
    db.run("INSERT INTO accounts(id,name,created_at) VALUES(41,'preserved-account','fixture')");
    db.raw.exec(`ALTER TABLE positions DROP COLUMN worker_models;
      ALTER TABLE sessions DROP COLUMN active_prompt; DROP INDEX sessions_record_handover; ALTER TABLE sessions DROP COLUMN switch_json;
      ALTER TABLE notices DROP COLUMN claimed_session;`);
    const combinedBefore = db.all('SELECT name,sql FROM sqlite_master ORDER BY name');
    db.raw.close();
    try {
      DatabaseSync.prototype.exec = function(sql: string) {
        if (sql.includes('ALTER TABLE notices ADD COLUMN claimed_session')) throw Error('injected combined failure');
        return exec.call(this, sql);
      };
      assert.throws(() => new DB(combinedPath), /injected combined/);
    } finally { DatabaseSync.prototype.exec = exec; }
    const failedCombined = new DatabaseSync(combinedPath);
    assert.deepEqual(failedCombined.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(), combinedBefore);
    assert.equal(failedCombined.prepare('SELECT name FROM accounts WHERE id=41').get()!.name, 'preserved-account');
    failedCombined.close();
    await concurrent(Array(4).fill(combinedPath));
    for (let round = 0; round < 2; round++) {
      db = new DB(combinedPath);
      assert.equal(db.get<{ name: string }>('SELECT name FROM accounts WHERE id=41')!.name, 'preserved-account');
      assert.ok(db.all<{ name: string }>('PRAGMA table_info(positions)').some(c => c.name === 'worker_models'));
      assert.ok(db.all<{ name: string }>('PRAGMA table_info(sessions)').some(c => c.name === 'active_prompt'));
      assert.ok(db.all<{ name: string }>('PRAGMA table_info(sessions)').some(c => c.name === 'switch_json'));
      assert.ok(db.all<{ name: string }>('PRAGMA table_info(notices)').some(c => c.name === 'claimed_session'));
      db.raw.close();
    }
    inspect(combinedPath);
    console.log('ok - combined T-1/T-7/T-66 migration rolls back, opens concurrently, repeats and preserves account ID');

    // Exercise the existing nested transaction's legacy table rebuild with data.
    const rebuildPath = join(root, 'rebuild.db');
    db = new DB(rebuildPath);
    db.run("INSERT INTO accounts(id,name,created_at) VALUES(1,'old-account','fixture')");
    for (const table of ['usage_samples', 'usage_resets']) {
      const sql = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name=?", table)!.sql;
      db.raw.exec(`DROP TABLE ${table}; ${sql.replace('account_id INTEGER', 'account_id INTEGER NOT NULL')}`);
    }
    db.run(`INSERT INTO usage_samples(account_id,account_name,provider,window_key,label,used_pct,sampled_at,source,period_started_at)
      VALUES(1,'','','window','label',12,'fixture','test','fixture')`);
    db.run(`INSERT INTO usage_resets(account_id,account_name,provider,window_key,label,previous_used_pct,unused_pct,previous_sampled_at,detected_at,period_started_at,timing,reason)
      VALUES(1,'','','window','label',12,88,'fixture','fixture','fixture','test','test')`);
    db.raw.close();
    await concurrent(Array(4).fill(rebuildPath));
    db = new DB(rebuildPath);
    for (const table of ['usage_samples', 'usage_resets']) {
      assert.equal(db.get<{ account_name: string }>(`SELECT account_name FROM ${table}`)!.account_name, 'old-account');
      db.run(`UPDATE ${table} SET account_id=NULL`);
      assert.equal(db.get<{ count: number }>(`SELECT count(*) AS count FROM ${table}`)!.count, 1);
    }
    db.raw.close(); inspect(rebuildPath);
    console.log('ok - concurrent legacy archive rebuild preserves rows, backfill and nullable IDs');

    // A pre-peer transcript can have attachments and FTS rows pointing to non-contiguous message IDs.
    const messagesPath = join(root, 'legacy-messages.db');
    db = new DB(messagesPath);
    db.raw.exec(`PRAGMA foreign_keys=OFF;
      ALTER TABLE positions DROP COLUMN cross_company_send;
      INSERT INTO positions(slug,title,created_at) VALUES('helper','Helper','fixture');
      INSERT INTO staff(id,handle,name,kind,created_at) VALUES(1,'local','Local','human','fixture');
      INSERT INTO conversations(id,title,kind,created_by,created_at,updated_at) VALUES(4,'Local','chat',1,'fixture','fixture');
      DROP TABLE messages;
      CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id),
        author_id INTEGER NOT NULL REFERENCES staff(id), body TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO messages VALUES(7,4,1,'preserved','fixture');
      INSERT INTO messages_fts(rowid,body) VALUES(7,'preserved');
      INSERT INTO attachments(message_id,path,mime,bytes,created_by,created_at) VALUES(7,'test','image/png',12,1,'fixture');`);
    db.raw.close();
    await concurrent(Array(4).fill(messagesPath));
    db = new DB(messagesPath);
    assert.equal(db.get('SELECT cross_company_send FROM positions WHERE slug=?', 'helper')!.cross_company_send, 0);
    assert.equal(db.get(`SELECT m.body FROM messages m JOIN attachments a ON a.message_id=m.id
      JOIN messages_fts ON messages_fts.rowid=m.id WHERE m.author_id=1 AND m.id=7 AND messages_fts MATCH 'preserved'`)!.body, 'preserved');
    assert.throws(() => db.run('DELETE FROM messages WHERE id=7'), /FOREIGN KEY/);
    assert.throws(() => db.run("INSERT INTO messages(conversation_id,body,created_at) VALUES(4,'no author','fixture')"), /CHECK/);
    db.raw.close(); inspect(messagesPath);
    console.log('ok - concurrent message migration preserves attachments, search and local authors');

    // Older databases declared positions.slug UNIQUE, so a deleted role held its slug forever. Opening one rebuilds the
    // table so that only active roles reserve a slug, keeping every row, ID and reference.
    const legacySlugs = (path: string) => {
      const db = new DB(path);
      db.run("INSERT INTO staff(id,handle,name,kind,created_at) VALUES(1,'sentinel','Preserved','human','fixture')");
      db.run("INSERT INTO positions(id,slug,title,created_at) VALUES(5,'lead','Lead','fixture')");
      db.run("INSERT INTO positions(id,slug,title,reports_to,created_at,deleted_at) VALUES(7,'helper','Old helper',5,'fixture','gone')");
      db.run("INSERT INTO seats(id,staff_id,position_id,since,until) VALUES(3,1,7,'fixture','gone')");
      db.run("INSERT INTO sessions(id,staff_id,position_id,status,created_at,updated_at) VALUES(9,1,7,'done','fixture','fixture')");
      const sql = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='positions'")!.sql;
      db.raw.exec(`PRAGMA foreign_keys=OFF; DROP INDEX positions_active_slug;
        ${sql.replace(/CREATE TABLE positions/, 'CREATE TABLE legacy_positions').replace(/slug TEXT NOT NULL/, 'slug TEXT UNIQUE NOT NULL')};
        INSERT INTO legacy_positions SELECT * FROM positions; DROP TABLE positions; ALTER TABLE legacy_positions RENAME TO positions;`);
      assert.throws(() => db.run("INSERT INTO positions(slug,title,created_at) VALUES('helper','New helper','fixture')"), /UNIQUE/);
      db.raw.close();
    };
    const slugPath = join(root, 'legacy-slugs.db');
    legacySlugs(slugPath);
    await concurrent(Array(4).fill(slugPath));
    db = new DB(slugPath);
    assert.equal(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')!.foreign_keys, 1);
    assert.ok(!db.all<{ origin: string }>('PRAGMA index_list(positions)').some(index => index.origin === 'u'), 'the table-level UNIQUE is gone');
    assert.match(db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='positions'")!.sql, /^CREATE TABLE "?positions"? \(/);
    assert.deepEqual(db.all('SELECT id,slug,title,reports_to,deleted_at FROM positions ORDER BY id').map(row => ({ ...row })), [
      { id: 5, slug: 'lead', title: 'Lead', reports_to: null, deleted_at: null },
      { id: 7, slug: 'helper', title: 'Old helper', reports_to: 5, deleted_at: 'gone' }]);
    db.run("INSERT INTO positions(id,slug,title,created_at) VALUES(8,'helper','New helper','fixture')");
    assert.throws(() => db.run("INSERT INTO positions(slug,title,created_at) VALUES('helper','Third helper','fixture')"), /UNIQUE/, 'active slugs stay unique');
    assert.deepEqual([db.get<{ position_id: number }>('SELECT position_id FROM seats WHERE id=3')!.position_id,
      db.get<{ position_id: number }>('SELECT position_id FROM sessions WHERE id=9')!.position_id], [7, 7], 'history keeps the old ID');
    assert.throws(() => db.run('DELETE FROM positions WHERE id=7'), /FOREIGN KEY/, 'references to the rebuilt table are enforced');
    assert.throws(() => db.run("INSERT INTO seats(staff_id,position_id,since) VALUES(1,99,'fixture')"), /FOREIGN KEY/);
    db.raw.close(); inspect(slugPath, true);
    console.log('ok - concurrent legacy slug rebuild frees deleted slugs and keeps IDs, history and foreign keys');

    // Failure installing the replacement index must roll back the entire table rebuild.
    const slugFailure = join(root, 'legacy-slugs-failure.db');
    legacySlugs(slugFailure);
    const legacyRaw = new DatabaseSync(slugFailure), slugBefore = legacyRaw.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
    legacyRaw.close();
    let failedOpen: DatabaseSync | undefined;
    try {
      DatabaseSync.prototype.exec = function(sql: string) {
        if (sql.includes('CREATE UNIQUE INDEX IF NOT EXISTS positions_active_slug')) { failedOpen = this; throw Error('injected rebuild failure'); }
        return exec.call(this, sql);
      };
      assert.throws(() => new DB(slugFailure), /injected rebuild failure/);
    } finally { DatabaseSync.prototype.exec = exec; }
    assert.equal(failedOpen?.isOpen, false, 'the failed opener closed its connection');
    const afterFailure = new DatabaseSync(slugFailure);
    assert.deepEqual(afterFailure.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(), slugBefore);
    afterFailure.close(); inspect(slugFailure, true);
    console.log('ok - failed slug rebuild rolls back and a later open completes it');

    db = new DB(path); db.raw.exec('BEGIN IMMEDIATE');
    const timeoutGate = new SharedArrayBuffer(4), blocked = launch(path, timeoutGate, true);
    await blocked.ready; release(timeoutGate); await blocked.entering;
    const started = performance.now();
    const outcome = await blocked.done as { error: string; closes: number };
    const elapsed = performance.now() - started;
    db.raw.exec('ROLLBACK'); db.raw.close();
    assert.match(outcome.error, /database is locked/); assert.equal(outcome.closes, 1);
    assert.ok(elapsed >= 4500 && elapsed < 8000, `timeout took ${elapsed}ms`);
    inspect(path, true);
    console.log(`ok - held WAL writer fails within bounded timeout (${Math.round(elapsed)}ms), closes and preserves DB`);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
