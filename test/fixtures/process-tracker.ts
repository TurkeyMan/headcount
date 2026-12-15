// T-283: ownership-safe process lifetime for process fixtures. Nothing here signals a bare numeric PID.
// - Direct children are signalled only through their ChildProcess handle, and only before their exit has been observed. Until
//   then the OS cannot reuse the PID: on POSIX the child is unreaped (running or zombie); on Windows libuv still holds its
//   process handle. Once 'exit' is seen the child leaves the tracker and is never signalled again.
// - A detached grandchild (spawned by a child, so the driver has no handle) is never signalled. It terminates itself on a stop
//   file, if its directory disappears, or at a hard lifetime cap. It reports through files: `intent` is written by the spawner
//   before spawning, `started` first thing in the grandchild, `beat` periodically, and `exited` on exit. Teardown is verified
//   by the `exited` marker. Anything short of that is reported as uncertain, and the caller preserves evidence.
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export type TrackedChild = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'> & { once(event: 'exit', listener: () => void): unknown };
const exited = (c: TrackedChild) => c.exitCode !== null || c.signalCode !== null;

export class OwnedProcesses {
  private live = new Set<TrackedChild>();
  readonly events: { pid?: number; label: string; event: 'spawned' | 'exited' | 'signalled' }[] = [];
  track<T extends TrackedChild>(child: T, label: string): T {
    this.events.push({ pid: child.pid, label, event: 'spawned' });
    if (exited(child)) { this.events.push({ pid: child.pid, label, event: 'exited' }); return child; }
    this.live.add(child);
    child.once('exit', () => { this.live.delete(child); this.events.push({ pid: child.pid, label, event: 'exited' }); });
    return child;
  }
  /** Signal a tracked child whose exit has not been observed. Returns false (and signals nothing) otherwise. */
  signal(child: TrackedChild, signal: NodeJS.Signals = 'SIGKILL'): boolean {
    if (!this.live.has(child) || exited(child)) return false;
    this.events.push({ pid: child.pid, label: 'signal', event: 'signalled' });
    child.kill(signal);
    return true;
  }
  get running() { return this.live.size; }
  /** Kill every child still owned, then wait (bounded) for each exit. Returns the PIDs whose exit was not observed. */
  async teardown(boundMs = 10_000): Promise<number[]> {
    for (const child of [...this.live]) this.signal(child);
    const deadline = Date.now() + boundMs;
    while (this.live.size && Date.now() < deadline) await delay(25);
    return [...this.live].map(c => c.pid ?? -1);
  }
}

/** Wait for a tracked child's exit, bounded. Rejects on timeout; the child stays tracked for teardown. */
export async function exitWithin(child: TrackedChild, ms: number): Promise<void> {
  if (exited(child)) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`pid ${child.pid} did not exit within ${ms}ms`)), ms);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

export const GRANDCHILD_MAX_MS = 90_000;
/** Self-terminating long-lived grandchild: no handles needed to end it. Argument: its marker directory. */
export const grandchildScript = `
  const fs = require('node:fs'), path = require('node:path');
  const dir = process.argv[1], born = Date.now(), max = ${GRANDCHILD_MAX_MS};
  const mark = (name, data) => { try { fs.writeFileSync(path.join(dir, name), JSON.stringify(data)); } catch {} };
  mark('started', { pid: process.pid, at: born });
  process.on('exit', () => mark('exited', { pid: process.pid, at: Date.now() }));
  setInterval(() => {
    if (!fs.existsSync(dir) || fs.existsSync(path.join(dir, 'stop')) || Date.now() - born > max) process.exit(0);
    mark('beat', { at: Date.now() });
  }, 100);
`;
/** Called by the spawner before it spawns, so a grandchild's possible existence is known even if nothing else is reported. */
export function grandchildIntent(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'intent'), JSON.stringify({ at: Date.now() }));
}
export function grandchildAlive(dir: string, freshMs = 1_000) {
  if (!existsSync(join(dir, 'started')) || existsSync(join(dir, 'exited'))) return false;
  try { return Date.now() - statSync(join(dir, 'beat')).mtimeMs < freshMs; } catch { return false; }
}
export type GrandchildTeardown = { state: 'none' | 'exited' | 'uncertain'; detail: string; pid?: number };
/** Ask the grandchild to stop and verify that it did, from its own markers only (no signals). */
export async function stopGrandchild(dir: string, boundMs = 10_000): Promise<GrandchildTeardown> {
  if (!existsSync(join(dir, 'intent'))) return { state: 'none', detail: 'no grandchild was spawned' };
  writeFileSync(join(dir, 'stop'), '');
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (existsSync(join(dir, 'exited'))) {
      const { pid } = JSON.parse(readFileSync(join(dir, 'exited'), 'utf8'));
      return { state: 'exited', detail: 'exit marker written', pid };
    }
    await delay(25);
  }
  return existsSync(join(dir, 'started'))
    ? { state: 'uncertain', detail: `started but no exit marker within ${boundMs}ms; it self-terminates within ${GRANDCHILD_MAX_MS}ms` }
    : { state: 'uncertain', detail: `spawn intended but never reported start within ${boundMs}ms` };
}
