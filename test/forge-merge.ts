import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const home = disposableHome('harness-forge-primary-');
process.env.HARNESS_HOME = home;
const otherHome = disposableHome('harness-forge-secondary-');
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { CompanyContext } = await import('../src/company.ts');
const { ForgeMergePoller } = await import('../src/forge-merge.ts');
const { callTool } = await import('../src/tools.ts');
type PollerArgs = ConstructorParameters<typeof ForgeMergePoller>;
type Reply = Awaited<ReturnType<PollerArgs[2]>>;
type Request = Parameters<PollerArgs[2]>[0];

const h = new Harness();
const other = new Harness(new DB(new CompanyContext(otherHome)));
const head = 'a'.repeat(40);
const pr = (number: number) => `https://github.com/example/project/pull/${number}`;
const seed = (company: InstanceType<typeof Harness>) => {
  seedModelCatalog(company, 'claude', 'claude-opus-5-5');
  company.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  company.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  company.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  company.hire({ handle: 'owner', kind: 'human', position: 'manager' });
  company.hire({ handle: 'author', kind: 'agent', position: 'coder', manager: 'owner' });
  company.prHeadReader = () => ({ head, state: 'OPEN' });
  const owner = company.staff('owner').id, author = company.staff('author').id;
  const parent = company.createTicket({ by: owner, title: 'Parent', kind: 'epic' });
  const ticket = (numbers: number[], review = false) => {
    const id = company.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Child', parent });
    company.updateTicket(id, author, { status: 'in_progress', result: 'Preserved result' });
    if (review) {
      const call = (staffId: number, name: string, args: Record<string, unknown>) =>
        callTool({ h: company, staffId, home: company.context.home }, name, args);
      call(author, 'review_request', { ticket: id, packet: { prs: numbers.map(pr) } });
      const round = company.getReview(id);
      call(company.staff(round.reviewer).id, 'review_submit', {
        ticket: id, round: round.round, source_id: round.source_id, verdict: 'pass', summary: 'Passed', report: 'Reviewed.', findings: [],
      });
    } else company.signOffTicket(author, id, 'Small change', numbers.map(pr));
    return id;
  };
  return { owner, author, parent, ticket };
};

try {
  const { owner, author, parent, ticket } = seed(h);
  const second = seed(other);
  let now = Date.parse('2026-01-02T00:00:00Z');
  const advance = (millis = 5_000) => { now += millis; };
  const repositories = new Map([['example/project', { id: '42', base: 'main' }]]);
  const connection = { company: h.context.id, id: 'fixture', generation: 1, credentialRef: 'fake-only', repositories };
  const requests: Request[] = [];
  const merged = (n: number, sha = head, base = 'main'): Reply => ({
    status: 200, etag: '"merge"', body: {
      number: n, head: { sha }, base: { ref: base, repo: { id: 42 } },
      merged: true, merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: 'b'.repeat(40),
    },
  });
  let respond: PollerArgs[2] = async () => ({ status: 200, etag: '"closed"', body: { merged: false } });
  const read: PollerArgs[2] = request => {
    assert.equal(request.credentialRef, 'fake-only');
    requests.push(request);
    return respond(request);
  };
  const makePoller = () => new ForgeMergePoller(h, () => connection, read, () => now);
  const poller = makePoller();
  const landed = (id: number) => h.peekNotices(author).filter(n => n.entity_id === id && n.type === 'ticket.landed').length;
  const expectOpen = (id: number) => assert.equal(h.ticket(id).status, 'signed_off');

  const id = ticket([1, 2]);
  const otherId = second.ticket([1, 2]);
  assert.equal(id, otherId, 'two databases have overlapping local ticket IDs');
  assert.equal(h.completeFromForge(other.forgeLandingSnapshot(otherId)!, [], () => true), false);
  await new ForgeMergePoller(other, () => connection, read, () => now).poll([otherId]);
  assert.equal(requests.length, 0);
  await poller.poll([id, id]);
  await poller.poll([id]);
  assert.equal(requests.length, 2, 'duplicate candidates and early ticks make no additional requests');
  expectOpen(id);
  advance();
  respond = async ({ key, etag }) => {
    assert.equal(etag, '"closed"');
    return key.change === '1' ? merged(1) : { status: 304 };
  };
  await poller.poll([id]);
  expectOpen(id);
  advance();
  respond = async ({ key, etag }) => {
    assert.equal(etag, key.change === '1' ? '"merge"' : '"closed"');
    return key.change === '1' ? { status: 304 } : merged(2);
  };
  await poller.poll([id]);
  assert.equal(h.ticket(id).status, 'done');
  assert.equal(h.ticket(id).result, 'Preserved result');
  assert.ok(h.db.get<{ closed_at: string }>('SELECT closed_at FROM tickets WHERE id=?', id)?.closed_at);
  assert.equal(h.itemsOf('ticket', parent).find(item => item.sub_ticket_id === id)?.state, 'done');
  assert.equal(landed(id), 1);
  assert.equal(other.ticket(otherId).status, 'signed_off');
  const event = h.db.get<{ actor_id: number | null; payload: string }>(
    "SELECT actor_id,payload FROM events WHERE type='ticket.landed' AND entity_id=?", id)!;
  assert.equal(event.actor_id, null);
  assert.deepEqual(JSON.parse(event.payload).forge.merges.map((m: { head: string }) => m.head), [head, head]);
  await makePoller().poll([id]);
  assert.equal(landed(id), 1, 'restart after application does not land again');

  const reviewed = ticket([3], true);
  respond = async () => merged(3, 'c'.repeat(40));
  await makePoller().poll([reviewed]);
  expectOpen(reviewed);
  respond = async () => merged(3, head, 'other-base');
  await makePoller().poll([reviewed]);
  expectOpen(reviewed);
  let missingCache = true;
  respond = async ({ etag }) => {
    assert.equal(etag, undefined);
    if (missingCache) { missingCache = false; return { status: 304 }; }
    return merged(3);
  };
  await makePoller().poll([reviewed]);
  assert.equal(h.ticket(reviewed).status, 'done', 'a fresh poll recovers an already merged PR without an old cache');
  assert.equal(h.getReview(reviewed).result?.verdict, 'pass');
  assert.equal(landed(reviewed), 1);

  const resigned = ticket([4]);
  respond = async () => {
    h.updateTicket(resigned, author, { status: 'in_progress' });
    h.signOffTicket(author, resigned, 'New attestation', [pr(4)]);
    return merged(4);
  };
  await makePoller().poll([resigned]);
  expectOpen(resigned);
  const manual = ticket([5]);
  respond = async () => {
    h.updateTicket(manual, owner, { status: 'done' });
    return merged(5);
  };
  await makePoller().poll([manual]);
  assert.equal(landed(manual), 1);

  const limited = ticket([6]);
  const paused = makePoller();
  respond = async () => ({ status: 429, retryAt: now + 15_000 });
  await paused.poll([limited]);
  const before = requests.length;
  advance();
  await paused.poll([limited]);
  assert.equal(requests.length, before);
  const otherConnection = { ...connection, company: other.context.id };
  await new ForgeMergePoller(other, () => otherConnection, async ({ key }) => merged(Number(key.change)), () => now).poll([otherId]);
  assert.equal(other.ticket(otherId).status, 'done', 'backoff does not block another company');
  advance(10_000);
  respond = async () => { connection.generation++; return merged(6); };
  await paused.poll([limited]);
  expectOpen(limited);
  respond = async () => merged(6);
  await paused.poll([limited]);
  assert.equal(h.ticket(limited).status, 'done');
  assert.equal(landed(limited), 1);
  console.log('Forge merge fixtures passed');
} finally {
  h.db.raw.close();
  other.db.raw.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(otherHome, { recursive: true, force: true });
}
