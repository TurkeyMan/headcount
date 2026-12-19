import { legacyFollower, serveFollower } from './serve-state.ts';
import { now } from './db.ts';
import { HarnessError, type Harness, type Item } from './harness.ts';
import type { ReviewRound, ReviewVerdict } from './reviews.ts';

export type LandingState = 'queued' | 'checking' | 'publishing' | 'restart_pending' | 'restart_failed' | 'succeeded' | 'failed' | 'blocked';
export type Landing = {
  id: number; requester_id: number; review_item_id: number; review_event_id: number;
  review_stamp: string; reviewer_id: number; verdict: string; approval_event_id: number | null;
  rebase_assertion_id: number | null;
  commit_id: string; base_id: string; tree_id: string;
  review_base_id: string | null;
  sync_destination: string | null; sync_state: 'pending' | 'blocked' | 'succeeded' | null; sync_detail: string | null;
  state: LandingState; candidate_id: string | null; detail: string | null; created_at: string; updated_at: string;
};

export type LandingTuple = { commit: string; base: string; tree: string };
type Request = LandingTuple & { review_item: number };
type Review = Item & {
  updated_at: string; ticket_id: number; ticket_status: string; review_event_id: number; round_reviewer: number; round: number;
  owner_id: number; assignee_id: number | null; landing_approval_id: number | null;
};
type Approval = { id: number; actor_id: number; payload: string };
type ApprovalTuple = LandingTuple & { review_event_id: number; round: number; ref: string };

function requireManager(h: Harness, by: number) {
  const staff = h.staff(by);
  if (staff.status !== 'active' || !h.canManage(staff)) throw new HarnessError('An active manager must request the landing.');
}

function assignedReview(h: Harness, itemId: number): Review {
  const review = h.db.get<Review>(`
    SELECT i.*, t.id AS ticket_id, t.status AS ticket_status, t.owner_id AS owner_id, t.assignee_id, e.id AS review_event_id,
      json_extract(e.payload, '$.reviewer') AS round_reviewer, json_extract(e.payload, '$.round') AS round
    FROM items i JOIN tickets t ON i.owner_type='ticket' AND i.owner_id=t.id
    JOIN events e ON e.id=(SELECT MAX(id) FROM events
      WHERE entity_type='ticket' AND entity_id=t.id AND type='review.requested')
    WHERE i.id=? AND i.id=(SELECT MAX(id) FROM items WHERE owner_type='ticket' AND owner_id=t.id AND reviewer_id IS NOT NULL)`, itemId);
  if (!review || review.kind !== 'check' || !['review', 'signed_off', 'done'].includes(review.ticket_status) ||
      !review.reviewer_id || review.round_reviewer !== review.reviewer_id || !Number.isSafeInteger(review.round) ||
      review.reviewer_id === review.owner_id || review.reviewer_id === review.assignee_id)
    throw new HarnessError('This check does not have a current independent review round.');
  return review;
}

function validateObjects(a: Request) {
  if (![a.commit, a.base, a.tree].every(oid => /^[0-9a-f]{40}$/.test(oid)) || a.commit === a.base)
    throw new HarnessError('Supply three full SHA-1 object IDs and a commit different from the expected master HEAD.');
}

/** Structured PASS is evidence, never a publication approval. Recheck it at explicit approval and publication. */
function structuredReview(h: Harness, review: Review, commit: string): boolean {
  const round = h.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE request_event_id=?', review.review_event_id);
  if (!round) return false; // Legacy round keeps its existing check/verdict contract.
  const reviewer = h.staff(review.reviewer_id!);
  const completed = round.result_event_id && h.db.get<Approval>(`SELECT id,actor_id,payload FROM events WHERE id=? AND type='review.completed'`, round.result_event_id);
  const evidence = completed && JSON.parse(completed.payload);
  const result: ReviewVerdict | null = round.result_json ? JSON.parse(round.result_json) : null;
  const packet = JSON.parse(round.packet_json);
  if (round.superseded_at || round.item_id !== review.id || round.reviewer_id !== review.reviewer_id || round.round !== review.round
    || round.requester_id === reviewer.id || reviewer.kind !== 'agent' || reviewer.status !== 'active'
    || !h.seatsOf(reviewer.id).some(p => p.slug === 'reviewer' && p.kind === 'worker')
    || result?.verdict !== 'pass' || !completed || completed.actor_id !== reviewer.id
    || evidence.request_event_id !== review.review_event_id || evidence.source_id !== round.source_id
    || (packet.commit && packet.commit !== commit))
    throw new HarnessError('The current structured PASS, reviewer and exact source must match this explicit landing approval.');
  return true;
}

export function approveLanding(h: Harness, by: number, a: Request & { round: number }) {
  validateObjects(a);
  return h.db.tx(() => {
    const review = assignedReview(h, a.review_item);
    if (review.reviewer_id !== by || h.staff(by).status !== 'active')
      throw new HarnessError('Only the active assigned reviewer can approve a landing.');
    if (review.round !== a.round || !['review', 'signed_off'].includes(review.ticket_status) || review.state === 'struck')
      throw new HarnessError('This approval must name the current requested review round.');
    const verdict = `PASS land master ${a.commit} ${a.base} ${a.tree}`;
    if (structuredReview(h, review, a.commit)) {
      // This dedicated authenticated transition may stamp the check; generic item_set remains forbidden.
      h.db.run(`UPDATE items SET state='done', outcome=?, updated_by=?, updated_at=?, landing_approval_id=NULL WHERE id=?`, verdict, by, now(), review.id);
    } else h.setItem(review.id, by, { state: 'done', outcome: verdict });
    const approval = h.emit({ type: 'landing.approved', entity: ['item', review.id], actor: by,
      summary: `Review round ${review.round} approved commit ${a.commit} on master`,
      payload: { review_event_id: review.review_event_id, round: review.round, ref: 'refs/heads/master',
        commit: a.commit, base: a.base, tree: a.tree } });
    h.db.run('UPDATE items SET landing_approval_id=? WHERE id=?', approval, review.id);
    return { approval, round: review.round, verdict };
  });
}

function approvedReview(h: Harness, review: Review, expected?: LandingTuple) {
  const event = h.db.get<Approval>(`SELECT id,actor_id,payload FROM events
    WHERE id=? AND type='landing.approved' AND entity_type='item' AND entity_id=?`,
    review.landing_approval_id, review.id);
  const evidence: ApprovalTuple | undefined = event && JSON.parse(event.payload);
  if (expected) structuredReview(h, review, expected.commit);
  const tuple = expected ?? evidence;
  const verdict = tuple && `PASS land master ${tuple.commit} ${tuple.base} ${tuple.tree}`;
  if (!event || !evidence || !tuple || !verdict || event.actor_id !== review.reviewer_id || review.state !== 'done' || review.outcome !== verdict ||
      evidence.review_event_id !== review.review_event_id || evidence.round !== review.round ||
      evidence.ref !== 'refs/heads/master' || evidence.commit !== tuple.commit || evidence.base !== tuple.base || evidence.tree !== tuple.tree)
    throw new HarnessError('The assigned reviewer must approve the exact commit and current round with land_review.');
  if (!expected) structuredReview(h, review, tuple.commit);
  const { commit, base, tree } = tuple;
  return { event, verdict, tuple: { commit, base, tree } };
}

function requireCarryReviewer(h: Harness, review: Review) {
  const reviewer = h.staff(review.reviewer_id!);
  if (reviewer.status !== 'active' || reviewer.kind !== 'agent' ||
      !h.seatsOf(reviewer.id).some(p => p.slug === 'reviewer' && p.kind === 'worker'))
    throw new HarnessError('Carry-forward requires an active reviewer from the reviewer pool.');
}

/** Author explicitly attests no conflicts were resolved. The host still verifies
 * the two immutable deltas from its configured source before publication. */
export function assertLandingRebase(h: Harness, by: number, a: Request & { conflict_free: boolean }) {
  validateObjects(a);
  if (a.conflict_free !== true) throw new HarnessError('Conflict resolution requires review of the resolution delta.');
  return h.db.tx(() => {
    const review = assignedReview(h, a.review_item);
    if (review.assignee_id !== by || h.staff(by).status !== 'active') throw new HarnessError('Only the active ticket assignee can assert a rebase.');
    requireCarryReviewer(h, review);
    const { event, tuple } = approvedReview(h, review);
    if (a.base === tuple.base || a.commit === tuple.commit)
      throw new HarnessError('A carried approval requires a new master base and rebased commit.');
    const id = h.emit({ type: 'landing.rebase_asserted', entity: ['item', review.id], actor: by, explicitOnly: true,
      summary: `T-${review.ticket_id} conflict-free rebase asserted for check #${review.id}, round ${review.round}. Commit ${a.commit}, base ${a.base}, tree ${a.tree}.`,
      payload: { review_event_id: review.review_event_id, approval_event_id: event.id, ref: 'refs/heads/master',
        commit: a.commit, base: a.base, tree: a.tree, conflict_free: true } });
    return { assertion: id };
  });
}

function carryReview(h: Harness, review: Review, a: LandingTuple, assertionId: number, requester: number) {
  requireCarryReviewer(h, review);
  if (review.reviewer_id === requester) throw new HarnessError('The reviewer cannot request their own carried landing.');
  const event = h.db.get<Approval>(`SELECT id,actor_id,payload FROM events WHERE id=? AND type='landing.rebase_asserted' AND entity_type='item' AND entity_id=?`, assertionId, review.id);
  const evidence = event && JSON.parse(event.payload);
  if (!event || event.actor_id !== review.assignee_id || h.staff(event.actor_id).status !== 'active' ||
      evidence.conflict_free !== true || evidence.ref !== 'refs/heads/master' ||
      evidence.review_event_id !== review.review_event_id || evidence.approval_event_id !== review.landing_approval_id ||
      evidence.commit !== a.commit || evidence.base !== a.base || evidence.tree !== a.tree)
    throw new HarnessError('The current assignee must assert this exact conflict-free rebase.');
  return approvedReview(h, review);
}

export function requestLanding(h: Harness, by: number, a: Request & { rebase_assertion?: number }): Landing {
  requireManager(h, by);
  validateObjects(a);
  return h.db.tx(() => {
    if (process.env.HARNESS_FOLLOW_GITHUB === '1' || (serveFollower(process.env.HARNESS_SERVE_HOME ?? h.context.home) ??
        legacyFollower(h.db.raw)))
      throw new HarnessError('GitHub master is the integration source. Merge the reviewed PR on GitHub.');
    const review = assignedReview(h, a.review_item);
    const { event, verdict } = a.rebase_assertion === undefined
      ? approvedReview(h, review, a)
      : carryReview(h, review, a, a.rebase_assertion, by);
    const time = now();
    const id = h.db.insert(`INSERT INTO landings
      (requester_id,review_item_id,review_event_id,review_stamp,reviewer_id,verdict,approval_event_id,rebase_assertion_id,commit_id,base_id,tree_id,review_base_id,state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`, by, review.id, review.review_event_id, review.updated_at, review.reviewer_id!,
      verdict, event.id, a.rebase_assertion ?? null, a.commit, a.base, a.tree, a.base, time, time);
    const landing = landingStatus(h, by, id);
    h.emit({ type: 'landing.queued', entity: ['landing', id], actor: by, summary: `Landing ${id} queued for master`, payload: { ...landing } });
    return landing;
  });
}

export function landingStatus(h: Harness, by: number, id: number): Landing {
  const row = h.db.get<Landing>('SELECT * FROM landings WHERE id=?', id);
  if (!row || (row.requester_id !== by && !h.canManage(h.staff(by)))) throw new HarnessError('No accessible landing with that ID.');
  return row;
}

export function verifyLanding(h: Harness, row: Landing) {
  requireManager(h, row.requester_id);
  const a = { commit: row.commit_id, base: row.review_base_id ?? row.base_id, tree: row.tree_id };
  const review = assignedReview(h, row.review_item_id);
  const { event, verdict, tuple } = row.rebase_assertion_id === null
    ? approvedReview(h, review, a)
    : carryReview(h, review, a, row.rebase_assertion_id, row.requester_id);
  if (event.id !== row.approval_event_id || review.review_event_id !== row.review_event_id ||
      review.reviewer_id !== row.reviewer_id || verdict !== row.verdict)
    throw new HarnessError('The review changed after this request. Submit a new request for the current verdict.');
  return row.rebase_assertion_id === null ? undefined : tuple;
}

export function recordLanding(h: Harness, row: Landing, state: LandingState, detail: string, options: {
  candidate?: string; publicationBase?: string; notifyAssignee?: boolean; syncDestination?: string;
} = {}) {
  h.db.tx(() => {
    const candidate = options.candidate ?? row.candidate_id;
    const publicationBase = options.publicationBase ?? row.base_id;
    const reviewBase = row.review_base_id ?? row.base_id;
    const notify = ['restart_pending', 'restart_failed', 'succeeded', 'failed', 'blocked'].includes(state) ? [row.requester_id] : [];
    if (options.notifyAssignee) {
      const ticket = h.db.get<{ id: number; assignee_id: number | null }>(`SELECT t.id,t.assignee_id FROM tickets t
        JOIN items i ON i.owner_type='ticket' AND i.owner_id=t.id WHERE i.id=?`, row.review_item_id);
      if (ticket?.assignee_id && !notify.includes(ticket.assignee_id)) notify.push(ticket.assignee_id);
      if (ticket) detail = `T-${ticket.id}: ${detail}`;
    }
    // The pinned recovery preflight reads base_id as the publication CAS base.
    const syncDestination = options.syncDestination ?? row.sync_destination;
    const syncState = state === 'succeeded' && syncDestination ? 'pending' : row.sync_state;
    const changed = h.db.run(`UPDATE landings SET state=?,detail=?,candidate_id=?,base_id=?,review_base_id=?,
      sync_destination=?,sync_state=?,updated_at=? WHERE id=? AND state=?`,
      state, detail, candidate, publicationBase, reviewBase, syncDestination, syncState, now(), row.id, row.state);
    if (changed.changes !== 1) throw new Error(`Landing ${row.id} changed while the host was processing it.`);
    h.emit({ type: `landing.${state}`, entity: ['landing', row.id], notify,
      urgent: notify.length > 0, summary: `Landing ${row.id} — ${detail.split(/\r?\n/, 1)[0]}`,
      payload: { commit: row.commit_id, base: publicationBase, tree: row.tree_id, reviewBase, candidate, detail } });
  });
}

export function recordLandingSync(h: Harness, row: Landing, state: 'succeeded' | 'blocked', detail: string) {
  if (row.sync_state === state && row.sync_detail === detail) return;
  h.db.tx(() => {
    const changed = h.db.run(`UPDATE landings SET sync_state=?,sync_detail=?,updated_at=?
      WHERE id=? AND state='succeeded' AND sync_state=?`, state, detail, now(), row.id, row.sync_state);
    if (changed.changes !== 1) throw new Error(`Landing ${row.id} sync state changed while the host was processing it.`);
    h.emit({ type: `landing.sync_${state}`, entity: ['landing', row.id], notify: [row.requester_id],
      urgent: state === 'blocked', summary: `Landing ${row.id} — ${detail}`,
      payload: { base: row.base_id, candidate: row.candidate_id, destination: row.sync_destination, detail } });
  });
}
