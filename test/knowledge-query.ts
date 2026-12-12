import assert from 'node:assert/strict';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { queryKnowledge, type KnowledgeOptions } from '../src/knowledge-query.ts';
import { callTool } from '../src/tools.ts';
import { seedKnowledgeFixture } from './knowledge-fixture-data.ts';

const h = new Harness(new DB(':memory:'));
const { by, ticket, conv } = seedKnowledgeFixture(h);
const ctx = { h, staffId: by };
const legacySearch = callTool(ctx, 'search', { query: 'Retry' });
const legacyTags = callTool(ctx, 'tags_list', { scope: 'kb' });
function all(opts: KnowledgeOptions = {}) {
  let continuation: string | undefined, calls = 0;
  const rows = { articles: [] as string[], conversations: [] as string[], tickets: [] as string[] };
  const counts = { articles: 0, conversations: 0, tickets: 0 };
  const tags: Record<string, number> = {};
  do {
    const batch = queryKnowledge(h, by, { ...opts, continuation });
    assert.ok(batch.scanned <= 150);
    assert.ok(batch.complete || batch.scanned > 0, 'deadline must make progress');
    for (const type of ['articles', 'conversations', 'tickets'] as const) {
      rows[type].push(...batch[type].map(r => r.ref)); counts[type] += batch.counts[type];
    }
    for (const t of batch.tags) tags[t.tag] = (tags[t.tag] || 0) + t.uses;
    continuation = batch.continuation ?? undefined;
    assert.ok(++calls < 1000, 'continuation must terminate');
  } while (continuation);
  return { rows, counts, tags, calls };
}
assert.deepEqual(all().counts, { articles: 2, conversations: 1, tickets: 2 });
assert.deepEqual(all({ types: [] }), all());
assert.deepEqual(all().tags, { shared: 3, policy: 2, governance: 1, decision: 1, task: 1 });
for (const type of ['articles', 'conversations', 'tickets'] as const) {
  const found = all({ types: [type] });
  assert.ok(found.rows[type].length);
  for (const other of ['articles', 'conversations', 'tickets'] as const) if (other !== type) assert.equal(found.rows[other].length, 0);
}
assert.deepEqual(all({ types: ['articles', 'tickets'], tags: ['shared'] }).counts, { articles: 1, conversations: 0, tickets: 1 });
assert.deepEqual(all({ query: 'Retry' }).counts, { articles: 1, conversations: 1, tickets: 1 });
assert.deepEqual(all({ query: 'Retry', tags: ['shared', 'policy'] }).counts, { articles: 1, conversations: 0, tickets: 0 });
assert.deepEqual(all({ tags: ['shared', 'governance'] }).tags, { shared: 0, governance: 0 });
assert.deepEqual(all({ query: 'zzznomatch', tags: ['shared'] }).tags, { shared: 0 });
assert.deepEqual(all({ query: 'Snippetonlyword' }).counts, { articles: 0, conversations: 0, tickets: 0 }, 'message snippets are not counted entities');
assert.ok(all().rows.tickets.includes(`T-${ticket}`));
assert.ok(all().rows.conversations.includes(`C-${conv}`), 'baseline organization-wide read permits nonmembers');
assert.equal(callTool(ctx, 'search', { query: 'Retry' }), legacySearch);
assert.equal(callTool(ctx, 'tags_list', { scope: 'kb' }), legacyTags);
assert.throws(() => queryKnowledge(h, by, { types: ['bad'] } as never));
assert.throws(() => queryKnowledge(h, by, { query: 'x'.repeat(301) }));
assert.throws(() => queryKnowledge(h, by, { continuation: 'tampered' }));

// The old matching item MUST remain reachable past 5,000 newer nonmatching rows.
const insert = h.db.raw.prepare('INSERT INTO tickets(title,brief,created_by,created_at,updated_at) VALUES(?,?,?,?,?)');
h.db.tx(() => { for (let n = 0; n < 5001; n++) insert.run(`New filler ${n}`, 'Unrelated', by, '2026-12-12', '2026-12-12'); });
const older = all({ types: ['tickets'], query: 'Retry' });
assert.deepEqual(older.rows.tickets, [`T-${ticket}`]);
assert.ok(older.calls > 100);
const first = queryKnowledge(h, by, { types: ['tickets'] });
assert.equal(first.complete, false);
assert.equal(first.tickets.length, 50);
assert.throws(() => queryKnowledge(h, by, { types: ['articles'], continuation: first.continuation! }), /filters changed/);
assert.throws(() => queryKnowledge(h, h.staff('alice').id, { types: ['tickets'], continuation: first.continuation! }), /filters changed/);
const another = new Harness(new DB(':memory:'));
const otherFixture = seedKnowledgeFixture(another);
assert.throws(() => queryKnowledge(another, otherFixture.by, { types: ['tickets'], continuation: first.continuation! }), /filters changed/);
h.kbWrite({ by, slug: 'governance', body: 'Updated knowledge.' });
assert.throws(() => queryKnowledge(h, by, { types: ['tickets'], continuation: first.continuation! }), /Knowledge changed/);
another.db.raw.close(); h.db.raw.close();
console.log('PASS: types/OR, AND tags/text, archive/zero facets, real tickets, org read policy, legacy defaults, bounded progress, older-than-5000, cursor context/filter/mutation rejection.');
