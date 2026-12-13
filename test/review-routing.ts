import { seedModelCatalog } from './fixtures/model-catalog.ts';
// Model-free coder entry-point regression checks. Each case uses a disposable database.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-routing-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { callTool, toolsFor } = await import('../src/tools.ts');
const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker', account: 'codex' });
h.hire({ handle: 'boss', kind: 'agent', position: 'manager' });
h.hire({ handle: 'coder', kind: 'agent', position: 'coder', manager: 'boss' });
const boss = h.staff('boss').id, coder = h.staff('coder').id;
const call = (by: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId: by }, name, args);
const make = (title: string, extra: Record<string, unknown> = {}) => {
  call(boss, 'ticket_create', { title, assignee: 'coder', ...extra });
  return h.db.get<{ id: number }>('SELECT id FROM tickets WHERE title=?', title)!.id;
};
const request = (id: number, note?: string) => call(coder, 'review_request', { ticket: `T-${id}`, note });
const reviewer = (id: number) => h.itemsOf('ticket', id).find(i => i.reviewer_id)!;
const rounds = (id: number) => h.db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE type='review.requested' AND entity_id=?", id)!.n;
const routing = (id: number) => JSON.parse(h.db.get<{ payload: string }>("SELECT payload FROM events WHERE type='review.requested' AND entity_id=? ORDER BY id DESC LIMIT 1", id)!.payload);
const failures: string[] = [];
function check(name: string, test: () => void) {
  try { test(); console.log(`PASS ${name}`); } catch (e) { failures.push(name); console.error(`FAIL ${name}: ${e}`); }
}
try {
  check('installed coder tools expose review_request', () => assert.ok(toolsFor(h, coder).some(t => t.name === 'review_request')));
  const first = make('first', { workdirs: ['D:/review-routing-source'] });
  console.log(request(first));
  const r = reviewer(first);
  check('duplicate request preserves pending round, messages and session', () => {
    const before = h.db.get('SELECT COUNT(*) n FROM messages');
    const session = h.activeSession(r.reviewer_id!)!.id;
    console.log(request(first, 'extra context belongs in the existing chat'));
    assert.equal(rounds(first), 1);
    assert.deepEqual(h.db.get('SELECT COUNT(*) n FROM messages'), before);
    assert.equal(h.activeSession(r.reviewer_id!)!.id, session);
  });
  call(r.reviewer_id!, 'item_set', { item: r.id, outcome: 'HOLD: fix before repeat' });
  check('explicit repeat after findings reuses reviewer', () => {
    console.log(request(first, 'Fixed the finding; repeat review'));
    assert.equal(reviewer(first).reviewer_id, r.reviewer_id);
    assert.equal(rounds(first), 2);
    assert.equal(reviewer(first).outcome, null);
    assert.equal(h.ticket(first).assignee_id, coder);
    assert.deepEqual(h.writableDirs(h.activeSession(r.reviewer_id!)!.id), []);
    assert.equal(h.activeSession(r.reviewer_id!)!.ticket_id, first);
    assert.equal(routing(first).reason, 'reviewer of this ticket');
  });
  const dependency = make('dependency', { depends_on: [`T-${first}`] });
  check('dependency reuses reviewer', () => { console.log(request(dependency)); assert.equal(reviewer(dependency).reviewer_id, r.reviewer_id); });
  const epic = make('epic', { kind: 'epic' });
  const subA = make('subA', { kind: 'epic', parent: `T-${epic}` });
  const sliceA = make('sliceA', { parent: `T-${subA}` });
  console.log(request(sliceA));
  // Nested-epic traversal is outside the minimal correction; direct sibling affinity is the contract.
  const sliceSibling = make('sliceSibling', { parent: `T-${subA}` });
  check('epic sibling context reuses reviewer', () => { console.log(request(sliceSibling)); assert.equal(reviewer(sliceSibling).reviewer_id, reviewer(sliceA).reviewer_id); });
  const self = make('self', { depends_on: [`T-${first}`], assignee: h.staff(r.reviewer_id!).handle });
  check('related reviewer cannot review own assigned work', () => {
    console.log(call(boss, 'review_request', { ticket: `T-${self}` }));
    assert.notEqual(reviewer(self).reviewer_id, r.reviewer_id);
    assert.match(routing(self).skipped.join(';'), /assignee, owner or requester/);
  });
  const third = make('third', { depends_on: [`T-${first}`] });
  request(third);
  const fourth = make('fourth', { depends_on: [`T-${first}`] });
  check('related reviewer capacity triggers justified fresh fallback', () => {
    console.log(request(fourth));
    assert.notEqual(reviewer(fourth).reviewer_id, r.reviewer_id);
    assert.equal(routing(fourth).reason, 'new reviewer');
    assert.match(routing(fourth).skipped.join(';'), /capacity 3/);
  });
  check('same-ticket repeat bypasses capacity; duplicate remains coalesced', () => {
    call(coder, 'ticket_update', { ticket: `T-${first}`, status: 'in_progress' });
    request(first);
    assert.equal(rounds(first), 3);
    assert.equal(reviewer(first).reviewer_id, r.reviewer_id);
    request(first);
    assert.equal(rounds(first), 3);
  });
  check('paused same-ticket reviewer refuses atomically', () => {
    h.setPaused(boss, h.staff(r.reviewer_id!).handle, true);
    const before = rounds(first);
    assert.throws(() => request(first), /reviewer is paused.*Ask the owner/);
    assert.equal(rounds(first), before);
    assert.equal(reviewer(first).reviewer_id, r.reviewer_id);
    const other = make('paused related', { depends_on: [`T-${first}`] });
    request(other);
    assert.notEqual(reviewer(other).reviewer_id, r.reviewer_id);
    h.setPaused(boss, h.staff(r.reviewer_id!).handle, false);
  });
  check('retired reviewer skipped for new work and revived for its own round', () => {
    const original = h.activeSession(r.reviewer_id!)!.id;
    h.closeSession(original, 'fixture retirement');
    assert.equal(h.staff(r.reviewer_id!).status, 'retired');
    const other = make('retired related', { depends_on: [`T-${first}`] });
    request(other);
    assert.notEqual(reviewer(other).reviewer_id, r.reviewer_id);
    console.log(request(first));
    assert.equal(rounds(first), 4);
    assert.equal(reviewer(first).reviewer_id, r.reviewer_id);
    assert.notEqual(h.activeSession(r.reviewer_id!)!.id, original);
    assert.equal(routing(first).revived, true);
  });
  check('conflicted same-ticket reviewer refuses without rebinding', () => {
    call(boss, 'ticket_update', { ticket: `T-${first}`, assignee: h.staff(r.reviewer_id!).handle });
    assert.throws(() => call(boss, 'review_request', { ticket: `T-${first}` }), /reviewer is the assignee/);
    assert.equal(rounds(first), 4);
    assert.equal(reviewer(first).reviewer_id, r.reviewer_id);
    call(boss, 'ticket_update', { ticket: `T-${first}`, assignee: 'coder' });
  });
  const partial = make('partial', { items: [{ kind: 'scope', text: 'unfinished implementation' }] });
  check('partial request retains full ticket gate', () => {
    assert.throws(() => request(partial, 'Review preparation only'), /open items/);
    assert.equal(h.ticket(partial).status, 'open');
    assert.equal(rounds(partial), 0);
  });
  check('coder creates bounded review ticket; parent gate and ownership remain', () => {
    call(coder, 'ticket_create', { title: 'preparation evidence', owner: 'boss', assignee: 'coder', depends_on: [`T-${sliceA}`, `T-${partial}`],
      items: [{ kind: 'check', text: 'preparation evidence retained' }] });
    const prep = h.db.get<{ id: number }>("SELECT id FROM tickets WHERE title='preparation evidence'")!.id;
    const evidence = h.itemsOf('ticket', prep)[0];
    call(coder, 'item_set', { item: evidence.id, state: 'done', outcome: 'bounded evidence only; implementation remains open' });
    console.log(request(prep));
    assert.equal(reviewer(prep).reviewer_id, reviewer(sliceA).reviewer_id);
    assert.equal(h.ticket(prep).owner_id, boss);
    assert.equal(h.ticket(partial).status, 'open');
    assert.throws(() => call(boss, 'ticket_update', { ticket: `T-${partial}`, status: 'done' }), /open items/);
    assert.throws(() => call(coder, 'ticket_update', { ticket: `T-${prep}`, status: 'done' }), /open items/);
  });
  if (failures.length) throw Error(`${failures.length} routing checks failed: ${failures.join(', ')}`);
} finally {
  h.db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}
