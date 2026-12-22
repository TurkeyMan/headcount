// T-49: who an idle agent is waiting on, worked out from existing records. Shared by the web UI (the hourglass card) and the
// host (T-56: an agent that is visibly waiting on someone is never nudged). Moved here unchanged from web.ts (C-44).
import { restCategory, shortLabel } from './harness.ts';
import type { Harness, RestNote, Session, Staff, Ticket } from './harness.ts';

/** Agent states (web.ts activity) in which an agent can be waiting. */
export const IDLE = new Set(['stopped', 'sleeping', 'needs_input']);
export type Wait = { who: string; who_paused: boolean; why: 'decision' | 'assistance' | 'review' | 'signoff' | 'worker' | 'question'; ref: string; label: string | null; title: string | null; chat?: string | null };
type Msg = { id: number; author_id: number; conversation_id: number; body: string; title: string };

/** Everything waitingOn reads, fetched in a fixed handful of queries per call (not per agent; review C-34). */
export function waitInputs(h: Harness) {
  const staff = new Map(h.db.all<Staff>('SELECT * FROM staff').map(x => [x.id, x]));
  const live = new Map<number, Session>(), onTicket = new Map<number, Session[]>();
  for (const x of h.db.all<Session>(`SELECT * FROM sessions WHERE status IN ('queued','running','idle') ORDER BY id`)) {
    live.set(x.staff_id, x);   // the latest wins, as in activeSession
    if (x.ticket_id) onTicket.set(x.ticket_id, [...onTicket.get(x.ticket_id) ?? [], x]);
  }
  const reviewers = new Set(h.db.all<{ staff_id: number }>(`SELECT DISTINCT s.staff_id FROM seats s JOIN positions p ON p.id=s.position_id
    WHERE p.kind='worker' AND p.slug LIKE '%review%' AND (s.until IS NULL OR s.until>?)`, new Date().toISOString()).map(r => r.staff_id));
  const requests = new Map<number, { id: number; to_id: number; question: string; conversation_id: number | null; kind: string }[]>();
  for (const r of h.db.all<{ id: number; asker_id: number; to_id: number; question: string; conversation_id: number | null; kind: string }>(`SELECT id, asker_id, to_id, question, conversation_id, kind FROM requests WHERE status='open' ORDER BY id`))
    requests.set(r.asker_id, [...requests.get(r.asker_id) ?? [], r]);
  const tickets = h.db.all<Ticket>(`SELECT * FROM tickets WHERE status NOT IN ('done','cancelled') ORDER BY id`);
  const openIds = new Set(tickets.map(t => t.id));
  // each agent's latest local message (index messages_author), kept only when it is in an open conversation and @mentions someone
  const last = new Map<number, Msg>();
  for (const m of h.db.all<Msg & { status: string }>(`SELECT m.id, m.author_id, m.conversation_id, m.body, c.title, c.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
      WHERE m.id IN (SELECT (SELECT MAX(id) FROM messages
        WHERE author_id=s.id AND conversation_id NOT IN (SELECT conversation_id FROM peer_chats))
        FROM staff s WHERE s.kind='agent' AND s.status<>'retired')`))
    if (m.status === 'open' && m.body.includes('@') && staff.get(m.author_id)?.kind === 'agent') last.set(m.author_id, m);
  // who has posted in those conversations, and their latest message there
  const latestIn = new Map<string, number>();
  const convs = [...new Set([...last.values()].map(m => m.conversation_id))];
  if (convs.length) for (const r of h.db.all<{ c: number; a: number; mx: number }>(`SELECT conversation_id c, author_id a, MAX(id) mx FROM messages WHERE conversation_id IN (${convs.map(() => '?').join(',')}) GROUP BY conversation_id, author_id`, ...convs))
    latestIn.set(`${r.c}:${r.a}`, r.mx);
  const byHandle = new Map([...staff.values()].map(x => [x.handle, x]));
  // T-56: each agent's latest rest note, kept only while fresh: written in its live session, which has finished no turn since
  const rest = new Map<number, RestNote>();
  for (const r of h.db.all<RestNote>(`SELECT r.* FROM rest_notes r WHERE r.id IN (SELECT MAX(id) FROM rest_notes GROUP BY staff_id)`)) {
    const x = live.get(r.staff_id);
    if (x && r.session_id === x.id && x.turns <= r.turns + 1) rest.set(r.staff_id, r);
  }
  return { staff, live, onTicket, reviewers, requests, tickets, openIds, last, latestIn, byHandle, rest };
}
export type WaitInputs = ReturnType<typeof waitInputs>;

/** T-49: who an idle agent is waiting on. Strongest first:
 *  decision / assistance: it has an open ask_decision or ask_assistance, waiting on whoever must answer.
 *  review / signoff: its ticket (assigned, or its session's) is in review, waiting on any reviewer-pool agent with a live session on it, then the owner.
 *  worker: it owns an open ticket whose assignee is mid-turn, waiting on that worker.
 *  question (weakest, C-14): its latest message @mentions someone who has not posted in that conversation since; any newer local message of its own drops it.
 *  Paused members (T-43) show as paused, not waiting. Only agents with a live session, not on a done or cancelled ticket, wait on anything but a request. */
export function waitingOn(s: Staff, state: string, w: WaitInputs): Wait[] {
  if (s.kind !== 'agent' || !IDLE.has(state)) return [];
  const out: Wait[] = [];
  const add = (id: number, x: Omit<Wait, 'who' | 'who_paused'>) => {
    const p = w.staff.get(id);
    if (!p || id === s.id || p.status === 'retired' || out.some(o => o.who === '@' + p.handle && (o.ref === x.ref || x.why === 'question'))) return;
    out.push({ who: '@' + p.handle, who_paused: p.status === 'paused', ...x });
  };
  const tref = (t: Ticket) => ({ ref: `T-${t.id}`, label: shortLabel(t), title: t.title });
  for (const r of w.requests.get(s.id) ?? [])
    add(r.to_id, { why: r.kind === 'assistance' ? 'assistance' : 'decision', ref: `D-${r.id}`, label: null, title: r.question, chat: r.conversation_id ? `C-${r.conversation_id}` : null });
  // A worker whose ticket is signed off or cancelled is only waiting to be told to end its session: nothing to show.
  const live = w.live.get(s.id);
  if (!live || (live.ticket_id && !w.openIds.has(live.ticket_id))) return out;
  // Its ticket: the one it is assigned, or the one its session works. Until T-36, spawning a reviewer makes the reviewer the
  // assignee (T-25), so the author is found by its live session on the ticket, and reviewers by their seat in a reviewer pool.
  for (const t of w.tickets.filter(t => ['review', 'signed_off'].includes(t.status) && (t.assignee_id === s.id || t.id === live.ticket_id))) {
    if (t.status === 'review' && !w.reviewers.has(s.id))
      for (const x of w.onTicket.get(t.id) ?? []) if (w.reviewers.has(x.staff_id)) add(x.staff_id, { why: 'review', ...tref(t) });
    if (t.owner_id) add(t.owner_id, { why: 'signoff', ...tref(t) });
  }
  // Its open tickets whose assignee is mid-turn on that ticket (not on some other session).
  for (const t of w.tickets.filter(t => t.owner_id === s.id && t.assignee_id && t.assignee_id !== s.id && (t.status === 'open' || t.status === 'in_progress')))
    if ((w.onTicket.get(t.id) ?? []).some(x => x.staff_id === t.assignee_id && (x.status === 'queued' || x.status === 'running'))) add(t.assignee_id!, { why: 'worker', ...tref(t) });
  const m = w.last.get(s.id);
  if (m) for (const handle of new Set([...m.body.matchAll(/(?<![\w.])@([a-z0-9][a-z0-9_-]*)/g)].map(x => x[1]))) {
    const p = w.byHandle.get(handle);
    if (p && (w.latestIn.get(`${m.conversation_id}:${p.id}`) ?? 0) < m.id) add(p.id, { why: 'question', ref: `C-${m.conversation_id}`, label: null, title: m.title });
  }
  return out;
}

/** T-56: the agent's own stated reason for stopping, while fresh (see waitInputs). Shown on the waiting card; derived signals stay the source of truth. */
export function restOf(s: Staff, state: string, w: WaitInputs) {
  const r = s.kind === 'agent' && IDLE.has(state) ? w.rest.get(s.id) : undefined;
  return r ? { category: restCategory(r.category), reason: r.reason, on: r.on_ref, ticket: r.ticket_id ? `T-${r.ticket_id}` : null, at: r.created_at } : null;
}
