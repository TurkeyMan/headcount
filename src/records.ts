/**
 * T-7: the harness's own durable record of every agent session, and the ways to bring a session back from it.
 *
 * A record is `data/records/S-<n>.jsonl`, one line per entry:
 *   { seq, at, src: 'claude' | 'codex' | 'gemini' | 'harness', nid?, sub?, e }
 * - `src: 'claude'`: `e` is a Claude Code transcript entry exactly as the SDK handed it over (SessionStore.append), thinking
 *   signatures included. `nid` is the Claude session id it belongs to; `sub` the subagent subpath, if any.
 * - `src: 'codex'`: `e` is a line of the Codex rollout file, exactly as written (encrypted reasoning included). `nid` is the thread id.
 * - `src: 'gemini'`: `e` is one visible entry of an Antigravity (agy) ACP session, as a Turnlet: the prompt sent, the agent's text,
 *   a tool call or its result. agy keeps its own conversation store, which ACP does not expose, so the host writes these from the
 *   ACP stream as each turn runs (and from the history agy replays when it forks an external session). `nid` is the ACP session id.
 *   `seeded: true` marks history copied into a new ACP session from an earlier one, shown once in the record's own view.
 * - `src: 'harness'`: the harness's own markers (`e.type`: 'segment', 'switch', 'handover', ...).
 * A session can span several native sessions (after a model switch to the other runtime, or a move to another account): each run
 * of lines with one `nid` is a segment.
 *
 * Bringing a session back:
 * - Claude resumes from the record itself: the record is the SDK's SessionStore, so `load()` serves the entries back and Claude Code
 *   resumes exactly where it was, whatever has happened to its own copy (its 30-day sweep, another account's profile).
 * - Codex resumes from its own rollout while it still has it; otherwise a new thread is seeded with the recorded items
 *   (`thread/inject_items`), which are Responses API items, so the model-visible history comes back as it was.
 * - Gemini resumes natively while agy still has the session; otherwise a new ACP session's first prompt carries the recorded
 *   history as text (ACP has no way to inject items), and agy keeps it in the conversation from then on.
 * - Across runtimes nothing native carries over: the visible history (text, tool calls and results) is translated, and reasoning
 *   is left behind, because each provider's is readable only by itself.
 */
import { appendFileSync, closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { constants as zlib, createZstdDecompress, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CompanyContext, DEFAULT_COMPANY } from './company.ts';


export type RecordLine = { seq: number; at: string; src: 'claude' | 'codex' | 'gemini' | 'harness'; nid?: string; sub?: string; inherited?: true; e: any };
/**
 * Where text a runtime accepted lands in the record, noted when it was accepted. Claude keeps the uuid the host gives a streamed
 * message as its entry's id. Codex and Gemini entries carry no id of the host's: the text is the first matching user message after
 * the rollout line (Codex) or record seq (Gemini) reached when it was sent. `d` tells one delivery from another with equal text,
 * `sha`/`head` hash the whole text and its first LIVE_TEXT characters (a live entry may be cut there).
 */
export type NoticeRef = { runtime: 'claude'; uuid: string } | { runtime: 'codex'; nid: string; line: number; sha: string; head: string; d: string }
  | { runtime: 'gemini'; seq: number; d: string };
export type NoticeLanding = { entry: number | null; live_key: string | null; compacted?: true };
const textSha = (text: string) => createHash('sha256').update(text).digest('base64url');
/** The hashes a Codex NoticeRef holds for text sent to a turn. */
export const codexTextRef = (text: string) => ({ sha: textSha(text), head: textSha(text.slice(0, 8_000)) });
export class CodexForkHistoryError extends Error {}
/** A saved prefix of one rollout file. `ordinal`: the boundary's exclusive end ordinal, when the prefix is a history link. */
type RolloutPart = { path: string; end: number; ordinal?: number };
/** One thread's saved history: its generations' prefixes, oldest first. */
type RolloutPrefix = { nid: string; parts: RolloutPart[]; timestamp?: string };
/** A Codex fork's history: the fork itself, the selected thread it continues, and earlier threads, oldest first. */
export type CodexForkSplit = { fork: RolloutPrefix; selected?: RolloutPrefix; ancestors: RolloutPrefix[] };
type Entry = { type: string; uuid?: string; timestamp?: string; [k: string]: unknown };
export type Turnlet =
  | { role: 'user' | 'assistant'; kind: 'text'; text: string }
  | { role: 'assistant'; kind: 'call'; id: string; name: string; input: string }
  | { role: 'tool'; kind: 'result'; id: string; name: string; output: string };
/** An entry of a running Codex turn not yet in the record. `key`: thread and rollout line, stable while the turn runs. */
export type LiveEntry = { key: string; kind: Turnlet['kind']; role: Turnlet['role']; name: string | null; text: string; truncated?: true };
export type LiveTail = { turn: number; thread: string; started_at: string; updated_at: string; omitted: number; entries: LiveEntry[] };


const stores = new WeakMap<CompanyContext, RecordStore>();
export type RecordStore = ReturnType<typeof createRecords>;
export function recordsFor(context: CompanyContext = DEFAULT_COMPANY): RecordStore {
  let store = stores.get(context);
  if (!store) { store = createRecords(context); stores.set(context, store); }
  return store;
}
function createRecords(context: CompanyContext) {
const RECORDS_DIR = context.recordsDir;
/** A record untouched this long is compressed by the host's sweep (zstd, about 5–6× smaller). */
const RECORD_DORMANT_MS = 6 * 3_600_000;


const recordPath = (sessionId: number) => join(RECORDS_DIR, `S-${sessionId}.jsonl`);

/** What we know of each record without reading it again: next seq, claude uuids seen, codex and gemini lines per native session. */
const cache = new Map<number, { seq: number; uuids: Set<string>; codex: Map<string, number>; gemini: Map<string, number> }>();

function state(sessionId: number) {
  let st = cache.get(sessionId);
  if (!st) {
    st = { seq: 0, uuids: new Set(), codex: new Map(), gemini: new Map() };
    for (const l of readRecord(sessionId)) {
      st.seq = Math.max(st.seq, l.seq);
      if (l.src === 'claude' && l.nid) st.uuids.add(entryKey(l.nid, l.sub, l.e));
      if (l.src === 'codex' && l.nid && !l.inherited) st.codex.set(l.nid, (st.codex.get(l.nid) ?? 0) + 1);
      if (l.src === 'gemini' && l.nid) st.gemini.set(l.nid, (st.gemini.get(l.nid) ?? 0) + 1);
    }
    cache.set(sessionId, st);
  }
  return st;
}

/** Forget what is cached about a record (tests, or a record rewritten outside this process). */
function forgetRecord(sessionId?: number) { if (sessionId == null) cache.clear(); else cache.delete(sessionId); }

/** A dormant record, compressed by the sweep: one zstd frame of the whole record (`zstd -d` opens it). */
const compressedPath = (sessionId: number) => join(RECORDS_DIR, `S-${sessionId}.jsonl.zst`);
const importMarkers = join(RECORDS_DIR, '.imports');
const importMarker = (sessionId: number) => join(importMarkers, `S-${sessionId}`);

// Write the marker before writing any transcript bytes. It survives a process exit and names the native fork
// so cleanup after a database rollback can tell whether a retry already owns the same session ID.
function beginImport(sessionId: number, nid: string) {
  mkdirSync(importMarkers, { recursive: true });
  writeFileSync(importMarker(sessionId), nid, { flag: 'wx' });
}

function discardInterruptedImport(sessionId: number) {
  const marker = importMarker(sessionId);
  if (!existsSync(marker)) return;
  rmSync(recordPath(sessionId), { force: true });
  rmSync(compressedPath(sessionId), { force: true });
  forgetRecord(sessionId);
  rmSync(marker, { force: true });
}

function finishImport(sessionId: number, nid: string, committed: boolean) {
  const marker = importMarker(sessionId);
  if (!existsSync(marker) || readFileSync(marker, 'utf8') !== nid) return;
  if (committed) rmSync(marker, { force: true });
  else discardInterruptedImport(sessionId);
}

function recoverImports(hasSession: (id: number) => boolean) {
  if (!existsSync(importMarkers)) return;
  for (const file of readdirSync(importMarkers)) {
    const match = /^S-(\d+)$/.exec(file);
    if (!match) continue;
    const id = Number(match[1]);
    if (hasSession(id)) rmSync(importMarker(id), { force: true });
    else discardInterruptedImport(id);
  }
}

/** The record's text: the compressed part (if swept), then the plain part written since. Only whole lines. */
function recordText(sessionId: number): string {
  const parts: string[] = [];
  const z = compressedPath(sessionId), p = recordPath(sessionId);
  if (existsSync(z)) parts.push(zstdDecompressSync(readFileSync(z)).toString('utf8'));
  if (existsSync(p)) parts.push(readFileSync(p, 'utf8'));
  return parts.map(t => t.endsWith('\n') || !t ? t : t + '\n').join('');
}

/** The record's lines, parsed, with the text each was stored as. */
function recordLines(sessionId: number, text = recordText(sessionId)): { raw: string; l: RecordLine }[] {
  const out: { raw: string; l: RecordLine }[] = [];
  let last = 0;
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let l: RecordLine;
    try { l = JSON.parse(raw); } catch { continue; }   // a torn line from a crash: skip it
    if (l.seq <= last) continue;   // already read: a sweep interrupted between writing the archive and removing the plain part
    last = l.seq;
    out.push({ raw, l });
  }
  return out;
}

function readRecord(sessionId: number): RecordLine[] { return recordLines(sessionId).map(x => x.l); }

/**
 * Compress a record: everything so far (compressed part and plain part) becomes one zstd frame, written beside and renamed into
 * place, then the plain part is removed. Lines appended later start a new plain part, folded in by the next sweep. Readers
 * between the rename and the removal see some lines twice, and drop them by seq. Only the host may compress a record its
 * sessions can still write to, and never during a turn: it is the only writer, and this runs in one synchronous step.
 */
function compressRecord(sessionId: number): { before: number; after: number } | null {
  const p = recordPath(sessionId), z = compressedPath(sessionId);
  if (!existsSync(p)) return null;
  const before = statSync(p).size + (existsSync(z) ? statSync(z).size : 0);
  const text = recordLines(sessionId).map(x => x.raw).join('\n') + '\n';   // the lines as stored, not re-serialised
  const packed = zstdCompressSync(Buffer.from(text, 'utf8'), { params: {
    [zlib.ZSTD_c_compressionLevel]: 6, [zlib.ZSTD_c_enableLongDistanceMatching]: 1, [zlib.ZSTD_c_windowLog]: 27 } });
  writeFileSync(`${z}.tmp`, packed);
  renameSync(`${z}.tmp`, z);
  rmSync(p);
  return { before, after: packed.length };
}

/** Records with a plain part untouched for `dormantMs`: the sweep's candidates. */
function dormantRecords(dormantMs: number): number[] {
  if (!existsSync(RECORDS_DIR)) return [];
  const cutoff = Date.now() - dormantMs;
  return readdirSync(RECORDS_DIR).map(f => /^S-(\d+)\.jsonl$/.exec(f))
    .filter(m => m && !existsSync(importMarker(Number(m[1]))) && statSync(join(RECORDS_DIR, m[0])).mtimeMs < cutoff).map(m => Number(m![1]));
}

function append(sessionId: number, lines: Omit<RecordLine, 'seq' | 'at'>[]) {
  if (!lines.length) return;
  mkdirSync(RECORDS_DIR, { recursive: true });
  const st = state(sessionId), at = new Date().toISOString();
  appendFileSync(recordPath(sessionId), lines.map(l => JSON.stringify({ seq: ++st.seq, at, ...l })).join('\n') + '\n');
}

/** A harness marker in the record: segment starts, switches, handovers. */
function recordMark(sessionId: number, e: { type: string; [k: string]: unknown }) { append(sessionId, [{ src: 'harness', e }]); }

// ─────────────────────────────── Claude ───────────────────────────────

/** The key an entry is deduplicated on: its uuid, or for the few without one (titles, modes, markers) its content. */
const entryKey = (nid: string, sub: string | undefined, e: Entry) => `${nid}/${sub ?? ''}/${e.uuid ?? 'h' + createHash('sha1').update(JSON.stringify(e)).digest('base64')}`;

/**
 * Claude entries appended to the record, deduplicated (the SDK retries batches, and Claude Code's own copy is imported again
 * whenever it may hold entries the mirror never saw), so importing is always safe to repeat.
 */
function appendClaude(sessionId: number, nid: string, entries: Entry[], sub?: string) {
  const st = state(sessionId), fresh: Omit<RecordLine, 'seq' | 'at'>[] = [];
  for (const e of entries) {
    const k = entryKey(nid, sub, e);
    if (st.uuids.has(k)) continue;
    st.uuids.add(k);
    fresh.push({ src: 'claude', nid, ...(sub ? { sub } : {}), e });
  }
  append(sessionId, fresh);
  return fresh.length;
}

function claudeEntries(sessionId: number, nid: string, sub?: string): Entry[] {
  return readRecord(sessionId).filter(l => l.src === 'claude' && l.nid === nid && (l.sub ?? undefined) === sub).map(l => l.e);
}

/**
 * The SessionStore the Claude SDK writes a session's transcript to and resumes it from. Bound to one harness session: the record
 * file is per harness session, and the native session id (key.sessionId) tells segments apart.
 */
function claudeStore(sessionId: number) {
  return {
    async append(key: { sessionId: string; subpath?: string }, entries: Entry[]) { appendClaude(sessionId, key.sessionId, entries, key.subpath); },
    async load(key: { sessionId: string; subpath?: string }) {
      const es = claudeEntries(sessionId, key.sessionId, key.subpath);
      return es.length ? es : null;
    },
    async listSubkeys(key: { sessionId: string }) {
      return [...new Set(readRecord(sessionId).filter(l => l.src === 'claude' && l.nid === key.sessionId && l.sub).map(l => l.sub!))];
    },
  };
}

/** Claude Code's folder name for a working directory: every character that is not a letter or digit becomes '-'. */
const claudeProjectDir = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** Where Claude Code keeps a session's own transcript, if it still has it. */
function claudeNativeFile(configDir: string | undefined, nid: string, cwd?: string | null): string | undefined {
  const root = join(configDir || join(homedir(), '.claude'), 'projects');
  if (cwd) { const p = join(root, claudeProjectDir(cwd), `${nid}.jsonl`); if (existsSync(p)) return p; }
  if (!existsSync(root)) return;
  for (const d of readdirSync(root)) { const p = join(root, d, `${nid}.jsonl`); if (existsSync(p)) return p; }
}

/**
 * Copy a Claude session Claude Code still holds into the record (sessions that ran before records existed, or anything the mirror
 * missed). Subagent transcripts beside it come too. Returns the number of entries added.
 */
function importClaude(sessionId: number, nid: string, configDir?: string, cwd?: string | null, source?: string): number {
  const file = claudeNativeFile(configDir, nid, cwd);
  if (!file) return 0;
  let n = appendClaude(sessionId, nid, parseJsonl(file));
  // The SDK's local fork copies the main transcript. Keep the source's subagent transcripts with the fork as well.
  const sourceFile = source ? claudeNativeFile(configDir, source, cwd) : undefined;
  const subdir = join((sourceFile ?? file).slice(0, -'.jsonl'.length), 'subagents');
  if (existsSync(subdir)) for (const f of readdirSync(subdir).filter(f => f.endsWith('.jsonl'))) {
    const entries = parseJsonl(join(subdir, f));
    n += appendClaude(sessionId, nid, sourceFile ? entries.map(e => e.sessionId === source ? { ...e, sessionId: nid } : e) : entries,
      `subagents/${f.slice(0, -'.jsonl'.length)}`);
  }
  return n;
}

// ─────────────────────────────── Codex ───────────────────────────────

/** Where Codex keeps a thread's rollout file. */
function codexRolloutFile(codexHome: string | undefined, nid: string, matches?: (file: string) => boolean): string | undefined {
  const root = codexHome || join(homedir(), '.codex');
  for (const sub of ['sessions', 'archived_sessions']) {
    const dir = join(root, sub);
    if (!existsSync(dir)) continue;
    const hit = (readdirSync(dir, { recursive: true }) as string[]).find(f => f.endsWith(`${nid}.jsonl`) && (!matches || matches(join(dir, f))));
    if (hit) return join(dir, hit);
  }
}

type RolloutEntry = { type: string; ordinal?: number; payload?: any };
const MAX_INHERITED_CODEX_BYTES = 64 * 1024 * 1024;
const MAX_CODEX_FORK_ANCESTORS = 64;
const MAX_CODEX_ROLLOUT_LINE_BYTES = 64 * 1024 * 1024;

function profileRolloutPath(profile: string, file: string): string {
  const path = realpathSync(file);
  const rel = relative(realpathSync(profile), path);
  if (isAbsolute(rel) || !['sessions', 'archived_sessions'].some(dir => rel.startsWith(dir + sep)))
    throw new CodexForkHistoryError('Codex fork source is outside the account rollouts.');
  return path;
}

function parseRolloutEntry(parts: Buffer[], length: number): RolloutEntry | undefined {
  const line = (parts.length === 1 ? parts[0] : Buffer.concat(parts, length)).toString('utf8').trim();
  if (!line) return;
  let entry: RolloutEntry;
  try { entry = JSON.parse(line); }
  catch { throw new CodexForkHistoryError('Codex fork history contains an invalid rollout entry.'); }
  if (!entry || typeof entry.type !== 'string') throw new CodexForkHistoryError('Codex fork history contains an invalid rollout entry.');
  return entry;
}

/** Read lines up to the saved byte boundary, buffering at most one line and a fixed-size chunk. */
function* rolloutPrefix(path: string, end: number, allowFinalLine = false): Generator<RolloutEntry> {
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || end > info.size) throw new CodexForkHistoryError('Codex fork history is truncated.');
    let pending: Buffer[] = [], length = 0;
    for (let offset = 0; offset < end;) {
      const chunk = Buffer.allocUnsafe(Math.min(256 * 1024, end - offset));
      const count = readSync(fd, chunk, 0, chunk.length, offset);
      if (!count) throw new CodexForkHistoryError('Codex fork history is truncated.');
      offset += count;
      for (let start = 0; start < count;) {
        const newline = chunk.indexOf(10, start);
        const complete = newline >= 0 && newline < count;
        const part = chunk.subarray(start, complete ? newline : count);
        length += part.length;
        if (length > MAX_CODEX_ROLLOUT_LINE_BYTES) throw new CodexForkHistoryError('A Codex rollout entry exceeds the import limit.');
        pending.push(part);
        start = complete ? newline + 1 : count;
        if (!complete) continue;
        const entry = parseRolloutEntry(pending, length);
        pending = [];
        length = 0;
        if (entry) yield entry;
      }
    }
    if (length) {
      if (!allowFinalLine) throw new CodexForkHistoryError('Codex fork history ends inside a rollout entry.');
      const entry = parseRolloutEntry(pending, length);
      if (entry) yield entry;
    }
  } finally { closeSync(fd); }
}

function rolloutHeader(path: string, end: number, allowFinalLine = false): RolloutEntry | undefined {
  for (const entry of rolloutPrefix(path, end, allowFinalLine)) return entry;
}

/**
 * Stream a compressed rollout's decoded bytes to `take` until it returns false or `end` bytes have passed. Memory stays bounded
 * by the stream buffers, however large the file decodes. Returns the number of decoded bytes passed.
 */
async function decodeCompressedRollout(path: string, end: number, take: (chunk: Buffer) => boolean | void): Promise<number> {
  const input = createReadStream(path, { highWaterMark: 256 * 1024 }), decoder = createZstdDecompress();
  input.on('error', error => decoder.destroy(error));
  input.pipe(decoder);
  let total = 0;
  try {
    for await (const chunk of decoder as AsyncIterable<Buffer>) {
      const part = chunk.subarray(0, Math.min(chunk.length, end - total));
      total += part.length;
      if (take(part) === false || total >= end) break;
    }
  } catch (error) {
    if (error instanceof CodexForkHistoryError) throw error;
    throw new CodexForkHistoryError('Codex fork history could not be decompressed.');
  } finally { input.destroy(); decoder.destroy(); }
  return total;
}

/** The first entry of a compressed rollout. */
async function compressedRolloutHeader(path: string): Promise<RolloutEntry | undefined> {
  const parts: Buffer[] = [];
  let length = 0;
  await decodeCompressedRollout(path, MAX_CODEX_ROLLOUT_LINE_BYTES + 1, chunk => {
    const newline = chunk.indexOf(10);
    const part = newline >= 0 ? chunk.subarray(0, newline) : chunk;
    parts.push(part);
    length += part.length;
    return newline < 0;
  });
  if (length > MAX_CODEX_ROLLOUT_LINE_BYTES) throw new CodexForkHistoryError('A Codex rollout entry exceeds the import limit.');
  return parseRolloutEntry(parts, length);
}

/**
 * Find the rollout file a history link names. Codex names a thread's first generation `rollout-<ts>-<thread>.jsonl` and later
 * generations `rollout-<ts>-<thread>_<generation>.jsonl`, and compresses older ones to `.jsonl.zst`. A link names the physical ID:
 * the thread for a first generation, the suffix for a later one. Every header carries the thread ID, so a candidate is accepted only
 * when its header agrees with its file name. Returns the file and the thread it belongs to.
 */
async function codexGeneration(profile: string, link: string) {
  for (const sub of ['sessions', 'archived_sessions']) {
    const dir = join(profile, sub);
    if (!existsSync(dir)) continue;
    const candidates = (readdirSync(dir, { recursive: true }) as string[]).map(name => {
      const file = basename(name), compressed = file.endsWith('.jsonl.zst');
      const stem = file.slice(0, compressed ? -'.jsonl.zst'.length : -'.jsonl'.length);
      return { name, stem, compressed, rollout: file.startsWith('rollout-') && (compressed || file.endsWith('.jsonl')) };
    }).filter(c => c.rollout && (c.stem.endsWith('-' + link) || c.stem.endsWith('_' + link)))
      .sort((a, b) => Number(a.compressed) - Number(b.compressed));
    for (const candidate of candidates) {
      const path = profileRolloutPath(profile, join(dir, candidate.name));
      const header = candidate.compressed ? await compressedRolloutHeader(path) : rolloutHeader(path, statSync(path).size);
      const thread = header?.type === 'session_meta' ? header.payload?.id : undefined;
      if (typeof thread !== 'string' || !CODEX_THREAD_ID.test(thread)) continue;
      if (thread === link ? candidate.stem.endsWith('-' + link) && !candidate.stem.includes(`-${thread}_`) : candidate.stem.endsWith(`-${thread}_${link}`))
        return { path, thread, compressed: candidate.compressed };
    }
  }
}

/** Decode a compressed generation's saved prefix into a plain file in `spool`, reading no further than the boundary. */
async function spoolCompressedPrefix(path: string, end: number, out: string): Promise<string> {
  const fd = openSync(out, 'wx');
  try {
    const decoded = await decodeCompressedRollout(path, end, chunk => { writeFileSync(fd, chunk); });
    if (decoded < end) throw new CodexForkHistoryError('Codex fork history is truncated.');
  } finally { closeSync(fd); }
  return out;
}

const CODEX_THREAD_ID = /^[A-Za-z0-9_-]{1,180}$/;

/**
 * Resolve each Codex-supplied prefix from metadata. Consecutive generations of one thread become one prefix, so the thread appears
 * once. The newest source prefix belongs to the active record if it matches the selected thread. Compressed prefixes are decoded
 * into `spool`, which the caller removes once the import is written.
 */
async function codexForkImport(home: string | undefined, nid: string, file: string | undefined, source: string, spool: string): Promise<CodexForkSplit | undefined> {
  const profile = home || join(homedir(), '.codex');
  const leaf = file ?? codexRolloutFile(profile, nid);
  if (!leaf || !existsSync(leaf)) return;
  const end = statSync(leaf).size;
  let header = rolloutHeader(leaf, end, true);
  if (header?.type !== 'session_meta' || header.payload?.history_base == null) return;
  if (header.payload.id !== nid) throw new CodexForkHistoryError('Codex fork rollout does not match the new thread.');
  const fork: RolloutPrefix = { nid, parts: [{ path: profileRolloutPath(profile, leaf), end }] };
  const prefixes: RolloutPrefix[] = [], links = new Set([nid]), threads = new Set([nid]);
  while (header.payload?.history_base != null) {
    const { thread_id: link, end_ordinal_exclusive: ordinal, end_byte_offset: cutoff } = header.payload.history_base;
    if (header.payload.history_mode !== 'paginated' || typeof link !== 'string' || !CODEX_THREAD_ID.test(link) ||
        links.has(link) || !Number.isSafeInteger(ordinal) || ordinal <= 0 || !Number.isSafeInteger(cutoff) || cutoff <= 0)
      throw new CodexForkHistoryError('Invalid Codex fork history boundary.');
    links.add(link);
    const generation = await codexGeneration(profile, link);
    if (!generation) throw new CodexForkHistoryError('Codex fork source rollout is unavailable.');
    const path = generation.compressed
      ? await spoolCompressedPrefix(generation.path, cutoff, join(spool, `${links.size}.jsonl`))
      : generation.path;
    header = rolloutHeader(path, cutoff);
    if (header?.type !== 'session_meta' || header.payload?.id !== generation.thread)
      throw new CodexForkHistoryError('Codex fork source does not match its history boundary.');
    const part = { path, end: cutoff, ordinal };
    let prefix = prefixes.at(-1);
    if (prefix?.nid === generation.thread) prefix.parts.unshift(part);
    else {
      // A thread's generations link to each other directly. Returning to a thread after another is not a history Codex writes.
      if (threads.has(generation.thread)) throw new CodexForkHistoryError('Invalid Codex fork history boundary.');
      threads.add(generation.thread);
      prefixes.push(prefix = { nid: generation.thread, parts: [part] });
    }
    const timestamp = header.payload.timestamp;
    if (typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))) prefix.timestamp = new Date(timestamp).toISOString();
  }
  const selected = prefixes[0]?.nid === source ? prefixes.shift() : undefined;
  return { fork, selected, ancestors: prefixes.reverse() };
}

/** Write one record in bounded batches. Inherited rows do not count towards the cursor in the native fork file. */
function writeCodexImport(sessionId: number, nid: string, prefix: RolloutPrefix, visible: boolean, inherited = false) {
  const st = state(sessionId), at = new Date().toISOString();
  let lines = 0, output = '';
  const fd = openSync(recordPath(sessionId), 'a');
  try {
    for (const part of prefix.parts) {
      let first: RolloutEntry | undefined, last: RolloutEntry | undefined;
      for (const e of rolloutPrefix(part.path, part.end)) {
        if (!first && (e.type !== 'session_meta' || e.payload?.id !== prefix.nid))
          throw new CodexForkHistoryError('Codex fork source does not match its history boundary.');
        first ??= e;
        last = e;
        output += JSON.stringify({ seq: ++st.seq, at, src: 'codex', nid, ...(inherited ? { inherited: true } : {}), e }) + '\n';
        if (output.length >= 256 * 1024) { writeFileSync(fd, output); output = ''; }
        lines++;
        if (e.type === 'response_item' && visibleCodexItem(e.payload)) visible = true;
        if (e.type === 'compacted' && Array.isArray(e.payload?.replacement_history))
          visible = e.payload.replacement_history.some(visibleCodexItem);
      }
      if (!first || (part.ordinal !== undefined && last?.ordinal !== part.ordinal - 1))
        throw new CodexForkHistoryError('Codex fork source does not match its history boundary.');
    }
    if (output) writeFileSync(fd, output);
  } finally { closeSync(fd); }
  if (!inherited) st.codex.set(nid, (st.codex.get(nid) ?? 0) + lines);
  return visible;
}

/** A paginated fork stores its starting history as references to fixed prefixes of other rollouts. */
function inheritedCodexEntries(home: string | undefined, nid: string, first: RolloutEntry | undefined): RolloutEntry[] {
  const prefixes: RolloutEntry[][] = [];
  const seen = new Set([nid]);
  const profile = home || join(homedir(), '.codex');
  let metadata = first;
  let remaining = MAX_INHERITED_CODEX_BYTES;
  while (metadata?.type === 'session_meta' && metadata.payload?.history_base != null) {
    const { thread_id: parent, end_ordinal_exclusive: ordinal, end_byte_offset: end } = metadata.payload.history_base;
    if (metadata.payload.history_mode !== 'paginated' || typeof parent !== 'string' || !/^[A-Za-z0-9_-]{1,180}$/.test(parent) ||
        seen.has(parent) || !Number.isSafeInteger(ordinal) || ordinal <= 0 || !Number.isSafeInteger(end) || end <= 0)
      throw new CodexForkHistoryError('Invalid Codex fork history boundary.');
    if (end > remaining || prefixes.length >= MAX_CODEX_FORK_ANCESTORS)
      throw new CodexForkHistoryError('The inherited Codex history exceeds the import limit.');
    remaining -= end;
    seen.add(parent);
    const file = codexRolloutFile(profile, parent);
    if (!file) throw new CodexForkHistoryError('Codex fork source rollout is unavailable.');
    const path = profileRolloutPath(profile, file);
    const fd = openSync(path, 'r');
    let prefix: Buffer;
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || end > info.size) throw new CodexForkHistoryError('Codex fork history is truncated.');
      prefix = Buffer.alloc(end);
      let offset = 0;
      while (offset < end) {
        const count = readSync(fd, prefix, offset, end - offset, offset);
        if (!count) throw new CodexForkHistoryError('Codex fork history is truncated.');
        offset += count;
      }
    } finally { closeSync(fd); }
    if (prefix.at(-1) !== 10) throw new CodexForkHistoryError('Codex fork history ends inside a rollout entry.');
    const entries: RolloutEntry[] = prefix.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    metadata = entries[0];
    if (metadata?.type !== 'session_meta' || metadata.payload?.id !== parent || entries.at(-1)?.ordinal !== ordinal - 1)
      throw new CodexForkHistoryError('Codex fork source does not match its history boundary.');
    prefixes.push(entries);
  }
  return prefixes.reverse().flat();
}

/** Copy the rollout lines the record does not have yet (rollouts are append-only). Returns the number added. */
function captureCodex(sessionId: number, nid: string, file: string | undefined, profileDir?: string): number {
  if (!file || !existsSync(file)) return 0;
  const st = state(sessionId), have = st.codex.get(nid) ?? 0;
  const lines = readFileSync(file, 'utf8').split('\n').filter(l => l.trim());
  const fresh: Omit<RecordLine, 'seq' | 'at'>[] = [];
  for (const line of lines.slice(have)) { try { fresh.push({ src: 'codex', nid, e: JSON.parse(line) }); } catch { break; } }   // a line still being written: next time
  const inherited = have ? [] : inheritedCodexEntries(profileDir, nid, fresh[0]?.e);
  append(sessionId, [...inherited.map(e => ({ src: 'codex' as const, nid, inherited: true as const, e })), ...fresh]);
  st.codex.set(nid, have + fresh.length);
  return fresh.length;
}

/**
 * The Responses API items a Codex thread's model saw, from the record, ready for `thread/inject_items`. A compaction replaces the
 * history before it. `reasoning: false` leaves out encrypted reasoning, which only the account that produced it can read back.
 */
function codexItems(sessionId: number, nid: string, opts: { reasoning?: boolean; strip?: boolean; ancestors?: boolean } = {}): unknown[] {
  let items = codexSegmentItems(readRecord(sessionId), nid, opts.ancestors);
  if (opts.reasoning === false) items = items.filter(i => i?.type !== 'reasoning');
  // a new thread writes its own instructions and environment: leave out the old thread's copies
  if (opts.strip) items = items.filter(i => !(i?.type === 'message' && (i.role === 'developer' || i.role === 'system'
    || (i.role === 'user' && /^\s*(<environment_context>|<user_instructions>|# AGENTS\.md|<permissions instructions>)/.test(asText(i.content))))));
  return items;
}

function codexSegmentItems(current: RecordLine[], nid: string, ancestors?: boolean, nested = false): any[] {
  let items: any[] = [];
  if (ancestors) {
    const marker = current.find(l => l.src === 'harness' && l.e.type === 'codex_import_ancestors' && l.e.nid === nid);
    for (const earlier of marker?.e.sessions ?? [])
      items = codexRecordItems(readRecord(earlier.id).filter(l => l.nid === earlier.nid), items, nested);
  }
  return codexRecordItems(current.filter(l => l.nid === nid), items, nested);
}

/**
 * `nested`: also the actions Codex took inside another tool call, such as the tools, commands and patches run by an `exec`
 * script, as items of type `nested_call` where they finished. They are for projection only; they are not Responses API items and
 * are never handed back to Codex.
 *
 * `keep`: the saved record's view. A compaction replaces the model's history, but the view keeps everything before it and adds
 * only the replacement items it does not already show, such as Codex's summary.
 */
function codexRecordItems(lines: RecordLine[], items: any[] = [], nested = false, keep = false): any[] {
  const lineOf = new Map<string, number>();
  for (const l of lines) {
    if (l.src !== 'codex') continue;
    // Rollout line number, as captureCodex and the live tail count them; inherited lines belong to an earlier rollout.
    const line = l.inherited || !l.nid ? undefined : lineOf.get(l.nid) ?? 0;
    if (line !== undefined) lineOf.set(l.nid!, line + 1);
    if (l.e.type === 'compacted' && Array.isArray(l.e.payload?.replacement_history)) {
      if (keep) items.push(...unshown(items, l.e.payload.replacement_history));
      else items = [...l.e.payload.replacement_history];
    } else if (l.e.type === 'response_item') {
      if (line !== undefined && l.e.payload && typeof l.e.payload === 'object') itemOrigin.set(l.e.payload, `${l.nid}:${line}`);
      items.push(l.e.payload);
    }
    else if (nested && isNestedAction(l.e)) items.push({ type: 'nested_call', item: l.e.payload.item });
  }
  return items;
}

/**
 * The items of a replacement history that `shown` does not already hold. Codex copies retained items into it, so each copy is
 * matched to one earlier item: a message by role and text, a call or output by its call id, anything else by its JSON.
 */
function unshown(shown: any[], replacement: any[]): any[] {
  const key = (i: any) => i?.type === 'message' ? `message\0${i.role}\0${asText(i.content)}`
    : i?.call_id != null ? `${i.type}\0${i.call_id}` : JSON.stringify(i);
  const count = new Map<string, number>();
  for (const i of shown) { const k = key(i); count.set(k, (count.get(k) ?? 0) + 1); }
  return replacement.filter(i => {
    const k = key(i), n = count.get(k) ?? 0;
    if (n) count.set(k, n - 1);
    return !n;
  });
}

/** Projected entries' sources, for placing a notice: `c:<uuid>` (Claude), `<thread>:<rollout line>` (Codex), `g:<seq>` (Gemini). */
const origin = new WeakMap<Turnlet, string>(), itemOrigin = new WeakMap<object, string>();

/** The first user message of `lines` after a delivery's watermark that matches it and no earlier delivery took. */
function codexLanding(lines: RecordLine[], ref: Extract<NoticeRef, { runtime: 'codex' }>, used: Set<string>): string | undefined {
  let line = 0;
  for (const l of lines) {
    if (l.src !== 'codex' || l.nid !== ref.nid || l.inherited) continue;
    const at = line++;
    if (at < ref.line || l.e.type !== 'response_item' || l.e.payload?.type !== 'message' || l.e.payload.role !== 'user') continue;
    const text = codexMessageText(l.e.payload), key = `${ref.nid}:${at}`;
    if (text !== null && !used.has(key) && textSha(text) === ref.sha) return key;
  }
}

/**
 * Where each received notice's text stands in the record view `GET /record` serves, as a 1-based entry number, or in a running
 * Codex turn's live tail. A delivery whose entry is in the record but before a compaction the view starts after is `compacted`.
 * Neither: the runtime took it but its entry is not saved yet. Deliveries resolve in order, so equal texts pair off one to one.
 */
function noticeLandings(sessionId: number, running: boolean, refs: { id: number; ref: NoticeRef }[], afterRead?: () => void): Map<number, NoticeLanding> {
  const out = new Map<number, NoticeLanding>();
  if (!refs.length) return out;
  // One saved-record read for both the projection and the raw origins: a capture landing after it is not half seen.
  const { entries, live, lines } = recordWithLive(sessionId, running);
  afterRead?.();
  const at = new Map<string, number>();
  entries.forEach((t, i) => { const k = origin.get(t); if (k && !at.has(k)) at.set(k, i + 1); });
  const used = new Set<string>(), done = new Map<string, NoticeLanding>();
  // Codex deliveries pair off with entries in the order they were sent.
  refs = [...refs].sort((a, b) => (a.ref.runtime === 'codex' ? a.ref.line : 0) - (b.ref.runtime === 'codex' ? b.ref.line : 0) || a.id - b.id);
  const place = (key: string | undefined, inRecord: boolean): NoticeLanding =>
    !key ? { entry: null, live_key: null } : at.has(key) ? { entry: at.get(key)!, live_key: null }
      : inRecord ? { entry: null, live_key: null, compacted: true } : { entry: null, live_key: key };
  for (const { id, ref } of refs) {
    const delivery = ref.runtime === 'claude' ? `c:${ref.uuid}` : `${ref.runtime}:${ref.d}`;
    let landing = done.get(delivery);
    if (!landing) {
      if (ref.runtime === 'claude') {
        const key = `c:${ref.uuid}`;
        landing = place(key, true);
        if (landing.compacted && !lines.some(l => l.src === 'claude' && l.e?.uuid === ref.uuid)) landing = { entry: null, live_key: null };
      } else if (ref.runtime === 'codex') {
        let key = codexLanding(lines, ref, used);
        if (key) landing = place(key, true);
        else {
          // Not saved yet: the running turn's live tail, where a long text is cut to its head.
          const tail = live?.thread === ref.nid ? live.entries.find(x => x.role === 'user' && x.kind === 'text' && !used.has(x.key)
            && Number(x.key.slice(x.key.lastIndexOf(':') + 1)) >= ref.line && textSha(x.text) === (x.truncated ? ref.head : ref.sha)) : undefined;
          key = tail?.key;
          landing = tail ? { entry: null, live_key: tail.key } : { entry: null, live_key: null };
        }
        if (key) used.add(key);
      } else {
        const line = lines.find(l => l.src === 'gemini' && l.seq > ref.seq && l.e?.role === 'user' && l.e?.kind === 'text' && !l.e.seeded && !used.has(`g:${l.seq}`));
        if (line) used.add(`g:${line.seq}`);
        landing = place(line && `g:${line.seq}`, true);
      }
      done.set(delivery, landing);
    }
    out.set(id, landing);
  }
  return out;
}

/** Codex: the rollout lines a running turn has written so far (the record's count when no turn is live). */
function rolloutLine(sessionId: number, nid: string): number {
  const m = readMarker(sessionId);
  return m?.nid === nid ? advanceLive(sessionId, m).line : state(sessionId).codex.get(nid) ?? 0;
}

/** The record's last seq: Gemini entries a turn writes come after it. */
function recordSeq(sessionId: number): number { return state(sessionId).seq; }

/** Finished items that repeat what the rollout already holds as response items. */
const MIRRORED_ITEMS = new Set(['UserMessage', 'AgentMessage', 'Reasoning', 'ContextCompaction']);

/** A rollout event recording an action that finished, which may have run inside another tool call. */
const isNestedAction = (e: any): boolean => e?.type === 'event_msg' && e.payload?.type === 'item_completed'
  && typeof e.payload.item?.type === 'string' && !MIRRORED_ITEMS.has(e.payload.item.type);

/** A shell command as one string: the script a shell was asked to run, or the words of the command. */
function commandText(command: unknown): string {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command)) return '';
  const words = command.map(String), flag = words.findIndex((w, i) => i > 0 && /^(-c|-lc|-Command|\/c)$/i.test(w));
  return flag > 0 && flag === words.length - 2 ? words[flag + 1] : words.join(' ');
}

/** A file change as the patch `apply_patch` would have been given for it. */
function patchText(changes: unknown): string {
  const out = ['*** Begin Patch'];
  for (const [path, c] of Object.entries((changes ?? {}) as Record<string, any>)) {
    if (c?.type === 'add') out.push(`*** Add File: ${path}`, ...String(c.content ?? '').replace(/\n$/, '').split('\n').map(l => `+${l}`));
    else if (c?.type === 'delete') out.push(`*** Delete File: ${path}`);
    else out.push(`*** Update File: ${path}`, ...(c?.move_path ? [`*** Move to: ${c.move_path}`] : []), String(c?.unified_diff ?? '').replace(/\n$/, ''));
  }
  out.push('*** End Patch');
  return out.join('\n');
}

/**
 * A finished nested action as a matched call and result, named as Codex names the tool when it is called directly: `server.tool`
 * for MCP, `exec_command`, `apply_patch`, `web_search`, or the extension's own name. The result ends in `[error]` when it failed.
 */
function nestedTurnlets(item: any): Turnlet[] {
  const id = String(item?.id ?? ''), json = (v: unknown) => typeof v === 'string' ? v : JSON.stringify(v ?? {});
  let name: string, input: string, output: string, failed = item?.status === 'failed' || item?.error != null;
  const rest = () => Object.fromEntries(Object.entries(item ?? {}).filter(([k]) => !['type', 'id', 'kind', 'status', 'result', 'results', 'error'].includes(k)));
  switch (item?.type) {
    case 'McpToolCall': {
      const r = item.result;
      name = `${item.server ?? 'mcp'}.${item.tool ?? 'tool'}`;
      input = json(item.arguments);
      output = r != null ? asText(r.content ?? r) : '';
      failed ||= item.status !== 'completed' || !!r?.isError || !!r?.is_error;
      break;
    }
    case 'CommandExecution': {
      const cwd = typeof item.cwd === 'string' && item.cwd.startsWith('file:') ? (() => { try { return fileURLToPath(item.cwd); } catch { return item.cwd; } })() : item.cwd;
      name = 'exec_command';
      input = JSON.stringify({ cmd: commandText(item.command), ...(cwd ? { workdir: cwd } : {}) });
      const text = item.aggregated_output ?? [item.stdout, item.stderr].filter(Boolean).join('\n');
      output = `${item.exit_code != null ? `Process exited with code ${item.exit_code}\n` : ''}Output:\n${text ?? ''}`;
      failed ||= item.status !== 'completed' || (item.exit_code != null && item.exit_code !== 0);
      break;
    }
    case 'FileChange':
      name = 'apply_patch';
      input = patchText(item.changes);
      output = [item.stdout, item.stderr].filter(Boolean).join('\n') || (item.status === 'completed' ? 'Done.' : '');
      failed ||= item.status != null && item.status !== 'completed';
      break;
    case 'WebSearch':
    case 'Extension':
      if (item.type === 'WebSearch' || item.kind === 'web.search') {
        name = 'web_search';
        input = json(item.action ?? { type: 'search', query: item.query });
        output = (Array.isArray(item.results) ? item.results : []).map((r: any) => [r?.title, r?.url, r?.snippet].filter(Boolean).join('\n')).join('\n\n');
        break;
      }
      name = String(item.kind ?? 'extension');
      input = JSON.stringify(rest());
      output = item.results != null || item.result != null ? json(item.results ?? item.result) : '';
      break;
    default:
      name = `codex.${item?.type}`;
      input = JSON.stringify(rest());
      output = item?.result != null ? json(item.result) : '';
  }
  if (failed && item?.error != null && !output) output = typeof item.error === 'string' ? item.error : item.error.message ?? JSON.stringify(item.error);
  return [{ role: 'assistant', kind: 'call', id, name, input },
    { role: 'tool', kind: 'result', id, name, output: failed ? `${output}${output ? '\n' : ''}[error]` : output }];
}

/**
 * Projects nested actions once each. An action whose id is a call already shown is that call made directly (a direct call can
 * also be recorded as a finished item), so it is not shown again.
 */
function nestedFilter() {
  const shown = new Set<string>();
  return {
    called(id: unknown) { shown.add(String(id ?? '')); },
    take(item: any): Turnlet[] {
      const id = String(item?.id ?? '');
      if (!id || shown.has(id)) return [];
      shown.add(id);
      return nestedTurnlets(item);
    },
  };
}

// ─────────────────────────────── Gemini ───────────────────────────────

/** Visible entries of an agy ACP session, written as the host sees them. `seeded`: history copied in from an earlier session. */
function appendGemini(sessionId: number, nid: string, entries: Turnlet[], opts: { seeded?: boolean } = {}): number {
  const st = state(sessionId);
  append(sessionId, entries.map(t => ({ src: 'gemini' as const, nid, e: opts.seeded ? { ...t, seeded: true } : t })));
  st.gemini.set(nid, (st.gemini.get(nid) ?? 0) + entries.length);
  return entries.length;
}

/** Does the record hold anything of this native session yet? */
function hasSegment(sessionId: number, nid: string): boolean {
  const st = state(sessionId);
  if ((st.codex.get(nid) ?? 0) > 0 || (st.gemini.get(nid) ?? 0) > 0) return true;
  for (const k of st.uuids) if (k.startsWith(`${nid}/`)) return true;
  return false;
}

/**
 * Bring a session's record up to date with its current native session: a Claude session the record lacks is imported from Claude
 * Code's own copy; a Codex rollout is copied up to its end. Returns entries added. `codexFile` skips the search for the rollout.
 */
function captureSession(s: { id: number; runtime: string | null; sdk_session_id: string | null; home_dir: string | null }, profileDir?: string, codexFile?: string): { added: number; file?: string } {
  const nid = s.sdk_session_id;
  if (!nid) return { added: 0 };
  if ((s.runtime ?? 'claude') === 'claude') return { added: importClaude(s.id, nid, profileDir, s.home_dir) };   // idempotent: only what the record lacks
  const file = codexFile ?? codexRolloutFile(profileDir, nid);
  return { added: captureCodex(s.id, nid, file, profileDir), file };
}

// ─────────────────────────── live tail of a running Codex turn ───────────────────────────

/**
 * Codex writes its rollout as a turn runs, but the record copies it only when the turn ends. While a turn runs, the host keeps a
 * marker beside the record naming the rollout and where its uncaptured lines begin. Readers project those lines as a provisional
 * tail. A line belongs to the tail only while the record lacks it, so the saved record replaces the tail line for line.
 */
type LiveMarker = { nid: string; path: string; line: number; offset: number; turn: number; started_at: string };
const livePath = (sessionId: number) => join(RECORDS_DIR, `S-${sessionId}.live.json`);
/** Live entries returned at most; older ones are counted as omitted. */
const LIVE_ENTRIES = 100;
/** Characters of one live entry's text. */
const LIVE_TEXT = 8_000;
/** Bytes of one rollout line held while it is incomplete. A longer line is skipped and stands in the tail as a placeholder. */
const LIVE_LINE = 4 << 20;
/** Byte offset just past the first `lines` non-blank lines of a file, counted as captureCodex counts them. */
function lineOffset(path: string, lines: number): number {
  if (!lines || !existsSync(path)) return 0;
  const fd = openSync(path, 'r'), buf = Buffer.allocUnsafe(1 << 16);
  let pos = 0, seen = 0, blank = true;
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, pos)) > 0; pos += n)
      for (let i = 0; i < n; i++) {
        const b = buf[i];
        if (b === 10) { if (!blank && ++seen === lines) return pos + i + 1; blank = true; }
        else if (b !== 32 && b !== 9 && b !== 13) blank = false;
      }
  } finally { closeSync(fd); }
  throw new Error(`The rollout has fewer than the ${lines} lines the record holds`);
}

/** Mark a Codex turn as running on `file`. Lines after those the record holds are its live tail. */
function beginLive(sessionId: number, live: { nid: string; file: string; turn: number }) {
  const line = state(sessionId).codex.get(live.nid) ?? 0;
  const marker: LiveMarker = { nid: live.nid, path: live.file, line, offset: lineOffset(live.file, line), turn: live.turn, started_at: new Date().toISOString() };
  mkdirSync(RECORDS_DIR, { recursive: true });
  writeFileSync(`${livePath(sessionId)}.tmp`, JSON.stringify(marker));
  renameSync(`${livePath(sessionId)}.tmp`, livePath(sessionId));
}

/** The turn is over and captured, or never ran: drop its marker. */
function endLive(sessionId: number) { rmSync(livePath(sessionId), { force: true }); }

/** Drop every marker. No turn survives a host restart, so any marker left is stale. */
function clearLive() {
  if (!existsSync(RECORDS_DIR)) return;
  for (const f of readdirSync(RECORDS_DIR)) if (/^S-\d+\.live\.json(\.tmp)?$/.test(f)) rmSync(join(RECORDS_DIR, f), { force: true });
}

function readMarker(sessionId: number): LiveMarker | undefined {
  try { return JSON.parse(readFileSync(livePath(sessionId), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
}

/**
 * What a reader has scanned of a turn's rollout, kept between reads so each read parses only what was written since. `items`: the
 * newest LIVE_ENTRIES visible items, projected and capped. `visible`: the rollout line of every visible item, ascending, so the
 * entries the record lacks can be counted once the record is read.
 */
type LiveItem = { line: number; entry: LiveEntry; id?: string; nested?: true };
type LiveScan = { marker: string; pos: number; line: number; rest: Buffer[]; held: number; skipping?: Buffer; items: LiveItem[]; visible: number[];
  calls: Map<string, string>; nested: ReturnType<typeof nestedFilter> };
const scans = new Map<number, LiveScan>();
/** Scans kept at once; the least recently started is dropped first and rebuilt if read again. */
const LIVE_SCANS = 32;
/** Bytes kept of the start of a line too long to hold, enough to tell what kind of line it was. */
const LIVE_HEAD = 512;

const liveEntry = (nid: string, line: number, t: Turnlet, part = 0): LiveItem => {
  const text = t.kind === 'text' ? t.text : t.kind === 'call' ? t.input : t.output;
  return { line, ...(t.kind === 'text' ? {} : { id: t.id }), entry: { key: `${nid}:${line}${part ? `.${part}` : ''}`, kind: t.kind, role: t.role,
    name: t.kind === 'text' ? null : t.name, text: text.length > LIVE_TEXT ? text.slice(0, LIVE_TEXT) : text, ...(text.length > LIVE_TEXT ? { truncated: true as const } : {}) } };
};

/**
 * One whole rollout line as projected entries: one for a visible item, a call and its result for a nested action, none otherwise.
 * The result of a nested action is keyed `<thread>:<line>.1`. `head`: the start of a line too long to hold.
 */
function liveItems(scan: LiveScan, nid: string, line: number, raw: Buffer, head?: Buffer): LiveItem[] {
  const tooLarge = (): LiveItem[] => [{ line, entry: { key: `${nid}:${line}`, kind: 'result', role: 'tool', name: 'tool', text: '[Too large to show until the turn is saved]', truncated: true } }];
  if (head) {
    if (head.includes('"response_item"')) return tooLarge();
    const kind = /"item_completed".*?"item":\{"type":"(\w+)"/.exec(head.toString('latin1'))?.[1];
    return kind && !MIRRORED_ITEMS.has(kind) ? tooLarge() : [];
  }
  // Most lines are events; parse only the items the record's projection reads.
  const response = raw.includes('"response_item"');
  if (!response && !raw.includes('"item_completed"')) return [];
  let e: any;
  try { e = JSON.parse(raw.toString('utf8')); } catch { return []; }
  if (e?.type === 'response_item') {
    const [t] = projectSegment([{ seq: 0, at: '', src: 'codex', nid, e }], {});
    if (!t) return [];
    if (t.kind === 'call') scan.nested.called(t.id);
    return [liveEntry(nid, line, t)];
  }
  if (!isNestedAction(e)) return [];
  return scan.nested.take(e.payload.item).map((t, i) => ({ ...liveEntry(nid, line, t, i), nested: true as const }));
}

/** Bring a session's scan up to the rollout's end. Whole lines only; a partial line waits for the next read. */
function advanceLive(sessionId: number, m: LiveMarker): LiveScan {
  const key = JSON.stringify(m);
  let scan = scans.get(sessionId);
  if (scan?.marker !== key) {
    scans.delete(sessionId);
    scans.set(sessionId, scan = { marker: key, pos: m.offset, line: m.line, rest: [], held: 0, items: [], visible: [], calls: new Map(), nested: nestedFilter() });
    if (scans.size > LIVE_SCANS) scans.delete(scans.keys().next().value!);
    // Calls the record already shows, from earlier turns, so a repeat of one is never shown or counted in the tail.
    for (const t of recordView(sessionId)) if (t.kind === 'call') scan.nested.called(t.id);
  }
  let fd: number;
  try { fd = openSync(m.path, 'r'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return scan; throw error; }
  try {
    const size = fstatSync(fd).size, buf = Buffer.allocUnsafe(1 << 16);
    while (scan.pos < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - scan.pos), scan.pos);
      if (!n) break;
      scan.pos += n;
      const chunk = buf.subarray(0, n);
      let start = 0;
      for (let nl; (nl = chunk.indexOf(10, start)) >= 0; start = nl + 1) {
        // The first line of a chunk may have begun in earlier reads.
        const raw = start === 0 && scan.rest.length ? Buffer.concat([...scan.rest, chunk.subarray(0, nl)]) : chunk.subarray(start, nl);
        const head = scan.skipping;
        scan.rest = []; scan.held = 0; scan.skipping = undefined;
        if (!head && !raw.toString('latin1').trim()) continue;
        for (const item of liveItems(scan, m.nid, scan.line++, raw, head)) {
          if (item.entry.kind === 'call' && item.id) scan.calls.set(item.id, item.entry.name!);
          scan.visible.push(item.line);
          scan.items.push(item);
          // A nested call and its result leave together.
          while (scan.items.length > LIVE_ENTRIES) {
            const gone = scan.items.shift()!;
            if (gone.nested && scan.items[0]?.nested && scan.items[0].line === gone.line) scan.items.shift();
          }
        }
      }
      if (start === n || scan.skipping) continue;
      scan.rest.push(Buffer.from(chunk.subarray(start)));
      scan.held += n - start;
      if (scan.held > LIVE_LINE) { scan.skipping = Buffer.from(Buffer.concat(scan.rest).subarray(0, LIVE_HEAD)); scan.rest = []; scan.held = 0; }
    }
  } finally { closeSync(fd); }
  return scan;
}

/** A change token for a record and its live tail: the bytes of each, which only grow while a turn runs. */
function recordVersion(sessionId: number, running: boolean): string {
  const m = running ? readMarker(sessionId) : undefined;
  let live = 0;
  if (m) try { live = Math.max(0, statSync(m.path).size - m.offset); } catch { /* not written yet */ }
  return `${recordSize(sessionId)}.${m ? `${m.turn}.${live}` : '0'}`;
}

/**
 * The record's visible history and, for a running Codex turn, the live tail after it, as one consistent snapshot. The tail is
 * read before the record: a capture landing between the two reads makes the record hold those lines, and they leave the tail.
 * `running`: the session is mid-turn by the database; a marker without that is stale and ignored. `beforeRecord` runs between
 * the two reads, so a test can land a capture there.
 */
function recordWithLive(sessionId: number, running: boolean, beforeRecord?: () => void): { entries: Turnlet[]; live: LiveTail | null; lines: RecordLine[] } {
  const m = running ? readMarker(sessionId) : undefined;
  if (!m) scans.delete(sessionId);
  const scan = m && advanceLive(sessionId, m);
  beforeRecord?.();
  const lines = readRecord(sessionId), entries = recordView(sessionId, lines);
  if (!m || !scan) return { entries, live: null, lines };
  const have = lines.filter(l => l.src === 'codex' && l.nid === m.nid && !l.inherited).length;
  // The record holds a prefix of the rollout, so the entries it lacks are the newest ones.
  let lacking = scan.visible.length;
  while (lacking > 0 && scan.visible[scan.visible.length - lacking] < have) lacking--;
  // A result is labelled by its call, which may be in the tail or already saved.
  let saved: Map<string, string> | undefined;
  const callName = (id: string) => scan.calls.get(id)
    ?? (saved ??= new Map(entries.flatMap(t => t.kind === 'call' ? [[t.id, t.name] as const] : []))).get(id);
  const fresh = scan.items.filter(x => x.line >= have);
  let updated = m.started_at;
  try { updated = statSync(m.path).mtime.toISOString(); } catch { /* not written yet */ }
  return { entries, lines, live: { turn: m.turn, thread: m.nid, started_at: m.started_at, updated_at: updated, omitted: lacking - fresh.length,
    entries: fresh.map(x => ({ ...x.entry, ...(x.entry.kind === 'result' && x.entry.name === 'tool' && x.id ? { name: callName(x.id) ?? 'tool' } : {}) })) } };
}

// ─────────────────────────── one history, either runtime ───────────────────────────

/** A runtime-neutral view of a segment's visible history: what was said, what tools were called and what they returned. */
const asText = (c: unknown): string => typeof c === 'string' ? c
  : Array.isArray(c) ? c.map(b => typeof b === 'string' ? b : b?.type === 'text' || b?.type === 'input_text' || b?.type === 'output_text' ? b.text
    : b?.type === 'image' || b?.type === 'input_image' ? '[image]' : '').filter(Boolean).join('\n')
  : c == null ? '' : JSON.stringify(c);

function codexMessageText(item: any): string | null {
  if (item.role !== 'user' && item.role !== 'assistant') return null;
  const text = asText(item.content);
  return !text.trim() || (item.role === 'user' && /^\s*(<environment_context>|<user_instructions>|# AGENTS\.md|<permissions instructions>)/.test(text)) ? null : text;
}

function visibleCodexItem(item: any): boolean {
  if (item?.type === 'message') return codexMessageText(item) !== null;
  return ['function_call', 'custom_tool_call', 'local_shell_call', 'function_call_output', 'custom_tool_call_output', 'web_search_call'].includes(item?.type);
}

/** The segments of a record, in order: each native session it ran as. */
function segments(sessionId: number): { src: 'claude' | 'codex' | 'gemini'; nid: string; lines: number }[] {
  const out: { src: 'claude' | 'codex' | 'gemini'; nid: string; lines: number }[] = [];
  for (const l of readRecord(sessionId)) {
    if (l.src === 'harness' || !l.nid || l.sub) continue;
    const last = out[out.length - 1];
    if (last && last.nid === l.nid) last.lines++;
    else if (!out.some(s => s.nid === l.nid)) out.push({ src: l.src, nid: l.nid, lines: 1 });
    else out.find(s => s.nid === l.nid)!.lines++;
  }
  return out;
}

/**
 * The visible history of one segment. Claude: from its last compaction on. Codex: the model's own items. Gemini: the entries as
 * recorded, including history seeded from an earlier session unless `seeded: false`.
 */
function history(sessionId: number, nid: string, opts: { seeded?: boolean; ancestors?: boolean } = {}): Turnlet[] {
  const current = readRecord(sessionId);
  const restoreItems = opts.ancestors ? () => codexSegmentItems(current, nid, true, true) : undefined;
  return projectSegment(current.filter(l => l.nid === nid), opts, restoreItems);
}

function projectSegment(segment: RecordLine[], opts: { seeded?: boolean }, loadCodex = () => codexRecordItems(segment, [], true)): Turnlet[] {
  const lines = segment.filter(l => !l.sub && l.src !== 'harness');
  if (!lines.length) return [];
  const out: Turnlet[] = [], names = new Map<string, string>();
  const from = (key: string | undefined, t: Turnlet) => { if (key) origin.set(t, key); out.push(t); };
  if (lines[0].src === 'gemini') {
    for (const { e, seq } of lines) {
      if (!e || (opts.seeded === false && e.seeded)) continue;
      if (e.kind === 'text' && (e.role === 'user' || e.role === 'assistant')) from(`g:${seq}`, { role: e.role, kind: 'text', text: String(e.text ?? '') });
      else if (e.kind === 'call') out.push({ role: 'assistant', kind: 'call', id: String(e.id ?? ''), name: String(e.name ?? 'tool'), input: String(e.input ?? '') });
      else if (e.kind === 'result') out.push({ role: 'tool', kind: 'result', id: String(e.id ?? ''), name: String(e.name ?? 'tool'), output: String(e.output ?? '') });
    }
  } else if (lines[0].src === 'claude') {
    let es = lines.map(l => l.e as any).filter(e => (e.type === 'user' || e.type === 'assistant' || (e.type === 'system' && e.subtype === 'compact_boundary')) && !e.isSidechain);
    const cut = es.map(e => e.type === 'system').lastIndexOf(true);
    if (cut >= 0) es = es.slice(cut + 1);
    for (const e of es) {
      if (e.isMeta) continue;
      const content = e.message?.content;
      if (e.type === 'user') {
        const key = e.uuid ? `c:${e.uuid}` : undefined;
        if (typeof content === 'string') { if (content.trim()) from(key, { role: 'user', kind: 'text', text: content }); continue; }
        for (const b of content ?? []) {
          if (b.type === 'tool_result') out.push({ role: 'tool', kind: 'result', id: b.tool_use_id, name: names.get(b.tool_use_id) ?? 'tool', output: asText(b.content) + (b.is_error ? '\n[error]' : '') });
          else { const t = asText([b]); if (t.trim()) from(key, { role: 'user', kind: 'text', text: t }); }
        }
      } else {
        for (const b of content ?? []) {
          if (b.type === 'text' && b.text?.trim()) out.push({ role: 'assistant', kind: 'text', text: b.text });
          else if (b.type === 'tool_use') { names.set(b.id, b.name); out.push({ role: 'assistant', kind: 'call', id: b.id, name: b.name, input: JSON.stringify(b.input) }); }
        }
      }
    }
  } else {
    const nested = nestedFilter();
    for (const i of loadCodex()) {
      if (i?.type === 'message') {
        const text = codexMessageText(i);
        if (text !== null) from(itemOrigin.get(i), { role: i.role, kind: 'text', text });
      } else if (i?.type === 'function_call' || i?.type === 'custom_tool_call' || i?.type === 'local_shell_call') {
        const name = i.namespace ? `${i.namespace}.${i.name}` : i.name ?? 'shell';
        names.set(i.call_id, name);
        nested.called(i.call_id);
        out.push({ role: 'assistant', kind: 'call', id: i.call_id, name, input: i.arguments ?? i.input ?? JSON.stringify(i.action ?? {}) });
      } else if (i?.type === 'nested_call') {
        out.push(...nested.take(i.item));
      } else if (i?.type === 'function_call_output' || i?.type === 'custom_tool_call_output' || i?.type === 'local_shell_call_output') {
        out.push({ role: 'tool', kind: 'result', id: i.call_id, name: names.get(i.call_id) ?? 'tool', output: asText(i.output?.content ?? i.output) });
      } else if (i?.type === 'web_search_call') out.push({ role: 'assistant', kind: 'call', id: i.id ?? '', name: 'web_search', input: JSON.stringify(i.action ?? {}) });
    }
  }
  return out;
}

/** The whole record's visible history, every segment in order. History seeded into a later segment appears once, where it ran. */
function fullHistory(sessionId: number, lines = readRecord(sessionId)): Turnlet[] {
  const grouped = new Map<string, RecordLine[]>(), order = new Set<string>();
  for (const line of lines) {
    if (line.src === 'harness' || !line.nid) continue;
    if (!line.sub) order.add(line.nid);
    const group = grouped.get(line.nid);
    if (group) group.push(line);
    else grouped.set(line.nid, [line]);
  }
  return [...order].flatMap(nid => { const lines = grouped.get(nid)!; return projectSegment(lines, { seeded: false }, () => codexRecordItems(lines, [], true, true)); });
}

/** Hide broadcast arguments already recorded by the runtime before the tool handler can mark its session private. */
function recordView(sessionId: number, lines = readRecord(sessionId)): Turnlet[] {
  return fullHistory(sessionId, lines);
}

/** Charge stored archive bytes, decoded archive bytes and plain bytes before projecting a record. */
function queryRecord(sessionId: number, budget: number): { entries: Turnlet[]; bytes: number } | undefined {
  const open = (path: string): number | undefined => {
    try { return openSync(path, 'r'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  };
  const read = (fd: number | undefined, size: number): Buffer => {
    const data = Buffer.allocUnsafe(size);
    let offset = 0;
    while (fd !== undefined && offset < size) {
      const count = readSync(fd, data, offset, size - offset, offset);
      if (!count) break;
      offset += count;
    }
    return data.subarray(0, offset);
  };

  // Open the archive first, as record_read does around a sweep.
  const archiveFd = open(compressedPath(sessionId));
  let plainFd: number | undefined;
  try {
    plainFd = open(recordPath(sessionId));
    const packedSize = archiveFd === undefined ? 0 : fstatSync(archiveFd).size;
    const plainSize = plainFd === undefined ? 0 : fstatSync(plainFd).size;
    const archiveBudget = budget - packedSize - plainSize;
    if (archiveBudget < 0 || (packedSize > 0 && archiveBudget === 0)) return;

    const packed = read(archiveFd, packedSize);
    let archived = packed;
    if (packed.length) {
      try { archived = zstdDecompressSync(packed, { maxOutputLength: archiveBudget }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') return;
        throw error;
      }
    }
    const plain = read(plainFd, plainSize);
    const lines = recordLines(sessionId, archived.toString('utf8') + '\n' + plain.toString('utf8'));
    return { entries: fullHistory(sessionId, lines.map(row => row.l)), bytes: archived.length + plain.length + packed.length };
  } finally {
    if (plainFd !== undefined) closeSync(plainFd);
    if (archiveFd !== undefined) closeSync(archiveFd);
  }
}

const RESULT_CAP = 12_000;
const cap = (s: string, n = RESULT_CAP) => s.length > n ? `${s.slice(0, n)}\n[… ${s.length - n} more characters not carried over]` : s;

/**
 * History as plain dialogue for the other runtime: text as it was, tool calls and results written out (the new runtime's tools
 * differ, so a real call to one it does not have would only confuse it). Consecutive lines of one side are merged, so the
 * dialogue alternates user / assistant and starts with the user.
 */
function asDialogue(h: Turnlet[]): { role: 'user' | 'assistant'; text: string }[] {
  const out: { role: 'user' | 'assistant'; text: string }[] = [];
  const say = (role: 'user' | 'assistant', text: string) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.text += `\n\n${text}`; else out.push({ role, text });
  };
  for (const t of h) {
    if (t.kind === 'text') say(t.role, t.text);
    else if (t.kind === 'call') say('assistant', `[called ${t.name} ${cap(t.input, 4000)}]`);
    else say('user', `[result of ${t.name}]\n${cap(t.output)}`);
  }
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', text: '(Earlier history begins here.)' });
  return out;
}

/** How much recorded history a seeded prompt carries, in characters; older exchanges beyond it are left to record_read. */
const SEED_CAP = 120_000;

/**
 * History as a framed text block to put before a new session's first prompt, for a runtime that cannot be handed items (agy over
 * ACP). The most recent exchanges are kept whole up to `maxChars`; the reader is told how many older ones were left out and where
 * to read them.
 */
function seedText(h: Turnlet[], opts: { sessionId: number; why: string; maxChars?: number }): string {
  const max = opts.maxChars ?? SEED_CAP;
  const blocks = asDialogue(h).map(d => `${d.role === 'user' ? 'User' : 'Assistant'}:\n${d.text}`);
  let keep = blocks.length, used = 0;
  while (keep > 0 && used + blocks[keep - 1].length + 2 <= max) used += blocks[--keep].length + 2;
  let kept = blocks.slice(keep);
  if (!kept.length && blocks.length) { kept = [cap(blocks[blocks.length - 1], max)]; keep = blocks.length - 1; }
  const left = keep ? ` The ${keep} oldest exchange${keep === 1 ? ' was' : 's were'} left out for length; read them with record_read (session S-${opts.sessionId}) if you need them.` : '';
  return `[Earlier conversation history, ${opts.why}. Past tool calls and results are written out as text and earlier reasoning is not included.${left}]\n\n`
    + `<earlier-history>\n${kept.join('\n\n')}\n</earlier-history>\n\n[End of earlier history. The current message follows.]\n\n`;
}

/** History for a Codex thread: Responses API message items for `thread/inject_items`. */
function toCodexItems(h: Turnlet[]): unknown[] {
  return asDialogue(h).map(d => ({ type: 'message', role: d.role, content: [{ type: d.role === 'user' ? 'input_text' : 'output_text', text: d.text }] }));
}

/**
 * History as a new Claude Code session: transcript entries chained by parentUuid under a fresh session id, to be put in the record
 * and resumed from it. Ends on an assistant line, so the next prompt follows naturally.
 */
function toClaudeEntries(h: Turnlet[], opts: { cwd: string; model?: string | null; nid?: string }): { nid: string; entries: Entry[] } {
  const nid = opts.nid ?? randomUUID(), d = asDialogue(h);
  if (d.length && d[d.length - 1].role === 'user') d.push({ role: 'assistant', text: '(Understood.)' });
  let parent: string | null = null, n = 0;
  const t0 = Date.now() - d.length * 1000;
  const entries = d.map(x => {
    const uuid = randomUUID(), base = { parentUuid: parent, isSidechain: false, userType: 'external', cwd: opts.cwd, sessionId: nid, version: 'harness', type: x.role, uuid, timestamp: new Date(t0 + n++ * 1000).toISOString() };
    parent = uuid;
    return x.role === 'user'
      ? { ...base, message: { role: 'user', content: [{ type: 'text', text: x.text }] } }
      : { ...base, message: { id: `msg_harness_${uuid.replace(/-/g, '').slice(0, 20)}`, type: 'message', role: 'assistant', model: opts.model ?? 'unknown',
          content: [{ type: 'text', text: x.text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } };
  });
  return { nid, entries };
}

/** A readable page of a record, for people and for agents picking up from it (`record_read`). */
function renderHistory(h: Turnlet[], opts: { offset?: number; limit?: number; find?: string; width?: number } = {}): { total: number; lines: string[] } {
  const w = opts.width ?? 1500, find = opts.find?.toLowerCase();
  let rows = h.map((t, i) => ({ i: i + 1, t }));
  if (find) rows = rows.filter(r => JSON.stringify(r.t).toLowerCase().includes(find));
  const total = rows.length, offset = Math.max(0, opts.offset ?? Math.max(0, total - (opts.limit ?? 40)));
  return { total, lines: rows.slice(offset, offset + (opts.limit ?? 40)).map(({ i, t }) =>
    `#${i} ${t.kind === 'text' ? `${t.role}: ${cap(t.text, w)}` : t.kind === 'call' ? `call ${t.name} ${cap(t.input, w)}` : `result ${t.name}: ${cap(t.output, w)}`}`) };
}

function parseJsonl(file: string): Entry[] {
  const out: Entry[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) { if (line.trim()) try { out.push(JSON.parse(line)); } catch { /* torn line */ } }
  return out;
}

/** Size of a record on disk, for the UI. */
function recordSize(sessionId: number): number {
  return [recordPath(sessionId), compressedPath(sessionId)].reduce((n, p) => n + (existsSync(p) ? statSync(p).size : 0), 0);
}

return Object.freeze({ RECORDS_DIR, RECORD_DORMANT_MS, noticeLandings, rolloutLine, recordSeq, recordPath, forgetRecord, compressedPath, beginImport, finishImport, recoverImports, discardInterruptedImport, readRecord, compressRecord, dormantRecords, recordMark, appendClaude, claudeEntries, claudeStore, claudeProjectDir, claudeNativeFile, importClaude, codexRolloutFile, codexForkImport, writeCodexImport, captureCodex, codexItems, appendGemini, hasSegment, captureSession, beginLive, endLive, clearLive, livePath, recordWithLive, recordVersion, segments, history, fullHistory, recordView, queryRecord, asDialogue, seedText, toCodexItems, toClaudeEntries, renderHistory, recordSize });
}

// Legacy single-home API uses the same explicit default context.
export const { RECORDS_DIR, RECORD_DORMANT_MS, recordPath, forgetRecord, compressedPath, readRecord, compressRecord, dormantRecords, recordMark, appendClaude, claudeEntries, claudeStore, claudeProjectDir, claudeNativeFile, importClaude, codexRolloutFile, captureCodex, codexItems, appendGemini, hasSegment, captureSession, segments, history, fullHistory, recordView, asDialogue, seedText, toCodexItems, toClaudeEntries, renderHistory, recordSize } = recordsFor(DEFAULT_COMPANY);
