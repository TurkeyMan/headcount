// The compact memory index shown to sessions up front (startup prompt and whoami). Bodies are read with context_get.
import type { Harness, MemoryIndexEntry } from './harness.ts';

/** Entries listed per scope before the rest are counted; context_get without a key lists them all. */
export const INDEX_SCOPE_MAX = 40;
/** Entries listed across all scopes together. Scopes past the budget are named in one continuation line. */
export const INDEX_TOTAL_MAX = 80;
/** Scope names spelled out in that continuation line. */
const OMITTED_NAMES = 5;

const line = (e: MemoryIndexEntry) => e.more ? `${e.key} — ${e.summary} (${e.chars} chars)` : `${e.key}: ${e.summary}`;
const listAll = (scope: string) => `context_get with scope "${scope}" and no key lists them all`;

type Index = ReturnType<Harness['memoryIndex']>;
export type BoundedIndex = {
  personal: string[];
  roles: { slug: string; title: string; lines: string[] }[];
  projects: { slug: string; name: string; lines: string[] }[];
  /** Scopes left out once the overall budget is spent, or null. */
  omitted: string | null;
};

/**
 * One line per memory, in a fixed order: personal, then roles in seat order, then projects. Roles and projects without
 * memories are left out. A memory whose body is
 * exactly its index line (a short legacy note) reads "key: text", as before; one with more behind it reads
 * "key — summary (N chars)". Each scope shows at most INDEX_SCOPE_MAX entries and all scopes together at most
 * INDEX_TOTAL_MAX; a cut scope ends with a pointer to its full index, and scopes with no room left are named once.
 */
export function boundIndex(index: Index): BoundedIndex {
  let budget = INDEX_TOTAL_MAX;
  const skipped: { scope: string; count: number }[] = [];
  // An empty scope adds nothing, so any number of empty seats leaves the index the same size.
  const take = (entries: MemoryIndexEntry[], scope: string): string[] | null => {
    if (!entries.length) return null;
    if (!budget) { skipped.push({ scope, count: entries.length }); return null; }
    const shown = Math.min(entries.length, INDEX_SCOPE_MAX, budget);
    budget -= shown;
    const lines = entries.slice(0, shown).map(line);
    if (shown < entries.length) lines.push(`… ${entries.length - shown} more; ${listAll(scope)}`);
    return lines;
  };
  const personal = take(index.personal, 'me') ?? [];
  const roles = index.roles.flatMap(r => { const lines = take(r.entries, r.slug); return lines ? [{ slug: r.slug, title: r.title, lines }] : []; });
  const projects = index.projects.flatMap(p => { const lines = take(p.entries, `P:${p.slug}`); return lines ? [{ slug: p.slug, name: p.name, lines }] : []; });
  const count = skipped.reduce((n, s) => n + s.count, 0);
  const names = skipped.slice(0, OMITTED_NAMES).map(s => `"${s.scope}"`).join(', ') + (skipped.length > OMITTED_NAMES ? ', …' : '');
  const omitted = skipped.length
    ? `… ${count} more memories in ${skipped.length} more scope${skipped.length > 1 ? 's' : ''} (${names}); context_get with a scope and no key lists its memories`
    : null;
  return { personal, roles, projects, omitted };
}

export const MEMORY_FETCH_HINT = 'Entries marked with a size have more behind the summary: read one with context_get(scope, key).';

/** whoami's memory fields: personal, per seated role, and per active project, within the overall budget. */
export function whoamiMemory(h: Harness, staffId: number, session?: { ticket_id: number | null; position_id: number | null }) {
  const index = boundIndex(h.memoryIndex(staffId, { ticketId: session?.ticket_id, positionId: session?.position_id }));
  return {
    my_context: index.personal,
    position_context: Object.fromEntries(index.roles.map(r => [r.slug, r.lines])),
    project_context: Object.fromEntries(index.projects.map(p => [`P:${p.slug}`, p.lines])),
    ...(index.omitted ? { memory_omitted: index.omitted } : {}),
    memory_fetch: MEMORY_FETCH_HINT,
  };
}
