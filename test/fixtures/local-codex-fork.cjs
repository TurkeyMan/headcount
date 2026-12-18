// A local App Server fixture. Any request that could start a model turn fails.
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, writeFileSync, existsSync } = require('node:fs');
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
  if (params.threadId !== 'empty-history')
    entries.push(message('user', 'Preserved native history'), message('assistant', 'Preserved native answer'));
  writeFileSync(path, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  if (params.threadId === 'slow-fork') {
    writeFileSync(join(home, 'fork-started'), '');
    while (!existsSync(join(home, 'finish-fork'))) await new Promise(resolve => setTimeout(resolve, 10));
  }
  reply(id, { thread: { id: fork, path }, model: params.model ?? 'gpt-fixture', reasoningEffort: 'high' });
});
