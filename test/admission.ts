// No host, DB or provider imports. All authority/proof inputs here are synthetic.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdmissionAuthority, accountKey, initialAdmissionState } from '../src/admission.ts';
import type { AdmissionStore, State, Policy, Fence } from '../src/admission.ts';

class FixtureStore implements AdmissionStore {
  state: State;
  constructor(state: State) { this.state = structuredClone(state); }
  transaction<T>(fn: (s: State) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}
const policy = (): Policy => ({ globalCap: 2, companyCaps: { a: 2, b: 2 },
  identities: { [accountKey('a', 'explicit')]: 'shared', [accountKey('b', 'alias')]: 'shared', [accountKey('b', 'other')]: 'other' },
  signIns: Object.fromEntries(['shared', 'other'].map(id => [id, { observedAt: 0, validUntil: 100, holdUntil: 0, windows: [20, 50], maxConcurrent: 1 }])) });
function fixture(p = policy()) {
  const store = new FixtureStore(initialAdmissionState(p)); const a = new AdmissionAuthority(store); const f = a.claim('host-one-incarnation');
  return { store, a, f };
}
const req = (company: string, request: string, account = company === 'a' ? 'explicit' : 'other') => ({ company, request, account });
let count = 0;
function ok(name: string) { console.log(`ok ${++count} - ${name}`); }

{
  const { a, f, store } = fixture();
  // Two logical homes arrive in the same microtask batch at one atomic store.
  await Promise.all([Promise.resolve().then(() => a.enqueue(f, req('a', '1'))), Promise.resolve().then(() => a.enqueue(f, req('b', '1')))]);
  a.enqueue(f, req('a', '1')); assert.equal(store.state.queues.length, 2);
  assert.throws(() => a.enqueue(f, req('a', '1', 'changed')), /conflict/);
  const slots = await Promise.all([Promise.resolve().then(() => a.admit(f, 1)), Promise.resolve().then(() => a.admit(f, 1))]);
  assert.deepEqual(slots.map(r => r?.company), ['a', 'b']);
  a.enqueue(f, req('b', '2')); assert.equal(a.admit(f, 1), undefined);
  ok('two homes, company-scoped equal request IDs, explicit account and global cap');
}
{
  const { a, f } = fixture(); a.enqueue(f, req('a', '1')); a.enqueue(f, req('b', '1', 'alias'));
  const r = a.admit(f, 1)!; assert.equal(a.admit(f, 1), undefined);
  a.cancel(f, r.id); a.cancel(f, r.id); assert.equal(a.admit(f, 1)?.company, 'b');
  ok('alias reservations share concurrency holds; duplicate cancellation is harmless');
}
{
  const p = policy(); p.signIns.shared.maxConcurrent = 4; p.globalCap = 1;
  const { a, f } = fixture(p);
  for (const c of ['a', 'b']) for (let i = 0; i < 3; i++) a.enqueue(f, req(c, `${i}`));
  const companies: string[] = [];
  for (let i = 0; i < 6; i++) { const r = a.admit(f, 1)!; companies.push(r.company); a.cancel(f, r.id); }
  assert.deepEqual(companies, ['a', 'b', 'a', 'b', 'a', 'b']);
  ok('eligible company FIFO heads alternate fairly');
}
{
  for (const mutate of [
    (p: Policy) => { delete p.identities[accountKey('a', 'explicit')]; },
    (p: Policy) => { p.signIns.shared.windows = [null]; },
    (p: Policy) => { p.signIns.shared.windows = []; },
    (p: Policy) => { p.signIns.shared.windows = [0, 100]; },
    (p: Policy) => { p.signIns.shared.validUntil = 1; },
    (p: Policy) => { p.signIns.shared.observedAt = 2; },
    (p: Policy) => { p.signIns.shared.holdUntil = 2; },
    (p: Policy) => { p.companyCaps.a = 0; },
  ]) { const p = policy(); mutate(p); const { a, f } = fixture(p); a.enqueue(f, req('a', '1')); assert.equal(a.admit(f, 1), undefined); }
  ok('unknown identity, unknown/stale/future quota, overlapping exhausted window and hold deny');
}
{
  for (const mutate of [
    (p: Policy) => { p.signIns.shared.holdUntil = 5; },
    (p: Policy) => { p.signIns.shared.windows = [100]; },
    (p: Policy) => { p.globalCap = 0; },
    (p: Policy) => { p.companyCaps.a = 0; },
    (p: Policy) => { p.signIns.shared.maxConcurrent = 0; },
  ]) {
    const { a, f, store } = fixture(); a.enqueue(f, req('a', '1')); const r = a.admit(f, 1)!;
    const p = policy(); mutate(p); a.policy(f, p);
    assert.throws(() => a.prepareStart(f, r.id, 2), /eligible/);
    assert.equal(store.state.reservations[0].phase, 'reserved');
    a.cancel(f, r.id);
  }
  const { a, f } = fixture(); a.enqueue(f, req('a', '1')); const r = a.admit(f, 1)!;
  assert.throws(() => a.prepareStart(f, r.id, 100), /eligible/);
  const p = policy(); p.identities[accountKey('a', 'explicit')] = 'other';
  assert.throws(() => a.policy(f, p), /remap/);
  ok('prepareStart revalidates quota, hold and all caps; policy cannot erase occupied identity');
}
{
  const { a, f, store } = fixture(); a.enqueue(f, req('a', '1')); const r = a.admit(f, 1)!;
  const start = a.prepareStart(f, r.id, 1);
  assert.throws(() => a.cancel(f, r.id), /unknown/);
  assert.throws(() => a.reconcile(f, { reservation: r.id, incarnation: 'wrong', outcome: 'exited' }), /proof/);
  assert.equal(store.state.reservations[0].phase, 'starting');
  const proof = { reservation: r.id, incarnation: start.incarnation!, outcome: 'never-started' as const };
  a.reconcile(f, proof); a.reconcile(f, proof);
  assert.equal(store.state.reservations[0].phase, 'released');
  ok('failed start requires incarnation-bound never-started proof; unknown retains slot');
}
{
  const { a, f, store } = fixture(); a.enqueue(f, req('a', '1')); const r = a.admit(f, 1)!;
  const child = a.prepareStart(f, r.id, 1); a.running(f, r.id, child.incarnation!);
  assert.throws(() => a.reconcile(f, { reservation: r.id, incarnation: child.incarnation!, outcome: 'never-started' }), /already ran/);
  const dir = mkdtempSync(join(tmpdir(), 't89-admission-')); const path = join(dir, 'synthetic-state.json');
  writeFileSync(path, JSON.stringify(store.state));
  const recovered = new FixtureStore(JSON.parse(readFileSync(path, 'utf8')));
  const b = new AdmissionAuthority(recovered);
  assert.throws(() => b.claim('host-two'), /owned/);
  assert.throws(() => b.claim(f.owner), /owned/);
  assert.throws(() => b.claim('host-two', { ...f, epoch: 0 }), /owned/);
  const next = b.claim('host-two', f);
  b.enqueue(next, req('b', 'next', 'alias')); assert.equal(b.admit(next, 1), undefined);
  b.reconcile(next, { reservation: r.id, incarnation: child.incarnation!, outcome: 'exited' });
  assert.equal(b.admit(next, 1)?.company, 'b');
  // Exercise every mutator against the same store after takeover too.
  const stale = new AdmissionAuthority(recovered); const sf: Fence = f;
  for (const fn of [() => stale.enqueue(sf, req('a', 'stale')), () => stale.policy(sf, policy()), () => stale.admit(sf, 1), () => stale.prepareStart(sf, r.id, 1),
    () => stale.running(sf, r.id, child.incarnation!), () => stale.cancel(sf, r.id),
    () => stale.reconcile(sf, { reservation: r.id, incarnation: child.incarnation!, outcome: 'exited' })]) assert.throws(fn, /stale/);
  console.log(`synthetic restart artifact: ${path}`);
  ok('restart snapshot retains running slots, competing owner denied, takeover fences every mutator');
}
{
  for (const phase of ['reserved', 'starting'] as const) {
    const { a, f, store } = fixture(); a.enqueue(f, req('a', '1')); const r = a.admit(f, 1)!;
    if (phase === 'starting') a.prepareStart(f, r.id, 1);
    const b = new AdmissionAuthority(store); const next = b.claim('replacement', f);
    b.enqueue(next, req('b', '1', 'alias')); assert.equal(b.admit(next, 2), undefined);
    if (phase === 'reserved') b.cancel(next, r.id);
    else {
      assert.throws(() => b.cancel(next, r.id), /unknown/);
      const child = store.state.reservations[0];
      b.reconcile(next, { reservation: r.id, incarnation: child.incarnation!, outcome: 'never-started' });
    }
    assert.equal(b.admit(next, 2)?.company, 'b');
  }
  ok('recovery retains reserved and uncertain starting slots until appropriate proof/cancel');
}
{
  const { a, f, store } = fixture(); a.enqueue(f, req('a', '1')); const r = a.admit(f, 1)!;
  const child = a.prepareStart(f, r.id, 1); a.running(f, r.id, child.incarnation!);
  const p = policy(); p.globalCap = 0; p.companyCaps.a = 0; a.policy(f, p);
  assert.equal(store.state.reservations[0].phase, 'running');
  a.enqueue(f, req('b', '1')); assert.equal(a.admit(f, 2), undefined);
  const snapshot = JSON.stringify(store.state); const invalid = policy(); invalid.globalCap = NaN;
  assert.throws(() => a.policy(f, invalid), /invalid/); assert.equal(JSON.stringify(store.state), snapshot);
  a.reconcile(f, { reservation: r.id, incarnation: child.incarnation!, outcome: 'exited' });
  a.reconcile(f, { reservation: r.id, incarnation: child.incarnation!, outcome: 'exited' });
  a.enqueue(f, req('a', '1')); assert.equal(store.state.queues.length, 1); // completed ID cannot replay
  ok('cap reduction retains running work, transaction errors rollback, released request cannot replay');
}
console.log(`${count} admission fixture groups passed (no production adapter or child process exercised)`);
