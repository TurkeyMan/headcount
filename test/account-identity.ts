// T-59: disposable fixtures and copies only; no provider calls or live database access.
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, workerData, parentPort } from 'node:worker_threads';

const worker = workerData as { dir: string; prefix: string } | null;
const dir = worker ? worker.dir : mkdtempSync(join(tmpdir(), 'harness-account-id-'));
process.env.HARNESS_HOME = dir;
const { DB, now } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
if (worker) {
  const h = new Harness(new DB(join(dir, 'concurrent.db')));
  parentPort!.postMessage('ready');
  await new Promise(resolve => parentPort!.once('message', resolve));
  for (let i = 0; i < 20; i++) h.defineAccount({ name: `${worker.prefix}-${i}` });
  h.db.raw.close();
} else {
  const db = new DB(join(dir, 'identity.db')), h = new Harness(db);
  try {
    h.hire({ handle: 'human', kind: 'human' });
    const sid = db.insert('INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,?,?,?)', h.staff('human').id, 'done', now(), now());
    const old = h.defineAccount({ name: 'highest' });
    db.run('INSERT INTO ledger (session_id,staff_id,account_id,cost_usd,at) VALUES (?,?,?,?,?)', sid, h.staff('human').id, old.id, 3, now());
    h.setAccountUsage(old.id, { ok: true, checked_at: '2026-01-01T00:00:00Z', windows: [{ key: 'weekly', label: 'Weekly', used_pct: 80, resets_at: '2026-01-08T00:00:00Z' }] });
    h.setAccountUsage(old.id, { ok: true, checked_at: '2026-01-08T00:00:00Z', windows: [{ key: 'weekly', label: 'Weekly', used_pct: 5, resets_at: '2026-01-15T00:00:00Z' }] });
    h.deleteAccount(old.name);
    const fresh = h.defineAccount({ name: old.name });
    assert.ok(fresh.id > old.id, 'highest deleted ID is not reassigned, even for the same name');
    assert.equal(db.get<any>('SELECT account_id FROM ledger').account_id, old.id);
    assert.equal(db.get<any>('SELECT SUM(cost_usd) total FROM ledger WHERE account_id=?', fresh.id).total, null);
    assert.equal(db.get<any>('SELECT account_id FROM usage_samples').account_id, null);
    assert.equal(db.get<any>('SELECT account_name FROM usage_resets').account_name, old.name);
    const mark = () => db.get<any>('SELECT last_id FROM account_id_sequence').last_id;
    const before = mark();
    assert.throws(() => db.insertAccount(fresh.name, 'claude', 'default', '', '', now()), /UNIQUE/);
    assert.equal(mark(), before, 'failed insert rolls allocator back');
    assert.throws(() => db.tx(() => { h.defineAccount({ name: 'rolled-back' }); throw Error('rollback'); }), /rollback/);
    assert.equal(mark(), before, 'outer rollback restores allocator and account');
    assert.throws(() => h.account('rolled-back'), /No such account/);
    // Existing FK behavior is retained, including atomic rollback of archive detachment.
    h.setAccountUsage(fresh.id, { ok: true, checked_at: now(), windows: [{ key: 'weekly', label: 'Weekly', used_pct: 10 }] });
    db.run('UPDATE sessions SET account_id=? WHERE id=?', fresh.id, sid);
    assert.throws(() => h.deleteAccount(fresh.name), /FOREIGN KEY/);
    assert.equal(h.account(fresh.name).id, fresh.id);
    assert.equal(db.get<any>('SELECT COUNT(*) n FROM usage_samples WHERE account_id=?', fresh.id).n, 1);
    db.run('UPDATE sessions SET account_id=NULL WHERE id=?', sid);
    h.deleteAccount(fresh.name);
    for (const a of h.accounts()) h.deleteAccount(a.name);
    h.ensureDefaultAccounts();
    assert.ok(h.accounts().every(a => a.id > before), 'default creation uses the allocator after deleting all accounts');
    db.raw.close();

    // Legacy fixture: no allocator, dangling historical ids, plus T-7 switch state.
    const legacy = new DB(join(dir, 'legacy.db'));
    const lh = new Harness(legacy);
    lh.hire({ handle: 'legacy', kind: 'human' });
    lh.definePosition({ slug: 'legacy-role', title: 'Legacy' });
    if (!legacy.all<{ name: string }>('PRAGMA table_info(sessions)').some(c => c.name === 'switch_json'))
      legacy.raw.exec('ALTER TABLE sessions ADD COLUMN switch_json TEXT');
    legacy.raw.exec('DROP TABLE account_id_sequence; PRAGMA foreign_keys=OFF;');
    const ls = legacy.insert('INSERT INTO sessions (staff_id,status,account_id,switch_json,created_at,updated_at) VALUES (?,?,?,?,?,?)', lh.staff('legacy').id, 'done', 61, JSON.stringify({ pending: { account_id: 101 }, handover: { account_id: 111 } }), now(), now());
    legacy.run('INSERT INTO ledger (session_id,staff_id,account_id,cost_usd,at) VALUES (?,?,?,?,?)', ls, lh.staff('legacy').id, 71, 9, now());
    legacy.run('INSERT INTO usage_samples (account_id,account_name,provider,window_key,label,used_pct,sampled_at,source,period_started_at) VALUES (?,?,?,?,?,?,?,?,?)', 81, 'gone', 'codex', 'weekly', 'Weekly', 25, now(), 'poll', now());
    legacy.run('INSERT INTO usage_resets (account_id,account_name,provider,window_key,label,previous_used_pct,unused_pct,previous_sampled_at,detected_at,period_started_at,timing,reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', 91, 'gone', 'codex', 'weekly', 'Weekly', 25, 75, now(), now(), now(), 'expected', 'drop');
    legacy.run('UPDATE staff SET account_id=51');
    legacy.run('INSERT INTO events (type,entity_type,entity_id,summary,created_at) VALUES (?,?,?,?,?)', 'account.limited', 'account', 121, 'historical limit', now());
    lh.setTags('account', 131, ['historical']);
    legacy.run('INSERT INTO links (from_type,from_id,to_type,to_id,created_at) VALUES (?,?,?,?,?)', 'account', 141, 'account', 151, now());
    // Nulls, scalar state, wrong-typed ids and broken JSON must not break startup or become ids.
    for (const state of ['{broken', 'null', '42', '{"pending":{"account_id":"999"}}'])
      legacy.run('INSERT INTO sessions (staff_id,status,switch_json,created_at,updated_at) VALUES (?,?,?,?,?)', lh.staff('legacy').id, 'done', state, now(), now());
    const tables = ['accounts', 'positions', 'staff', 'sessions', 'ledger', 'usage_samples', 'usage_resets', 'events'];
    const snapshot = (d: InstanceType<typeof DB>) => tables.map(t => d.all(`SELECT * FROM ${t} ORDER BY id`));
    const rows = snapshot(legacy);
    legacy.raw.close();
    copyFileSync(join(dir, 'legacy.db'), join(dir, 'legacy-copy.db'));
    let migrated = new DB(join(dir, 'legacy-copy.db'));
    assert.deepEqual(snapshot(migrated), rows, 'additive migration preserves existing ids and history byte for byte');
    assert.equal(migrated.get<any>('SELECT last_id FROM account_id_sequence').last_id, 151);
    // Verify every source independently can advance the high-water mark on reopen.
    let high = 200;
    for (const template of [
      'UPDATE accounts SET id=201 WHERE id=1',
      'UPDATE positions SET account_id=201',
      'UPDATE staff SET account_id=201',
      'UPDATE sessions SET account_id=201 WHERE id=1',
      'UPDATE ledger SET account_id=201',
      'UPDATE usage_samples SET account_id=201',
      'UPDATE usage_resets SET account_id=201',
      `UPDATE sessions SET switch_json='{"pending":{"account_id":201}}' WHERE id=1`,
      `UPDATE sessions SET switch_json='{"handover":{"account_id":201}}' WHERE id=1`,
      'UPDATE events SET entity_id=201',
      'UPDATE taggings SET entity_id=201',
      'UPDATE links SET from_id=201',
      'UPDATE links SET to_id=201',
    ]) {
      const sql = template.replaceAll('201', String(++high));
      migrated.raw.exec('PRAGMA foreign_keys=OFF');
      migrated.raw.exec(sql);
      migrated.run('UPDATE account_id_sequence SET last_id=0'); // simulate missing imported mark
      migrated.raw.close();
      migrated = new DB(join(dir, 'legacy-copy.db'));
      assert.equal(migrated.get<any>('SELECT last_id FROM account_id_sequence').last_id, high, sql);
    }
    const next = migrated.insertAccount('after-upgrade', 'codex', 'default', '', '', now());
    assert.equal(next, high + 1);
    migrated.run('DELETE FROM accounts WHERE id=?', next);
    migrated.raw.close();
    migrated = new DB(join(dir, 'legacy-copy.db'));
    assert.equal(migrated.insertAccount('after-reopen', 'codex', 'default', '', '', now()), high + 2, 'reopen does not lower mark after deletion');
    assert.equal(migrated.get<any>('PRAGMA integrity_check').integrity_check, 'ok');
    migrated.raw.close();

    const parallel = new DB(join(dir, 'concurrent.db'));
    parallel.raw.close();
    const writers: Worker[] = [], ready: Promise<void>[] = [];
    const finished = ['a', 'b', 'c'].map(prefix => new Promise<void>((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), { workerData: { dir, prefix } });
      writers.push(w);
      ready.push(new Promise<void>((resolveReady, rejectReady) => { w.once('message', resolveReady); w.once('error', rejectReady); }));
      w.on('error', reject);
      w.on('exit', code => code === 0 ? resolve() : reject(Error(`writer exited ${code}`)));
    }));
    await Promise.all(ready);
    writers.forEach(w => w.postMessage('create'));
    await Promise.all(finished);
    const concurrent = new DB(join(dir, 'concurrent.db'));
    const ids = concurrent.all<{ id: number }>('SELECT id FROM accounts ORDER BY id').map(a => a.id);
    assert.equal(ids.length, 62, 'three independent connections plus exactly two defaults');
    assert.deepEqual(ids, Array.from({ length: 62 }, (_, i) => i + 1), 'concurrent creation allocates distinct increasing ids');
    assert.equal(concurrent.get<any>('PRAGMA integrity_check').integrity_check, 'ok');
    concurrent.raw.close();
    console.log('ok - account identity: delete/recreate, defaults, rollback, copied legacy migration, JSON, reopen and concurrent writers');
  } finally {
    try { db.raw.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
}
