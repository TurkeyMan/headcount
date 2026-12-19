
import { now } from './db.ts';
import { requireWritableForgeAccount, type ForgeAccess } from './forge-config.ts';
import { ForgeTransportError } from './forge-host.ts';
import type { GithubForge } from './github-forge.ts';
import { HarnessError, type Harness } from './harness.ts';

const ISSUE_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[\w.-]+)\/issues\/([1-9]\d{0,15})\/?$/i;
const LABELS: Record<string, string> = { in_progress: 'status:in-progress', blocked: 'status:blocked', review: 'status:in-review' };
const RETRY = 60_000;
const fail = (message: string): never => { throw new HarnessError(message); };

export interface TicketIssue {
  repo_id: string;
  issue_number: number;
  issue_url: string;
}

interface IssueBinding {
  project_id: number;
  repo_id: string;
  name: string;
  account_id: number;
  generation: number;
  revision: number;
  access: ForgeAccess;
}

export function canAccessIssueProject(h: Harness, by: number, session: number | undefined, project: number) {
  const staff = h.staff(by);
  if (staff.status === 'retired') return false;
  if (staff.kind !== 'agent') return true;
  const current = session === undefined ? undefined : h.session(session);
  const roles = current?.staff_id === by && current.position_id ? [h.position(current.position_id)] : h.seatsOf(by);
  return roles.some(role => role.project_id === null || role.project_id === project);
}

const BINDINGS = `SELECT p.project_id, p.repo_id, r.name, p.account_id, a.generation, coalesce(v.revision,0) revision, p.access
  FROM forge_project_repositories p JOIN forge_account_repositories r USING (account_id, repo_id)
  JOIN forge_accounts a ON a.id=p.account_id JOIN projects j ON j.id=p.project_id
  LEFT JOIN forge_project_revisions v ON v.project_id=p.project_id WHERE j.status='active'`;

function parseIssueUrl(url: string) {
  const match = ISSUE_URL.exec(url.trim());
  if (!match || !Number.isSafeInteger(Number(match[2])))
    throw new HarnessError('Give a GitHub issue URL such as https://github.com/owner/repo/issues/12.');
  return { name: match[1].toLowerCase(), number: Number(match[2]) };
}

export function issueWriteTarget(h: Harness, by: number, session: number | undefined, url: string) {
  if (h.staff(by).status !== 'active') throw new HarnessError('Only active staff can change GitHub issues.');
  const { name, number } = parseIssueUrl(url);
  const bindings = h.db.all<IssueBinding>(BINDINGS + ' AND lower(r.name)=? ORDER BY p.project_id', name)
    .filter(b => canAccessIssueProject(h, by, session, b.project_id));
  if (!bindings.length) throw new HarnessError('This GitHub issue is outside the active project repositories you can access.');
  if (new Set(bindings.map(b => b.account_id)).size > 1)
    throw new HarnessError('More than one forge account links this repository. Ask a manager to use one account.');
  // A read-only project link never lends write access, even when another project links the repository read-write.
  const binding = bindings.find(b => b.access === 'read_write')
    ?? fail('Your projects link ' + bindings[0].name + ' read-only. A manager allows writes under Projects → Forge repositories.');
  requireWritableForgeAccount(h, binding.account_id);
  return { binding, number, url: `https://github.com/${binding.name}/issues/${number}` };
}

export function ticketIssue(h: Harness, ticket: number) {
  return h.db.get<TicketIssue>('SELECT repo_id, issue_number, issue_url FROM ticket_forge_issues WHERE ticket_id=?', ticket) ?? null;
}

/** Runs in the ticket transaction. The declared pointer and local ticket state never depend on a live GitHub request. */
export function setTicketIssue(h: Harness, ticket: number, by: number, session: number | undefined, value: string) {
  const current = ticketIssue(h, ticket);
  if (!value.trim()) {
    if (current) h.db.run('DELETE FROM ticket_forge_issues WHERE ticket_id=?', ticket);
    return current ? 'GitHub issue link cleared' : undefined;
  }
  const { name, number } = parseIssueUrl(value), project = h.ticket(ticket).project_id;
  const binding = h.db.get<IssueBinding>(BINDINGS + ' AND p.project_id=? AND lower(r.name)=?', project, name);
  if (!binding || !canAccessIssueProject(h, by, session, binding.project_id))
    throw new HarnessError('The GitHub issue must belong to a repository linked to this active ticket project that you can access.');
  if (current?.repo_id === binding.repo_id && current.issue_number === number) return;
  if (h.db.get('SELECT 1 FROM ticket_forge_issues WHERE repo_id=? AND issue_number=?', binding.repo_id, number))
    throw new HarnessError('A ticket already links this GitHub issue. Clear that link before moving it.');
  if (current) h.db.run('DELETE FROM ticket_forge_issues WHERE ticket_id=?', ticket);
  const url = `https://github.com/${binding.name}/issues/${number}`;
  h.db.run('INSERT INTO ticket_forge_issues (ticket_id,repo_id,issue_number,issue_url,linked_at) VALUES (?,?,?,?,?)',
    ticket, binding.repo_id, number, url, now());
  h.db.run('UPDATE forge_ticket_issue_repos SET due_at=0 WHERE project_id=? AND repo_id=?', binding.project_id, binding.repo_id);
  return 'GitHub issue linked ' + url;
}

export function checkTicketIssueProject(h: Harness, ticket: number, project: number) {
  const issue = ticketIssue(h, ticket);
  if (issue && !h.db.get(BINDINGS + ' AND p.project_id=? AND p.repo_id=?', project, issue.repo_id))
    throw new HarnessError('Clear the GitHub issue link or choose a repository linked to the new ticket project.');
}

interface Pending extends TicketIssue {
  id: number;
  ticket_id: number;
  status: string;
  project_id: number;
  failure_key: string | null;
}

/** An open link watches only for new comments on its own issue, through its current project's binding. */
export function observedTicketIssues(h: Harness, scope?: { repo_id: string; project_id: number }) {
  return h.db.all<{ id: number; ticket_id: number; project_id: number; repo_id: string; issue_number: number; linked_at: string; recipient: number | null }>(
    `SELECT i.id, i.ticket_id, t.project_id, i.repo_id, i.issue_number, i.linked_at, coalesce(t.assignee_id,t.owner_id) recipient
     FROM ticket_forge_issues i JOIN tickets t ON t.id=i.ticket_id JOIN projects j ON j.id=t.project_id
     JOIN forge_project_repositories p ON p.project_id=t.project_id AND p.repo_id=i.repo_id
     WHERE t.status NOT IN ('done','cancelled') AND j.status='active'
     ${scope === undefined ? '' : 'AND i.repo_id=? AND t.project_id=?'} ORDER BY i.id`, ...(scope ? [scope.repo_id, scope.project_id] : []));
}

type IssueSyncApi = Pick<GithubForge, 'writable' | 'readIssueForWrite' | 'addIssueLabel' | 'removeIssueLabel' | 'setIssueState'>;

export async function syncTicketIssues(h: Harness, api: IssueSyncApi, clock: () => number, stopped: () => boolean) {
  const pending = h.db.all<Pending>(`SELECT i.*, t.status, t.project_id FROM ticket_forge_issues i JOIN tickets t ON t.id=i.ticket_id
    WHERE i.synced_status IS NOT t.status AND i.due_at<=? ORDER BY i.due_at,i.id LIMIT 4`, clock());
  for (const row of pending) {
    if (stopped()) return;
    const lookup = () => h.db.get<IssueBinding>(BINDINGS + ' AND p.project_id=? AND p.repo_id=?', row.project_id, row.repo_id);
    const binding = lookup();
    const sameTicket = () => !!h.db.get(`SELECT 1 FROM ticket_forge_issues i JOIN tickets t ON t.id=i.ticket_id
      WHERE i.id=? AND t.status=? AND t.project_id=?`, row.id, row.status, row.project_id);
    const eligible = () => {
      if (stopped() || !binding || !sameTicket()) return false;
      const current = lookup();
      return current?.account_id === binding.account_id && current.generation === binding.generation && current.revision === binding.revision
        && current.access === 'read_write'
        && !!h.db.get("SELECT 1 FROM forge_accounts WHERE id=? AND access='read_write' AND state<>'disconnected' AND credential_ref IS NOT NULL", current.account_id);
    };
    const fence = binding ? [binding.account_id, binding.generation, binding.revision].join('/') : 'unbound';
    try {
      if (!binding) throw new HarnessError('The ticket project no longer links this GitHub repository.');
      if (binding.access !== 'read_write') throw new HarnessError('The ticket project links this GitHub repository read-only, so Serve does not update the issue.');
      requireWritableForgeAccount(h, binding.account_id);
      const repo = await api.writable(h, binding.account_id, row.repo_id);
      if (!eligible()) continue;
      const issue = await api.readIssueForWrite(repo, row.issue_number);
      const label = LABELS[row.status];
      for (const current of issue.labels) {
        if (!eligible()) break;
        if (current.toLowerCase().startsWith('status:') && current.toLowerCase() !== label)
          await api.removeIssueLabel(repo, row.issue_number, current);
      }
      if (label && !issue.labels.some(name => name.toLowerCase() === label) && eligible())
        await api.addIssueLabel(repo, row.issue_number, label, eligible);
      if (row.status === 'done' && (issue.state !== 'closed' || issue.state_reason !== 'completed') && eligible())
        await api.setIssueState(repo, row.issue_number, 'closed', 'completed');
      if (eligible()) h.db.run('UPDATE ticket_forge_issues SET synced_status=?, due_at=0, failure_key=NULL WHERE id=?', row.status, row.id);
    } catch (error) {
      if (stopped() || !sameTicket()) continue;
      const status = error instanceof ForgeTransportError ? error.status : undefined;
      const message = error instanceof HarnessError ? error.message
        : status === 401 || status === 403 || status === 404
          ? `GitHub refused issue sync (${status}). Check the issue and the token's Issues: Read and write permission.`
          : 'GitHub issue sync could not finish. Serve will retry.';
      const key = `${fence}/${message}`;
      const due = Math.max(clock() + RETRY, error instanceof ForgeTransportError ? error.retryAt ?? 0 : 0);
      h.db.tx(() => {
        if (row.failure_key !== key) h.emit({ type: 'forge.issue.sync_failed', entity: ['ticket', row.ticket_id],
          project_id: row.project_id, explicitOnly: true, summary: `T-${row.ticket_id}: ${message}`,
          payload: { url: row.issue_url } });
        h.db.run('UPDATE ticket_forge_issues SET due_at=?, failure_key=? WHERE id=?', due, key, row.id);
      });
    }
  }
}
