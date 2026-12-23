import { seedModelCatalog } from './fixtures/model-catalog.ts';
// T-243: a review request is the PR link; the harness pins the head. A trivial rebase keeps the PASS. No gh, no model calls.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'harness-pr-review-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { packetIdentity } = await import('../src/reviews.ts');
const { QUIET_TYPES } = await import('../src/notices.ts');
const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
h.hire({ handle: 'coder', kind: 'agent', position: 'coder', manager: 'boss' });
h.hire({ handle: 'other', kind: 'agent', position: 'coder', manager: 'boss' });
const boss = h.staff('boss').id, coder = h.staff('coder').id, other = h.staff('other').id;
const call = (by: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId: by, home: dir }, name, args);
const PR = 'https://github.com/acme/widgets/pull/7', PR2 = 'https://github.com/acme/widgets/pull/8';
const heads = new Map<string, { head: string; state: 'OPEN' | 'CLOSED' | 'MERGED' }>();
let reads = 0, failRead = false;
h.prHeadReader = url => { reads++; if (failRead) throw new Error('auth required'); const r = heads.get(url); if (!r) throw new Error('not found'); return r; };
const make = (title: string) => {
  call(boss, 'ticket_create', { title, assignee: 'coder' });
  return h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', title)!.id;
};
const counts = () => ['events', 'notices', 'review_rounds'].map(t => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${t}`)!.n);
let n = 0;
const ok = (name: string) => console.log(`ok pr-review ${++n} - ${name}`);
try {
  // Packets written before T-243 keep their identity: absent heads/brief add nothing to the canonical JSON.
  const legacy = { commit: '1'.repeat(40), prs: ['https://example.test/pull/1'], brief: 'b' };
  assert.equal(packetIdentity(legacy).json, JSON.stringify({ commit: legacy.commit, prs: legacy.prs, brief: 'b' }));
  ok('pre-T-243 packet source identity is unchanged');

  const t = make('pr link'), ref = `T-${t}`;
  heads.set(PR, { head: 'a'.repeat(40), state: 'OPEN' });
  const before = counts();
  assert.throws(() => call(coder, 'review_request', { ticket: ref, packet: {} }), /PR link/);
  assert.throws(() => call(coder, 'review_request', { ticket: ref, packet: { prs: ['https://example.test/pull/1'] } }), /GitHub pull request URL/);
  failRead = true;
  assert.throws(() => call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] } }), /Could not read the head .*auth required.*exact commit/);
  failRead = false;
  heads.set(PR2, { head: 'f'.repeat(40), state: 'MERGED' });
  assert.throws(() => call(coder, 'review_request', { ticket: ref, packet: { prs: [PR, PR2] } }), /merged/);
  assert.deepEqual(counts(), before); assert.equal(h.ticket(t).status, 'open');
  ok('empty, non-GitHub, unreadable and merged PR packets refuse with no writes');

  call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] }, note: 'Adds widgets' });
  const r1 = h.getReview(t);
  assert.deepEqual(r1.packet, { prs: [PR], heads: [{ pr: PR, head: 'a'.repeat(40) }], brief: 'Adds widgets' });
  assert.deepEqual(r1.current_heads, [{ pr: PR, head: 'a'.repeat(40) }]);
  const ask = h.db.get<{ summary: string }>('SELECT summary FROM events WHERE id=?', r1.request_event_id)!.summary;
  assert.match(ask, /"head":"a{40}"/); assert.doesNotMatch(ask, /land_review/);
  const reviewer = h.staff(r1.reviewer.slice(1)).id;
  ok('PR link alone pins the head read at request time; the reviewer prompt carries it');

  const pending = counts();
  call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] }, note: 'Adds widgets' });
  assert.deepEqual(counts(), pending);
  heads.set(PR, { head: 'b'.repeat(40), state: 'OPEN' });
  assert.throws(() => call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] }, note: 'Adds widgets' }), /immutable packet/);
  heads.set(PR, { head: 'a'.repeat(40), state: 'OPEN' });
  ok('retry on the same head coalesces; a moved head while pending needs rework');

  assert.throws(() => call(coder, 'review_rebase', { ticket: ref, note: 'clean' }), /no PASS/);
  call(reviewer, 'review_submit', { ticket: ref, round: 1, source_id: r1.source_id, verdict: 'pass', summary: 'Diff and CI fine', findings: [], report: 'Read diff; CI green' });
  assert.throws(() => call(coder, 'review_rebase', { ticket: ref, note: 'clean' }), /No PR head has moved/);
  heads.set(PR, { head: 'c'.repeat(40), state: 'OPEN' });
  assert.throws(() => call(other, 'review_rebase', { ticket: ref, note: 'clean' }), /Only the active assignee/);
  assert.throws(() => call(coder, 'review_rebase', { ticket: ref, note: '' }), /one line/);
  assert.throws(() => call(coder, 'review_rebase', { ticket: ref, note: 'two\nlines' }), /one line/);
  const out = JSON.parse(call(coder, 'review_rebase', { ticket: ref, note: 'clean rebase, no conflicts in changed files' }));
  assert.deepEqual(out.moved, [{ pr: PR, from: 'a'.repeat(40), to: 'c'.repeat(40) }]);
  const r1b = h.getReview(t);
  assert.equal(r1b.round, 1); assert.equal(r1b.result!.verdict, 'pass'); assert.equal(r1b.source_id, r1.source_id);
  assert.deepEqual(r1b.current_heads, [{ pr: PR, head: 'c'.repeat(40) }]);
  assert.equal(r1b.rebases!.length, 1); assert.equal(r1b.rebases![0].by, '@coder');
  assert.equal(h.itemsOf('ticket', t).find(i => i.id === r1.check)!.state, 'done');
  assert.equal(h.ticket(t).status, 'signed_off');
  const notices = h.db.all<{ staff_id: number; urgent: number }>(`SELECT n.staff_id, n.urgent FROM notices n WHERE n.event_id=?`, out.recorded);
  assert.deepEqual(notices.map(x => x.staff_id), [reviewer]); assert.equal(notices[0].urgent, 0);
  assert.ok(QUIET_TYPES.includes('review.rebased'));
  assert.match(call(coder, 'ticket_get', { ticket: ref }), /Trivial rebase, round 1 PASS kept/);
  ok('trivial rebase keeps the PASS, records old→new and note on the ticket, quiet notice only to the reviewer');

  heads.set(PR, { head: 'd'.repeat(40), state: 'OPEN' });
  const second = JSON.parse(call(coder, 'review_rebase', { ticket: ref, note: 'rebased again, clean' }));
  assert.deepEqual(second.moved, [{ pr: PR, from: 'c'.repeat(40), to: 'd'.repeat(40) }]);
  assert.deepEqual(h.getReview(t).current_heads, [{ pr: PR, head: 'd'.repeat(40) }]);
  ok('successive trivial rebases chain from the last recorded head');

  // Non-trivial: the author asks for a delta round; same reviewer, new pinned head, PASS no longer carried.
  heads.set(PR, { head: 'e'.repeat(40), state: 'OPEN' });
  call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] }, note: 'Rebase resolved a conflict in harness.ts' });
  const r2 = h.getReview(t);
  assert.equal(r2.round, 2); assert.equal(r2.reviewer, r1.reviewer);
  assert.deepEqual(r2.current_heads, [{ pr: PR, head: 'e'.repeat(40) }]); assert.equal(r2.rebases!.length, 0);
  assert.throws(() => call(coder, 'review_rebase', { ticket: ref, note: 'clean' }), /no PASS/);
  ok('non-trivial rebase is a new round with the same reviewer; old rebases do not leak into it');

  // A packet mixing PR links with an exact source would be reviewed as a commit with no pinned head; refuse it up front.
  const m = make('mixed packet'), mref = `T-${m}`;
  const commit = '9'.repeat(40), artifact = 'V-1', sha = 'a'.repeat(64);
  const writes = () => h.db.get<{ n: number }>('SELECT total_changes() n')!.n;
  const mixedBefore = writes(), mixedReads = reads;
  for (const extra of [
    { commit }, { commit, branch: 'ticket/x' }, { branch: 'ticket/x' },
    { artifact, artifact_sha256: sha }, { artifact }, { artifact_sha256: sha },
  ]) {
    const packet = { prs: [PR], ...extra };
    assert.throws(() => call(coder, 'review_request', { ticket: mref, packet }), /send only packet\.prs/);
    assert.throws(() => h.reviewRequest(coder, m, undefined, packet), /send only packet\.prs/);
    assert.equal(writes(), mixedBefore);
    assert.equal(reads, mixedReads);
  }
  ok('PR links mixed with commit, branch or artifact refuse before gh or any write, naming the PR-only form');

  call(coder, 'review_request', { ticket: mref, packet: { prs: [PR] } });
  assert.deepEqual(h.getReview(m).current_heads, [{ pr: PR, head: 'e'.repeat(40) }]);
  ok('the same ticket then accepts a PR-only packet and pins its head');

  const c = make('commit only'), cref = `T-${c}`, readsBefore = reads;
  call(coder, 'review_request', { ticket: cref, packet: { commit: '9'.repeat(40), branch: 'ticket/x', brief: 'no gh needed' } });
  assert.equal(reads, readsBefore);
  const rc = h.getReview(c);
  assert.equal(rc.current_heads, undefined);
  call(h.staff(rc.reviewer.slice(1)).id, 'review_submit', { ticket: cref, round: 1, source_id: rc.source_id, verdict: 'pass', summary: 'ok', findings: [], report: 'ok' });
  assert.throws(() => call(coder, 'review_rebase', { ticket: cref, note: 'clean' }), /not requested by PR link/);
  ok('explicit commit packets are not resolved through gh and cannot be carried by review_rebase');

  // A mixed round stored before the refusal stays readable, keeps its verdict and gains no pinned heads.
  const s = make('stored mixed'), sref = `T-${s}`;
  call(coder, 'review_request', { ticket: sref, packet: { commit: '7'.repeat(40) } });
  const stored = packetIdentity({ commit: '7'.repeat(40), prs: [PR], brief: 'old mixed packet' });
  h.db.run('UPDATE review_rounds SET packet_json=?, source_id=? WHERE ticket_id=?', stored.json, stored.id, s);
  const rs = h.getReview(s);
  assert.deepEqual(rs.packet, { commit: '7'.repeat(40), prs: [PR], brief: 'old mixed packet' });
  assert.equal(rs.source_id, stored.id); assert.equal(rs.heads, undefined); assert.equal(rs.current_heads, undefined);
  call(h.staff(rs.reviewer.slice(1)).id, 'review_submit', { ticket: sref, round: 1, source_id: stored.id, verdict: 'pass', summary: 'ok', findings: [], report: 'ok' });
  const passed = JSON.parse(call(coder, 'review_get', { ticket: sref }));
  assert.throws(() => call(coder, 'review_request', { ticket: sref, packet: rs.packet }), /send only packet\.prs/);
  assert.deepEqual(JSON.parse(call(coder, 'review_get', { ticket: sref })), passed);
  assert.equal(passed.result.verdict, 'pass'); assert.equal(h.ticket(s).status, 'signed_off');
  assert.match(call(coder, 'ticket_get', { ticket: sref }), /PASS/);
  assert.equal(h.getReview(s).current_heads, undefined);
  assert.throws(() => call(coder, 'review_rebase', { ticket: sref, note: 'clean' }), /not requested by PR link/);
  ok('a stored mixed round stays readable, keeps its PASS, and is never given synthesized heads');
} finally {
  h.db.raw.close(); rmSync(dir, { recursive: true, force: true });
}
