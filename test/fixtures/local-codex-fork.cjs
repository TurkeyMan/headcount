// A local App Server fixture. Any request that could start a model turn fails.
const assert = require('node:assert/strict');
const { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

assert.equal(process.argv[2], 'app-server');
assert.ok(process.env.CODEX_HOME);
assert.ok(Object.keys(process.env).every(key => !/^HARNESS_/i.test(key)));
const home = process.env.CODEX_HOME;
const reply = (id, result) => console.log(JSON.stringify({ id, result }));
const error = (id, message) => console.log(JSON.stringify({ id, error: { message } }));

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialized') return;
  if (method === 'initialize') return reply(id, {});
  if (method === 'thread/list') {
    const rows = JSON.parse(readFileSync(join(home, 'thread-list.json'), 'utf8'));
    assert.equal(params.sortKey, 'updated_at');
    assert.equal(params.archived, false);
    assert.ok(Number.isInteger(params.limit) && params.limit > 0 && params.limit <= 160);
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
