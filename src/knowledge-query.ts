// Explicit opt-in search for KB/Find; legacy search and tags_list stay unchanged.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { HarnessError } from './harness.ts';
import type { Harness } from './harness.ts';
import { visibleConversation } from './peer-chat.ts';
import { ftsQuery } from './db.ts';

export const KNOWLEDGE_TYPES = ['articles', 'conversations', 'tickets'] as const;
export const knowledgeShape = {
  types: z.array(z.enum(KNOWLEDGE_TYPES)).max(3).optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  query: z.string().max(300).optional(),
  continuation: z.string().max(2000).optional(),
};
const schema = z.object(knowledgeShape).strict();
type Kind = typeof KNOWLEDGE_TYPES[number];
export type KnowledgeOptions = z.infer<typeof schema>;
export type KnowledgeRow = { ref: string; title: string; tags: string[]; updated_at: string; snippet: string; status?: string };
const beforeSchema = z.object({ articles: z.number().int().nonnegative(), conversations: z.number().int().nonnegative(), tickets: z.number().int().nonnegative() }).strict();
const cursorSchema = z.object({ key: z.string(), revision: z.string(), before: beforeSchema }).strict();
const secret = randomBytes(32);
const contexts = new WeakMap<Harness, string>(); // Identity only; no cross-context result cache.
const sign = (payload: string) => createHmac('sha256', secret).update(payload).digest('hex');
// Event IDs miss silent writes such as conv_edit. SQLite's connection-local change
// counter covers those (including FTS/tag changes), while data_version covers commits
// from other connections. Unrelated writes and rolled-back local writes may restart
// conservatively; no database-wide scan or mutation-hook/schema change is needed.
const revisionOf = (h: Harness) => JSON.stringify([
  h.db.get<{ data_version: number }>('PRAGMA data_version')!.data_version,
  h.db.get<{ n: number }>('SELECT total_changes() AS n')!.n,
]);
const specs = {
  articles: { table: 'kb_articles', entity: 'kb_article', fts: 'kb_fts', projection: "'kb:'||slug AS ref, title, updated_at, substr(body,1,160) AS snippet", live: 'archived=0' },
  conversations: { table: 'conversations', entity: 'conversation', fts: 'conv_fts', projection: "'C-'||id AS ref, title, updated_at, substr(COALESCE(summary,agenda),1,160) AS snippet, status", live: '1=1' },
  tickets: { table: 'tickets', entity: 'ticket', fts: '', projection: "'T-'||id AS ref, title, updated_at, substr(brief,1,160) AS snippet, status", live: '1=1' },
};

/** Caller and DB come from the authorized tool context. Filter peer chats before scanning candidates or computing counts.
 * Bounded continuation visits every ID eventually: 50 candidates/type, soft 100ms/request.
 * The deadline is cooperative; a single indexed entity lookup cannot be interrupted.
 */
export function queryKnowledge(h: Harness, callerId: number, input: KnowledgeOptions) {
  h.staff(callerId);
  const opts = schema.parse(input);
  const types = KNOWLEDGE_TYPES.filter(t => !opts.types?.length || opts.types.includes(t));
  const tags = [...new Set((opts.tags ?? []).map(t => t.toLowerCase().replace(/^#/, '').replace(/\s+/g, '-')).filter(Boolean))];
  const query = opts.query?.trim() ?? '', fts = ftsQuery(query);
  if (!contexts.has(h)) contexts.set(h, randomUUID());
  const key = createHash('sha256').update(JSON.stringify([contexts.get(h), callerId, types, tags.slice().sort(), query])).digest('hex');
  const revision = revisionOf(h);
  const candidatesFor = (kind: Kind) => kind === 'conversations'
    ? { from: `conversations c WHERE ${visibleConversation}`, args: [callerId] }
    : { from: `${specs[kind].table} WHERE 1=1`, args: [] };
  const before = { articles: 0, conversations: 0, tickets: 0 };
  if (opts.continuation) {
    let cursor;
    try {
      const [payload, signature] = opts.continuation.split('.');
      if (signature !== sign(payload)) throw Error('Invalid signature');
      cursor = cursorSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
    }
    catch { throw new HarnessError('Invalid Knowledge Base continuation. Start a new search.'); }
    if (cursor.key !== key) throw new HarnessError('Search filters changed. Start a new search.');
    if (cursor.revision !== revision) throw new HarnessError('Knowledge changed during this search. Start a new search.');
    Object.assign(before, cursor.before);
  } else {
    for (const kind of types) {
      const { from, args } = candidatesFor(kind);
      before[kind] = h.db.get<{ n: number }>(`SELECT COALESCE(MAX(id),0)+1 AS n FROM ${from}`, ...args)!.n;
    }
  }
  const rows: Record<Kind, KnowledgeRow[]> = { articles: [], conversations: [], tickets: [] };
  const counts: Record<Kind, number> = { articles: 0, conversations: 0, tickets: 0 };
  const facets = new Map<string, number>(tags.map(t => [t, 0]));
  const deadline = performance.now() + 100;
  let scanned = 0;
  for (const kind of types) {
    const spec = specs[kind];
    if (!before[kind]) continue;
    const { from, args } = candidatesFor(kind);
    const candidates = h.db.all<{ id: number }>(`SELECT id FROM ${from} AND id<? ORDER BY id DESC LIMIT 50`, ...args, before[kind]);
    for (const { id } of candidates) {
      if (scanned && performance.now() >= deadline) break;
      before[kind] = id;
      scanned++;
      const textCondition = !query ? '' : spec.fts
        ? (fts ? ` AND id IN (SELECT rowid FROM ${spec.fts} WHERE rowid=? AND ${spec.fts} MATCH ?)` : ' AND 0')
        : ' AND (title LIKE ? OR brief LIKE ?)';
      const params: (string | number)[] = [id];
      if (query && spec.fts && fts) params.push(id, fts);
      if (query && !spec.fts) params.push(`%${query}%`, `%${query}%`);
      const row = h.db.get<Omit<KnowledgeRow, 'tags'>>(`SELECT ${spec.projection} FROM ${spec.table} WHERE id=? AND ${spec.live}${textCondition}`, ...params);
      if (!row) continue;
      const entityTags = h.tagsOf(spec.entity, id);
      if (!tags.every(t => entityTags.includes(t))) continue;
      rows[kind].push({ ...row, tags: entityTags });
      counts[kind]++;
      for (const tag of entityTags) facets.set(tag, (facets.get(tag) ?? 0) + 1);
    }
    if (!h.db.get(`SELECT id FROM ${from} AND id<? LIMIT 1`, ...args, before[kind])) before[kind] = 0;
  }
  const complete = types.every(t => before[t] === 0);
  if (revisionOf(h) !== revision)
    throw new HarnessError('Knowledge changed during this search. Start a new search.');
  const payload = Buffer.from(JSON.stringify({ key, revision, before })).toString('base64url');
  return { ...rows, counts, tags: [...facets].map(([tag, uses]) => ({ tag, uses })), complete, scanned,
    continuation: complete ? null : `${payload}.${sign(payload)}`,
    display_limit: 200, candidate_limit: 50, soft_budget_ms: 100 };
}
