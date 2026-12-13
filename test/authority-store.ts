import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { AdmissionAuthority, accountKey, initialAdmissionState } from '../src/admission.ts';
import { DisposableAuthorityStore } from '../src/disposable-authority-store.ts';
import { CompanyRegistry } from '../src/company-registry.ts';

if (!isMainThread) {
  const { path, generation, fence, gate } = workerData;
  const store = DisposableAuthorityStore.reopen(path, generation, 'fixture-v1');
  parentPort!.postMessage('ready');
  Atomics.wait(new Int32Array(gate), 0, 0);
  const slot = new AdmissionAuthority(store).admit(fence, 100);
  store.close(); parentPort!.postMessage({ slot });
} else {
  const root = mkdtempSync(join(process.cwd(), '..', '.t92-store-'));
  console.log(`Disposable retained evidence root: ${root}`);
  const homeA = join(root, 'a'), homeB = join(root, 'b');
  mkdirSync(homeA); mkdirSync(homeB); mkdirSync(join(homeA, 'nested'));
  const a = { id: 'alpha', label: 'Synthetic Alpha', home: homeA, enabled: true, principals: ['fixture-user'] };
  const b = { ...a, id: 'beta', label: 'Synthetic Beta', home: homeB };
  const registry = new CompanyRegistry('fixture-v1', [a, b]);
  assert.equal(registry.authorize('alpha', 'fixture-user').context.id, 'alpha');
  a.principals.length = 0;
  assert.equal(registry.authorize('alpha', 'fixture-user').principals.length, 1, 'registry owns its ACL snapshot');
  assert.throws(() => registry.authorize('alpha', 'intruder'), /denied/);
  assert.throws(() => registry.authorize('unknown', 'fixture-user'), /denied/);
  assert.throws(() => new CompanyRegistry('v1', [b, { ...b, id: 'gamma' }]), /overlapping/);
  assert.throws(() => new CompanyRegistry('v1', [{ ...b, home: homeA }, { ...b, id: 'gamma', home: join(homeA, 'nested'), enabled: false }]), /overlapping/);
  assert.throws(() => new CompanyRegistry('v1', [{ ...b, home: '.' }]), /absolute/);
  const disabled = new CompanyRegistry('v1', [{ ...b, enabled: false }]);
  assert.throws(() => disabled.authorize('beta', 'fixture-user'), /denied/);
  console.log('PASS immutable registry, duplicate/nested/disabled roots and principal denial');

  const policy = { globalCap: 1, companyCaps: { alpha: 1, beta: 1 },
    identities: { [accountKey('alpha', '1')]: 'shared-sign-in', [accountKey('beta', '1')]: 'shared-sign-in' },
    signIns: { 'shared-sign-in': { observedAt: 0, validUntil: 1000, holdUntil: 0, windows: [25], maxConcurrent: 1 } } };
  const path = join(root, 'authority.sqlite');
  let store = DisposableAuthorityStore.createNew(path, 'fixture-v1', initialAdmissionState(policy));
  const generation = store.generation;
  assert.throws(() => DisposableAuthorityStore.createNew(path, 'fixture-v1', initialAdmissionState(policy)), /EEXIST/);
  const authority = new AdmissionAuthority(store), fence = authority.claim('synthetic-owner');
  authority.enqueue(fence, { company: 'alpha', request: 'same-id', account: '1' });
  authority.enqueue(fence, { company: 'beta', request: 'same-id', account: '1' });
  const before = store.transaction(s => structuredClone(s));
  assert.throws(() => store.transaction(s => { s.sequence = 900; throw Error('injected rollback'); }), /injected/);
  assert.deepEqual(store.transaction(s => structuredClone(s)), before);
  assert.throws(() => store.transaction(() => Promise.resolve()), /synchronous/);
  store.close();
  const gate = new SharedArrayBuffer(4);
  const workers = Array.from({ length: 4 }, () => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { path, generation, fence, gate } });
    let ready!: () => void, slot: unknown;
    const readiness = new Promise<void>(r => { ready = r; });
    const done = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { void worker.terminate(); reject(Error('worker timeout')); }, 12000);
      worker.on('message', m => { if (m === 'ready') ready(); else slot = m.slot; });
      worker.on('error', reject);
      worker.on('exit', code => { clearTimeout(timer); code ? reject(Error(`worker exit ${code}`)) : resolve(slot); });
    });
    return { readiness, done };
  });
  await Promise.all(workers.map(w => w.readiness));
  Atomics.store(new Int32Array(gate), 0, 1); Atomics.notify(new Int32Array(gate), 0);
  assert.equal((await Promise.all(workers.map(w => w.done))).filter(Boolean).length, 1);
  store = DisposableAuthorityStore.reopen(path, generation, 'fixture-v1');
  const recovered = new AdmissionAuthority(store);
  const slot = store.transaction(s => structuredClone(s.reservations[0]));
  const starting = recovered.prepareStart(fence, slot.id, 100);
  assert.throws(() => recovered.cancel(fence, slot.id), /unknown/);
  const backup = join(root, 'backup.sqlite');
  store.backupQuiescent(backup); store.close();
  store = DisposableAuthorityStore.reopen(backup, generation, 'fixture-v1');
  const fromBackup = new AdmissionAuthority(store);
  assert.equal(store.transaction(s => s.reservations[0].incarnation), starting.incarnation);
  assert.equal(fromBackup.admit(fence, 100), undefined, 'uncertain starting slot retains capacity after backup/reopen');
  assert.throws(() => fromBackup.claim('replacement'), /owned/);
  assert.throws(() => fromBackup.reconcile(fence, { reservation: slot.id, incarnation: 'wrong', outcome: 'exited' }), /invalid/);
  store.close();
  assert.throws(() => DisposableAuthorityStore.reopen(path, 'wrong-generation', 'fixture-v1'), /metadata/);
  assert.throws(() => DisposableAuthorityStore.reopen(path, generation, 'wrong-registry'), /metadata/);
  assert.throws(() => DisposableAuthorityStore.reopen(join(root, 'missing.sqlite'), generation, 'fixture-v1'), /ENOENT/);
  const corrupt = join(root, 'corrupt.sqlite'); writeFileSync(corrupt, 'broken');
  assert.throws(() => DisposableAuthorityStore.reopen(corrupt, generation, 'fixture-v1'));
  const raw = new DatabaseSync(path); raw.exec(`UPDATE authority SET state_json='{}'`); raw.close();
  assert.throws(() => DisposableAuthorityStore.reopen(path, generation, 'fixture-v1'));
  console.log('PASS durable reopen, four serialized contenders, rollback, alias/global cap, backup uncertainty and missing/corrupt/generation denial');
  console.log('NOT PROVEN: OS ownership, crash-to-spawn fencing, restore from stale backups, ACLs, IPC or provider lifecycle');
}
