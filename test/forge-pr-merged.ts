// PR merge notices end to end: ForgeScheduler → forge service transport → GithubForge against a simulated GitHub.
// A merge announces once to the linked tickets' owners and assignees and to watchers, whether GitHub or Serve merged it,
// and never completes a ticket unless its signed-off heads merged and its checklist is done.
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const home = disposableHome('harness-forge-pr-merged-');
process.env.HARNESS_HOME = home;
const tokens = disposableHome('harness-forge-pr-merged-tokens-');
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { ForgeScheduler } = await import('../src/forge-host.ts');
const { forgeServiceTransport } = await import('../src/forge-service.ts');
const { GithubForge } = await import('../src/github-forge.ts');
const { GithubTokenStore } = await import('../src/github-token-store.ts');
const { setVerifiedGithubToken, setProjectForgeRepository } = await import('../src/forge-config.ts');
const { recordPrMerge } = await import('../src/forge-pr-merged.ts');

const REPO = 'example/project';
const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`;
const SHA = (c: string) => c.repeat(40);
// Serve's clock and the database's timestamps agree, as in production.
let clock = Math.floor(Date.now() / 1000) * 1000;

interface Pull { state: 'open' | 'closed'; merged: boolean; head: string; merged_at?: string; merge_commit_sha?: string; merged_by?: { login: string } }

/** GitHub's pull request read, conditional on an ETag, and empty feedback lists. */
class FakeGithub {
  pulls = new Map<number, Pull>();
  /** PRs whose reads fail, as when Serve has not reached them yet. */
  failing = new Set<number>();
  fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const etag = new Headers(init?.headers).get('if-none-match');
    const reply = (body: unknown) => {
      const tag = '"' + createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 16) + '"';
      return etag === tag ? new Response(null, { status: 304 }) : new Response(JSON.stringify(body), { status: 200, headers: { etag: tag } });
    };
    if (url.pathname === '/repositories/42') return reply({ id: 42, full_name: REPO });
    let match = /^\/repos\/example\/project\/pulls\/(\d+)$/.exec(url.pathname);
    if (match) {
      if (this.failing.has(Number(match[1]))) return new Response('{}', { status: 502 });
      const n = Number(match[1]), pull = this.pulls.get(n) ?? { state: 'open', merged: false, head: SHA('a') };
      return reply({ number: n, state: pull.state, merged: pull.merged, merged_at: pull.merged_at ?? null, merge_commit_sha: pull.merge_commit_sha ?? null,
        merged_by: pull.merged_by ?? null, draft: false, head: { sha: pull.head }, base: { ref: 'main', repo: { id: 42 } } });
    }
    match = /^\/repos\/example\/project\/(issues|pulls)\/(\d+)\/(comments|reviews)$/.exec(url.pathname);
    if (match) return reply([]);
    return new Response('{}', { status: 404 });
  };
  open(n: number, head = SHA('a')) { this.pulls.set(n, { state: 'open', merged: false, head }); }
  merge(n: number, by = 'alice', commit = SHA('b'), at = clock) {
    const pull = this.pulls.get(n)!;
    // GitHub reports merge times to the whole second.
    this.pulls.set(n, { ...pull, state: 'closed', merged: true, merged_at: new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z'), merge_commit_sha: commit, merged_by: { login: by } });
  }
  close(n: number) { this.pulls.set(n, { ...this.pulls.get(n)!, state: 'closed', merged: false }); }
}

const github = new FakeGithub();
const h = new Harness();
let count = 0;
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
const ok = (name: string) => { count++; console.log('  ok - ' + name); };
try {
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  h.hire({ handle: 'owner', kind: 'human', position: 'manager' });
  h.hire({ handle: 'author', kind: 'agent', position: 'coder', manager: 'owner' });
  h.hire({ handle: 'watcher', kind: 'agent', position: 'coder', manager: 'owner' });
  h.hire({ handle: 'bystander', kind: 'agent', position: 'coder', manager: 'owner' });
  for (const handle of ['appwatch', 'webwatch', 'otherwatch', 'webevents']) h.hire({ handle, kind: 'agent', position: 'coder', manager: 'owner' });
  const owner = h.staff('owner').id, author = h.staff('author').id, watcher = h.staff('watcher').id, bystander = h.staff('bystander').id;
  h.defineProject({ by: owner, slug: 'app', name: 'App' });
  h.defineProject({ by: owner, slug: 'web', name: 'Web' });
  h.defineProject({ by: owner, slug: 'other', name: 'Other' });
  const ref = 'github-pat:' + randomUUID();
  const store = new GithubTokenStore(join(tokens, h.context.id));
  store.write(h.context.id, ref, 'github_pat_fixture');
  setVerifiedGithubToken(h, owner, { installation_id: 'install', credential_ref: ref, repositories: [{ name: REPO, id: '42', base: 'main' }] },
    { id: '7', login: 'octo', label: null });
  setProjectForgeRepository(h, owner, { project: 'app', account_id: 1, repository_id: '42', base: 'main' });
  setProjectForgeRepository(h, owner, { project: 'web', account_id: 1, repository_id: '42', base: 'main' });
  const forge = new GithubForge(h, undefined, github.fetch as typeof fetch, () => clock, store);
  const scheduler = new ForgeScheduler(h, forgeServiceTransport(h, forge), () => clock);
  const run = async () => { await scheduler.tick(); await scheduler.settled(); };
  const later = async (ms = 31_000) => { clock += ms; await run(); };
  // Sign-off pins whatever head GitHub reports now.
  // Ticket setup uses the simulated heads directly. This fixture runs the merge scheduler without the read queue.
  h.forgeHeadReader = () => undefined;
  h.prHeadReader = pr => ({ head: github.pulls.get(Number(pr.split('/').pop()))!.head, state: 'OPEN' });
  const call = (staffId: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId, home: h.context.home }, name, args);

  const ticket = (pr: number) => {
    github.open(pr);
    const id = h.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Change ' + pr, project: 'app' });
    h.updateTicket(id, author, { status: 'in_progress', result: 'Draft at ' + prUrl(pr) });
    return id;
  };
  const merges = (pr: number) => h.db.all<{ id: number; actor_id: number | null; entity_id: number; summary: string; payload: string }>(
    "SELECT id, actor_id, entity_id, summary, payload FROM events WHERE type='pr.merged' AND json_extract(payload, '$.pr')=? ORDER BY id", prUrl(pr));
  const told = (event: number) => h.db.all<{ staff_id: number; body: string }>('SELECT staff_id, body FROM notices WHERE event_id=? ORDER BY staff_id', event);
  const status = (id: number) => h.ticket(id).status;

  h.subscribe(watcher, 'event_type', 'pr.merged', 'app');

  // ── A PR merged on GitHub while its ticket is in review notifies without closing the ticket ──
  const reviewed = ticket(1);
  call(author, 'review_request', { ticket: reviewed, packet: { prs: [prUrl(1)] } });
  assert.equal(status(reviewed), 'review');
  await run();
  assert.equal(merges(1).length, 0, 'an open PR has no merge');
  github.merge(1, 'alice');
  await later();
  let [event] = merges(1);
  assert.ok(event, 'the observed merge is announced');
  assert.equal(event.actor_id, null);
  assert.equal(event.entity_id, reviewed);
  assert.match(event.summary, /pull\/1 was merged on GitHub by @alice at head aaaaaaaaaaaa\. The base branch main includes it as bbbbbbbbbbbb\. Linked: T-\d+ \(review\)\./);
  const payload = JSON.parse(event.payload);
  assert.deepEqual([payload.source, payload.head, payload.commit, payload.merged_by, payload.tickets, payload.delivery],
    ['github', SHA('a'), SHA('b'), 'alice', [reviewed], 'batched']);
  assert.deepEqual(told(event.id).map(row => row.staff_id).sort(), [owner, author, watcher].sort(), 'owner, assignee and the event watcher');
  assert.match(told(event.id)[0].body, /Ticket status is unchanged/);
  assert.equal(status(reviewed), 'review', 'the ticket stays in review');
  assert.ok(!h.db.get("SELECT 1 FROM events WHERE type='ticket.landed' AND entity_id=?", reviewed));
  ok('a PR merged on GitHub while its ticket is in review notifies the owner, assignee and watchers and leaves the ticket in review');

  // Later reads of the merged PR, even from fresh validators, do not announce it again.
  await later(11 * 60_000);
  h.db.run("UPDATE forge_pr_feedback_prs SET cursors='{}', due_at=0 WHERE pr_number=1");
  await later();
  assert.equal(merges(1).length, 1);
  assert.equal(recordPrMerge(h, { repoId: '42', number: 1, url: prUrl(1), head: SHA('a'), commit: SHA('b'), base: 'main' }, { actor: owner, confirmed: true }), undefined,
    'a later in-app record of the same merge emits nothing');
  assert.equal(merges(1).length, 1);
  ok('one merge is announced once across repeated observation and in-app confirmation');

  // ── A PR closed without merging announces nothing ──
  const closed = ticket(2);
  await later();
  github.close(2);
  await later();
  await later(11 * 60_000);
  assert.equal(merges(2).length, 0);
  assert.ok(!h.db.get("SELECT 1 FROM forge_pr_merges WHERE pr_number=2"));
  assert.equal(status(closed), 'in_progress');
  ok('a PR closed without merging emits no merge event');

  // A PR linked after it merged is recorded quietly.
  github.open(3);
  github.merge(3, 'alice', SHA('b'), Date.now() - 3_600_000);
  const late = h.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Late link', project: 'app' });
  h.updateTicket(late, author, { status: 'in_progress', result: 'Merged as ' + prUrl(3) });
  await later();
  assert.equal(merges(3).length, 0);
  assert.equal(h.db.get<{ event_id: number | null }>('SELECT event_id FROM forge_pr_merges WHERE pr_number=3')?.event_id, null);
  ok('a PR merged before it was linked is recorded without a notice');

  // Serve's confirmation of a merge an observer recorded quietly is announced, once.
  const confirm = { repoId: '42', number: 3, url: prUrl(3), head: SHA('a'), commit: SHA('b'), base: 'main' };
  const confirmed = recordPrMerge(h, confirm, { actor: owner, confirmed: true, tickets: [late], summary: '@owner merged ' + prUrl(3) + '.' });
  assert.ok(confirmed, 'an authoritative merge is announced after a quiet observation');
  assert.deepEqual(told(confirmed!).map(row => row.staff_id).sort(), [author, watcher].sort());
  assert.equal(recordPrMerge(h, confirm, { actor: owner, confirmed: true }), undefined);
  await later(11 * 60_000);
  assert.equal(merges(3).length, 1);
  ok('Serve confirms a quietly observed merge with one event');

  // A linked PR that merges before Serve first reads it is still announced.
  const missed = ticket(9);
  github.failing.add(9);
  await later();
  assert.ok(h.db.get('SELECT 1 FROM forge_pr_watched WHERE pr_number=9'), 'watching started before the first read');
  assert.ok(!h.db.get('SELECT 1 FROM forge_pr_feedback_prs WHERE pr_number=9'), 'the PR has not been read');
  github.merge(9);
  github.failing.delete(9);
  await later();
  assert.equal(merges(9).length, 1, 'the merge after linking is announced on the first read');
  assert.ok(told(merges(9)[0].id).some(row => row.staff_id === author));
  assert.equal(status(missed), 'in_progress');

  const referenced = h.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Referenced', project: 'app' });
  h.updateTicket(referenced, author, { status: 'in_progress' });
  github.open(10);
  h.saveCodeRef(referenced, author, { repo_url: 'https://github.com/' + REPO, branch: 'refs/heads/topic', pr_url: prUrl(10), title: 'Topic' });
  clock += 31_000;
  github.merge(10);
  await run();
  assert.equal(merges(10).length, 1, 'a code reference made before the merge proves the link');

  // A result link written before the merge proves the link even when no observer has run yet.
  github.open(13);
  const written = h.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Result link', project: 'app' });
  h.updateTicket(written, author, { status: 'in_progress', result: 'Draft at ' + prUrl(13) });
  await pause();
  github.merge(13, 'alice', SHA('b'), Date.now());
  assert.ok(!h.db.get('SELECT 1 FROM forge_pr_watched WHERE pr_number=13'), 'no observer has seen the PR');
  clock += 31_000;
  await run();
  assert.equal(merges(13).length, 1, 'the result link predates the merge');

  // A merge GitHub reports in the same second as the link counts as after it.
  github.open(14);
  const sameSecond = h.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Same second', project: 'app' });
  h.updateTicket(sameSecond, author, { status: 'in_progress', result: 'Draft at ' + prUrl(14) });
  const linkedAt = Date.parse(h.db.get<{ linked_at: string }>('SELECT linked_at FROM ticket_result_prs WHERE ticket_id=?', sameSecond)!.linked_at);
  github.merge(14, 'alice', SHA('b'), linkedAt);
  assert.ok(Date.parse(github.pulls.get(14)!.merged_at!) <= linkedAt, 'GitHub\'s whole-second time can read as before the link');
  clock += 31_000;
  await run();
  assert.equal(merges(14).length, 1, 'the same second is not proof the merge came first');

  // Serve having read the PR open settles the order, whatever the times say.
  const seenOpen = ticket(15);
  await later();
  github.merge(15, 'alice', SHA('b'), Date.now() - 3_600_000);
  await later();
  assert.equal(merges(15).length, 1, 'a PR Serve read open merged after it was linked');
  ok('a linked PR merged before Serve first reads it is announced');

  // A review packet naming a PR with a longer number is no evidence for this one.
  github.open(120);
  github.open(12);
  const prefixed = h.createTicket({ by: owner, owner: 'owner', assignee: 'author', title: 'Prefix', project: 'app' });
  h.updateTicket(prefixed, author, { status: 'in_progress' });
  call(author, 'review_request', { ticket: prefixed, packet: { prs: [prUrl(120)] } });
  // The review an hour ago, the merge half an hour ago, the result link now.
  h.db.run('UPDATE review_rounds SET created_at=? WHERE ticket_id=?', new Date(Date.now() - 3_600_000).toISOString(), prefixed);
  github.merge(12, 'alice', SHA('b'), Date.now() - 1_800_000);
  h.updateTicket(prefixed, author, { result: 'Also ' + prUrl(12) });
  clock += 31_000;
  await run();
  assert.equal(merges(12).length, 0, 'the merge preceded every link to this PR');
  assert.equal(h.db.get<{ event_id: number | null }>('SELECT event_id FROM forge_pr_merges WHERE pr_number=12')?.event_id, null);
  ok('only exact PR links in review packets count as link evidence');

  // ── An in-app merge, then the observer seeing it, makes one event that also reaches ticket stakeholders ──
  const inApp = ticket(4);
  await later();
  const manual = recordPrMerge(h, { repoId: '42', number: 4, url: prUrl(4), head: SHA('a'), commit: SHA('c'), base: 'main' },
    { actor: owner, confirmed: true, tickets: [inApp], project: h.ticket(inApp).project_id, summary: '@owner merged ' + prUrl(4) + '.' });
  assert.ok(manual);
  assert.deepEqual(told(manual!).map(row => row.staff_id).sort(), [author, watcher].sort(), 'the merger is not told of their own merge');
  assert.equal(JSON.parse(merges(4)[0].payload).source, 'serve');
  assert.ok(h.db.get("SELECT 1 FROM ticket_log WHERE ticket_id=? AND body LIKE '@owner merged%'", inApp), 'the ticket log records who merged');
  github.merge(4, 'owner', SHA('c'));
  await later();
  assert.equal(merges(4).length, 1, 'observation of the in-app merge adds nothing');
  assert.equal(status(inApp), 'in_progress');
  ok('Serve\'s merge and its later observation make one event, to the ticket\'s owner and assignee and watchers');

  // ── Signed-off tickets: auto-close still needs the signed-off heads merged and the checklist done ──
  const landed = ticket(5);
  h.signOffTicket(author, landed, 'Small change', [prUrl(5)]);
  assert.equal(status(landed), 'signed_off');
  await later();
  github.merge(5);
  await later();
  assert.equal(merges(5).length, 1, 'the merge poller announces before completing');
  assert.equal(status(landed), 'done', 'the signed-off head merged and nothing is open');
  assert.deepEqual(JSON.parse(merges(5)[0].payload).tickets, [landed]);
  await later(11 * 60_000);
  assert.equal(merges(5).length, 1);

  const moved = ticket(6);
  h.signOffTicket(author, moved, 'Small change', [prUrl(6)]);
  await later();
  github.pulls.set(6, { ...github.pulls.get(6)!, head: SHA('d') });
  github.merge(6);
  await later();
  assert.equal(merges(6).length, 1, 'a merge at another head is still a merge');
  assert.equal(status(moved), 'signed_off', 'a head other than the signed-off one never completes the ticket');

  const unfinished = ticket(7);
  h.signOffTicket(author, unfinished, 'Small change', [prUrl(7)]);
  h.addItem({ on: 'T-' + unfinished, by: owner, kind: 'checklist', text: 'Verify on Serve', reason: 'Needs a live check' });
  await later();
  github.merge(7);
  await later();
  assert.equal(merges(7).length, 1);
  assert.equal(status(unfinished), 'signed_off', 'an open checklist item keeps the ticket open');
  assert.ok(!told(merges(7)[0].id).some(row => row.staff_id === bystander), 'unrelated staff are not told');
  ok('a signed-off ticket completes only from its signed-off heads with its checklist done; every merge still notifies');

  // ── One event reaches the watchers of every project whose tickets link the PR ──
  const [appwatch, webwatch, otherwatch, webevents] = ['appwatch', 'webwatch', 'otherwatch', 'webevents'].map(handle => h.staff(handle).id);
  h.subscribe(appwatch, 'project', 'app');
  h.subscribe(webwatch, 'project', 'web');
  h.subscribe(otherwatch, 'project', 'other');
  h.subscribe(webevents, 'event_type', 'pr.merged', 'web');
  const appSide = ticket(11);
  const webSide = h.createTicket({ by: owner, owner: 'owner', assignee: 'bystander', title: 'Web side', project: 'web' });
  h.updateTicket(webSide, bystander, { status: 'in_progress', result: 'Shares ' + prUrl(11) });
  await later();
  github.merge(11);
  await later();
  const shared = merges(11);
  assert.equal(shared.length, 1, 'one event for the PR');
  assert.deepEqual(JSON.parse(shared[0].payload).tickets, [appSide, webSide]);
  assert.deepEqual(JSON.parse(shared[0].payload).projects, [h.ticket(appSide).project_id, h.ticket(webSide).project_id]);
  assert.deepEqual(told(shared[0].id).map(row => row.staff_id).sort((a, b) => a - b),
    [owner, author, watcher, bystander, appwatch, webwatch, webevents].sort((a, b) => a - b), 'both projects\' watchers and both tickets\' people');
  assert.ok(!told(shared[0].id).some(row => row.staff_id === otherwatch), 'an unrelated project\'s watcher is not told');
  ok('a PR linked from two projects makes one event for both projects\' watchers');

  console.log(`forge PR merge notices: ${count} checks passed`);
} finally {
  h.db.raw.close();
  rmSync(tokens, { recursive: true, force: true });
}
