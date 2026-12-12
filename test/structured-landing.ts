// T-141 composed with T-125: explicit landing authority remains distinct from a generic PASS.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Landing } from '../src/landing-queue.ts';
const dir = mkdtempSync(join(tmpdir(), 'structured-landing-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { verifyLanding } = await import('../src/landing-queue.ts');
const h = new Harness();
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
const boss = h.hire({ handle: 'boss', kind: 'human' }).id;
const coder = h.hire({ handle: 'coder', kind: 'agent' }).id;
const call = (by: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId: by }, name, args);
const commit = '1'.repeat(40), base = '2'.repeat(40), tree = '3'.repeat(40);
const ticket = h.createTicket({ by: boss, title: 'Exact structured source', assignee: 'coder' });
call(coder, 'review_request', { ticket, packet: { commit, brief: 'Independently verify this exact Git head' } });
const packet = h.getReview(ticket), reviewer = h.staff(packet.reviewer.slice(1)).id;
const approveArgs = { review_item: packet.check, round: packet.round, commit, base, tree };
const approve = (extra = {}) => call(reviewer, 'land_review', { ...approveArgs, ...extra });
const snapshot = () => JSON.stringify({ item: h.db.get('SELECT * FROM items WHERE id=?', packet.check),
  result: h.db.get('SELECT * FROM review_rounds WHERE request_event_id=?', packet.request_event_id),
  counts: ['events', 'notices', 'landings'].map(t => h.db.get(`SELECT COUNT(*) n FROM ${t}`)) });
try {
  const pending = snapshot();
  assert.throws(() => approve(), /structured PASS/);
  assert.throws(() => call(coder, 'land_review', approveArgs), /active assigned reviewer/);
  assert.equal(snapshot(), pending);
  console.log('PASS composed: pending packet and requester cannot grant Git approval');
  call(reviewer, 'review_submit', { ticket, round: packet.round, source_id: packet.source_id,
    verdict: 'pass', summary: 'Verified exact source', findings: [], report: 'Retained independent report' });
  const generic = snapshot();
  assert.equal(h.db.get<{ landing_approval_id: number | null }>('SELECT landing_approval_id FROM items WHERE id=?', packet.check)!.landing_approval_id, null);
  assert.throws(() => call(boss, 'land_request', approveArgs), /must approve/);
  assert.throws(() => approve({ commit: '4'.repeat(40) }), /exact source/);
  assert.throws(() => approve({ round: packet.round + 1 }), /current requested/);
  assert.equal(snapshot(), generic);
  console.log('PASS composed: generic PASS does not approve publication; mismatched source/round refuse unchanged');
  h.unseat(reviewer, 'reviewer');
  assert.throws(() => approve(), /structured PASS/);
  h.seat(reviewer, 'reviewer');
  h.db.raw.exec("CREATE TRIGGER fail_approval BEFORE INSERT ON events WHEN NEW.type='landing.approved' BEGIN SELECT RAISE(ABORT,'approval failure'); END");
  assert.throws(() => approve(), /approval failure/);
  assert.equal(snapshot(), generic);
  h.db.raw.exec('DROP TRIGGER fail_approval');
  console.log('PASS composed: current reviewer role revalidated and approval failure rolls back stamp/pointer/events');
  approve();
  const stamped = h.db.get<{ outcome: string; landing_approval_id: number }>('SELECT outcome,landing_approval_id FROM items WHERE id=?', packet.check)!;
  assert.equal(stamped.outcome, `PASS land master ${commit} ${base} ${tree}`);
  assert.ok(stamped.landing_approval_id);
  assert.equal(h.getReview(ticket).result!.report, 'Retained independent report');
  assert.equal(h.db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE type='review.completed'")!.n, 1);
  const queued = JSON.parse(call(boss, 'land_request', approveArgs)) as Landing;
  verifyLanding(h, queued);
  console.log('PASS composed: explicit reviewer tuple approval queues while immutable report and single generic result remain');
  h.setPaused(boss, packet.reviewer.slice(1), true);
  assert.throws(() => verifyLanding(h, queued), /structured PASS/);
  h.setPaused(boss, packet.reviewer.slice(1), false);
  call(coder, 'ticket_update', { ticket, status: 'in_progress' });
  assert.equal(h.db.get<{ landing_approval_id: number | null }>('SELECT landing_approval_id FROM items WHERE id=?', packet.check)!.landing_approval_id, null);
  assert.throws(() => verifyLanding(h, queued), /current independent|structured PASS/);
  call(coder, 'review_request', { ticket, packet: { commit, brief: 'Corrected round' } });
  assert.throws(() => approve(), /current requested/);
  console.log('PASS composed: publication verification rejects paused/reworked/stale approval and resubmission keeps authority separate');
  const artifactFile = join(dir, 'source'); writeFileSync(artifactFile, 'retained source');
  const artifact = h.vaultStore({ by: coder, src: artifactFile, title: 'artifact' }).id;
  const artifactTicket = h.createTicket({ by: boss, title: 'Artifact review', assignee: 'coder' });
  call(coder, 'review_request', { ticket: artifactTicket, packet: { artifact, artifact_sha256: 'a'.repeat(64), brief: 'Reviewer verifies artifact and Git tuple' } });
  const ar = h.getReview(artifactTicket), arBy = h.staff(ar.reviewer.slice(1)).id;
  call(arBy, 'review_submit', { ticket: artifactTicket, round: ar.round, source_id: ar.source_id,
    verdict: 'pass', summary: 'Artifact verified', findings: [], report: 'Artifact and source evidence' });
  assert.equal(h.db.get<{ landing_approval_id: number | null }>('SELECT landing_approval_id FROM items WHERE id=?', ar.check)!.landing_approval_id, null);
  call(arBy, 'land_review', { ...approveArgs, review_item: ar.check, round: ar.round });
  assert.ok(h.db.get<{ landing_approval_id: number }>('SELECT landing_approval_id FROM items WHERE id=?', ar.check)!.landing_approval_id);
  console.log('PASS composed: artifact-only packet still requires explicit assigned reviewer Git tuple approval');
} finally { h.db.raw.close(); rmSync(dir, { recursive: true, force: true }); }
