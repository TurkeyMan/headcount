// T-234 reviews r2 #2 and r3 #1: account disabling races other writers on independent connections. Whichever commits
// first, the other must refuse or report; nothing may end up naming, or running on, a disabled account.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';

if (parentPort) {
  // The disabling connection. gate[0]: go (main → worker); gate[1]: disable written (worker → main); gate[2]: committed.
  process.env.HARNESS_HOME = workerData.dir;
  const { Harness } = await import('../src/harness.ts');
  const { DB } = await import('../src/db.ts');
  const h = new Harness(new DB(workerData.path)), gate = new Int32Array(workerData.gate);
  if (workerData.waitForGo) Atomics.wait(gate, 0, 0, 10_000);
  h.db.tx(() => {
    h.setAccountDisabled(undefined, workerData.account, true, 'race');
    Atomics.store(gate, 1, 1); Atomics.notify(gate, 1);
    if (workerData.holdMs) Atomics.wait(gate, 3, 0, workerData.holdMs);   // keep the write lock while the main thread acts
  });
  h.db.raw.close();
  Atomics.store(gate, 2, 1); Atomics.notify(gate, 2);
  parentPort.postMessage('committed');
} else {
  const dir = mkdtempSync(join(tmpdir(), 'harness-account-race-'));
  process.env.HARNESS_HOME = dir;
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude-profile');
  delete process.env.HARNESS_COMPANY; delete process.env.HARNESS_SESSION; delete process.env.HARNESS_TOKEN; delete process.env.HARNESS_ACCOUNT;
  const { Harness } = await import('../src/harness.ts');
  const { DB } = await import('../src/db.ts');
  const { Host } = await import('../src/host.ts');
  const path = join(dir, 'race.db'), h = new Harness(new DB(path));
  const disabler = (account: string, opts: { waitForGo?: boolean; holdMs?: number }) => {
    const gate = new SharedArrayBuffer(16), flags = new Int32Array(gate);
    const worker = new Worker(new URL(import.meta.url), { workerData: { dir, path, gate, account, ...opts } });
    return { flags, done: new Promise(resolve => worker.once('message', resolve)) };
  };
  try {
    h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker' });
    h.hire({ handle: 'agent-a', kind: 'agent', position: 'worker' });
    h.defineAccount({ name: 'spare', provider: 'claude', kind: 'config_dir' });

    // ── r2 #2: staff_set vs disable ──
    {
      const { flags, done } = disabler('spare', { holdMs: 400 });
      Atomics.wait(flags, 1, 0, 10_000);   // the disable is written but not committed
      assert.equal(Atomics.load(flags, 1), 1, 'worker reached the open disable transaction');
      // Before the fix, enabledAccount read the committed (enabled) row and the UPDATE then waited for the lock and won.
      assert.throws(() => h.setStaff('agent-a', { account: 'spare' }), /spare is disabled/, 'disabling won, so staff_set refuses');
      await done;
      assert.equal(h.staff('agent-a').account_id, null, 'no reference to the disabled account was installed');
      h.setAccountDisabled(undefined, 'spare', false);
      h.setStaff('agent-a', { account: 'spare' });
      assert.throws(() => h.setAccountDisabled(undefined, 'spare', true), /still named by staff @agent-a/, 'reference first: disabling refuses');
      h.setStaff('agent-a', { account: '' });
      console.log('PASS concurrent staff_set and disable serialize: whichever commits first, the other refuses');
    }

    // ── r3 #1: a seatless session's claim vs disabling its (sole enabled) default ──
    h.hire({ handle: 'loner', kind: 'agent' });   // seatless: account resolved and pinned at claim time
    const loner = h.staff('loner').id, claude = h.account('claude').id;
    const logs: string[] = [], host = new Host(h, { log: line => logs.push(line), backends: {} });
    const pending = () => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', loner)!.n;

    // Disable wins: it commits while the claim waits for the write lock. The session stays queued, input and notices
    // kept, and the reason is durable on the staff row.
    {
      const sid = h.queuePrompt(loner, 'input A');
      h.emit({ type: 'test.ping', entity: ['staff', loner], summary: 'waiting notice', notify: [loner] });
      const { flags, done } = disabler('claude', { holdMs: 300 });
      Atomics.wait(flags, 1, 0, 10_000);
      await host.runTurn(sid);   // its claim transaction blocks until the disable commits
      await done;
      assert.equal(h.session(sid).status, 'queued');
      assert.equal(h.session(sid).account_id, null);
      assert.equal(h.session(sid).prompt, 'input A');
      assert.equal(pending(), 1, 'notices stay pending');
      assert.match(h.staff(loner).start_error ?? '', /default account claude is disabled/, 'durable start_error');
      h.setAccountDisabled(undefined, 'claude', false);
      h.db.run(`UPDATE sessions SET status='cancelled', ended_at=? WHERE id=?`, new Date().toISOString(), sid);
      console.log('PASS disable before claim: the session stays queued with its input, notices and a durable start_error');
    }

    // Claim wins: the disable is injected right after the claim transaction commits, before the host's first-run
    // execution step (switchState is its first call there, in this and the previous code). Before the fix the tuple was
    // resolved only then, so it found no enabled default and pinned account_id=NULL.
    {
      const sid = h.queuePrompt(loner, 'input B');
      const { flags, done } = disabler('claude', { waitForGo: true });
      const original = h.switchState.bind(h);
      let injected = false;
      h.switchState = (row: any) => {
        if (!injected && row.id === sid && (h.db as any).depth === 0) {
          injected = true;
          Atomics.store(flags, 0, 1); Atomics.notify(flags, 0);
          Atomics.wait(flags, 2, 0, 10_000);   // the disable has committed
        }
        return original(row);
      };
      try { await host.runTurn(sid); } finally { h.switchState = original; }
      await done;
      assert.ok(injected, 'the disable ran at the claim/first-run boundary');
      const row = h.session(sid);
      assert.equal(row.account_id, claude, 'the enabled account was pinned inside the claim, so attribution survives');
      assert.equal(row.runtime, 'claude');
      const ev = h.db.get<{ payload: string }>(`SELECT payload FROM events WHERE type='account.disabled' ORDER BY id DESC LIMIT 1`)!;
      assert.ok(JSON.parse(ev.payload).live_sessions.includes(`S-${sid}`), 'the disable reports the pinned live session');
      console.log('PASS claim before disable: the account is pinned atomically with the claim and the disable reports the live session');
    }
  } finally {
    h.db.raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
