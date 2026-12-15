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
const h = new Harness(new DB(), true);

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
  const observations = (checks: Check[] | ((change: string) => Check[]), overrides: Partial<CiReply> = {}): CiRead => ({
    async checks(target, credential) {
      assert.equal(credential, 'fake');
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
  await pollForgeCi(h, stalePolicy, policy, { ...fixture, async checks(target, credential) {
    connection.generation++;
    return fixture.checks(target, credential);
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
  const noPr = newTicket([], false);
  assert.equal(h.ticket(noPr).status, 'signed_off');
  console.log('Forge CI fixtures passed');
} finally {
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true });
}
