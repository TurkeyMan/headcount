// Explicit pane resources; caller must authenticate/authorize before invoking these builders.
import { existsSync, realpathSync, statSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Harness } from './harness.ts';
import type { Session } from './harness.ts';
import { companyRootKey } from './company.ts';

export function webDm(h: Harness, meId: number, other: number) {
  return h.db.get<{ id: number }>(
    `SELECT c.id FROM conversations c WHERE c.kind='chat'
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       AND (SELECT COUNT(*) FROM conversation_members WHERE conversation_id=c.id)=2 ORDER BY c.updated_at DESC LIMIT 1`, meId, other)?.id
    ?? h.db.get<{ id: number }>(
    `SELECT c.id FROM conversations c WHERE c.kind='chat' AND c.title IN (?,?) AND c.created_by IN (?,?)
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       ORDER BY c.updated_at DESC LIMIT 1`, `@${h.staff(meId).handle} ↔ @${h.staff(other).handle}`, `@${h.staff(other).handle} ↔ @${h.staff(meId).handle}`, meId, other, meId, other)?.id;
}
export function webConversation(h: Harness, meId: number, id: number, before_id?: number, trackRead = true) {
  return { ...h.readConversation(id, meId, { limit: 200, before_id, trackRead }), spend: h.spendOf('conversation', id) };
}
/** T-314: the permalink window; the same validation and read rules as conv_read with around_id. */
export function webConversationAround(h: Harness, meId: number, id: number, around_id: number, before?: number, after?: number, trackRead = true) {
  return { ...h.readConversation(id, meId, { around_id, before, after, trackRead }), spend: h.spendOf('conversation', id) };
}
export function parseWebSessionLog(text: string, tail: number) {
  const entries: { at: string; kind: string; text: string }[] = [];
  for (const line of text.split('\n')) {
    const m = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] (PROMPT|STEER|TOOL|USES|THINKS) ?(.*)$/.exec(line);
    if (m) entries.push({ at: m[1], kind: m[2], text: m[3] });
    else if (entries.length && line) entries[entries.length - 1].text += '\n' + line;
  }
  return entries.slice(-tail);
}
export function paneStaffSummary(h: Harness, meId: number, handle: string) {
  const staff = h.staff(handle), dm = webDm(h, meId, staff.id);
  return { handle: staff.handle, name: staff.name, kind: staff.kind, status: staff.status,
    dm: dm ? `C-${dm}` : null,
    sessions: h.db.all<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 12', staff.id)
      .map(session => ({ id: `S-${session.id}`, status: session.status })) };
}
export function paneSessionLog(h: Harness, id: number, tail: number) {
  h.session(id); // Resolve the target in this company before any filesystem access.
  if (!Number.isSafeInteger(tail) || tail < 1 || tail > 400) throw Error('Invalid log tail');
  const file = join(h.context.logsDir, `S-${id}.log`);
  if (!existsSync(file)) return [];
  const root = realpathSync.native(h.context.logsDir), actual = realpathSync.native(file);
  if (companyRootKey(root) !== companyRootKey(h.context.logsDir) || relative(root, actual) !== basename(file))
    throw Error('Noncanonical session log');
  if (statSync(actual).size > 2_000_000) throw Error('Session log exceeds prototype bound');
  return parseWebSessionLog(readFileSync(actual, 'utf8'), tail);
}
