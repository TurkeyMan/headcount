// Slow clock alerts; reads only. The events table makes reminders survive host restarts.
import type { Harness, Request } from './harness.ts';
import { waitInputs, waitingOn, restOf } from './waiting.ts';

export const CLOCK_SCAN_MS = 10 * 60_000;
export const CLOCK_DAY_MS = 24 * 60 * 60_000;
export const DECISION_REMINDER_MS = 4 * 60 * 60_000;
export type ClockEvent = Parameters<Harness['emit']>[0];

/** Called inside the host's write transaction together with emit. Never changes entity activity. */
export function clockScan(h: Harness, at = Date.now()): ClockEvent[] {
  const w = waitInputs(h), out: ClockEvent[] = [];
  const active = (id: number) => w.staff.get(id)?.status === 'active';
  // One bounded history read, rather than a full history scan for each ticket.
  const last = new Map<string, number>();
  for (const e of h.db.all<{ type: string; entity_type: string; entity_id: number; at: string }>(
    `SELECT type, entity_type, entity_id, MAX(created_at) at FROM events
      WHERE type IN ('clock.ticket_overdue','clock.ticket_stalled','clock.decision_unanswered') GROUP BY type, entity_type, entity_id`))
    last.set(`${e.type}:${e.entity_type}:${e.entity_id}`, Date.parse(e.at));
  // Daily slots are anchored to the current quiet spell, not the previous alert's scan time.
  // A real change starts a new spell; delayed scans emit once for the latest slot, never catch up in a burst.
  const due = (type: string, entity: string, id: number, firstDue: number) => {
    if (!Number.isFinite(firstDue) || at < firstDue) return false;
    const latestDue = firstDue + Math.floor((at - firstDue) / CLOCK_DAY_MS) * CLOCK_DAY_MS;
    return (last.get(`${type}:${entity}:${id}`) ?? -Infinity) < latestDue;
  };
  const activity = new Map<number, number>();
  for (const r of h.db.all<{ id: number; at: string }>(`SELECT ticket_id id, MAX(created_at) at FROM ticket_log GROUP BY ticket_id
      UNION ALL SELECT owner_id id, MAX(updated_at) at FROM items WHERE owner_type='ticket' GROUP BY owner_id`))
    activity.set(r.id, Math.max(activity.get(r.id) ?? 0, Date.parse(r.at)));
  for (const t of w.tickets) {
    const assignee = t.assignee_id ? w.staff.get(t.assignee_id) : undefined;
    if (assignee?.status === 'paused') continue;
    const notify = (t.owner_id ? [t.owner_id] : assignee ? h.managersOf(assignee).map(s => s.id) : []).filter(active);
    if (!notify.length) continue;
    const base = { entity: ['ticket', t.id] as ['ticket', number], notify, project_id: t.project_id,
      tags: h.tagsOf('ticket', t.id), delivery: 'batched' as const };
    if (t.due_at && due('clock.ticket_overdue', 'ticket', t.id, Date.parse(t.due_at)))
      out.push({ ...base, type: 'clock.ticket_overdue', summary: `T-${t.id} "${t.title}" is overdue (due ${t.due_at}). Check its priority and next step.` });
    const changed = Math.max(Date.parse(t.updated_at), activity.get(t.id) ?? 0);
    if (t.status !== 'in_progress' || !due('clock.ticket_stalled', 'ticket', t.id, changed + CLOCK_DAY_MS)) continue;
    if (assignee) {
      const session = w.live.get(assignee.id);
      const state = session?.status === 'idle' ? 'sleeping' : session?.status ?? 'stopped';
      const rest = restOf(assignee, state, w);
      if (waitingOn(assignee, state, w).length || (rest && (rest.category.startsWith('waiting') || rest.category === 'blocked' || rest.category === 'needs-human'))) continue;
    }
    out.push({ ...base, type: 'clock.ticket_stalled', summary: `T-${t.id} "${t.title}" has had no ticket activity for 24 hours. Check with its assignee and record the next step.` });
  }
  for (const r of h.db.all<Request & { last_post: string | null }>(`SELECT r.*, (SELECT MAX(created_at) FROM messages WHERE conversation_id=r.conversation_id) last_post
      FROM requests r WHERE r.status='open' AND r.kind='decision'`)) {
    const changed = Math.max(Date.parse(r.created_at), r.last_post ? Date.parse(r.last_post) : 0);
    if (!active(r.to_id) || !due('clock.decision_unanswered', 'request', r.id, changed + DECISION_REMINDER_MS)) continue;
    out.push({ type: 'clock.decision_unanswered', entity: ['request', r.id], notify: [r.to_id],
      summary: `D-${r.id} still needs your decision: ${r.question}${r.conversation_id ? ` (C-${r.conversation_id})` : ''}. Read its current version with decision_get, then answer with decision_answer.` });
  }
  return out;
}
