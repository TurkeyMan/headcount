// T-247: the host's side of the draft PR lifecycle.
// - A PASS on a round pinned to PR heads marks the PR ready; a new round on a PR link puts it back to draft. The review tools
//   only queue these (pr_actions); this runs them in the host process with the operator's gh identity, never a worker's.
//   A failure shows on the ticket and never touches the verdict. GitHub cannot make "ready" conditional on a head, so ready is a
//   best-effort signal (D-155): checked before, re-checked after and reverted on a race. Merge authority stays a PASS covering
//   the current head plus green CI. A ready that may have reached GitHub is persisted (mutating_at) and reconciled, never dropped.
// - An open ticket PR more than N commits behind its default branch earns the ticket's assignee one loud rebase notice per
//   threshold crossing. It runs on the host's existing scheduler tick beside the GitHub follower, not on a poller of its own.
import { execFile } from 'node:child_process';
import type { Harness } from './harness.ts';
import type { ReviewRound } from './reviews.ts';
import { githubPrUrl } from './pr-heads.ts';

/** Runs gh with the given arguments and resolves its stdout; rejects with a short reason. The signal kills it. */
export type Gh = (args: string[], signal?: AbortSignal) => Promise<string>;

export const hostGh: Gh = (args, signal) => new Promise((resolve, reject) => {
  execFile('gh', args, { encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 1 << 20, signal,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (error, stdout, stderr) => {
    if (!error) return resolve(stdout);
    const code = (error as NodeJS.ErrnoException).code;
    const line = String(stderr ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    reject(new Error(line || (typeof code === 'string' ? `gh could not run (${code})` : error.message)));
  });
});

type Action = { id: number; ticket_id: number; pr: string; action: 'ready' | 'draft'; request_event_id: number; actor_id: number; attempts: number; mutating_at: string | null };
type Options = { gh?: Gh; log?: (line: string) => void; now?: () => number; behindEveryMs?: number; retryMs?: number };

export const PR_ACTION_ATTEMPTS = 3;
export const PR_BEHIND_EVERY_MS = 10 * 60_000;
const PR_IN_TEXT = /https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\/pull\/[1-9]\d*/g;
const short = (sha: string) => sha.slice(0, 12);
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
class Stopped extends Error { constructor() { super('PR lifecycle stopped'); } }
const parts = (pr: string) => { const [, , , owner, repo, , n] = pr.split('/'); return { owner, repo, n }; };

export class PrLifecycle {
  private pending?: Promise<void>;
  private nextBehind = 0;
  private stopped = false;
  private readonly abort = new AbortController();
  private readonly gh: Gh;
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  private readonly h: Harness;
  private readonly options: Options;

  constructor(h: Harness, options: Options = {}) {
    this.h = h;
    this.options = options;
    this.gh = options.gh ?? hostGh;
    this.log = options.log ?? (line => console.error(line));
    this.now = options.now ?? Date.now;
  }

  /** One pass at a time; a tick while one runs, or after stop(), is a no-op. */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.pending ??= this.run().catch(e => { if (!this.stopped) this.log(`[pr lifecycle] ${reason(e)}`); }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  /**
   * Shutdown/restart: no gh call starts after this, the one in flight is killed, and the returned promise settles once the
   * pass has left the database. An interrupted action stays pending, so the next host re-reads GitHub and finishes it.
   */
  stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    return this.pending ?? Promise.resolve();
  }

  /** Every gh call goes through here: refused once stopped, killed by stop(). */
  private async call(args: string[]): Promise<string> {
    if (this.stopped) throw new Stopped();
    try { return await this.gh(args, this.abort.signal); }
    catch (e) { if (this.stopped) throw new Stopped(); throw e; }
  }

  private async run() {
    // One row at a time, re-read after each: an action queued while another ran (a new round's "draft") runs in this same pass.
    // Per PR, strictly in order: only the oldest pending action of a PR may run, so an older uncertain ready can never act after
    // (and undo) a newer one. queuePrActions brings that older one forward when a newer action is queued behind it.
    for (let i = 0; i < 20 && !this.stopped; i++) {
      const row = this.h.db.get<Action>(`SELECT a.* FROM pr_actions a WHERE a.state='pending' AND a.next_at<=?
        AND NOT EXISTS (SELECT 1 FROM pr_actions o WHERE o.pr=a.pr AND o.state='pending' AND o.id<a.id)
        ORDER BY a.id LIMIT 1`, new Date(this.now()).toISOString());
      if (!row) break;
      await this.apply(row);
    }
    if (this.stopped) return;
    if (this.now() >= this.nextBehind) {
      this.nextBehind = this.now() + (this.options.behindEveryMs ?? PR_BEHIND_EVERY_MS);
      await this.checkBehind();
    }
  }

  private finish(row: Action, state: 'done' | 'skipped' | 'failed', detail: string) {
    this.h.db.run(`UPDATE pr_actions SET state=?, detail=?, attempts=?, finished_at=? WHERE id=? AND state='pending'`,
      state, detail, row.attempts, new Date(this.now()).toISOString(), row.id);
  }

  /** What the review record allows now, re-read at run time: the round must still be the ticket's latest. */
  private allowed(row: Action): string | { round: number; head?: string } {
    const r = this.h.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE request_event_id=?', row.request_event_id);
    if (!r) return 'The review round is gone.';
    const latest = this.h.db.get<{ id: number }>(`SELECT id FROM events WHERE type='review.requested' AND entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1`, r.ticket_id)?.id;
    if (r.superseded_at || latest !== r.request_event_id) return 'A later review round replaced this one.';
    if (row.action === 'draft') return { round: r.round };
    if (!r.result_json || JSON.parse(r.result_json).verdict !== 'pass') return `Round ${r.round} has no PASS.`;
    if (this.h.db.get<{ state: string }>('SELECT state FROM items WHERE id=?', r.item_id)?.state !== 'done') return 'The review check is no longer passed.';
    const head = this.h.roundHeads(r).current_heads?.find(c => c.pr === row.pr)?.head;
    return head ? { round: r.round, head } : `Round ${r.round} does not cover ${row.pr}.`;
  }

  private async view(pr: string) {
    const v = JSON.parse(await this.call(['pr', 'view', pr, '--json', 'state,isDraft,headRefOid'])) as { state?: string; isDraft?: boolean; headRefOid?: string };
    if (typeof v.isDraft !== 'boolean' || typeof v.headRefOid !== 'string') throw new Error('gh returned incomplete PR data');
    return v as { state?: string; isDraft: boolean; headRefOid: string };
  }

  /** Re-checked after every await: the row must still be pending (a newer review action skips it) and the review still allow it. */
  private still(row: Action) {
    if (this.h.db.get<{ state: string }>('SELECT state FROM pr_actions WHERE id=?', row.id)?.state !== 'pending') return 'A later review action replaced this one.';
    return this.allowed(row);
  }

  /** Mark (or clear) that a gh pr ready may have reached GitHub. Persisted first, so an interruption is reconciled, not dropped. */
  private uncertain(row: Action, on: boolean) {
    row.mutating_at = on ? new Date(this.now()).toISOString() : null;
    this.h.db.run('UPDATE pr_actions SET mutating_at=? WHERE id=?', row.mutating_at, row.id);
  }

  /** Return a PR the host may have made ready to draft. A failure throws to apply's retry, with the row still uncertain. */
  private async revert(row: Action, view: { isDraft: boolean; headRefOid: string }, why: string, round?: number, reviewed?: string) {
    if (!view.isDraft) await this.call(['pr', 'ready', row.pr, '--undo']);
    this.finish(row, 'skipped', `${view.isDraft ? 'Not ready' : 'Reverted'}: ${why}`);
    if (!view.isDraft) this.h.recordPrTransition(row.ticket_id, row.actor_id, 'pr.ready_reverted',
      `Host returned ${row.pr} to draft ${why}.`, { pr: row.pr, round, reviewed, head: view.headRefOid });
  }

  private async apply(row: Action) {
    const ready = row.action === 'ready', t = `T-${row.ticket_id}`;
    // A ready whose gh call may have reached GitHub (interrupted, or its check failed) is reconciled against GitHub, never dropped.
    const wasUncertain = ready && !!row.mutating_at;
    const ok = this.allowed(row);
    if (typeof ok === 'string' && !wasUncertain) return this.finish(row, 'skipped', ok);
    try {
      const view = await this.view(row.pr);
      const again = this.still(row);   // the review may have moved on while GitHub was read
      if (view.state !== 'OPEN') return this.finish(row, 'skipped', `PR is ${String(view.state).toLowerCase()}.`);
      if (wasUncertain) {
        const why = typeof again === 'string' ? again.replace(/\.$/, '') : view.headRefOid !== again.head ? `its head ${short(view.headRefOid)} is not the reviewed ${short(again.head!)}` : '';
        if (why) return await this.revert(row, view, `after an interrupted ready: ${lower(why)}`, typeof again === 'string' ? undefined : again.round, typeof again === 'string' ? undefined : again.head);
        if (!view.isDraft && typeof again !== 'string') {
          this.finish(row, 'done', 'Ready, confirmed after an interrupted check.');
          this.h.recordPrTransition(row.ticket_id, row.actor_id, 'pr.ready',
            `Host confirmed ${row.pr} ready for merge after an interrupted check: round ${again.round} PASS covers head ${short(view.headRefOid)}.`,
            { pr: row.pr, round: again.round, head: view.headRefOid });
          return;
        }
      }
      if (typeof again === 'string') return this.finish(row, 'skipped', again);
      if (ready && view.headRefOid !== again.head) {
        this.finish(row, 'skipped', `Head ${short(view.headRefOid)} is not the reviewed ${short(again.head!)}.`);
        this.h.recordPrTransition(row.ticket_id, row.actor_id, 'pr.ready_held',
          `${row.pr} not marked ready: its head ${short(view.headRefOid)} moved since the round ${again.round} PASS (${short(again.head!)}). ` +
          'After a trivial rebase, review_rebase marks it ready; otherwise request a review round.',
          { pr: row.pr, round: again.round, reviewed: again.head, head: view.headRefOid });
        return;
      }
      if (view.isDraft !== ready) return this.finish(row, 'done', `Already ${ready ? 'ready' : 'a draft'}.`);
      if (ready) this.uncertain(row, true);
      await this.call(ready ? ['pr', 'ready', row.pr] : ['pr', 'ready', row.pr, '--undo']);
      if (ready) {
        // gh pr ready cannot be conditioned on a head or on our review state (D-155: ready is a best-effort signal), so check
        // both after the fact. If a new round arrived or a push landed while it ran, undo at once.
        const after = await this.view(row.pr), still = this.still(row);
        const why = typeof still === 'string' ? still.replace(/\.$/, '') : after.headRefOid !== again.head ? `its head moved to ${short(after.headRefOid)} while it was being marked` : '';
        if (why) return await this.revert(row, after, `right after marking it ready: ${lower(why)}`, again.round, again.head);
      }
      this.finish(row, 'done', ready ? 'Marked ready.' : 'Returned to draft.');
      this.h.recordPrTransition(row.ticket_id, row.actor_id, ready ? 'pr.ready' : 'pr.draft', ready
        ? `Host marked ${row.pr} ready for merge: round ${again.round} PASS covers head ${short(view.headRefOid)}.`
        : `Host returned ${row.pr} to draft for review round ${again.round}.`,
        { pr: row.pr, round: again.round, head: view.headRefOid });
    } catch (e) {
      if (e instanceof Stopped) return;   // left pending (and uncertain, if gh pr ready had started) for the next host
      row.attempts++;
      if (row.attempts < PR_ACTION_ATTEMPTS) {
        this.h.db.run(`UPDATE pr_actions SET attempts=?, detail=?, next_at=? WHERE id=? AND state='pending'`, row.attempts, reason(e),
          new Date(this.now() + (this.options.retryMs ?? 60_000) * row.attempts).toISOString(), row.id);
        return;
      }
      this.finish(row, 'failed', reason(e));
      this.h.recordPrTransition(row.ticket_id, row.actor_id, 'pr.action_failed', row.mutating_at
        ? `Host may have marked ${row.pr} ready (${t}) but could not confirm or undo it: ${reason(e)}. ` +
          `Unless its head is the reviewed one it is NOT approved as it stands; check it and run gh pr ready --undo ${row.pr} by hand.`
        : `Host could not ${ready ? 'mark' : 'return'} ${row.pr} ${ready ? 'ready' : 'to draft'} (${t}): ${reason(e)}. ` +
          `The review verdict stands; run gh pr ready ${ready ? '' : '--undo '}${row.pr} by hand.`,
        { pr: row.pr, action: row.action, uncertain: !!row.mutating_at, error: reason(e) });
    }
  }

  /** The PRs of an open ticket: those its latest review round covers, and any recorded in its result. */
  private ticketPrs(): { ticket: number; assignee: number | null; prs: string[] }[] {
    const out = [];
    for (const t of this.h.db.all<{ id: number; assignee_id: number | null; result: string | null }>(
      `SELECT id,assignee_id,result FROM tickets WHERE status IN ('open','in_progress','blocked','review','signed_off')`)) {
      const prs = new Set((t.result ?? '').match(PR_IN_TEXT) ?? []);
      const r = this.h.db.get<ReviewRound>('SELECT * FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1', t.id);
      for (const c of r ? this.h.roundHeads(r).current_heads ?? [] : []) prs.add(c.pr);
      const valid = [...prs].filter(githubPrUrl);
      if (valid.length) out.push({ ticket: t.id, assignee: t.assignee_id, prs: valid });
    }
    return out;
  }

  private async checkBehind() {
    const seen = new Set<string>();
    for (const { ticket, assignee, prs } of this.ticketPrs()) {
      const limit = this.h.rebaseBehindLimit(ticket);
      for (const pr of prs) {
        if (seen.has(pr)) continue;
        seen.add(pr);
        if (limit <= 0) { this.h.db.run('DELETE FROM pr_behind WHERE pr=?', pr); continue; }
        try { await this.checkOne(ticket, assignee, pr, limit); }
        catch (e) { if (e instanceof Stopped) return; this.log(`[pr lifecycle] behind check of ${pr} failed: ${reason(e)}`); }
      }
    }
    // Forget PRs no open ticket names any more, so a reopened ticket starts afresh.
    const keep = [...seen];
    this.h.db.run(`DELETE FROM pr_behind WHERE pr NOT IN (${keep.map(() => '?').join(',') || "''"})`, ...keep);
  }

  private async checkOne(ticket: number, assignee: number | null, pr: string, limit: number) {
    const { owner, repo, n } = parts(pr);
    const pull = JSON.parse(await this.call(['api', `repos/${owner}/${repo}/pulls/${n}`,
      '--jq', '{state: .state, sha: .head.sha, branch: .base.repo.default_branch}'])) as { state?: string; sha?: string; branch?: string };
    if (pull.state !== 'open') { this.h.db.run('DELETE FROM pr_behind WHERE pr=?', pr); return; }
    if (typeof pull.sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(pull.sha) || typeof pull.branch !== 'string' || !pull.branch)
      throw new Error('gh returned incomplete PR data');
    const behind = Number((await this.call(['api', `repos/${owner}/${repo}/compare/${encodeURIComponent(pull.branch)}...${pull.sha}`, '--jq', '.behind_by'])).trim());
    if (!Number.isSafeInteger(behind) || behind < 0) throw new Error('gh returned no behind_by count');
    const prev = this.h.db.get<{ nudged: number }>('SELECT nudged FROM pr_behind WHERE pr=?', pr);
    let nudged = behind > limit ? prev?.nudged ?? 0 : 0;
    if (behind > limit && !nudged && assignee) {
      const branch = pull.branch;
      this.h.emit({ type: 'pr.behind', entity: ['ticket', ticket], notify: [assignee], urgent: true, explicitOnly: true,
        summary: `T-${ticket}: ${pr} is ${behind} commits behind ${branch} (limit ${limit}). Rebase it onto ${branch}. ` +
          `If the PR has a PASS and the rebase is trivial (no conflicts in files you changed), push and call review_rebase; ` +
          `if you resolved conflicts or changed behaviour, push and call review_request for a delta round.`,
        payload: { pr, behind_by: behind, limit, branch } });
      nudged = 1;
    }
    this.h.db.run(`INSERT INTO pr_behind (pr,ticket_id,behind_by,limit_n,nudged,checked_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(pr) DO UPDATE SET ticket_id=excluded.ticket_id, behind_by=excluded.behind_by, limit_n=excluded.limit_n,
        nudged=excluded.nudged, checked_at=excluded.checked_at`, pr, ticket, behind, limit, nudged, new Date(this.now()).toISOString());
  }
}
