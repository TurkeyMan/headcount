// One pr.merged event per merged pull request, whoever merged it: Serve's pr_merge, or anyone on GitHub as the forge
// observers see it. It tells the owners and assignees of the tickets linking the PR, and anyone watching those tickets,
// the project or the event type. It never changes a ticket: completion still needs the signed-off heads to merge.
import { now } from './db.ts';
import type { Harness } from './harness.ts';
import { LIVE, linkedPullRequests } from './forge-feedback.ts';

export interface PrMerge {
  repoId: string;
  number: number;
  url: string;
  head: string;
  /** The merge commit on the base branch. */
  commit: string;
  base: string;
  mergedAt?: string;
  /** The GitHub login that merged it, when an observer read one. External and untrusted. */
  mergedBy?: string;
}

/** GitHub's PR body as the observers read it. */
export interface MergedPullBody {
  number?: unknown;
  merged?: unknown;
  merged_at?: unknown;
  merge_commit_sha?: unknown;
  merged_by?: { login?: unknown } | null;
  head?: { sha?: unknown };
  base?: { ref?: unknown; repo?: { id?: unknown } };
}

const OID = /^[a-f0-9]{40}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const short = (sha: string) => sha.slice(0, 12);

/** The merge a PR body proves: merged, the expected PR and repository, full commit IDs and a past merge time. */
export function verifiedMerge(body: MergedPullBody | undefined, expected: { number: number; repoId: string; base?: string },
  clock: number = Date.now()): Omit<PrMerge, 'repoId' | 'number' | 'url'> | undefined {
  if (body?.merged !== true || Number(body.number) !== expected.number || String(body.base?.repo?.id) !== expected.repoId) return;
  const head = body.head?.sha, commit = body.merge_commit_sha, base = body.base?.ref, at = body.merged_at;
  if (typeof head !== 'string' || !OID.test(head) || typeof commit !== 'string' || !OID.test(commit) || typeof base !== 'string' || !base
    || (expected.base !== undefined && base !== expected.base)
    || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || Date.parse(at) > clock) return;
  const login = body.merged_by?.login;
  return { head, commit, base, mergedAt: at, ...(typeof login === 'string' && LOGIN.test(login) ? { mergedBy: login } : {}) };
}

/** Remember when Serve began watching a linked PR, so a merge before that is told apart from one it missed by a poll. */
export function notePrWatched(h: Harness, repoId: string, number: number, at: number) {
  h.db.run('INSERT OR IGNORE INTO forge_pr_watched (repo_id,pr_number,since) VALUES (?,?,?)', repoId, number, at);
}

/**
 * The earliest evidence that the PR was linked to one of these tickets: its URL entering the ticket result, a code
 * reference, a review packet naming it, or Serve watching or first reading it (which also covers links made before
 * link times were kept).
 */
function linkedSince(h: Harness, merge: PrMerge, tickets: number[]) {
  const url = merge.url.toLowerCase(), times: number[] = [];
  const watched = h.db.get<{ since: number }>('SELECT since FROM forge_pr_watched WHERE repo_id=? AND pr_number=?', merge.repoId, merge.number);
  if (watched) times.push(watched.since);
  const read = h.db.get<{ at: string | null }>('SELECT baselined_at at FROM forge_pr_feedback_prs WHERE repo_id=? AND pr_number=?', merge.repoId, merge.number);
  if (read?.at) times.push(Date.parse(read.at));
  for (const id of tickets) {
    for (const row of h.db.all<{ at: string }>(`SELECT added_at at FROM ticket_code_refs WHERE ticket_id=? AND lower(pr_url)=?
        UNION ALL SELECT linked_at at FROM ticket_result_prs WHERE ticket_id=? AND pr_url=?`, id, url, id, url)) times.push(Date.parse(row.at));
    for (const round of h.db.all<{ at: string; packet_json: string }>('SELECT created_at at, packet_json FROM review_rounds WHERE ticket_id=?', id)) {
      let named: unknown[] = [];
      try {
        const packet = JSON.parse(round.packet_json) as { prs?: unknown[]; heads?: { pr?: unknown }[] };
        named = [...packet.prs ?? [], ...(packet.heads ?? []).map(head => head.pr)];
      } catch { /* a legacy packet names no PRs */ }
      if (named.some(pr => typeof pr === 'string' && pr.toLowerCase() === url)) times.push(Date.parse(round.at));
    }
  }
  return Math.min(...times.filter(Number.isFinite));
}

/**
 * Whether an observed merge came after the PR was linked. Serve having read the PR open settles it. Otherwise the times
 * decide, at whole seconds because GitHub reports merged_at to the second: a merge in the same second as the earliest
 * link counts as after it, since the order within that second is unknown and a missed notice is worse than an extra one.
 */
function mergedAfterLink(h: Harness, merge: PrMerge, tickets: number[]) {
  const seen = h.db.get<{ state: string | null }>('SELECT state FROM forge_pr_feedback_prs WHERE repo_id=? AND pr_number=?', merge.repoId, merge.number);
  if (seen?.state === 'open') return true;
  const mergedAt = merge.mergedAt ? Date.parse(merge.mergedAt) : NaN;
  return Math.floor(mergedAt / 1000) >= Math.floor(linkedSince(h, merge, tickets) / 1000);
}

/**
 * Record a PR's merge and announce it once. An observed merge is announced only if it happened after the PR was linked,
 * so linking an old PR or reconnecting an account replays nothing; it is then recorded quietly. Serve's own merge and
 * the landing poller's verified merge are authoritative and announce even after such a quiet record, but never twice.
 * Returns the event, if one was emitted.
 */
export function recordPrMerge(h: Harness, merge: PrMerge, opts: {
  /** Who merged it through Serve. Absent for an observed merge. */
  actor?: number;
  /** Serve merged it, or the landing poller verified it: announce unless already announced. */
  confirmed?: boolean;
  /** Tickets to tell besides the live tickets linking the PR. */
  tickets?: number[];
  project?: number | null;
  summary?: string;
  payload?: Record<string, unknown>;
} = {}): number | undefined {
  return h.db.tx(() => {
    const recorded = h.db.get<{ event_id: number | null }>('SELECT event_id FROM forge_pr_merges WHERE repo_id=? AND pr_number=?',
      merge.repoId, merge.number);
    if (recorded?.event_id) return;
    const url = merge.url.toLowerCase();
    const linked = h.db.all<{ id: number }>(`SELECT id FROM tickets WHERE status IN (${LIVE.map(() => '?').join(',')}) ORDER BY id`, ...LIVE)
      .map(row => row.id).filter(id => linkedPullRequests(h, id).some(pr => pr.toLowerCase() === url));
    const tickets = [...new Set([...opts.tickets ?? [], ...linked])].map(id => h.ticket(id));
    if (!recorded) h.db.run('INSERT INTO forge_pr_merges (repo_id,pr_number,url,head,merge_commit,recorded_at) VALUES (?,?,?,?,?,?)',
      merge.repoId, merge.number, merge.url, merge.head, merge.commit, now());
    if (!opts.confirmed && !mergedAfterLink(h, merge, tickets.map(ticket => ticket.id))) return;
    const [first] = tickets;
    const projects = [...new Set([...tickets.map(ticket => ticket.project_id), opts.project ?? null].filter((id): id is number => id !== null))];
    const project = projects[0] ?? null;
    const notify = tickets.flatMap(ticket => [ticket.owner_id, ticket.assignee_id]);
    // One event, scoped to one ticket and project: watchers of every other linked ticket and project are told too.
    for (const ticket of tickets.slice(1)) {
      notify.push(...h.db.all<{ staff_id: number }>("SELECT staff_id FROM subscriptions WHERE target_type='ticket' AND target=?", String(ticket.id))
        .map(row => row.staff_id));
    }
    for (const other of projects.slice(1)) {
      notify.push(...h.db.all<{ staff_id: number }>(`SELECT staff_id FROM subscriptions WHERE unassigned_only=0 AND (
          (target_type='project' AND target=? AND (project_id IS NULL OR project_id=?))
          OR (target_type='event_type' AND target IN ('pr.merged','pr.*','*') AND project_id=?))`, String(other), other, other)
        .map(row => row.staff_id));
    }
    const where = tickets.length ? ` Linked: ${tickets.map(ticket => `T-${ticket.id} (${ticket.status.replace('_', ' ')})`).join(', ')}.` : '';
    const summary = (opts.summary ?? `${merge.url} was merged on GitHub${merge.mergedBy ? ' by @' + merge.mergedBy : ''} at head ${short(merge.head)}. ` +
      `The base branch ${merge.base} includes it as ${short(merge.commit)}.`) + where;
    const event = h.emit({
      type: 'pr.merged', entity: first ? ['ticket', first.id] : ['project', project ?? 0], actor: opts.actor, project_id: project,
      notify, delivery: 'batched', summary,
      noticeBody: summary + (tickets.length ? ' Ticket status is unchanged; a ticket completes when its signed-off heads merge.' : ''),
      payload: { pr: merge.url, repository_id: merge.repoId, number: merge.number, head: merge.head, commit: merge.commit, base: merge.base,
        ...(merge.mergedAt ? { merged_at: merge.mergedAt } : {}), ...(merge.mergedBy ? { merged_by: merge.mergedBy } : {}),
        source: opts.actor === undefined ? 'github' : 'serve', tickets: tickets.map(ticket => ticket.id), projects, ...opts.payload },
    });
    h.db.run('UPDATE forge_pr_merges SET event_id=? WHERE repo_id=? AND pr_number=?', event, merge.repoId, merge.number);
    if (opts.actor !== undefined) for (const ticket of tickets) h.logTicket(ticket.id, opts.actor, 'note', summary);
    return event;
  });
}
