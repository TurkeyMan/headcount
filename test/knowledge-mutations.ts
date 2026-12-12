import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { queryKnowledge, type KnowledgeOptions } from '../src/knowledge-query.ts';
import { callTool } from '../src/tools.ts';
import { seedKnowledgeFixture } from './knowledge-fixture-data.ts';

function setup(db: DB) {
  const h = new Harness(db), seed = seedKnowledgeFixture(h);
  let target = seed.conv;
  for (let n = 0; n < 50; n++) target = h.openConversation({ by: seed.by, title: `Retry ${n}`, agenda: 'Backoff', members: ['alice'], tags: ['shared'] });
  return { h, target, ...seed };
}
const { h, by, target, ticket } = setup(new DB(':memory:'));
const ctx = { h, staffId: by };
const eventRevision = () => h.db.get<{ n: number }>('SELECT MAX(id) AS n FROM events')!.n;
function matching(opts: KnowledgeOptions) {
  let continuation: string | undefined, n = 0, calls = 0;
  do {
    const batch = queryKnowledge(h, by, { ...opts, continuation });
    n += batch.counts.conversations;
    continuation = batch.continuation ?? undefined;
    assert.ok(++calls < 20);
  } while (continuation);
  return n;
}
for (const [query, patch] of [
  ['Retry', { title: 'Different title' }],
  ['Backoff', { agenda: 'Different agenda' }],
  [undefined, { tags: ['removed'] }],
] as const) {
  callTool(ctx, 'conv_edit', { conversation: target, title: 'Retry target', agenda: 'Backoff', tags: ['shared'] });
  const opts: KnowledgeOptions = { types: ['conversations'], tags: ['shared'], query };
  const original = matching(opts), first = queryKnowledge(h, by, opts);
  assert.equal(first.counts.conversations, 50);
  assert.equal(first.complete, false);
  const eventBefore = eventRevision();
  callTool(ctx, 'conv_edit', { conversation: target, ...patch });
  assert.equal(eventRevision(), eventBefore, 'conv_edit reproduces event revision blind spot');
  assert.throws(() => queryKnowledge(h, by, { ...opts, continuation: first.continuation! }), /Knowledge changed/);
  assert.equal(matching(opts), original - 1, 'fresh traversal reflects changed already-counted entity');
}

// Audit actual supported metadata/tag/archive/status write paths, not just direct SQL.
for (const [tool, args] of [
  ['conv_edit', { conversation: target, title: 'New title', agenda: 'New agenda', tags: ['changed'] }],
  ['conv_conclude', { conversation: target, summary: 'Changed summary.' }],
  ['conv_post', { conversation: target, message: 'Reopen and update timestamp.' }],
  ['kb_write', { slug: 'retry-policy', title: 'Changed article' }],
  ['kb_write', { slug: 'retry-policy', body: 'Changed body' }],
  ['kb_write', { slug: 'retry-policy', tags: ['changed'] }],
  ['kb_archive', { slug: 'retry-policy' }],
  ['ticket_update', { ticket, title: 'Changed ticket' }],
  ['ticket_update', { ticket, brief: 'Changed brief' }],
  ['ticket_update', { ticket, tags: ['changed'] }],
  ['ticket_update', { ticket, status: 'in_progress' }],
] as const) {
  const first = queryKnowledge(h, by, {});
  assert.ok(first.continuation);
  callTool(ctx, tool, args);
  assert.throws(() => queryKnowledge(h, by, { continuation: first.continuation! }), /Knowledge changed/, tool);
}
h.db.raw.close();

// A second connection's silent edits do not alter this connection's total_changes().
const home = mkdtempSync(join(tmpdir(), 'harness-t131-mutation-'));
try {
  const file = join(home, 'fixture.db');
  const first = setup(new DB(file));
  const second = new Harness(new DB(file));
  try {
    const batch = queryKnowledge(first.h, first.by, { types: ['conversations'], tags: ['shared'] });
    assert.ok(batch.continuation);
    const localBefore = first.h.db.get('SELECT total_changes() AS n').n;
    const eventBefore = first.h.db.get('SELECT MAX(id) AS n FROM events').n;
    callTool({ h: second, staffId: first.by }, 'conv_edit', { conversation: first.target, title: 'Other connection edit', tags: [] });
    assert.equal(first.h.db.get('SELECT total_changes() AS n').n, localBefore);
    assert.equal(first.h.db.get('SELECT MAX(id) AS n FROM events').n, eventBefore);
    assert.throws(() => queryKnowledge(first.h, first.by, { types: ['conversations'], tags: ['shared'], continuation: batch.continuation! }), /Knowledge changed/);
  } finally { second.db.raw.close(); first.h.db.raw.close(); }
} finally {
  assert.equal(dirname(resolve(home)), resolve(tmpdir()), 'cleanup stays in the temp directory');
  rmSync(home, { recursive: true, force: true });
}
console.log('PASS: actual conv_edit title/agenda/tags invalidate event-silent continuations; KB/conversation/ticket write audit and other-connection edits reject stale scans.');
