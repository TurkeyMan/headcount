import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCompanyContext } from '../src/web/company-context.js';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
test('colliding IDs, stale reads/events, ABA and captured mutations', async () => {
  const reads = [], writes = [], events = [], removed = [];
  const context = createCompanyContext([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], {
    read(id, request, signal) { const d = deferred(); reads.push({ id, request, signal, ...d }); return d.promise; },
    write(id, command) { const d = deferred(); writes.push({ id, command, ...d }); return d.promise; },
    subscribe(id, emit) { events.push({ id, emit }); return () => { removed.push(id); emit('cleanup must be stale'); }; },
  });
  let view;
  context.observe(state => { view = state; });
  context.select('a'); context.route('T-1/S-1'); context.draft('T-1', 'A draft');
  const aRead = context.read('T-1', { ticket: 1, session: 1 });
  const command = { ticket: 1, text: 'A write' };
  const action = context.action(command); command.text = 'changed';
  context.select('b');
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(view.route, ''); assert.deepEqual(view.drafts, {}); assert.deepEqual(view.cache, {});
  context.route('T-1/S-1'); context.draft('T-1', 'B draft');
  const write = action(); assert.equal(writes[0].id, 'a'); assert.equal(writes[0].command.text, 'A write');
  const bRead = context.read('T-1', { ticket: 1 });
  reads[1].resolve({ title: 'B ticket' }); assert.equal((await bRead).stale, false);
  assert.equal(view.cache['T-1'].title, 'B ticket');
  events[0].emit({ session: 1, text: 'A event' }); assert.equal(view.event, null);
  events[1].emit({ session: 1, text: 'B event' }); assert.equal(view.event.text, 'B event');
  context.select('a');
  assert.equal(view.drafts['T-1'], 'A draft'); assert.deepEqual(view.cache, {});
  reads[0].resolve({ title: 'stale A' }); assert.deepEqual(await aRead, { stale: true });
  writes[0].resolve('saved A'); assert.deepEqual(await write, { stale: true });
  events[0].emit('ABA stale'); assert.equal(view.event, null);
  const fresh = context.read('T-1', {}); reads[2].resolve({ title: 'fresh A' }); await fresh;
  assert.equal(view.cache['T-1'].title, 'fresh A');
  view.cache['T-1'].title = 'external mutation'; assert.equal(context.snapshot().cache['T-1'].title, 'fresh A');
  assert.throws(() => context.select('unknown'), /Unknown company/); assert.equal(view, null);
  assert.throws(() => context.action({}), /No company/); await assert.rejects(context.read('T-1', {}), /No company/);
  context.select('b'); assert.equal(view.drafts['T-1'], 'B draft'); assert.equal(view.cache['T-1'].title, 'B ticket');
  context.dispose(); events.at(-1).emit('after disposal'); assert.equal(view, null);
  assert.deepEqual(removed, ['a', 'b', 'a', 'b']);
});

test('rejections and failed subscriptions fail closed', async () => {
  const d = deferred(); let fail = false;
  const context = createCompanyContext([{ id: 'a', name: 'A' }], {
    read: () => d.promise, write: async () => 'ok',
    subscribe() { if (fail) throw new Error('offline'); return () => {}; },
  });
  context.select('a'); const read = context.read('T-1', {}); context.select('a');
  d.reject(new Error('old request failed')); assert.deepEqual(await read, { stale: true });
  fail = true; assert.throws(() => context.select('a'), /offline/); assert.equal(context.snapshot(), null);
});

test('mutation errors only reach their active origin; current errors propagate', async () => {
  let pending = deferred();
  const context = createCompanyContext([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], {
    read: async () => { throw new Error('read failed'); }, write: () => pending.promise, subscribe: () => () => {},
  });
  context.select('a');
  await assert.rejects(context.read('T-1', {}), /read failed/);
  const old = context.action({ session: 'S-1' })(); context.select('b');
  pending.reject(new Error('old write failed')); assert.deepEqual(await old, { stale: true });
  pending = deferred(); const fresh = context.action({ session: 'S-1' })();
  pending.reject(new Error('current write failed')); await assert.rejects(fresh, /current write failed/);
});

test('cleanup failure clears the displayed company and invalidates callbacks', () => {
  let emit, view;
  const context = createCompanyContext([{ id: 'a', name: 'A' }], {
    subscribe(id, callback) { emit = callback; return () => { throw new Error('cleanup failed'); }; },
  });
  context.observe(state => { view = state; }); context.select('a');
  assert.throws(() => context.select('a'), /cleanup failed/); assert.equal(view, null);
  emit('late'); assert.equal(view, null);
});
