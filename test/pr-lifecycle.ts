import { seedModelCatalog } from './fixtures/model-catalog.ts';
// T-247: PASS marks the reviewed PR ready, a new round returns it to draft, and an open PR too far behind master nudges its
// author once per crossing. The host's gh is faked: no network, no model calls.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'harness-pr-lifecycle-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { PrLifecycle, PR_ACTION_ATTEMPTS } = await import('../src/pr-lifecycle.ts');
const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
h.hire({ handle: 'coder', kind: 'agent', position: 'coder', manager: 'boss' });
const boss = h.staff('boss').id, coder = h.staff('coder').id;
const call = (by: number, name: string, args: Record<string, unknown>) => callTool({ h, staffId: by, home: dir }, name, args);
const PR = 'https://github.com/acme/widgets/pull/7';
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);

// The fake GitHub: one PR's state, and the behind_by count the compare API reports.
const pr = { state: 'OPEN', isDraft: true, head: A, behind: 0 };
const ghCalls: string[][] = [];
let ghFails = 0, failUndo = false;
h.prHeadReader = () => ({ head: pr.head, state: pr.state as 'OPEN' });
// hold(): the next matching gh call waits (as a slow network call would) until released or aborted, so races are deterministic.
let gate: { when: (a: string[]) => boolean; reached: () => void; release: Promise<void> } | undefined;
const hold = (when: (a: string[]) => boolean) => {
  let reached!: () => void, release!: () => void;
  const atGate = new Promise<void>(r => { reached = r; });
  gate = { when, reached, release: new Promise<void>(r => { release = r; }) };
  return { atGate, release };
};
const gh = async (args: string[], signal?: AbortSignal) => {
  ghCalls.push(args);
  if (gate?.when(args)) {
    const g = gate; gate = undefined; g.reached();
    await Promise.race([g.release, new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))]);
  }
  if (signal?.aborted) throw new Error('aborted');
  if (ghFails > 0) { ghFails--; throw new Error('HTTP 401: Bad credentials'); }
  if (failUndo && args.includes('--undo')) throw new Error('HTTP 502');
  if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: pr.state, isDraft: pr.isDraft, headRefOid: pr.head });
  if (args[0] === 'pr' && args[1] === 'ready') { pr.isDraft = args.includes('--undo'); return ''; }
  if (args[0] === 'api' && args[1] === 'repos/acme/widgets/pulls/7') return JSON.stringify({ state: pr.state.toLowerCase(), sha: pr.head, branch: 'master' });
  if (args[0] === 'api' && args[1] === `repos/acme/widgets/compare/master...${pr.head}`) return `${pr.behind}\n`;
  throw new Error(`unexpected gh ${args.join(' ')}`);
};
// Ahead of real time: actions are queued with the real clock and must be due.
let clock = Date.now() + 3_600_000;
const lifecycle = new PrLifecycle(h, { gh, now: () => clock, log: () => {}, behindEveryMs: 1e12, retryMs: 1000 });
const mutations = () => ghCalls.filter(a => a[1] === 'ready').map(a => a.join(' '));
const log = (t: number) => call(boss, 'ticket_get', { ticket: `T-${t}`, log: 30 });
const noticesOf = (type: string) => h.db.all<{ staff_id: number; urgent: number }>(
  `SELECT n.staff_id, n.urgent FROM notices n JOIN events e ON e.id=n.event_id WHERE e.type=?`, type);
let n = 0;
const ok = (name: string) => console.log(`ok pr-lifecycle ${++n} - ${name}`);
try {
  call(boss, 'ticket_create', { title: 'widgets', assignee: 'coder' });
  const t = h.db.get<{ id: number }>(`SELECT id FROM tickets WHERE title='widgets'`)!.id, ref = `T-${t}`;

  // Round 1 on a draft PR: the queued "back to draft" finds it already a draft and changes nothing.
  call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] } });
  const r1 = h.getReview(t), reviewer = h.staff(r1.reviewer.slice(1)).id;
  await lifecycle.tick();
  assert.deepEqual(mutations(), []);
  assert.equal(h.db.get<{ state: string; detail: string }>(`SELECT state,detail FROM pr_actions WHERE action='draft'`)!.detail, 'Already a draft.');
  ok('a round on a PR that is already a draft makes no GitHub change');

  // PASS → the host marks it ready, logged quietly on the ticket; the reviewer runs nothing.
  call(reviewer, 'review_submit', { ticket: ref, round: 1, source_id: r1.source_id, verdict: 'pass', summary: 'fine', findings: [], report: 'ok' });
  assert.equal(h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM pr_actions WHERE action='ready' AND state='pending'`)!.n, 1);
  await lifecycle.tick();
  assert.deepEqual(mutations(), [`pr ready ${PR}`]); assert.equal(pr.isDraft, false);
  assert.match(log(t), /Host marked .*pull\/7 ready for merge: round 1 PASS covers head aaaaaaaaaaaa/);
  assert.deepEqual(noticesOf('pr.ready'), []);
  ok('PASS on a pinned round: the host marks the PR ready, as a quiet ticket event');

  // A new round on the ready PR returns it to draft.
  pr.head = B;
  call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] }, note: 'resolved a conflict' });
  await lifecycle.tick();
  assert.deepEqual(mutations().slice(-1), [`pr ready ${PR} --undo`]); assert.equal(pr.isDraft, true);
  assert.match(log(t), /Host returned .*pull\/7 to draft for review round 2/);
  ok('a new non-trivial round returns a ready PR to draft');

  // PASS on round 2, but the head moved before the host acted: held, shown on the ticket, verdict untouched.
  const r2 = h.getReview(t);
  call(reviewer, 'review_submit', { ticket: ref, round: 2, source_id: r2.source_id, verdict: 'pass', summary: 'fine', findings: [], report: 'ok' });
  pr.head = C;
  const before = mutations().length;
  await lifecycle.tick();
  assert.equal(mutations().length, before); assert.equal(pr.isDraft, true);
  assert.match(log(t), /not marked ready: its head cccccccccccc moved since the round 2 PASS \(bbbbbbbbbbbb\)/);
  assert.equal(h.itemsOf('ticket', t).find(i => i.id === r2.check)!.state, 'done');
  ok('a head that moved since the PASS is not marked ready; the ticket says why and the PASS stands');

  // The author records the trivial rebase: the PASS covers the new head, and the host marks it ready.
  call(coder, 'review_rebase', { ticket: ref, note: 'clean rebase' });
  await lifecycle.tick();
  assert.deepEqual(mutations().slice(-1), [`pr ready ${PR}`]); assert.equal(pr.isDraft, false);
  assert.match(log(t), /round 2 PASS covers head cccccccccccc/);
  ok('review_rebase after a trivial rebase lets the host mark the new head ready');

  // gh failures: retried, then shown on the ticket; the verdict is never blocked or changed.
  call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] }, note: 'one more change' });
  await lifecycle.tick();   // back to draft
  const r3 = h.getReview(t);
  call(reviewer, 'review_submit', { ticket: ref, round: 3, source_id: r3.source_id, verdict: 'pass', summary: 'fine', findings: [], report: 'ok' });
  ghFails = 99;
  for (let i = 0; i < PR_ACTION_ATTEMPTS; i++) { await lifecycle.tick(); clock += 60_000; }
  ghFails = 0;
  const failed = h.db.get<{ state: string; attempts: number }>(`SELECT state,attempts FROM pr_actions ORDER BY id DESC LIMIT 1`)!;
  assert.deepEqual({ ...failed }, { state: 'failed', attempts: PR_ACTION_ATTEMPTS });
  assert.match(log(t), /Host could not mark .*pull\/7 ready .*Bad credentials\. The review verdict stands/);
  assert.equal(h.getReview(t).result!.verdict, 'pass'); assert.equal(pr.isDraft, true);
  ok('gh failure is retried, then shown on the ticket; the verdict stands');

  // A newer action replaces a pending one on the same PR.
  pr.isDraft = false;
  h.db.run(`INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,'ready',?,?,?,?)`,
    t, PR, r3.request_event_id, reviewer, new Date(clock).toISOString(), new Date(clock).toISOString());
  call(coder, 'review_request', { ticket: ref, packet: { prs: [PR] }, note: 'rework' });
  assert.equal(h.db.get<{ state: string }>(`SELECT state FROM pr_actions WHERE action='ready' ORDER BY id DESC LIMIT 1`)!.state, 'skipped');
  await lifecycle.tick();
  assert.equal(pr.isDraft, true);
  ok('a later review action replaces a pending one on the same PR');

  // Closed PRs are left alone.
  const r4 = h.getReview(t);
  call(reviewer, 'review_submit', { ticket: ref, round: 4, source_id: r4.source_id, verdict: 'pass', summary: 'fine', findings: [], report: 'ok' });
  pr.state = 'MERGED';
  const m = mutations().length;
  await lifecycle.tick();
  assert.equal(mutations().length, m);
  assert.match(h.db.get<{ detail: string }>(`SELECT detail FROM pr_actions ORDER BY id DESC LIMIT 1`)!.detail, /merged/);
  pr.state = 'OPEN';
  ok('a merged or closed PR is skipped');

  // ── Races (review round 1, P1): the review moves on, or the head moves, while GitHub is being read or changed. ──
  const race = new PrLifecycle(h, { gh, now: () => clock, log: () => {}, behindEveryMs: 1e12, retryMs: 1000 });
  const passRound = (t: number) => {
    const r = h.getReview(t);
    call(h.staff(r.reviewer.slice(1)).id, 'review_submit', { ticket: `T-${t}`, round: r.round, source_id: r.source_id, verdict: 'pass', summary: 'fine', findings: [], report: 'ok' });
  };
  const lastRow = () => h.db.get<{ action: string; state: string; detail: string; attempts: number }>(`SELECT action,state,detail,attempts FROM pr_actions WHERE action='ready' ORDER BY id DESC LIMIT 1`)!;
  pr.state = 'OPEN'; pr.isDraft = true; pr.head = A;
  call(boss, 'ticket_create', { title: 'races', assignee: 'coder' });
  const rt = h.db.get<{ id: number }>(`SELECT id FROM tickets WHERE title='races'`)!.id, rref = `T-${rt}`;
  call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] } });
  await race.tick();   // round 1 draft: already a draft
  passRound(rt);

  // (a) A new round arrives while the ready action is reading the PR: it must not mark ready.
  let held = hold(a => a[1] === 'view');
  let pass = race.tick();
  await held.atGate;
  call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'more work' });
  let m0 = mutations().length;
  held.release(); await pass;
  assert.deepEqual(mutations().slice(m0), []); assert.equal(pr.isDraft, true);
  assert.deepEqual({ ...lastRow() }, { action: 'ready', state: 'skipped', detail: 'Replaced by a later review action.', attempts: 0 });
  ok('a new round during the ready read: the PR is never marked ready');

  // (b) A new round arrives while gh pr ready runs: the host reverts at once and records why.
  passRound(rt);
  held = hold(a => a[1] === 'ready' && !a.includes('--undo'));
  pass = race.tick();
  await held.atGate;
  call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'even more work' });
  held.release(); await pass;
  assert.equal(pr.isDraft, true);
  assert.deepEqual(mutations().slice(-2), [`pr ready ${PR}`, `pr ready ${PR} --undo`]);
  assert.match(log(rt), /Host returned .*pull\/7 to draft right after marking it ready: a later review round replaced this one/);
  assert.equal(h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM pr_actions WHERE state='pending'`)!.n, 0);
  ok('a new round during gh pr ready: reverted to draft, recorded on the ticket');

  // (c) A push lands while gh pr ready runs: an unreviewed head is not left looking approved.
  passRound(rt);
  held = hold(a => a[1] === 'ready' && !a.includes('--undo'));
  pass = race.tick();
  await held.atGate;
  pr.head = B;
  held.release(); await pass;
  assert.equal(pr.isDraft, true);
  assert.match(log(rt), /Host returned .*pull\/7 to draft right after marking it ready: its head moved to bbbbbbbbbbbb/);
  assert.equal(h.getReview(rt).result!.verdict, 'pass');
  ok('the head moves during gh pr ready: reverted to draft; the PASS itself stands');

  // (d) If that revert fails, the ticket says loudly that the PR is not approved as it stands.
  pr.head = A; call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'again' });
  await race.tick(); passRound(rt);
  held = hold(a => a[1] === 'ready' && !a.includes('--undo'));
  pass = race.tick();
  await held.atGate;
  pr.head = C; failUndo = true;
  held.release(); await pass;
  assert.equal(pr.isDraft, false); assert.equal(lastRow().state, 'pending');
  for (let i = 1; i < PR_ACTION_ATTEMPTS; i++) { clock += 60_000; await race.tick(); }
  failUndo = false;
  assert.equal(pr.isDraft, false);
  assert.match(log(rt), /Host may have marked .*pull\/7 ready .* but could not confirm or undo it: HTTP 502\. Unless its head is the reviewed one it is NOT approved as it stands; check it and run gh pr ready --undo/);
  assert.equal(lastRow().state, 'failed');
  pr.isDraft = true;
  ok('a revert that keeps failing is retried, then reported on the ticket with the manual command');

  // ── Interrupted ready (review round 2, P2): the mutation reached GitHub but what followed did not complete. ──
  let failViewOnce = false;
  const viewFails = (a: string[]) => a[1] === 'view' && failViewOnce && (failViewOnce = false, true);
  const flaky = new PrLifecycle(h, { gh: async (a, signal) => { if (viewFails(a)) throw new Error('HTTP 503'); return gh(a, signal); },
    now: () => clock, log: () => {}, behindEveryMs: 1e12, retryMs: 1000 });
  const ready = () => h.db.get<{ id: number; state: string; mutating_at: string | null; detail: string }>(`SELECT id,state,mutating_at,detail FROM pr_actions WHERE action='ready' ORDER BY id DESC LIMIT 1`)!;
  const armReadThenFailView = async (request = true) => {
    pr.head = A;
    if (request) call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'p2' });
    await flaky.tick(); passRound(rt);
    held = hold(a => a[1] === 'ready' && !a.includes('--undo'));
    const p = flaky.tick();
    await held.atGate; failViewOnce = true; held.release(); await p;
    assert.equal(pr.isDraft, false); assert.equal(ready().state, 'pending'); assert.ok(ready().mutating_at);
  };
  // (e) the check after gh pr ready fails, then the head moves: the retry reconciles and returns the PR to draft.
  await armReadThenFailView();
  pr.head = B; clock += 60_000; await flaky.tick();
  assert.equal(pr.isDraft, true); assert.match(ready().detail, /^Reverted: after an interrupted ready: its head bbbbbbbbbbbb is not the reviewed aaaaaaaaaaaa/);
  assert.match(log(rt), /Host returned .*pull\/7 to draft after an interrupted ready: its head bbbbbbbbbbbb is not the reviewed aaaaaaaaaaaa/);
  ok('ready applied, its check failed, then the head moved: the retry returns the PR to draft and says why');
  // (f) the same, then a new round: the old ready is not discarded by the new round; it is reconciled first.
  await armReadThenFailView();
  call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'p2 new round' });
  assert.equal(ready().state, 'pending');
  clock += 60_000; await flaky.tick();
  assert.equal(pr.isDraft, true); assert.match(ready().detail, /^Reverted: after an interrupted ready: a later review round replaced this one/);
  ok('ready applied, its check failed, then a new round: the uncertain ready is reconciled, not dropped');
  // (g) the check failed but nothing changed: the retry confirms the PR ready. (The round from (f) is still pending.)
  await armReadThenFailView(false);
  clock += 60_000; await flaky.tick();
  assert.equal(pr.isDraft, false); assert.equal(ready().state, 'done');
  assert.match(log(rt), /Host confirmed .*pull\/7 ready for merge after an interrupted check: round \d+ PASS covers head aaaaaaaaaaaa/);
  pr.isDraft = true;
  ok('ready applied, its check failed, nothing changed: the retry confirms it ready');
  // (h) stop() lands during the check after gh pr ready, then a push and a restart: the successor returns it to draft.
  pr.head = A; call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'p2 stop' });
  await flaky.tick(); passRound(rt);
  const stopping = new PrLifecycle(h, { gh, now: () => clock, log: () => {}, behindEveryMs: 1e12 });
  held = hold(a => a[1] === 'view' && !pr.isDraft);
  const sp = stopping.tick();
  await held.atGate;
  await stopping.stop(); await sp;
  assert.equal(pr.isDraft, false); assert.equal(ready().state, 'pending'); assert.ok(ready().mutating_at);
  pr.head = C;
  await new PrLifecycle(h, { gh, now: () => clock, log: () => {}, behindEveryMs: 1e12 }).tick();
  assert.equal(pr.isDraft, true); assert.match(ready().detail, /^Reverted: after an interrupted ready: its head cccccccccccc/);
  ok('stop() during the check after gh pr ready: the next host reconciles and returns a moved head to draft');
  // (i) Review round 3: ready applied, its check failed (long backoff), then a new round is requested and PASSes before that
  // retry is due. The old uncertain ready must not act after the new one: actions on a PR run strictly in order.
  const slowRetry = new PrLifecycle(h, { gh: async (a, signal) => { if (viewFails(a)) throw new Error('HTTP 503'); return gh(a, signal); },
    now: () => clock, log: () => {}, behindEveryMs: 1e12, retryMs: 1e9 });
  pr.head = A; call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'r3' });
  await slowRetry.tick(); passRound(rt);
  held = hold(a => a[1] === 'ready' && !a.includes('--undo'));
  const sp2 = slowRetry.tick();
  await held.atGate; failViewOnce = true; held.release(); await sp2;
  const stale = ready();
  assert.equal(pr.isDraft, false); assert.equal(stale.state, 'pending'); assert.ok(stale.mutating_at);
  await slowRetry.tick();
  assert.equal(h.db.get<{ state: string }>('SELECT state FROM pr_actions WHERE id=?', stale.id)!.state, 'pending');
  const m3 = mutations().length;
  call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'r3 new round' });
  passRound(rt);
  const latest = h.getReview(rt).round;
  // Its reconciliation read fails again (back into a long backoff): the newer draft and ready must keep waiting behind it.
  failViewOnce = true;
  await slowRetry.tick();
  assert.deepEqual(mutations().slice(m3), []);
  // (the PASS's ready replaced the new round's draft; it waits behind the stale one)
  assert.deepEqual(h.db.all<{ action: string }>(`SELECT action FROM pr_actions WHERE state='pending' AND id>?`, stale.id).map(r => r.action), ['ready']);
  clock += 2e9;
  await slowRetry.tick();
  assert.deepEqual(mutations().slice(m3), [`pr ready ${PR} --undo`, `pr ready ${PR}`]);
  assert.equal(pr.isDraft, false);
  assert.match(h.db.get<{ detail: string }>('SELECT detail FROM pr_actions WHERE id=?', stale.id)!.detail, /^Reverted: after an interrupted ready: a later review round replaced this one/);
  assert.equal(ready().state, 'done'); assert.ok(ready().id > stale.id);
  const added = log(rt);
  const reverted = added.lastIndexOf('to draft after an interrupted ready: a later review round replaced this one');
  const marked = added.lastIndexOf(`ready for merge: round ${latest} PASS covers head aaaaaaaaaaaa`);
  assert.ok(reverted > 0 && marked > reverted, 'the audit shows the revert, then the latest PASS marking it ready');
  pr.isDraft = true;
  ok('an older uncertain ready runs before, never after, a newer ready on the same PR; the final state reflects the latest PASS');

  // ── Shutdown (review round 1, P2): stop() kills the call in flight, starts nothing new, and loses no action. ──
  pr.head = A; call(coder, 'review_request', { ticket: rref, packet: { prs: [PR] }, note: 'last' });
  await race.tick(); passRound(rt);
  held = hold(a => a[1] === 'view');
  pass = race.tick();
  await held.atGate;
  const calls0 = ghCalls.length;
  const stopped = race.stop();
  await Promise.race([stopped, new Promise((_, reject) => setTimeout(() => reject(new Error('stop did not settle')), 2000))]);
  await pass;
  await race.tick();
  assert.equal(ghCalls.length, calls0); assert.equal(pr.isDraft, true);
  assert.deepEqual({ ...lastRow() }, { action: 'ready', state: 'pending', detail: null, attempts: 0 });
  const successor = new PrLifecycle(h, { gh, now: () => clock, log: () => {}, behindEveryMs: 1e12 });
  await successor.tick();
  assert.equal(pr.isDraft, false); assert.equal(lastRow().state, 'done');
  pr.isDraft = true;
  ok('stop() kills the gh call in flight, starts no more, and leaves the action pending for the next host');
  call(boss, 'ticket_update', { ticket: rref, status: 'cancelled' });

  // Behind-master nudge: default 5; one loud notice per crossing to the assignee.
  const behind = new PrLifecycle(h, { gh, now: () => clock, log: () => {}, behindEveryMs: 0 });
  assert.equal(h.rebaseBehindLimit(t), 5);
  pr.behind = 5; await behind.tick();
  assert.deepEqual(noticesOf('pr.behind'), []);
  pr.behind = 6; await behind.tick(); await behind.tick();
  assert.deepEqual(noticesOf('pr.behind').map(x => ({ ...x })), [{ staff_id: coder, urgent: 1 }]);
  assert.match(h.db.get<{ summary: string }>(`SELECT summary FROM events WHERE type='pr.behind'`)!.summary, /6 commits behind master \(limit 5\)\. Rebase it onto master.*review_rebase.*review_request/);
  pr.behind = 2; await behind.tick();
  pr.behind = 8; await behind.tick();
  assert.equal(noticesOf('pr.behind').length, 2);
  ok('behind-master nudge: loud, to the assignee, once per threshold crossing');

  // Company setting and project override; managers only; 0 turns it off.
  assert.throws(() => call(coder, 'pr_policy_set', { behind_limit: 3 }), /Only a manager/);
  call(boss, 'project_define', { slug: 'w', name: 'Widgets' });
  call(boss, 'ticket_update', { ticket: ref, project: 'w' });
  call(boss, 'pr_policy_set', { behind_limit: 20 });
  assert.equal(h.rebaseBehindLimit(t), 20);
  call(boss, 'pr_policy_set', { behind_limit: 10, project: 'P:w' });
  assert.equal(h.rebaseBehindLimit(t), 10);
  call(boss, 'pr_policy_set', { behind_limit: null, project: 'w' });
  assert.equal(h.rebaseBehindLimit(t), 20);
  call(boss, 'pr_policy_set', { behind_limit: 0, project: 'w' });
  const calls = ghCalls.length;
  pr.behind = 50; await behind.tick();
  assert.equal(ghCalls.length, calls); assert.equal(noticesOf('pr.behind').length, 2);
  call(boss, 'pr_policy_set', { behind_limit: null });
  call(boss, 'pr_policy_set', { behind_limit: null, project: 'w' });
  assert.equal(h.rebaseBehindLimit(t), 5);
  ok('limit: company setting with project override; 0 is off; manager-only');

  // Done tickets are not polled.
  call(boss, 'ticket_update', { ticket: ref, status: 'cancelled' });
  const quiet = ghCalls.length;
  await behind.tick();
  assert.equal(ghCalls.length, quiet);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM pr_behind')!.n, 0);
  ok('closed tickets are not polled and their behind state is forgotten');
} finally {
  h.db.raw.close(); rmSync(dir, { recursive: true, force: true });
}
