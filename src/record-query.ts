import { randomUUID } from 'node:crypto';
import type { CompanyContext } from './company.ts';
import { RECORD_HANDOVER_RECIPIENT } from './db.ts';
import { HarnessError } from './harness.ts';
import type { Harness, Session } from './harness.ts';
import { recordsFor } from './records.ts';
import type { Turnlet } from './records.ts';

const PAGE_BYTES = 16 * 1024 * 1024;
const SESSIONS_PER_PAGE = 128;
const EXCERPT_CHARS = 240;
const CURSOR_LIFETIME_MS = 10 * 60_000;
const MAX_CURSORS = 1024;

type Position = { session: number; afterEntry: number };
type Cursor = { company: CompanyContext; caller: number; query: string; position: Position; expires: number };
const cursors = new Map<string, Cursor>();

function resumePosition(h: Harness, caller: number, query: string, token?: string): Position {
  if (!token) return { session: Number.MAX_SAFE_INTEGER, afterEntry: 0 };
  const cursor = cursors.get(token);
  if (!cursor || cursor.expires <= Date.now() || cursor.company !== h.context
    || cursor.caller !== caller || cursor.query !== query)
    throw new HarnessError('Search cursor is invalid or expired. Start a new search.');
  return cursor.position;
}

function saveCursor(h: Harness, caller: number, query: string, position: Position | undefined): string | null {
  if (!position) return null;
  if (cursors.size >= MAX_CURSORS) cursors.delete(cursors.keys().next().value!);
  const token = randomUUID();
  cursors.set(token, { company: h.context, caller, query, position, expires: Date.now() + CURSOR_LIFETIME_MS });
  return token;
}

type Candidate = Pick<Session, 'id' | 'staff_id' | 'switch_json'>;

function readableCandidates(h: Harness, by: number, ceiling: number): Candidate[] {
  const caller = h.staff(by), limit = SESSIONS_PER_PAGE + 1;
  if (caller.kind === 'human') return h.db.all<Candidate>(
    'SELECT id,staff_id,switch_json FROM sessions WHERE id<=? ORDER BY id DESC LIMIT ?', ceiling, limit);

  const handovers = h.db.all<Candidate>(`
    SELECT id,staff_id,switch_json FROM sessions INDEXED BY sessions_record_handover
    WHERE (${RECORD_HANDOVER_RECIPIENT}) IS NOT NULL AND (${RECORD_HANDOVER_RECIPIENT})=? AND id<=?
    ORDER BY id DESC LIMIT ?
  `, by, ceiling, limit).filter(session => h.mayReadRecord(by, session));
  let candidates = handovers;
  const owners = new Set([by, ...h.managedRecordOwners(caller)]);
  for (const owner of owners) {
    const own = h.db.all<Candidate>(`
      SELECT id,staff_id,switch_json FROM sessions INDEXED BY sessions_record_owner
      WHERE staff_id=? AND id<=? ORDER BY id DESC LIMIT ?
    `, owner, ceiling, limit);
    const byId = new Map([...candidates, ...own].map(session => [session.id, session]));
    candidates = [...byId.values()].sort((a, b) => b.id - a.id).slice(0, limit);
  }
  return candidates.filter(session => h.mayReadRecord(by, session));
}

function entryText(entry: Turnlet): string {
  if (entry.kind === 'text') return entry.text;
  return entry.kind === 'call' ? `${entry.name} ${entry.input}` : `${entry.name}: ${entry.output}`;
}

function excerpt(text: string, position = 0): string {
  const start = Math.max(0, position - 48), end = start + EXCERPT_CHARS;
  return (start > 0 ? '…' : '') + text.slice(start, end) + (text.length > end ? '…' : '');
}

type Match = { session: string; agent: string; entry: number; role: Turnlet['role']; excerpt: string;
  context?: { entry: number; role: Turnlet['role']; excerpt: string }[] };

export function querySessionRecords(h: Harness, by: number, opts: { query: string; limit: number; context: number; cursor?: string }) {
  const pattern = new RegExp(opts.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  const records = recordsFor(h.context);
  const position = resumePosition(h, by, opts.query, opts.cursor);
  const candidates = readableCandidates(h, by, position.session);
  const matches: Match[] = [];
  let bytes = 0, skipped = 0;
  const page = (next?: Position) => ({
    matches, next_cursor: saveCursor(h, by, opts.query, next), skipped_large_records: skipped,
  });
  for (const [index, session] of candidates.entries()) {
    const afterEntry = position.session === session.id ? position.afterEntry : 0;
    const resume = { session: session.id, afterEntry };
    if (index === SESSIONS_PER_PAGE) return page(resume);
    if (!h.mayReadRecord(by, session)) continue;
    const budget = PAGE_BYTES - bytes;
    if (!budget) return page(resume);
    const record = records.queryRecord(session.id, budget);
    if (!record) {
      // Only classify a record as oversized after giving it the full budget. This
      // also ends the page after a decode attempt whose output exhausted the budget.
      if (bytes > 0) return page(resume);
      bytes = PAGE_BYTES;
      if (h.mayReadRecord(by, h.session(session.id))) skipped++;
      continue;
    }
    bytes += record.bytes;
    if (!h.mayReadRecord(by, h.session(session.id))) continue;
    const { entries } = record;
    for (let i = afterEntry; i < entries.length; i++) {
      const text = entryText(entries[i]), hit = pattern.exec(text);
      if (!hit) continue;
      const match: Match = {
        session: `S-${session.id}`, agent: '@' + h.staff(session.staff_id).handle,
        entry: i + 1, role: entries[i].role, excerpt: excerpt(text, hit.index),
      };
      if (opts.context) {
        match.context = [];
        for (let j = Math.max(0, i - opts.context); j <= Math.min(entries.length - 1, i + opts.context); j++) {
          if (j !== i) match.context.push({ entry: j + 1, role: entries[j].role, excerpt: excerpt(entryText(entries[j])) });
        }
      }
      matches.push(match);
      if (matches.length === opts.limit) {
        const next = candidates[index + 1];
        return page(i + 1 < entries.length ? { session: session.id, afterEntry: i + 1 }
          : next ? { session: next.id, afterEntry: 0 } : undefined);
      }
    }
  }
  return page();
}
