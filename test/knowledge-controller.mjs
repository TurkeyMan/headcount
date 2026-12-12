import assert from 'node:assert/strict';
import { createKnowledgeSearch } from '../src/web/knowledge-base.mjs';

const batch = (n, complete = true) => ({ articles: [], conversations: [], tickets: Array.from({ length: n }, (_, i) => ({ ref: `T-${i}` })),
  counts: { articles: 0, conversations: 0, tickets: n }, tags: [{ tag: 'shared', uses: n }], complete, continuation: complete ? null : 'next' });
let release, latest, calls = 0;
const search = createKnowledgeSearch(async () => {
  if (++calls === 1) return new Promise(r => release = r);
  return batch(1);
}, value => latest = value);
const old = search.start({ query: 'old', tags: ['selected'], types: [] });
await search.start({ query: 'new', tags: ['selected'], types: [] });
release(batch(50)); await old;
assert.equal(latest.counts.tickets, 1, 'stale query response discarded');
assert.ok(latest.tags.some(t => t.tag === 'selected' && t.uses === 0));
let step = 0;
const capped = createKnowledgeSearch(async () => batch(++step === 1 ? 150 : 100, step === 2), value => latest = value);
await capped.start({ tags: [], types: [] });
assert.equal(latest.rows.tickets.length, 200);
assert.equal(latest.counts.tickets, 250);
assert.equal(latest.tags[0].uses, 250);
assert.equal(latest.complete, true);
let resolvePaused, pauseCalls = 0;
const paused = createKnowledgeSearch(async () => ++pauseCalls === 1 ? new Promise(r => resolvePaused = r) : batch(1), value => latest = value);
const pending = paused.start({ tags: [], types: [] });
paused.pause(); await paused.resume(); resolvePaused(batch(100)); await pending;
assert.equal(latest.counts.tickets, 1, 'pause/resume discards old in-flight batch');
let disposeRelease;
const disposed = createKnowledgeSearch(async () => new Promise(r => disposeRelease = r), value => latest = value);
const disposedPromise = disposed.start({ tags: [], types: [] });
const before = latest;
disposed.dispose(); disposeRelease(batch(9)); await disposedPromise;
assert.equal(latest, before, 'navigation disposal blocks late UI updates');
console.log('PASS: stale query, pause/resume, navigation disposal, zero selected tags, cap and uncapped accumulated counts.');
