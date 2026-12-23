// Review requests, trivial rebases and author sign-offs pin PR heads of a linked repository through the company forge
// account, with no gh credentials on the caller's side: the MCP wait that in-process Claude and the stdio server share,
// failures and closed PRs that leave the ticket and review state untouched, and gh kept for
// repositories with no forge link.
import './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { setProjectForgeRepository, setVerifiedGithubToken } from '../src/forge-config.ts';
import { ForgeArtifacts } from '../src/forge-artifacts.ts';
import { GithubArtifacts } from '../src/github-artifacts.ts';
import { GithubForge } from '../src/github-forge.ts';
import { GithubTokenStore } from '../src/github-token-store.ts';
import { Harness } from '../src/harness.ts';
import { McpHeadCalls, callTool, callToolContentWaiting } from '../src/tools.ts';
import { disposableHome } from './fixtures/disposable-home.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = realpathSync.native(disposableHome('pr-head-forge-'));
let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);
const SHA = (c: string) => c.repeat(40);
const REPO = { name: 'acme/app', id: 101 }, TOKEN = 'github_pat_fixture0token0never0persisted';
const PR = (n: number) => `https://github.com/${REPO.name}/pull/${n}`;

// GitHub: pull 7 and 8 are open, 9 is merged; status forces a refusal on every pull read.
const pulls = new Map<number, { sha: string; state: 'open' | 'closed'; merged?: boolean }>([
  [7, { sha: SHA('a'), state: 'open' }], [8, { sha: SHA('d'), state: 'open' }], [9, { sha: SHA('e'), state: 'closed', merged: true }]]);
let status: number | undefined;
let hold: Promise<void> | undefined;
const pullReads: { pr: string; auth: string | null }[] = [];
const fetchGithub = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input)), auth = new Headers(init?.headers).get('authorization');
  assert.equal(url.origin, 'https://api.github.com');
  assert.equal(auth, 'Bearer ' + TOKEN);
  if (url.pathname === '/repositories/' + REPO.id) return Response.json({ id: REPO.id, full_name: REPO.name });
  const m = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(url.pathname);
  if (m) {
    pullReads.push({ pr: m[1], auth });
    await hold;
    if (status) return Response.json({ message: 'no' }, { status });
    const pull = pulls.get(Number(m[1]));
    if (!pull) return Response.json({ message: 'Not Found' }, { status: 404 });
    return Response.json({ number: Number(m[1]), state: pull.state, merged_at: pull.merged ? '2026-12-01T00:00:00Z' : null,
      head: { sha: pull.sha, ref: 'feature' }, base: { ref: 'master', repo: { id: REPO.id } } });
  }
  return Response.json({ message: 'Not Found' }, { status: 404 });
};

// A company upgraded with pending artifact reads must keep those operations and accept the new read kind.
const context = new CompanyContext(join(root, 'company'), 'company');
const old = new Harness(new DB(context));
const by = old.hire({ handle: 'operator', kind: 'human' }).id;
old.defineProject({ by, slug: 'legacy', name: 'Legacy' });
const schema = old.db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='forge_artifact_ops'")!.sql;
old.db.raw.exec('DROP TABLE forge_artifact_ops; ' + schema.replace(",'head'", ''));
old.db.run(`INSERT INTO forge_artifact_ops (op,staff_id,project_id,account_id,repo_id,created_at)
  SELECT 'runs',?,id,1,'101',datetime('now') FROM projects WHERE slug='legacy'`, by);
old.db.raw.close();
const h = new Harness(new DB(context));
assert.ok(h.db.get("SELECT 1 FROM forge_artifact_ops WHERE op='runs' AND state='pending' AND staff_id=?", by));
h.db.run("DELETE FROM forge_artifact_ops WHERE op='runs'");
ok('upgrading preserves queued artifact reads');
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
const owner = h.hire({ handle: 'owner', kind: 'human', position: 'manager' }).id;
h.defineProject({ by: owner, slug: 'app', name: 'App' });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', project: 'app' });
const coder = h.hire({ handle: 'coder', kind: 'agent', position: 'coder', manager: 'owner' }).id;
const store = new GithubTokenStore(join(root, 'tokens')), ref = 'github-pat:' + randomUUID();
store.write('company', ref, TOKEN);
const account = setVerifiedGithubToken(h, owner, { installation_id: randomUUID(), credential_ref: ref,
  repositories: [{ name: REPO.name, id: String(REPO.id), base: 'master' }] }, { id: '5', login: 'octo', label: null }).accounts[0];
setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: String(REPO.id), base: 'master', access: 'read_only' });
const artifacts = new ForgeArtifacts(h, new GithubArtifacts(new GithubForge(h, undefined, fetchGithub as typeof fetch, Date.now, store), fetchGithub as typeof fetch));

// The caller has no gh credentials: any gh read fails as it did for Claude workers, unless a test allows it.
let ghReads = 0, ghAnswer: { head: string; state: 'OPEN' } | undefined;
h.prHeadReader = () => {
  ghReads++;
  if (ghAnswer) return ghAnswer;
  throw new Error('gh pr view failed: Try authenticating with: gh auth login');
};
// The Host, running beside the tool call as it does in Serve.
let hosting = true, manual = false;
const host = (async () => { while (hosting) await ((manual ? undefined : artifacts.tick()) ?? new Promise(resolve => setTimeout(resolve, 10))); })();
const mcp = async (by: number, name: string, args: Record<string, unknown>) =>
  (await callToolContentWaiting({ h, staffId: by }, name, args, 5000, 20)).map(part => part.type === 'text' ? part.text : '').join('');
const plain = (by: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId: by }, name, args);
const ticket = (title: string) => {
  const id = h.createTicket({ by: owner, owner: 'owner', assignee: 'coder', title, project: 'app' });
  h.updateTicket(id, coder, { status: 'in_progress' });
  return id;
};
const empty = () => assert.equal(h.db.get("SELECT 1 FROM forge_artifact_ops WHERE op='head'"), undefined, 'no private reads left');
const state = (id: number) => JSON.stringify([h.ticket(id).status, ...['events', 'review_rounds', 'items', 'notices']
  .map(t => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${t}`)!.n)]);

try {
  const reviewed = ticket('Reviewed change');
  const text = await mcp(coder, 'review_request', { ticket: reviewed, packet: { prs: [PR(7)] } });
  assert.match(text, /Review round 1/, text);
  const round = h.getReview(reviewed);
  assert.deepEqual(round.heads, [{ pr: PR(7), head: SHA('a') }]);
  assert.equal(ghReads, 0, 'gh is never asked for a linked repository');
  assert.deepEqual(pullReads.map(read => read.pr), ['7'], 'read once, with the company token');
  assert.ok(!h.db.get("SELECT 1 FROM forge_artifact_ops WHERE op='head'"), 'each read is used once');
  ok('an MCP review_request pins the PR head through the company forge account with no gh credentials');

  const reviewer = h.staff(round.reviewer.slice(1)).id;
  plain(reviewer, 'review_submit', { ticket: reviewed, round: 1, source_id: round.source_id, verdict: 'pass', summary: 'Fine', findings: [], report: 'Read diff' });
  pulls.get(7)!.sha = SHA('b');
  const rebased = JSON.parse(await mcp(coder, 'review_rebase', { ticket: reviewed, note: 'clean rebase' }));
  assert.deepEqual(rebased.moved, [{ pr: PR(7), from: SHA('a'), to: SHA('b') }]);
  ok('an MCP review_rebase reads the new head through the company forge account');

  const signed = ticket('Signed change');
  const before = state(signed);
  h.updateTicket(signed, coder, { result: PR(8) });
  await mcp(coder, 'ticket_sign_off', { ticket: signed, reason: 'Small' });
  assert.equal(h.ticket(signed).status, 'signed_off');
  assert.deepEqual(h.ticketSignOff(signed)?.heads, [{ pr: PR(8), head: SHA('d') }]);
  assert.notEqual(state(signed), before);
  assert.equal(ghReads, 0);
  ok('sign-off reads links from the result through the company forge account');

  const failing = ticket('Failing read');
  const untouched = state(failing);
  status = 403;
  await assert.rejects(mcp(coder, 'review_request', { ticket: failing, packet: { prs: [PR(8)] } }),
    /Could not read the head of .*pull\/8 through the company forge account: GitHub denied access \(403\)\. Check that the company's forge account has Pull requests: Read.*Nothing was recorded/);
  await assert.rejects(mcp(coder, 'ticket_sign_off', { ticket: failing, reason: 'Small', prs: [PR(8)] }), /GitHub denied access/);
  await assert.rejects(mcp(coder, 'review_rebase', { ticket: reviewed, note: 'clean' }), /GitHub denied access/);
  assert.deepEqual(h.getReview(reviewed).current_heads, [{ pr: PR(7), head: SHA('b') }]);
  empty();
  status = undefined;
  assert.equal(state(failing), untouched, 'no ticket, review, item or event change, no notices');
  await assert.rejects(mcp(coder, 'review_request', { ticket: failing, packet: { prs: [PR(7), PR(9)] } }), /pull\/9 is merged; review requires an open PR/);
  empty();
  assert.equal(state(failing), untouched);
  assert.equal(ghReads, 0);
  ok('a refused forge read or a merged PR fails with a clear reason and changes nothing');

  pulls.get(8)!.sha = 'abc';
  await assert.rejects(mcp(coder, 'ticket_sign_off', { ticket: failing, reason: 'Small', prs: [PR(8)] }), /unreadable/);
  pulls.get(8)!.sha = SHA('d');
  const args = { ticket: failing, packet: { prs: [PR(8)] } };
  await assert.rejects(callToolContentWaiting({ h, staffId: coder }, 'review_request', args, 0), /Timed out/);
  empty();
  await assert.rejects(callToolContentWaiting({ h, staffId: coder, checkAccess: () => { throw new Error('revoked'); } },
    'review_request', args, undefined, 1), /revoked/);
  empty();
  assert.equal(state(failing), untouched);
  ok('timeouts and revoked calls retire their private reads without recording a review');

  // Drive the real two-slot runner one wave at a time. Each pair takes 29 simulated seconds, within the per-read limit.
  manual = true;
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    // A late response must not complete a retry that reused the abandoned operation's SQLite row ID.
    let release!: () => void;
    hold = new Promise<void>(resolve => { release = resolve; });
    const first = callToolContentWaiting({ h, staffId: coder }, 'review_request', args, 10, 1);
    const late = artifacts.tick();
    clock += 20;
    await assert.rejects(first, /Timed out/);
    empty();
    assert.equal(state(failing), untouched);
    const retry = callToolContentWaiting({ h, staffId: coder }, 'review_request', args, 10, 1);
    release();
    await late;
    hold = undefined;
    assert.ok(h.db.get("SELECT 1 FROM forge_artifact_ops WHERE op='head' AND state='pending'"));
    clock += 20;
    await assert.rejects(retry, /Timed out/);
    empty();
    assert.equal(state(failing), untouched);
    ok('a late answer cannot supply the head of a retried call');

    const batch = ticket('Twenty linked PRs');
    const prs = Array.from({ length: 20 }, (_, i) => {
      pulls.set(100 + i, { sha: SHA('a'), state: 'open' });
      return PR(100 + i);
    });
    const start = pullReads.length;
    const heads = new McpHeadCalls();
    const resume = () => callToolContentWaiting({ h, staffId: coder, heads }, 'review_request', { ticket: batch, packet: { prs } }, undefined, 1);
    for (let wave = 1; wave <= 10; wave++) {
      const result = resume();
      await artifacts.tick();
      clock += 29_000;
      assert.equal(pullReads.length - start, 2 * wave);
      const [reply] = await result;
      assert.ok(reply.type === 'text');
      if (wave < 10) {
        assert.equal(JSON.parse(reply.text).status, 'pending');
        assert.equal(h.ticket(batch).status, 'in_progress');
      }
    }
    assert.deepEqual(h.getReview(batch).heads, prs.map(pr => ({ pr, head: SHA('a') })));
    empty();
    ok('the largest review packet completes ten waves on the default budget, with one read per PR');

    // No polling while paused. Even if the reads finish, a cancelled continuation cannot record their heads.
    const cancel = new AbortController();
    const continueReview = () => callToolContentWaiting({ h, staffId: coder, heads, signal: cancel.signal }, 'review_request', args, undefined, 1);
    const paused = continueReview();
    clock += 13_000;
    await paused;
    await artifacts.tick();
    const resumed = continueReview();
    cancel.abort();
    await assert.rejects(resumed, /abort/i);
    empty();
    assert.equal(h.ticket(failing).status, 'in_progress');
    ok('MCP cancellation retires a resumed batch even when its reads are ready');

    // Simulate a caller exiting after the first wave, leaving both ready and pending operations.
    const abandoned = ticket('Abandoned review');
    const beforeExit = state(abandoned);
    h.reviewRequest(coder, abandoned, undefined, { prs: prs.slice(0, 3) });
    await artifacts.tick();
    const afterExit = pullReads.length;
    clock += 15 * 60_000;
    await artifacts.tick();
    empty();
    assert.equal(pullReads.length, afterExit);
    assert.equal(state(abandoned), beforeExit);
    ok('the Host expires abandoned reads in all states before scheduling more work');
  } finally {
    Date.now = realNow;
    manual = false;
  }
  const controller = new AbortController();
  const cancelled = callToolContentWaiting({ h, staffId: coder, signal: controller.signal, heads: new McpHeadCalls() },
    'review_request', args);
  controller.abort();
  await assert.rejects(cancelled, /abort/i);
  empty();
  assert.equal(h.ticket(failing).status, 'in_progress');
  const request = mcp(coder, 'review_request', args);
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: String(REPO.id), base: 'next' });
  await assert.rejects(request, /forge link .* changed/);
  empty();
  h.db.run("UPDATE forge_accounts SET state='disconnected', credential_ref=NULL");
  await assert.rejects(mcp(coder, 'review_request', args), /connected company forge account/);
  assert.equal(h.ticket(failing).status, 'in_progress');
  assert.equal(h.db.get('SELECT 1 FROM review_rounds WHERE ticket_id=?', failing), undefined);
  assert.equal(ghReads, 0);
  ok('short SHAs, timeout, a changed link and a disconnected account never open a review or fall back to gh');

  ghAnswer = { head: SHA('c'), state: 'OPEN' };
  const legacy = ticket('Unlinked repository');
  await mcp(coder, 'review_request', { ticket: legacy, packet: { prs: ['https://github.com/other/repo/pull/1'] } });
  assert.deepEqual(h.getReview(legacy).heads, [{ pr: 'https://github.com/other/repo/pull/1', head: SHA('c') }]);
  assert.equal(ghReads, 1, 'a repository with no forge link is still read through gh');
  assert.ok(!pullReads.some(read => read.pr === '1'));
  ok('PRs in repositories with no forge link keep the gh read');
} finally {
  hosting = false;
  await host;
  await artifacts.stop();
  h.db.raw.close();
}
console.log(`pr-head-forge: ${count} passed`);
