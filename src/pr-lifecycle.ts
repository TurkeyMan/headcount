// T-247: the host's side of the draft PR lifecycle.
// - A PASS on a round pinned to PR heads marks the PR ready; a new round on a PR link puts it back to draft. The review tools
//   only queue these (pr_actions); this runs them in the host process with the operator's gh identity, never a worker's.
//   A failure shows on the ticket and never touches the verdict.
// - An open ticket PR more than N commits behind its default branch earns the ticket's assignee one loud rebase notice per
//   threshold crossing. It runs on the host's existing scheduler tick beside the GitHub follower, not on a poller of its own.
import { execFile } from 'node:child_process';
import type { Harness } from './harness.ts';
import type { ReviewRound } from './reviews.ts';
import { githubPrUrl } from './pr-heads.ts';

/** Runs gh with the given arguments and resolves its stdout; rejects with a short reason. */
export type Gh = (args: string[]) => Promise<string>;

export const hostGh: Gh = args => new Promise((resolve, reject) => {
  execFile('gh', args, { encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 1 << 20,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (error, stdout, stderr) => {
    if (!error) return resolve(stdout);
    const code = (error as NodeJS.ErrnoException).code;
    const line = String(stderr ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    reject(new Error(line || (typeof code === 'string' ? `gh could not run (${code})` : error.message)));
  });
});

type Action = { id: number; ticket_id: number; pr: string; action: 'ready' | 'draft'; request_event_id: number; actor_id: number; attempts: number };
type Options = { gh?: Gh; log?: (line: string) => void; now?: () => number; behindEveryMs?: number; retryMs?: number };

export const PR_ACTION_ATTEMPTS = 3;
export const PR_BEHIND_EVERY_MS = 10 * 60_000;
const PR_IN_TEXT = /https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\/pull\/[1-9]\d*/g;
const short = (sha: string) => sha.slice(0, 12);
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const parts = (pr: string) => { const [, , , owner, repo, , n] = pr.split('/'); return { owner, repo, n }; };

export class PrLifecycle {
  private pending?: Promise<void>;
  private nextBehind = 0;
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

  /** One pass at a time; a tick while one runs is a no-op. */
  tick(): Promise<void> {
    this.pending ??= this.run().catch(e => this.log(`[pr lifecycle] ${reason(e)}`)).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async run() {
    const due = new Date(this.now()).toISOString();
    for (const row of this.h.db.all<Action>(`SELECT * FROM pr_actions WHERE state='pending' AND next_at<=? ORDER BY id LIMIT 20`, due))
      await this.apply(row);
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

  private async apply(row: Action) {
    const ok = this.allowed(row);
    if (typeof ok === 'string') return this.finish(row, 'skipped', ok);
    const ready = row.action === 'ready', t = `T-${row.ticket_id}`;
    try {
      const view = JSON.parse(await this.gh(['pr', 'view', row.pr, '--json', 'state,isDraft,headRefOid'])) as { state?: string; isDraft?: boolean; headRefOid?: string };
      if (typeof view.isDraft !== 'boolean' || typeof view.headRefOid !== 'string') throw new Error('gh returned incomplete PR data');
      if (view.state !== 'OPEN') return this.finish(row, 'skipped', `PR is ${String(view.state).toLowerCase()}.`);
      if (ready && view.headRefOid !== ok.head) {
        this.finish(row, 'skipped', `Head ${short(view.headRefOid)} is not the reviewed ${short(ok.head!)}.`);
        this.h.recordPrTransition(row.ticket_id, row.actor_id, 'pr.ready_held',
          `${row.pr} not marked ready: its head ${short(view.headRefOid)} moved since the round ${ok.round} PASS (${short(ok.head!)}). ` +
          'After a trivial rebase, review_rebase marks it ready; otherwise request a review round.',
          { pr: row.pr, round: ok.round, reviewed: ok.head, head: view.headRefOid });
        return;
      }
      if (view.isDraft !== ready) return this.finish(row, 'done', `Already ${ready ? 'ready' : 'a draft'}.`);
      await this.gh(ready ? ['pr', 'ready', row.pr] : ['pr', 'ready', row.pr, '--undo']);
      this.finish(row, 'done', ready ? 'Marked ready.' : 'Returned to draft.');
      this.h.recordPrTransition(row.ticket_id, row.actor_id, ready ? 'pr.ready' : 'pr.draft', ready
        ? `Host marked ${row.pr} ready for merge: round ${ok.round} PASS covers head ${short(view.headRefOid)}.`
        : `Host returned ${row.pr} to draft for review round ${ok.round}.`,
        { pr: row.pr, round: ok.round, head: view.headRefOid });
    } catch (e) {
      row.attempts++;
      if (row.attempts < PR_ACTION_ATTEMPTS) {
        this.h.db.run(`UPDATE pr_actions SET attempts=?, detail=?, next_at=? WHERE id=? AND state='pending'`, row.attempts, reason(e),
          new Date(this.now() + (this.options.retryMs ?? 60_000) * row.attempts).toISOString(), row.id);
        return;
      }
      this.finish(row, 'failed', reason(e));
      this.h.recordPrTransition(row.ticket_id, row.actor_id, 'pr.action_failed',
        `Host could not ${ready ? 'mark' : 'return'} ${row.pr} ${ready ? 'ready' : 'to draft'} (${t}): ${reason(e)}. ` +
        `The review verdict stands; run gh pr ready ${ready ? '' : '--undo '}${row.pr} by hand.`,
        { pr: row.pr, action: row.action, error: reason(e) });
    }
  }

  /** The PRs of an open ticket: those its latest review round covers, and any recorded in its result. */
  private ticketPrs(): { ticket: number; assignee: number | null; prs: string[] }[] {
    const out = [];
    for (const t of this.h.db.all<{ id: number; assignee_id: number | null; result: string | null }>(
      `SELECT id,assignee_id,result FROM tickets WHERE status IN ('open','in_progress','blocked','review')`)) {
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
        catch (e) { this.log(`[pr lifecycle] behind check of ${pr} failed: ${reason(e)}`); }
      }
    }
    // Forget PRs no open ticket names any more, so a reopened ticket starts afresh.
    const keep = [...seen];
    this.h.db.run(`DELETE FROM pr_behind WHERE pr NOT IN (${keep.map(() => '?').join(',') || "''"})`, ...keep);
  }

  private async checkOne(ticket: number, assignee: number | null, pr: string, limit: number) {
    const { owner, repo, n } = parts(pr);
    const pull = JSON.parse(await this.gh(['api', `repos/${owner}/${repo}/pulls/${n}`,
      '--jq', '{state: .state, sha: .head.sha, branch: .base.repo.default_branch}'])) as { state?: string; sha?: string; branch?: string };
    if (pull.state !== 'open') { this.h.db.run('DELETE FROM pr_behind WHERE pr=?', pr); return; }
    if (typeof pull.sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(pull.sha) || typeof pull.branch !== 'string' || !pull.branch)
      throw new Error('gh returned incomplete PR data');
    const behind = Number((await this.gh(['api', `repos/${owner}/${repo}/compare/${encodeURIComponent(pull.branch)}...${pull.sha}`, '--jq', '.behind_by'])).trim());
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
