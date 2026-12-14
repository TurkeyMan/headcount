// T-302: destination store with a caller-owned shared draft key and journalled unknown outcomes. No browser.
import assert from 'node:assert/strict';
// @ts-ignore browser module without types
import { createDestinationStore } from '../src/web/message-state.js';

const memory = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.has(k) ? m.get(k)! : null, setItem: (k: string, v: string) => { m.set(k, v); } }; };
const company = { id: 'alpha', name: 'Alpha' }, dm = { kind: 'worker', id: 'alex', view: 'chat' };

{
  // Default keys and legacy import are unchanged.
  const storage = memory(); storage.m.set('harness:draft:dm:alex', 'legacy');
  const store = createDestinationStore({ storage, legacyCompanyId: 'alpha' });
  assert.equal(store.draft(company, dm).state.text, 'legacy');
  assert.equal(storage.m.get('harness:draft:company:["alpha","dm:alex"]'), 'legacy');
}
{
  // Shared key: no legacy import, re-read on mount, and a delayed success keeps newer text written by another composer.
  const storage = memory(); storage.m.set('harness:draft:dm:alex', 'legacy');
  const key = 'harness:company:alpha:draft:dm:alex';
  const store = createDestinationStore({ storage, legacyCompanyId: 'alpha', storageKey: (c: { id: string }, identity: string) => `harness:company:${c.id}:draft:${identity}` });
  const draft = store.draft(company, dm);
  assert.equal(draft.state.text, '');
  storage.m.set(key, 'from activity');
  draft.subscribe(() => {})();
  assert.equal(draft.state.text, 'from activity', 'adopted on mount');
  storage.m.set(key, 'changed again');
  assert.equal(await draft.submit(async () => null), false, 'unseen stored text is never sent');
  assert.equal(draft.state.text, 'changed again');
  let finish!: () => void;
  const pending = draft.submit(() => new Promise<null>(ok => { finish = () => ok(null); }));
  await Promise.resolve();
  storage.m.set(key, 'newer from detail');
  finish(); assert.equal(await pending, true);
  assert.equal(storage.m.get(key), 'newer from detail', 'newer shared text kept');
  assert.equal(draft.state.text, 'newer from detail');
  // Unchanged stored text is cleared on success.
  const sent = await draft.submit(async () => null);
  assert.equal(sent, true); assert.equal(storage.m.get(key), '');
}
{
  // Journalled unknown: locks the composer, registers no transport recovery, and only release(that id) unlocks it.
  const storage = memory();
  const store = createDestinationStore({ storage, storageKey: (c: { id: string }, identity: string) => `k:${c.id}:${identity}` });
  const a = store.draft(company, dm), b = store.draft(company, { kind: 'conversation', id: 'C-3' });
  const unknown = (id: string) => Object.assign(new Error('Outcome unknown'), { code: 'OUTCOME_UNKNOWN', journal: { id, href: '/c/alpha/#/x' } });
  for (const [draft, id] of [[a, 'j-a'], [b, 'j-b']] as const) {
    draft.setText('text ' + id);
    await assert.rejects(draft.submit(async () => { throw unknown(id); }, undefined, { origin: { companyId: 'alpha', key: id }, command: () => null, operationFloor: () => 0 }));
    assert.equal(draft.state.uncertain.journal.id, id);
  }
  assert.deepEqual(store.uncertainties(), [], 'journalled writes are not transport recoveries');
  assert.deepEqual(store.journalled().sort(), ['j-a', 'j-b']);
  assert.equal(await a.submit(async () => null), false, 'locked');
  assert.equal(store.release('j-b'), 1);
  assert.ok(a.state.uncertain, 'another entry stays locked');
  assert.equal(b.state.uncertain, null);
  assert.equal(b.state.text, 'text j-b', 'draft kept');
  assert.equal(store.release('nope'), 0);
}
{
  // Durable restore: lock(identity, journal) recreates the lock for a draft not yet mounted; only that id releases it.
  const store = createDestinationStore({ storage: memory(), storageKey: (c: { id: string }, identity: string) => `k:${c.id}:${identity}` });
  assert.equal(store.lock(company, 'conv:C-3', { id: 'j-1', href: '/c/alpha/#/conversations/C-3' }, 'Outcome unknown: conv_post C-3'), true);
  assert.equal(store.lock(company, 'conv:C-3', { id: 'j-1' }), true, 'idempotent');
  assert.equal(store.lock(company, 'conv:C-3', { id: 'j-2' }), false, 'an existing lock is never replaced');
  assert.equal(store.lock(company, 'session:S-1', { id: 'j-3' }), false);
  const d = store.draft(company, { kind: 'conversation', id: 'C-3' });
  assert.equal(d.state.uncertain.journal.id, 'j-1');
  assert.match(d.state.error, /Outcome unknown/);
  d.setText('again');
  assert.equal(await d.submit(async () => { throw Error('must not send'); }), false, 'restored lock blocks send');
  assert.equal(store.release('j-1'), 1);
  assert.equal(d.state.uncertain, null);
}
console.log('PASS message-state shared drafts: default keys unchanged, shared-key adopt/keep-newer, journalled unknown lock restored durably and released by exact id');
