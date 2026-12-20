// A local App Server fixture. Any request that could start a model turn fails.
const assert = require('node:assert/strict');
const { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { createHash, randomBytes } = require('node:crypto');
const { zstdCompressSync } = require('node:zlib');

/**
 * Rollout generations as Codex writes them: thread T's first generation compressed to `rollout-<ts>-T.jsonl.zst`, and a later
 * generation `rollout-<ts>-T_R.jsonl` that links to it by T. Links into the later one name its physical ID R. Ordinals continue
 * across generations, and both files hold entries past the saved boundaries. Returns the link to T's later generation.
 */
function writeGenerations(dir, thread, mode, message) {
  // Ending the physical ID with the thread ID checks that a later generation is never taken for the first one.
  const physical = createHash('sha256').update(thread).digest('hex').slice(0, 8) + '-' + thread;
  const line = (entry, ordinal) => JSON.stringify({ ...entry, ordinal }) + '\n';
  const meta = (extra = {}, id = thread) => ({ type:'session_meta', payload:{ id, session_id:id, history_mode:'paginated', ...extra } });
  const first = line(meta(), 0) + line(message('user', 'Original generation'), 1);
  // Incompressible padding keeps the corrupt tail well past anything a bounded reader buffers.
  let tail = '';
  for (let i = 0; i < 32; i++) tail += line({ type:'event_msg', payload:{ type:'fixture_padding', padding:randomBytes(48 * 1024).toString('base64') } }, 2 + i);
  const compressed = Buffer.concat([zstdCompressSync(Buffer.from(first + tail)), Buffer.from('not a zstd frame')]);
  writeFileSync(join(dir, `rollout-2026-12-01T10-00-00-${thread}.jsonl.zst`), mode === 'generations-corrupt' ? Buffer.from('not a zstd frame') : compressed);
  const firstBase = { thread_id:thread, end_ordinal_exclusive:mode === 'generations-ordinal' ? 3 : 2,
    end_byte_offset:Buffer.byteLength(first) + (mode === 'generations-mid-line' ? -1 : mode === 'generations-truncated' ? 64 * 1024 * 1024 : 0) };
  const owner = mode === 'generations-mismatch' ? 'impostor-thread' : thread;
  const later = line(meta({ history_base:firstBase }, owner), 2) + line(message('assistant', 'Later generation'), 3);
  writeFileSync(join(dir, `rollout-2026-12-02T10-00-00-${thread}_${physical}.jsonl`), later + line(message('user', 'Past the saved boundary'), 4));
  // A file claiming the same name for another thread must be passed over.
  writeFileSync(join(dir, `rollout-2026-01-01T00-00-00-${thread}_${physical}.jsonl`), line({ type:'session_meta', payload:{ id:'impostor-thread' } }, 0));
  return { thread_id:physical, end_ordinal_exclusive:4, end_byte_offset:Buffer.byteLength(later) };
}

assert.equal(process.argv[2], 'app-server');
assert.ok(process.env.CODEX_HOME);
assert.ok(Object.keys(process.env).every(key => !/^HARNESS_/i.test(key)));
const home = process.env.CODEX_HOME;
const reply = (id, result) => console.log(JSON.stringify({ id, result }));
const error = (id, message) => console.log(JSON.stringify({ id, error: { message } }));

// A listing-fault file names where this process stalls, answers 3 s late or exits: "hang initialize", "late initialize",
// "hang page 2" (any page after the first) or "exit initialize". A trailing " once" removes the file first, so only the
// next App Server meets the fault. When CODEX_HOME holds a requests.log, each request is appended to it with this pid.
const faultFile = join(home, 'listing-fault'), requestLog = join(home, 'requests.log');
const fault = (where) => {
  if (!existsSync(faultFile)) return null;
  const [action, ...rest] = readFileSync(faultFile, 'utf8').trim().split(' ');
  const once = rest.at(-1) === 'once';
  if ((once ? rest.slice(0, -1) : rest).join(' ') !== where) return null;
  if (once) rmSync(faultFile);
  if (action === 'exit') process.exit(1);
  return action;
};

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (existsSync(requestLog)) appendFileSync(requestLog, `${process.pid} ${method}\n`);
  if (method === 'initialized') return;
  const faulted = method === 'initialize' ? fault('initialize')
    : method === 'thread/list' ? fault(`page ${params.cursor === undefined ? 1 : 2}`) : null;
  if (faulted === 'hang') return;
  if (faulted === 'late') await new Promise(resolve => setTimeout(resolve, 3_000));
  if (method === 'initialize') return reply(id, {});
  if (method === 'thread/list') {
    appendFileSync(join(home, 'thread-list.log'), JSON.stringify(params) + '\n');
    // Rows may carry `archived: true`. A `thread-filter` file makes the server ignore `includedThreadIds` (`ignore`),
    // reject it (`reject`), or honour it but still return a cursor (`cursor`), repeat the row (`duplicate`) or omit the cursor
    // (`no-cursor`); otherwise it is honoured.
    const filter = existsSync(join(home, 'thread-filter')) ? readFileSync(join(home, 'thread-filter'), 'utf8').trim() : 'honour';
    let rows = JSON.parse(readFileSync(join(home, 'thread-list.json'), 'utf8')).filter(row => !!row.archived === params.archived);
    assert.equal(params.sortKey, 'updated_at');
    assert.equal(params.archived, false);
    assert.ok(Number.isInteger(params.limit) && params.limit > 0 && params.limit <= 160);
    if (params.includedThreadIds !== undefined && existsSync(join(home, 'hold-lookup'))) {
      writeFileSync(join(home, 'lookup-started'), '');
      while (!existsSync(join(home, 'release-lookup'))) await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (params.includedThreadIds !== undefined && filter !== 'ignore') {
      if (filter === 'reject') return error(id, 'Unknown field includedThreadIds');
      rows = rows.filter(row => params.includedThreadIds.includes(row.id));
      if (filter === 'cursor') return reply(id, { data: rows, nextCursor: '0' });
      if (filter === 'duplicate') return reply(id, { data: [...rows, ...rows], nextCursor: null });
      if (filter === 'no-cursor') return reply(id, { data: rows });
    }
    if (!rows.length) return reply(id, { data: [], nextCursor: null });
    const start = params.cursor === undefined ? 0 : Number(params.cursor);
    assert.ok(Number.isInteger(start) && start >= 0 && start < rows.length);
    const end = start + params.limit;
    return reply(id, { data: rows.slice(start, end), nextCursor:end < rows.length ? String(end) : null });
  }
  if (method !== 'thread/fork') return error(id, `Unexpected request ${method}`);
  assert.equal(params.approvalPolicy, 'never');
  assert.equal(params.sandbox, 'read-only');
  assert.equal(params.excludeTurns, true);
  assert.ok(existsSync(params.cwd));
  if (params.threadId === 'fork-fails') return error(id, 'Could not fork');

  const fork = 'fork-' + params.threadId;
  const dir = join(home, 'sessions');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'rollout-' + fork + '.jsonl');
  const message = (role, text) => ({ type: 'response_item', payload: { type: 'message', role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  const entries = [{ type: 'session_meta', payload: { id: fork } }];
  if (process.env.FIXTURE_PAGINATED_SOURCE === params.threadId || ['broken-history', 'large-history', 'compacted-history'].includes(params.threadId)) {
    const archived = join(home, 'archived_sessions');
    mkdirSync(archived, { recursive: true });
    const large = params.threadId === 'large-history';
    const ancestors = large ? 13 : 2;
    const padding = large ? 'x'.repeat(1024 * 1024) : '';
    let base;
    for (let index = 0; index <= ancestors; index++) {
      const selected = index === ancestors;
      const thread = selected ? params.threadId : `${params.threadId}-ancestor-${index}`;
      const source = join(index === 0 ? archived : dir, 'rollout-' + thread + '.jsonl');
      const header = { type:'session_meta', payload:{ id:thread, history_mode:'paginated', history_base:base } };
      const text = selected ? 'Preserved native answer' : index === 0 ? 'Preserved native history 🧪' : 'Preserved ancestor ' + index;
      const item = selected && params.threadId === 'compacted-history'
        ? { type:'compacted', payload:{ replacement_history:[] } }
        : message(index === 0 ? 'user' : 'assistant', text);
      const smallPrefix = [header, item]
        .map((entry, ordinal) => JSON.stringify({ ...entry, ordinal })).join('\n') + '\n';
      writeFileSync(source, smallPrefix);
      let length = Buffer.byteLength(smallPrefix), ordinal = 2;
      if (large) for (let i = 0; i < 5; i++) {
        const line = JSON.stringify({ type:'event_msg', ordinal:ordinal++, payload:{ type:'fixture_padding', padding } }) + '\n';
        appendFileSync(source, line);
        length += Buffer.byteLength(line);
      }
      appendFileSync(source, JSON.stringify({ ...message('user', 'Later source message'), ordinal }) + '\n');
      base = { thread_id:thread, end_byte_offset:length, end_ordinal_exclusive:ordinal };
    }
    if (params.threadId === 'broken-history') base.end_byte_offset--;
    Object.assign(entries[0].payload, { history_mode:'paginated', history_base:base });
    entries[0].ordinal = 0;
  } else if (params.threadId.startsWith('generations')) {
    let base;
    if (params.threadId === 'generations-ancestor') {
      // The selected thread continues from a thread whose history spans two generations.
      const selected = JSON.stringify({ type:'session_meta', ordinal:4, payload:{ id:params.threadId, history_mode:'paginated',
        history_base:writeGenerations(dir, 'generations-earlier', params.threadId, message) } }) + '\n'
        + JSON.stringify({ ...message('assistant', 'Selected thread answer'), ordinal:5 }) + '\n';
      writeFileSync(join(dir, `rollout-2026-12-03T10-00-00-${params.threadId}.jsonl`), selected + JSON.stringify({ ...message('user', 'Later source message'), ordinal:6 }) + '\n');
      base = { thread_id:params.threadId, end_ordinal_exclusive:6, end_byte_offset:Buffer.byteLength(selected) };
    } else base = writeGenerations(dir, params.threadId, params.threadId, message);
    Object.assign(entries[0].payload, { history_mode:'paginated', history_base:base, forked_from_id:params.threadId });
    entries[0].ordinal = base.end_ordinal_exclusive;
  } else if (params.threadId === 'legacy-no-newline') {
    entries.splice(0, 1, message('user', 'Legacy final line'));
  } else if (params.threadId !== 'empty-history') {
    entries.push(message('user', 'Preserved native history'), message('assistant', 'Preserved native answer'));
  }
  const finalNewline = params.threadId === 'legacy-no-newline' ? '' : '\n';
  writeFileSync(path, entries.map(entry => JSON.stringify(entry)).join('\n') + finalNewline);
  if (params.threadId === 'slow-fork') {
    writeFileSync(join(home, 'fork-started'), '');
    while (!existsSync(join(home, 'finish-fork'))) await new Promise(resolve => setTimeout(resolve, 10));
  }
  reply(id, { thread: { id: fork, path }, model: params.model ?? 'gpt-fixture', reasoningEffort: 'high' });
});
