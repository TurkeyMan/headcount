// T-283: offline regression for ownership-safe process teardown (test/fixtures/process-tracker.ts). No processes are spawned
// and nothing is signalled: children are fakes, grandchild markers are files in a disposable directory.
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OwnedProcesses, exitWithin, grandchildAlive, grandchildIntent, stopGrandchild } from './fixtures/process-tracker.ts';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: (string | number | undefined)[] = [];
  readonly pid: number;
  private exitOnKill: boolean;
  constructor(pid: number, exitOnKill = true) { super(); this.pid = pid; this.exitOnKill = exitOnKill; }
  kill(signal?: NodeJS.Signals | number) {
    this.kills.push(signal);
    if (this.exitOnKill) setImmediate(() => this.exit(null, 'SIGKILL'));
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) { this.exitCode = code; this.signalCode = signal; this.emit('exit', code, signal); }
}
let checks = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);

{
  const owned = new OwnedProcesses();
  const reaped = owned.track(new FakeChild(4242), 'racer');
  reaped.exit(3);                                   // exit observed: PID 4242 may now belong to anyone
  const reused = new FakeChild(4242);               // an unrelated process that got the same PID (never tracked)
  const alive = owned.track(new FakeChild(5151), 'owner');
  assert.equal(owned.signal(reaped), false, 'an exited child is never signalled');
  const survivors = await owned.teardown(1_000);
  assert.deepEqual(survivors, []);
  assert.deepEqual(reaped.kills, [], 'teardown skips the exited child');
  assert.deepEqual(reused.kills, [], 'the process that reused its PID is untouched');
  assert.deepEqual(alive.kills, ['SIGKILL'], 'a live owned child is killed through its handle');
  ok('exited children are never signalled again, even when their PID is reused; live ones are killed by handle');
}
{
  const owned = new OwnedProcesses();
  const early = new FakeChild(7);
  early.exit(1);                                    // failed before reporting anything, before tracking even began
  owned.track(early, 'early');
  assert.equal(owned.running, 0);
  assert.deepEqual(await owned.teardown(100), []);
  assert.deepEqual(early.kills, []);
  ok('a child that exits before reporting is recorded and never signalled');
}
{
  const owned = new OwnedProcesses();
  const stuck = owned.track(new FakeChild(99, false), 'stuck');
  assert.deepEqual(await owned.teardown(200), [99], 'an unobserved exit is reported as uncertain, not assumed');
  await assert.rejects(exitWithin(stuck, 50), /did not exit within 50ms/);
  ok('teardown and exit waits are bounded and report survivors');
}
{
  const root = disposableHome('t283-tracker-');
  try {
    assert.deepEqual(await stopGrandchild(join(root, 'none')), { state: 'none', detail: 'no grandchild was spawned' });
    const failed = join(root, 'failed'); grandchildIntent(failed);       // spawner died before the grandchild reported anything
    const r1 = await stopGrandchild(failed, 100);
    assert.equal(r1.state, 'uncertain'); assert.match(r1.detail, /never reported start/);
    assert.ok(existsSync(join(failed, 'stop')), 'stop requested even so');
    const hung = join(root, 'hung'); grandchildIntent(hung);
    writeFileSync(join(hung, 'started'), JSON.stringify({ pid: 1 })); writeFileSync(join(hung, 'beat'), '{}');
    assert.equal(grandchildAlive(hung), true);
    assert.equal((await stopGrandchild(hung, 100)).state, 'uncertain');
    const clean = join(root, 'clean'); grandchildIntent(clean);
    writeFileSync(join(clean, 'started'), JSON.stringify({ pid: 2 }));
    setTimeout(() => writeFileSync(join(clean, 'exited'), JSON.stringify({ pid: 2 })), 50);
    assert.deepEqual(await stopGrandchild(clean, 2_000), { state: 'exited', detail: 'exit marker written', pid: 2 });
    assert.equal(grandchildAlive(clean), false);
    ok('grandchild teardown is verified from its own markers; missing start or exit is uncertain, never a signal');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
console.log(`all ${checks} process tracker checks passed`);
