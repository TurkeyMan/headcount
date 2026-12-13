import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 't101-page-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const h = new Harness();
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'human', kind: 'human', position: 'principal' });
h.hire({ handle: 'other', kind: 'human', position: 'principal' });
h.hire({ handle: 'peer', kind: 'human', position: 'principal' });
const me = h.staff('human').id, other = h.staff('other').id;
const ids: number[] = [];
for (let i = 0; i < 125; i++) {
  const id = h.openConversation({ by: i % 2 ? me : other, members: ['peer'], title: `Topic ${i}`, message: i === 0 ? 'ancientneedle' : 'hello' });
  ids.push(id);
  h.db.run('UPDATE conversations SET updated_at=? WHERE id=?', '2020-01-01T00:00:00.000Z', id);
}
const mine = h.conversationPage({ member: me, limit: 7 });
assert.equal(mine.rows.length, 7); assert(mine.hasMore);
assert(mine.rows.every(r => r.members.includes('@human')));
assert(mine.rows.every((r, i, a) => !i || Number(a[i - 1].id.slice(2)) > Number(r.id.slice(2))));
const all: string[] = []; let cursor: string | undefined;
do {
  const page = h.conversationPage({ member: me, limit: 7, cursor });
  all.push(...page.rows.map(r => r.id)); cursor = page.nextCursor ?? undefined;
} while (cursor);
assert.equal(all.length, 62); assert.equal(new Set(all).size, all.length);
assert.equal(h.conversationPage({ mode: 'discover' }).searchRequired, true);
const old = h.conversationPage({ mode: 'discover', query: 'ancientneedle', limit: 1 });
assert.equal(old.rows[0].id, `C-${ids[0]}`); assert.deepEqual(old.rows[0].tags, []); assert(!old.hasMore);
assert.equal(h.conversationPage({ member: me, query: 'ancientneedle' }).rows.length, 0);
assert.equal(h.conversationPage({ mode: 'discover', query: `C-${ids[0]}` }).rows.some(r => r.id === `C-${ids[0]}`), true);
assert.throws(() => h.conversationPage({ member: me, limit: 101 }));
assert.throws(() => h.conversationPage({ member: me, query: 'x'.repeat(201) }));
assert.throws(() => h.conversationPage({ member: me, cursor: 'bad' }));
assert.throws(() => h.conversationPage({ member: me, query: 'different', cursor: mine.nextCursor! }));
// A formerly older row moves ahead of the cursor. No snapshot guarantee: next page excludes it,
// a live head refresh finds it, and the renderer must deduplicate it.
const moved = ids[1];
h.post(moved, me, 'new activity');
assert.equal(h.conversationPage({ member: me }).rows[0].id, `C-${moved}`);
assert(!h.conversationPage({ member: me, cursor: mine.nextCursor! }).rows.some(r => r.id === `C-${moved}`));
const activity = h.conversationPage({ member: me }).rows[0].updated_at;
h.readConversation(moved, me); h.editConversation(moved, { title: 'New title', tags: ['tag'] });
assert.equal(h.conversationPage({ member: me }).rows[0].updated_at, activity);
h.concludeConversation(moved, me, 'finished');
assert(h.conversationPage({ member: me, status: 'concluded' }).rows.some(r => r.id === `C-${moved}`));
h.post(moved, me, 'reopened');
assert.equal(h.conversationPage({ member: me, status: 'concluded' }).rows.length, 0);
// Representative disposable data: bounded output beyond the legacy 100 cap.
const start = performance.now();
for (let i = 0; i < 50; i++) h.conversationPage({ mode: 'discover', query: 'hello', limit: 40 });
console.log(JSON.stringify({ pass: true, fixture: dir, conversations: ids.length, queries: 50, elapsedMs: Math.round(performance.now() - start) }));
h.db.raw.close();
