import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const home = disposableHome('harness-forge-ci-');
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { pollForgeCi } = await import('../src/forge-ci.ts');
const { callTool } = await import('../src/tools.ts');
type CiRead = Parameters<typeof pollForgeCi>[3];
type CiReply = NonNullable<Awaited<ReturnType<CiRead['checks']>>>;
type Check = CiReply['checks'][number];
const h = new Harness(new DB());

try {
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  h.hire({ handle: 'owner', kind: 'human', position: 'manager' });
  h.hire({ handle: 'author', kind: 'agent', position: 'coder', manager: 'owner' });
  const owner = h.staff('owner').id, author = h.staff('author').id;
  const head = 'a'.repeat(40);
  let liveHead = head;
  h.prHeadReader = () => ({ head: liveHead, state: 'OPEN' });
  const pr = (n: number) => `https://github.com/example/project/pull/${n}`;
  const call = (staffId: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId, home }, name, args);
  h.defineProject({ by: owner, slug: 'gated', name: 'Gated' });
  call(owner, 'forge_ci_policy_set', { project: 'P:gated', gate: true });
  const review =(ticket: number, numbers: number[]) => {
    call(author, 'review_request', { ticket, packet: { prs: numbers.map(pr) } });
    const round = h.getReview(ticket);
    call(h.staff(round.reviewer).id, 'review_submit', { ticket, round: round.round, source_id: round.source_id,
      verdict: 'pass', summary: 'Review passed', report: 'Reviewed.', findings: [] });
  };
  const newTicket = (numbers: number[], reviewed: boolean) => {
    const ticket = h.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Test workflow', project: 'gated' });
    h.updateTicket(ticket, author, { status: 'in_progress' });
    if (reviewed) review(ticket, numbers);
    else call(author, 'ticket_sign_off', { ticket, reason: 'Small change', prs: numbers.map(pr) });
    return ticket;
  };
  const count = (staff: number, ticket: number, type: string) =>
    h.peekNotices(staff).filter(notice => notice.entity_id === ticket && notice.type === type).length;
  const link = 'https://github.com/example/project/actions/runs/42';
  const check = (state: Check['state'], attempt = 1): Check => ({ name: 'Tests', publisher: 'trusted', attempt, state, url: link });
  const connection = { company: h.context.id, id: 'fixture', generation: 1, credentialRef: 'fake',
    repositories: new Map([['example/project', { id: '42', base: 'main' }]]) };
  const requirements = new Map([['42', [{ name: 'Tests', publisher: 'trusted' }]]]);
  const policy = () => ({ connection, requirements });
  let pullHead = head;
  const rollups: boolean[] = [];
  const observations = (checks: Check[] | ((change: string) => Check[]), overrides: Partial<CiReply> = {}): CiRead => ({
    async checks(target, credential, rollup) {
      assert.equal(credential, 'fake');
      rollups.push(rollup);
      return { key: target.key, testedSha: target.head, base: target.base,
        checks: typeof checks === 'function' ? checks(target.key.change) : checks, ...overrides };
    },
    async pull(target, credential) {
      assert.equal(credential, 'fake');
      return { key: target.key, head: pullHead, base: target.base };
    },
  });
  const failNotices = (ticket: number) => h.peekNotices(author).filter(notice =>
    notice.entity_id === ticket && notice.body.includes('CI failed'));

  const authorTicket = newTicket([1], false);
  const reviewed = newTicket([2, 3], true);
  assert.equal(h.ticket(authorTicket).status, 'in_progress');
  assert.equal(h.ticket(reviewed).status, 'review');
  assert.equal(h.ticketSignOff(reviewed), null);
  assert.equal(h.getReview(reviewed).result?.verdict, 'pass');
  assert.equal(count(owner, reviewed, 'ticket.signed_off'), 0);

  await pollForgeCi(h, reviewed, () => undefined, observations([check('success')]));
  await pollForgeCi(h, reviewed, () => ({ ...policy(), requirements: new Map() }), observations([check('success')]));
  await pollForgeCi(h, reviewed, () => ({ ...policy(), connection: { ...connection, repositories: new Map() } }), observations([check('success')]));
  await pollForgeCi(h, reviewed, policy, { ...observations([check('success')]), checks: async () => undefined });
  await pollForgeCi(h, reviewed, policy, observations([check('success')], { testedSha: 'b'.repeat(40) }));
  await pollForgeCi(h, reviewed, policy, observations([{ ...check('success'), publisher: 'untrusted' }]));
  await pollForgeCi(h, reviewed, policy, observations(change => [check(change === '2' ? 'success' : 'running')]));
  assert.equal(h.ticket(reviewed).status, 'review', 'missing or partial evidence cannot promote');

  for (const ticket of [authorTicket, reviewed]) {
    await Promise.all([
      pollForgeCi(h, ticket, policy, observations([check('failure')])),
      pollForgeCi(h, ticket, policy, observations([check('failure')])),
    ]);
    assert.equal(h.ticket(ticket).status, 'in_progress');
    assert.equal(failNotices(ticket).length, 1);
    assert.ok(failNotices(ticket)[0].body.includes(link));
    await pollForgeCi(h, ticket, policy, observations([check('success', 2)]));
    assert.equal(h.ticket(ticket).status, 'in_progress', 'rerun alone cannot take back handed-off work');
    assert.equal(h.resubmitForgeSignoff(ticket, owner), false);
    assert.equal(h.resubmitForgeSignoff(ticket, author), true);
    assert.equal(h.resubmitForgeSignoff(ticket, author), false);
    await pollForgeCi(h, ticket, policy, observations([check('failure')]));
    assert.equal(failNotices(ticket).length, 1, 'resubmission does not hand back on the same failed attempt');
    await pollForgeCi(h, ticket, policy, observations([check('failure'), check('queued', 2)]));
    assert.equal(h.ticket(ticket).status, 'in_progress', 'queued latest attempt supersedes the old failed attempt');
    await pollForgeCi(h, ticket, policy, observations([check('failure'), check('success', 2)]));
    assert.equal(h.ticket(ticket).status, 'signed_off');
    assert.equal(count(owner, ticket, 'ticket.signed_off'), 1);
  }
  assert.equal(h.getReview(reviewed).result?.verdict, 'pass');
  assert.throws(() => h.getReview(authorTicket), /No structured review/);

  const changed = newTicket([4], true);
  await pollForgeCi(h, changed, policy, observations([check('failure')]));
  liveHead = 'c'.repeat(40);
  assert.equal(h.resubmitForgeSignoff(changed, author), false);
  assert.equal(h.getReview(changed).result?.verdict, 'pass');
  assert.equal(h.ticket(changed).status, 'in_progress');
  liveHead = head;
  const stalePolicy = newTicket([5], false);
  const fixture = observations([check('success')]);
  await pollForgeCi(h, stalePolicy, policy, { ...fixture, async checks(target, credential, rollup) {
    connection.generation++;
    return fixture.checks(target, credential, rollup);
  } });
  assert.equal(h.ticket(stalePolicy).status, 'in_progress');

  const moved = newTicket([6], true);
  pullHead = 'd'.repeat(40);
  await pollForgeCi(h, moved, policy, observations([check('success')]));
  await pollForgeCi(h, moved, policy, observations([check('failure')]));
  assert.equal(h.ticket(moved).status, 'review', 'checks on a superseded head neither promote nor hand back');
  assert.equal(failNotices(moved).length, 0);
  liveHead = pullHead;
  h.updateTicket(moved, author, { status: 'in_progress' });
  review(moved, [6]);
  await pollForgeCi(h, moved, policy, observations([check('running')]));
  assert.equal(h.ticket(moved).status, 'review');
  await pollForgeCi(h, moved, policy, observations([check('success')]));
  assert.equal(h.ticket(moved).status, 'signed_off', 'the reviewed new head promotes once its checks pass');
  liveHead = pullHead = head;

  const rebasedHead = 'b'.repeat(40), carriedHead = 'c'.repeat(40);
  const changedHeads = new Map<string, string>();
  h.prHeadReader = url => ({ head: changedHeads.get(url) ?? head, state: 'OPEN' });
  const currentPull: CiRead['pull'] = async target => ({ key: target.key, base: target.base,
    head: changedHeads.get(pr(Number(target.key.change))) ?? head });
  const rebase = (ticket: number) => call(author, 'review_rebase', { ticket, note: 'No conflicts in changed files.' });
  const candidateHeads = (numbers: number[], first: string) => numbers.map((n, index) => ({ pr: pr(n), head: index ? head : first }));
  for (const numbers of [[10], [11, 12]]) {
    const ticket = newTicket(numbers, true), original = h.getReview(ticket);
    const pending = h.pendingForgeSignoff(ticket)!;
    // An old-head poll can finish after review_rebase, even if its final PR read raced the push.
    await pollForgeCi(h, ticket, policy, { ...observations([check('success')]), async pull(target) {
      if (!changedHeads.has(pr(numbers[0]))) {
        changedHeads.set(pr(numbers[0]), rebasedHead);
        rebase(ticket);
      }
      return { key: target.key, base: target.base, head: target.head };
    } });
    assert.equal(h.ticket(ticket).status, 'review');
    const refreshed = h.pendingForgeSignoff(ticket)!;
    assert.notEqual(refreshed.id, pending.id, 'review_rebase renews the candidate immediately');
    const expected = candidateHeads(numbers, rebasedHead);
    assert.deepEqual(refreshed.candidate, { ...pending.candidate, signoff: { ...pending.candidate.signoff, heads: expected } });
    const reads: typeof expected = [];
    const green = observations([check('success')]);
    await pollForgeCi(h, ticket, policy, { ...observations([check('success')], { testedSha: head }), pull: currentPull });
    assert.equal(h.ticket(ticket).status, 'review', 'green observations of the old head do not count');
    await pollForgeCi(h, ticket, policy, { ...green, pull: currentPull, async checks(target, credential, rollup) {
      reads.push({ pr: pr(Number(target.key.change)), head: target.head });
      return green.checks(target, credential, rollup);
    } });
    assert.deepEqual(reads, expected);
    assert.equal(h.ticket(ticket).status, 'signed_off');
    assert.deepEqual(h.ticketSignOff(ticket)?.heads, expected);
    assert.deepEqual(h.getReview(ticket).result, original.result);
    assert.equal(h.getReview(ticket).source_id, original.source_id);

    changedHeads.set(pr(numbers[0]), carriedHead);
    rebase(ticket);
    assert.equal(h.ticket(ticket).status, 'signed_off', 'a signed-off PASS still carries through the existing landing path');
    assert.deepEqual(h.ticketSignOff(ticket)?.heads, candidateHeads(numbers, carriedHead));
    assert.ok(!h.pendingForgeSignoffTickets().includes(ticket));
  }

  // Model what earlier Serve saved: the rebase events and the original, now stale candidate.
  const savedRebase = (ticket: number, prNumber: number, from: string, to: string) => {
    const round = h.getReview(ticket);
    h.emit({ type: 'review.rebased', entity: ['ticket', ticket], actor: author, explicitOnly: true, summary: 'Trivial rebase',
      payload: { request_event_id: round.request_event_id, round: round.round, moved: [{ pr: pr(prNumber), from, to }], note: 'No conflicts.' } });
  };
  const stranded = newTicket([13, 14], true);
  const original = h.getReview(stranded), originalCandidate = h.pendingForgeSignoff(stranded)!;
  savedRebase(stranded, 13, head, rebasedHead);
  savedRebase(stranded, 13, rebasedHead, carriedHead);
  changedHeads.set(pr(13), carriedHead);
  const reviewer = h.staff(original.reviewer).id;
  h.retire(reviewer);
  assert.equal(h.staff(reviewer).status, 'retired');
  assert.ok(!h.pendingForgeSignoff(stranded), 'the old candidate remains ineligible at the new heads');
  assert.ok(h.pendingForgeSignoffTickets().includes(stranded), 'the scheduler discovers a previously stranded candidate');
  const recovered = h.pendingForgeSignoff(stranded)!;
  assert.notEqual(recovered.id, originalCandidate.id);
  assert.deepEqual(recovered.candidate, { ...originalCandidate.candidate,
    signoff: { ...originalCandidate.candidate.signoff, heads: candidateHeads([13, 14], carriedHead) } });
  await pollForgeCi(h, stranded, policy, { ...observations([check('success')]), pull: async target => ({
    key: target.key, base: target.base, head: target.key.change === '13' ? rebasedHead : head,
  }) });
  assert.equal(h.ticket(stranded).status, 'review', 'live PR heads must still match the saved chain');
  await pollForgeCi(h, stranded, policy, { ...observations([check('success')]), pull: currentPull });
  assert.equal(h.ticket(stranded).status, 'signed_off');
  assert.deepEqual(h.ticketSignOff(stranded)?.heads, candidateHeads([13, 14], carriedHead));
  assert.equal(h.ticketSignOff(stranded)?.by, original.reviewer);
  assert.equal(h.getReview(stranded).request_event_id, original.request_event_id);
  assert.deepEqual(h.getReview(stranded).result, original.result);
  assert.equal(h.staff(reviewer).status, 'retired');

  const refuseRecovery = async (n: number, invalidate: (ticket: number) => void) => {
    const ticket = newTicket([n], true);
    savedRebase(ticket, n, head, rebasedHead);
    changedHeads.set(pr(n), rebasedHead);
    invalidate(ticket);
    assert.ok(!h.pendingForgeSignoffTickets().includes(ticket));
    const previous = h.ticket(ticket).status;
    await pollForgeCi(h, ticket, policy, { ...observations([check('success')]), pull: currentPull });
    assert.equal(h.ticket(ticket).status, previous);
    assert.equal(h.ticketSignOff(ticket), null);
  };
  await refuseRecovery(15, ticket => {
    h.db.run('UPDATE review_rounds SET superseded_at=? WHERE request_event_id=?', new Date().toISOString(), h.getReview(ticket).request_event_id);
  });
  await refuseRecovery(16, ticket => { call(author, 'item_add', { on: `T-${ticket}`, kind: 'check', text: 'Verify follow-up' }); });
  await refuseRecovery(17, ticket => { h.updateTicket(ticket, author, { result: 'Changed deliverable description' }); });
  await refuseRecovery(18, ticket => { call(author, 'code_ref_add', { ticket, repo_url: 'https://github.com/example/project', pr_url: pr(19) }); });
  await refuseRecovery(20, ticket => { savedRebase(ticket, 20, head, carriedHead); });
  await refuseRecovery(21, ticket => { savedRebase(ticket, 22, head, carriedHead); });

  const failedRebase = newTicket([23, 24], true);
  await pollForgeCi(h, failedRebase, policy, { ...observations([check('failure')]), pull: currentPull });
  changedHeads.set(pr(23), rebasedHead);
  rebase(failedRebase);
  assert.ok(!h.pendingForgeSignoff(failedRebase), 'a rebase does not implicitly retry a failed candidate');
  assert.equal(h.resubmitForgeSignoff(failedRebase, author), true);
  await pollForgeCi(h, failedRebase, policy, { ...observations([check('success')]), pull: currentPull });
  assert.equal(h.ticket(failedRebase).status, 'in_progress', 'the unchanged companion still needs a newer attempt');
  await pollForgeCi(h, failedRebase, policy, { ...observations(change => [check('success', change === '23' ? 1 : 2)]), pull: currentPull });
  assert.equal(h.ticket(failedRebase).status, 'signed_off', 'the changed head uses its own CI attempts');

  // With no named checks, GitHub's check-run rollup on each exact head decides.
  const rollupPolicy = () => ({ connection, requirements: new Map([['42', []]]) });
  const run = (name: string, state: Check['state'], attempt = 1, suite = 1): Check =>
    ({ name, publisher: 'github-actions', suite, attempt, state, url: link });
  /** The suites these runs come from, as GitHub lists them: one latest run per name, completed unless listed as running. */
  const suitesOf = (checks: Check[], running: number[] = []) => [...new Set(checks.map(check => check.suite!))].map(id =>
    ({ id, app: 'github-actions', completed: !running.includes(id), runs: new Set(checks.filter(check => check.suite === id).map(check => check.name)).size }));
  const rolled = (checks: Check[], running: number[] = []) => observations(checks, { suites: suitesOf(checks, running) });
  const green = [run('build', 'success'), run('docs', 'neutral')];

  // A candidate recorded while unnamed repositories were skipped resumes on the same review once its rollup is green.
  const carried = newTicket([7], true);
  const carriedRound = h.getReview(carried).round;
  rollups.length = 0;
  await pollForgeCi(h, carried, rollupPolicy, rolled([]));
  await pollForgeCi(h, carried, rollupPolicy, observations(green));
  await pollForgeCi(h, carried, rollupPolicy, rolled(green, [1]));
  await pollForgeCi(h, carried, rollupPolicy, rolled([...green, run('lint', 'running')]));
  await pollForgeCi(h, carried, rollupPolicy, rolled([...green, run('lint', 'other')]));
  await pollForgeCi(h, carried, rollupPolicy, rolled([...green, run('lint', 'success'), run('lint', 'failure')]));
  await pollForgeCi(h, carried, rollupPolicy, { ...rolled(green), checks: async () => { throw new Error('denied'); } });
  await pollForgeCi(h, carried, rollupPolicy, rolled([...green, { ...run('lint', 'success'), url: 'https://example.com/run' }]));
  await pollForgeCi(h, carried, rollupPolicy, observations(green, { suites: [{ id: 1, app: 'github-actions', completed: true, runs: 3 }] }));
  await pollForgeCi(h, carried, rollupPolicy, observations([...green, run('lint', 'success', 1, 2)], { suites: suitesOf(green) }));
  await pollForgeCi(h, carried, rollupPolicy, observations(green.map(({ suite: _, ...check }) => check), { suites: suitesOf(green) }));
  assert.deepEqual(new Set(rollups), new Set([true]), 'an unnamed repository asks for the rollup');
  assert.equal(h.ticket(carried).status, 'review', 'no runs, unread or running suites, pending, stale, ambiguous, unreadable, unverifiable '
    + 'or unreconciled runs never pass');
  assert.equal(failNotices(carried).length, 0);
  pullHead = 'e'.repeat(40);
  await pollForgeCi(h, carried, rollupPolicy, rolled(green));
  assert.equal(h.ticket(carried).status, 'review', 'a green rollup on a superseded head does not promote');
  pullHead = head;
  await pollForgeCi(h, carried, policy, rolled(green));
  assert.equal(h.ticket(carried).status, 'review', 'named checks replace the rollup');
  assert.equal(rollups.at(-1), false);
  await pollForgeCi(h, carried, rollupPolicy, rolled([run('build', 'failure'), run('build', 'success', 2), run('docs', 'neutral')]));
  assert.equal(h.ticket(carried).status, 'signed_off', 'a green rollup on the pinned head signs off, counting only the retry of a check');
  assert.equal(h.getReview(carried).round, carriedRound, 'without another review round');

  // Same-named jobs in different suites are different checks: a green one never hides a red one. A failure fails the rollup
  // even while another suite runs, and only a newer attempt of that check after resubmission passes.
  const red = newTicket([8], false);
  const twins = [...green, run('test', 'success', 5, 1), run('test', 'failure', 1, 2)];
  await pollForgeCi(h, red, rollupPolicy, rolled([...twins, run('lint', 'running', 1, 3)], [3]));
  assert.equal(failNotices(red).length, 1);
  assert.equal(h.resubmitForgeSignoff(red, author), true);
  await pollForgeCi(h, red, rollupPolicy, rolled(twins));
  assert.equal(h.ticket(red).status, 'in_progress', 'the failed attempt cannot pass after resubmission');
  await pollForgeCi(h, red, rollupPolicy, rolled([...green, run('test', 'success', 5, 1), run('test', 'failure', 1, 2), run('test', 'success', 6, 2)]));
  assert.equal(h.ticket(red).status, 'signed_off');

  // Author sign-off with open items is refused before any PR read or CI candidate; once eligible it reaches the exact-head gate.
  const candidates = (ticket: number) => h.db.get<{ n: number }>(`SELECT count(*) n FROM events
    WHERE entity_type='ticket' AND entity_id=? AND type='ticket.ci_pending'`, ticket)!.n;
  let headReads = 0;
  h.prHeadReader = () => { headReads++; return { head, state: 'OPEN' }; };
  const refused = (ticket: number, numbers: number[], pattern: RegExp, existing = 0) => {
    const before = { reads: headReads, events: h.db.get<{ n: number }>('SELECT max(id) n FROM events')!.n, ticket: h.ticket(ticket) };
    assert.throws(() => call(author, 'ticket_sign_off', { ticket, reason: 'Small change', prs: numbers.map(pr) }), pattern);
    assert.equal(candidates(ticket), existing, 'no CI candidate is created');
    assert.equal(headReads, before.reads, 'no PR head is read');
    assert.equal(h.db.get<{ n: number }>('SELECT max(id) n FROM events')!.n, before.events, 'nothing is recorded');
    assert.deepEqual(h.ticket(ticket), before.ticket);
  };
  const ordinary = h.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Open check', project: 'gated' });
  h.updateTicket(ordinary, author, { status: 'in_progress' });
  const openCheck = h.addItem({ on: `T-${ordinary}`, by: owner, kind: 'check', text: 'Run the focused tests', reason: 'Needs proof' });
  refused(ordinary, [20], new RegExp(`open items #${openCheck}\\. .*Mark #${openCheck} done with its outcome, or strike it`));
  call(author, 'item_set', { item: openCheck, state: 'done', outcome: 'Focused tests pass' });
  call(author, 'ticket_sign_off', { ticket: ordinary, reason: 'Small change', prs: [pr(20)] });
  assert.equal(candidates(ordinary), 1);
  assert.deepEqual(h.pendingForgeSignoff(ordinary)?.candidate.signoff.heads, [{ pr: pr(20), head }]);
  await pollForgeCi(h, ordinary, policy, { ...observations([check('success')]), pull: async target => ({ key: target.key, base: target.base, head: 'f'.repeat(40) }) });
  assert.equal(h.ticket(ordinary).status, 'in_progress', 'the eligible candidate still needs green CI on its exact head');
  await pollForgeCi(h, ordinary, policy, observations([check('success')]));
  assert.equal(h.ticket(ordinary).status, 'signed_off');

  const reopened = newTicket([21], true), passed = h.getReview(reopened);
  h.updateTicket(reopened, author, { status: 'in_progress' });
  const reviewCheck = h.itemsOf('ticket', reopened).find(item => item.reviewer_id)!;
  assert.equal(reviewCheck.state, 'open', 'returning to in_progress reopens the review check');
  // The reviewed round already left one candidate on this ticket, so the refusal is checked against that count.
  const pendingBefore = candidates(reopened);
  refused(reopened, [21], new RegExp(`open items #${reviewCheck.id}\\. Nothing was recorded\\. `
    + `#${reviewCheck.id} is a review check reopened.*review_request.*owner or a manager to strike it`), pendingBefore);
  assert.ok(!h.pendingForgeSignoff(reopened));
  assert.deepEqual(h.getReview(reopened).result, passed.result, 'the historical verdict is kept');
  call(owner, 'item_set', { item: reviewCheck.id, state: 'struck', outcome: 'Superseded round', reason: 'Author sign-off approved for the follow-up' });
  call(author, 'ticket_sign_off', { ticket: reopened, reason: 'Small change', prs: [pr(21)] });
  assert.equal(candidates(reopened), pendingBefore + 1);
  await pollForgeCi(h, reopened, policy, observations([check('success')]));
  assert.equal(h.ticket(reopened).status, 'signed_off');
  assert.equal(h.ticketSignOff(reopened)?.mode, 'author');
  assert.deepEqual(h.getReview(reopened).result, passed.result);

  const noPr = newTicket([], false);
  assert.equal(h.ticket(noPr).status, 'signed_off');
  console.log('Forge CI fixtures passed');
} finally {
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true });
}
