// T-238: hand an agent's work over to another live agent (staff_handover → handover_give → host completion). Model-free:
// identity-bound tool dispatch and real Host ticks with no runtime turns (maxConcurrent 0). Contract: C-743 #6391, C-757.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-live-handover-'));
process.env.HARNESS_HOME = dir;
const { Harness, LIVE_HANDOVER_ASK } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
const logs: string[] = [];
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: line => logs.push(line) });
host['usageDue'] = Infinity;
host['clockDue'] = Infinity;
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker', reports_to: 'manager' });
const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
const hire = (handle: string, position = 'coder') => h.hire({ handle, kind: 'agent', position, manager: 'boss' });
const call = (by: number, name: string, args: Record<string, unknown> = {}, sessionId?: number) => callTool({ h, staffId: by, sessionId, home: dir }, name, args);
const handover = (source: string, to: string, by = boss.id, note?: string) => call(by, 'staff_handover', { handle: source, to, ...(note ? { note } : {}) });
/** A live session in the given state, with nothing queued. */
const live = (staffId: number, status: 'idle' | 'running' = 'idle') => {
  const id = h.queuePrompt(staffId, 'earlier work');
  h.db.run('UPDATE sessions SET status=?, prompt=NULL, prompt_convs=? WHERE id=?', status, '[]', id);
  return id;
};
/** The source's turn on the handover request ends: its queued ask was consumed. */
const turnEnds = (sessionId: number) => h.db.run("UPDATE sessions SET status='idle', prompt=NULL, prompt_convs='[]' WHERE id=?", sessionId);
const brief = 'Where things stand: the parser fix is half done on branch ticket/T-x in my worktree. Next: finish the tokenizer tests, then request review. Waiting on nobody.';
const lh = (sessionId: number) => h.switchState(h.session(sessionId)).live_handover;
const pending = (staffId: number) => h.db.all<{ body: string; type: string; urgent: number }>(
  'SELECT n.body, e.type, n.urgent FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND n.delivered_at IS NULL ORDER BY n.id', staffId);
let n = 0;
const ok = (what: string) => console.log(`ok live-handover ${++n} - ${what}`);

const folders = mkdtempSync(join(tmpdir(), 'harness-handover-folders-'));
try {
  // ── rejections at request time ──
  const src = hire('src'), tgt = hire('tgt'), other = hire('other'), sleeper = hire('sleeper'), napper = hire('napper'), gone = hire('gone');
  const srcS = live(src.id), tgtS = live(tgt.id);
  for (const name of ['source-worker', 'source-session', 'target-worker', 'target-session']) mkdirSync(join(folders, name));
  const grant = (name: string) => realpathSync.native(join(folders, name));
  h.saveAdditionalWorkdirs(boss.id, 'worker', src.id, [grant('source-worker')], 0);
  h.saveAdditionalWorkdirs(boss.id, 'session', srcS, [grant('source-session')], 0);
  h.saveAdditionalWorkdirs(boss.id, 'worker', tgt.id, [grant('target-worker')], 0);
  h.saveAdditionalWorkdirs(boss.id, 'session', tgtS, [grant('target-session')], 0);
  live(other.id); live(napper.id);
  h.db.run("UPDATE staff SET status='paused' WHERE id=?", napper.id);
  h.retire(gone.id);
  assert.throws(() => handover('src', 'src'), /cannot hand over to itself/);
  assert.throws(() => handover('src', 'boss'), /is a human/);
  assert.throws(() => handover('src', 'napper'), /@napper is paused/);
  assert.throws(() => handover('src', 'gone'), /@gone is retired/);
  assert.throws(() => handover('src', 'sleeper'), /@sleeper has no live session/);
  assert.throws(() => handover('sleeper', 'tgt'), /@sleeper has no live session to hand over from/);
  assert.throws(() => handover('src', 'tgt', other.id), /Only a human or @src's manager/);
  assert.throws(() => handover('src', 'tgt', src.id), /Only a human or @src's manager/);
  const kid = h.hire({ handle: 'kid', kind: 'agent', position: 'coder', manager: 'other' });
  assert.throws(() => handover('other', 'tgt'), /@kid reports to @other\. Give them another manager first/);
  h.db.run('UPDATE staff SET manager_id=? WHERE id=?', boss.id, kid.id);
  assert.equal(lh(srcS), undefined, 'a refusal writes nothing');
  ok('refuses self, humans, paused, retired and session-less targets, and callers who are not humans or the source\'s manager');

  // ── happy path: idle target; delivery on one tick, transfer on the next ──
  const author = hire('author');
  const t1 = h.createTicket({ by: boss.id, title: 'Assigned to src', assignee: 'src', workdirs: ['D:/work/t1'] });
  const t2 = h.createTicket({ by: src.id, title: 'Owned by src, done by author', owner: 'src', assignee: 'author' });
  const t3 = h.createTicket({ by: boss.id, title: 'Assigned to src, owned by boss', owner: 'boss', assignee: 'src' });
  const t4 = h.createTicket({ by: boss.id, title: 'Already done', assignee: 'src' });
  h.updateTicket(t4, boss.id, { status: 'cancelled' });
  const dm = h.openConversation({ by: boss.id, members: ['src'], message: 'Private to src' });
  const group = h.openConversation({ by: boss.id, members: ['src', 'tgt'], title: 'Shared', message: 'Shared opener' });
  for (const s of h.staffList()) h.takeNotices(s.id);

  const asked = handover('src', 'tgt', boss.id, 'Mention the flaky test');
  assert.match(String(asked), /Asked @src to write a brief for @tgt/);
  assert.equal(h.session(srcS).status, 'queued');
  assert.ok(h.session(srcS).prompt!.includes(LIVE_HANDOVER_ASK));
  assert.match(h.session(srcS).prompt!, /\[Handover requested by @boss\] Hand all your work over to @tgt.*Note: Mention the flaky test/s);
  assert.throws(() => handover('src', 'other'), /already handing over to @tgt/);
  assert.throws(() => handover('tgt', 'src'), /@src is handing over their own work/);
  assert.throws(() => call(src.id, 'handover_give', { brief: 'too short' }, srcS), /too short/);
  const given = String(call(src.id, 'handover_give', { brief }, srcS));
  assert.match(given, /Brief sent to @tgt\. Stop here/);
  assert.throws(() => call(src.id, 'handover_give', { brief }, srcS), /already went to @tgt/);
  turnEnds(srcS);
  const toTarget = pending(tgt.id);
  assert.equal(toTarget.length, 1);
  assert.equal(toTarget[0].type, 'session.live_handover');
  assert.equal(toTarget[0].urgent, 0, 'loud, not an interrupt');
  assert.match(toTarget[0].body, new RegExp(`these move to you: T-${t1}, T-${t2} \\(as owner\\), T-${t3}`));
  assert.match(toTarget[0].body, /Note from @boss: Mention the flaky test/);
  assert.ok(toTarget[0].body.includes(brief));
  assert.equal(h.mayReadRecord(tgt.id, h.session(srcS)), true, 'the target may page the source record');
  assert.equal(h.mayReadRecord(other.id, h.session(srcS)), false);
  // Things arrive for the source after the brief: they must not leak to the target unless it could read them itself.
  h.emit({ type: 'ticket.updated', entity: ['ticket', t1], summary: 'T1 news for src', notify: [src.id] });
  h.post(dm, boss.id, 'Secret DM body for src only');
  h.post(group, boss.id, 'Group news for both');
  h.sessionInput(boss.id, srcS, 'Typed only for S-src');
  // nothing moves before the target has it
  assert.equal(h.ticket(t1).assignee_id, src.id);

  host.tick();   // delivers: the brief to the idle target as a prompt, the source's notices into its own queue
  assert.match(h.session(tgtS).prompt ?? '', /Brief from @src/);
  assert.equal(h.ticket(t1).assignee_id, src.id, 'completion runs before delivery within a tick');
  host.tick();   // completes
  assert.equal(h.ticket(t1).assignee_id, tgt.id);
  assert.equal(h.ticket(t2).owner_id, tgt.id);
  assert.equal(h.ticket(t2).assignee_id, author.id, 'the assignee of an owned ticket is unchanged');
  assert.equal(h.ticket(t3).assignee_id, tgt.id);
  assert.equal(h.ticket(t3).owner_id, boss.id, 'the owner moves only where the source owns it');
  assert.equal(h.ticket(t4).assignee_id, src.id, 'closed tickets stay as history');
  assert.equal(h.session(srcS).status, 'done');
  assert.equal(h.session(srcS).keep_home, 0, 'the source home is erased once nothing uses it');
  assert.equal(h.session(srcS).prompt, null);
  assert.match(h.session(srcS).summary ?? '', /Handed over to @tgt/);
  assert.ok(lh(srcS)?.completed_at);
  assert.equal(h.staff(src.id).status, 'retired');
  assert.ok(h.staff(src.id).admin_retired_at, 'sticky administrative retirement');
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', src.id)!.n, 0);
  const passed = pending(tgt.id).map(x => x.body).join('\n');
  assert.match(passed, /T1 news for src/, 'notices on moved tickets go to the target');
  const seen = (h.session(tgtS).prompt ?? '') + '\n' + passed;
  assert.equal((seen.match(/Group news for both/g) ?? []).length, 1, 'a conversation notice the target can read reaches it exactly once');
  assert.doesNotMatch(passed, /Secret DM body/, 'no private conversation bodies');
  assert.doesNotMatch(passed, /Typed only for/, 'typed session input is never re-addressed (T-17)');
  assert.match(passed, new RegExp(`@src handed over to @tgt: T-${t1}, T-${t2}, T-${t3}\\. S-${srcS} closed and @src retired\\. Unread for @src in C-${dm}; ask the owner`));
  assert.match(passed, /Workdirs of the moved tickets are granted from your next turn/);
  assert.match(String(call(boss.id, 'ticket_get', { ticket: t1 })), /assignee: @src → @tgt \(live handover/);
  assert.equal(h.activeSession(tgt.id)?.id, tgtS, 'the target keeps its own session');
  assert.ok(h.grantedDirs(tgt.id).includes('D:/work/t1'), 'workdirs follow the assignee (T-18)');
  assert.ok(!h.grantedDirs(src.id).includes('D:/work/t1'));
  assert.deepEqual(h.sessionAdditionalWorkdirs(h.session(tgtS)), [grant('target-worker'), grant('target-session')]);
  // sticky: a DM no longer revives the source
  h.post(dm, boss.id, 'Are you there?');
  host.tick();
  assert.equal(h.activeSession(src.id), undefined);
  // nor can Restore bring it back: its work now belongs to the target
  assert.throws(() => call(boss.id, 'staff_restore', { handle: 'src' }), /@src handed their work over to @tgt and cannot be restored/);
  assert.ok(h.staff(src.id).admin_retired_at);
  assert.deepEqual(h.db.all('PRAGMA foreign_key_check'), []);
  ok('brief reaches the idle target, then tickets move (owner only where owned), source closes keep_home and is admin-retired, no leaks');

  // ── review checks: independence, rerouting the open round, the target can submit ──
  const rv1 = hire('rv1', 'reviewer'), rv2 = hire('rv2', 'reviewer');
  const rvS = live(rv1.id); live(rv2.id); live(author.id);
  const tr = h.createTicket({ by: boss.id, title: 'Under review', assignee: 'author' });
  h.db.run("INSERT INTO items (owner_type,owner_id,kind,text,reviewer_id,created_by,created_at,updated_at) VALUES ('ticket',?,'check',?,?,?,?,?)",
    tr, 'Reviewed by @rv1: one-line verdict', rv1.id, boss.id, new Date().toISOString(), new Date().toISOString());
  const packet = { commit: 'a'.repeat(40), brief: 'Exact source' };
  call(author.id, 'review_request', { ticket: `T-${tr}`, packet });
  const round = h.getReview(tr);
  assert.equal(round.reviewer, '@rv1');
  for (const s of h.staffList()) h.takeNotices(s.id);
  turnEnds(rvS);
  assert.throws(() => handover('rv1', 'author'), /cannot take over the review of T-\d+: reviewer is the assignee, owner or requester/);
  assert.throws(() => handover('rv1', 'tgt'), /cannot take over the review of T-\d+: reviewer pool seat is unavailable/);
  // the other direction: the target must not be handed a ticket it reviews
  const tq = h.createTicket({ by: boss.id, title: 'Reviewed by rv2', assignee: 'other' });
  h.db.run("INSERT INTO items (owner_type,owner_id,kind,text,reviewer_id,created_by,created_at,updated_at) VALUES ('ticket',?,'check','Reviewed by @rv2',?,?,?,?)",
    tq, rv2.id, boss.id, new Date().toISOString(), new Date().toISOString());
  assert.throws(() => handover('other', 'rv2'), new RegExp(`@rv2 reviews T-${tq}, so it cannot also take it over`));

  handover('rv1', 'rv2');
  call(rv1.id, 'handover_give', { brief }, rvS);
  turnEnds(rvS);
  const rv2S = h.activeSession(rv2.id)!.id;
  h.db.run("UPDATE sessions SET status='running' WHERE id=?", rv2S);
  host.tick();   // running, but not steerable by this host: nothing delivered, nothing moves
  assert.equal(h.getReview(tr).reviewer, '@rv1');
  // A steerable running turn: the host claims the brief and steers it in (accepted), the normal mid-turn path.
  const steered: string[] = [];
  host['running'].set(rv2S, { abort() {}, steer: async (text: string) => { steered.push(text); return true; } });
  host.tick();
  await new Promise(r => setTimeout(r, 0));
  assert.match(steered.join('\n'), /Brief from @rv1/);
  assert.equal(h.getReview(tr).reviewer, '@rv1', 'completion runs before delivery within a tick');
  h.db.run("UPDATE sessions SET status='running' WHERE id=?", rvS);
  host.tick();
  assert.equal(h.getReview(tr).reviewer, '@rv1', 'a source mid-turn waits');
  h.db.run("UPDATE sessions SET status='idle' WHERE id=?", rvS);
  host.tick();
  const item = h.db.get<{ reviewer_id: number; text: string }>("SELECT reviewer_id, text FROM items WHERE owner_type='ticket' AND owner_id=? AND reviewer_id IS NOT NULL", tr)!;
  assert.equal(item.reviewer_id, rv2.id);
  assert.equal(item.text, 'Reviewed by @rv2: one-line verdict');
  assert.equal(h.getReview(tr).reviewer, '@rv2', 'the open structured round is rerouted');
  assert.equal(h.staff(rv1.id).status, 'retired');
  const verdict = String(call(rv2.id, 'review_submit', { ticket: `T-${tr}`, round: round.round, source_id: round.source_id, verdict: 'pass', summary: 'ok', findings: [], report: 'checked' }));
  assert.match(verdict, /pass/i);
  host['running'].delete(rv2S);
  ok('review checks move with the open round only to an independent pool reviewer, who can then submit; blocked both ways otherwise');

  // ── a refused steer (the turn ended first) is requeued as the target's next prompt in the same tx, so it still counts ──
  const ss = hire('ss'), st2 = hire('st2');
  const ssS = live(ss.id), st2S = live(st2.id, 'running');
  const ts = h.createTicket({ by: boss.id, title: 'Steer refused', assignee: 'ss' });
  for (const s of h.staffList()) h.takeNotices(s.id);
  handover('ss', 'st2');
  call(ss.id, 'handover_give', { brief }, ssS);
  turnEnds(ssS);
  host['running'].set(st2S, { abort() {}, steer: async () => false });
  host.tick();
  await new Promise(r => setTimeout(r, 0));
  host['running'].delete(st2S);
  assert.match(h.session(st2S).prompt ?? '', /Brief from @ss/);
  host.tick();
  assert.equal(h.ticket(ts).assignee_id, st2.id);
  ok('a refused steer becomes the target\'s next prompt and the handover completes');

  // ── delivery failure: the target's session ends between claim and completion; the source keeps everything ──
  const keep = hire('keep'), fade = hire('fade');
  const keepS = live(keep.id), fadeS = live(fade.id, 'running');
  const tk = h.createTicket({ by: boss.id, title: 'Stays with keep', assignee: 'keep' });
  for (const s of h.staffList()) h.takeNotices(s.id);
  handover('keep', 'fade');
  call(keep.id, 'handover_give', { brief }, keepS);
  turnEnds(keepS);
  h.takeNotices(fade.id, fadeS);
  // the runTurn failure path: claimed notices are marked delivered and the session fails, with no requeue
  h.db.run("UPDATE notices SET delivered_at=?, claimed_session=NULL WHERE claimed_session=?", new Date().toISOString(), fadeS);
  h.db.run("UPDATE sessions SET status='failed', ended_at=? WHERE id=?", new Date().toISOString(), fadeS);
  host.tick();
  assert.equal(h.ticket(tk).assignee_id, keep.id);
  assert.equal(h.staff(keep.id).status, 'active');
  assert.equal(h.staff(keep.id).admin_retired_at, null);
  assert.notEqual(h.session(keepS).status, 'done', 'the source session stays live');
  assert.match(lh(keepS)?.failure ?? '', new RegExp(`@fade's receiving session S-${fadeS} ended before the handover completed`));
  const told = (staffId: number) => h.db.all<{ body: string; urgent: number }>(`SELECT n.body, n.urgent FROM notices n JOIN events e ON e.id=n.event_id
    WHERE e.type='session.live_handover_failed' AND n.staff_id=?`, staffId);
  assert.equal(told(keep.id).length, 1);
  assert.equal(told(keep.id)[0].urgent, 1);
  assert.match(told(keep.id)[0].body, /@keep keeps all their work; @fade, disregard that handover brief/);
  assert.match(h.session(keepS).prompt ?? '', /could not hand over to @fade/, 'the source is woken to carry on');
  assert.equal(told(fade.id).length, 1);
  assert.equal(told(boss.id).length, 1);
  assert.throws(() => call(keep.id, 'handover_give', { brief }, keepS), /failed: @fade's receiving session S-\d+ ended.*Keep working/s);
  host.tick();
  assert.equal(h.ticket(tk).assignee_id, keep.id, 'a failed handover never completes later');
  // and a fresh request is allowed after a failure
  const fresh = hire('fresh'); live(fresh.id);
  assert.match(String(handover('keep', 'fresh')), /Asked @keep/);
  ok('if the target session fails between claim and completion, the source keeps everything and both sides are told');

  // ── review r1 P2: receipt is bound to the receiving session; a replacement session never completes an unreceived handover ──
  const replaced = (how: 'delivered' | 'claimed') => {
    const from = hire(`rs-${how}`), to = hire(`rt-${how}`);
    const fromS = live(from.id), toS = live(to.id, how === 'claimed' ? 'running' : 'idle');
    const tr2 = h.createTicket({ by: boss.id, title: `Stays with ${from.handle}`, assignee: from.handle });
    for (const x of h.staffList()) h.takeNotices(x.id);
    handover(from.handle, to.handle);
    call(from.id, 'handover_give', { brief }, fromS);
    turnEnds(fromS);
    assert.equal(lh(fromS)?.to_session, toS, 'the receiving session is recorded when the brief is given');
    if (how === 'delivered') {
      h.takeNotices(to.id);   // delivered into the idle receiving session's queue, which then ends before completion
      h.db.run("UPDATE sessions SET status='done', prompt=NULL, ended_at=? WHERE id=?", new Date().toISOString(), toS);
    } else {
      h.takeNotices(to.id, toS);   // claimed for a steer; the runTurn failure path marks it delivered and fails the session
      h.db.run('UPDATE notices SET delivered_at=?, claimed_session=NULL WHERE claimed_session=?', new Date().toISOString(), toS);
      h.db.run("UPDATE sessions SET status='failed', ended_at=? WHERE id=?", new Date().toISOString(), toS);
    }
    const replacement = h.queuePrompt(to.id, 'a replacement session starts');   // a new live session before the next tick
    assert.notEqual(replacement, toS);
    assert.equal(h.activeSession(to.id)?.id, replacement);
    host.tick();
    assert.equal(h.ticket(tr2).assignee_id, from.id, `${how}: nothing moves to a replacement session`);
    assert.equal(h.staff(from.id).status, 'active');
    assert.equal(h.staff(from.id).admin_retired_at, null);
    assert.notEqual(h.session(fromS).status, 'done');
    assert.match(lh(fromS)?.failure ?? '', new RegExp(`receiving session S-${toS} ended`));
    assert.equal(told(from.id).length, 1, `${how}: the source is told`);
    assert.equal(told(to.id).length, 1, `${how}: the target is told to disregard the brief`);
    assert.match(told(to.id)[0].body, new RegExp(`@${to.handle}, disregard that handover brief`));
    host.tick();
    assert.equal(h.ticket(tr2).assignee_id, from.id, `${how}: a failed handover never completes later`);
  };
  replaced('delivered');
  replaced('claimed');
  // the same holds when the receiving session is still live but a later one exists (e.g. it is handing over to itself)
  const ex = hire('ex'), ey = hire('ey');
  const exS = live(ex.id), eyS = live(ey.id);
  const te = h.createTicket({ by: boss.id, title: 'Stays with ex', assignee: 'ex' });
  for (const x of h.staffList()) h.takeNotices(x.id);
  handover('ex', 'ey'); call(ex.id, 'handover_give', { brief }, exS); turnEnds(exS);
  h.takeNotices(ey.id);
  h.db.run('UPDATE sessions SET end_requested=1 WHERE id=?', eyS);
  host.tick();
  assert.equal(h.ticket(te).assignee_id, ex.id);
  assert.match(lh(exS)?.failure ?? '', new RegExp(`receiving session S-${eyS} ended`));
  // and a target whose session is already ending is refused up front
  const fy = hire('fy'), fz = hire('fz');
  live(fy.id); const fzS = live(fz.id);
  h.db.run('UPDATE sessions SET end_requested=1 WHERE id=?', fzS);
  assert.throws(() => handover('fy', 'fz'), new RegExp(`@fz's session S-${fzS} is ending`));
  ok('receipt is bound to the receiving session: delivered or claimed, then it ends and a replacement starts, fails with nothing moved');

  // ── blockers that do not move with the work, rechecked when the brief is given ──
  const lead = hire('lead'), lt = hire('lt');
  const leadS = live(lead.id); live(lt.id);
  handover('lead', 'lt');
  h.db.run("UPDATE staff SET status='paused' WHERE id=?", lt.id);
  assert.throws(() => call(lead.id, 'handover_give', { brief }, leadS), /Handover rejected: @lt is paused/);
  assert.match(lh(leadS)?.failure ?? '', /paused/);
  assert.equal(pending(lt.id).length, 0, 'no brief reaches a target refused at give time');
  // a failed handover leaves only history: it does not block retiring the source later (T-236)
  turnEnds(leadS);
  for (const s of h.staffList()) h.takeNotices(s.id);
  assert.match(String(call(boss.id, 'staff_retire', { handle: 'lead' })), /"retired": "@lead"/);
  // a pending one does
  const pr = hire('pr'), pt = hire('pt');
  const prS = live(pr.id); live(pt.id);
  handover('pr', 'pt'); turnEnds(prS);
  assert.throws(() => call(boss.id, 'staff_retire', { handle: 'pr' }), /queued turn/);
  ok('a target paused after the request is refused when the brief is given; nothing reaches it');

  // ── web: the menu's data (live) and its tool route, as a human ──
  const wa = hire('wa'), wb = hire('wb');
  const waS = live(wa.id); live(wb.id);
  let listening!: () => void;
  const ready = new Promise<void>(r => { listening = r; });
  const server = startWeb(h, { me: 'boss', port: 0, onListening: () => listening() });
  await ready;
  try {
    const state = await (await fetch(server.url + '/api/state')).json();
    const row = (handle: string) => state.staff.find((x: { handle: string }) => x.handle === handle);
    assert.equal(row('wa').live, true);
    assert.equal(row('sleeper').live, false);
    assert.equal(row('src').admin_retired, true);
    const post = (args: object) => fetch(server.url + '/api/tool/staff_handover', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
    const refused = await post({ handle: 'wa', to: 'napper' });
    assert.notEqual(refused.status, 200);
    assert.match(await refused.text(), /@napper is paused/);
    const accepted = await post({ handle: 'wa', to: 'wb', note: 'From the menu' });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.match(h.session(waS).prompt ?? '', /\[Handover requested by @boss\] Hand all your work over to @wb.*From the menu/s);
  } finally { await server.close(); }
  ok('web state reports live/admin_retired for the picker; the staff_handover route refuses and accepts as a human');

  assert.ok(!logs.some(l => /live handover completion failed/.test(l)), logs.join('\n'));
} finally {
  h.db.raw.close();
  rmSync(folders, { recursive: true, force: true });
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold the file briefly */ }
}
