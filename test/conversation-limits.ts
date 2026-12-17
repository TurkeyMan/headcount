// T-313: bounded transcript pages at the shared read boundary, and agents choosing how much of a transcript to read.
// Disposable home only.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'conversation-limits-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const h = new Harness();
try {
  h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
  h.hire({ handle: 'manu', kind: 'human', position: 'principal' });
  h.hire({ handle: 'riley', kind: 'agent', position: 'principal' });
  const manu = h.staff('manu').id, riley = h.staff('riley').id;
  const conv = h.openConversation({ by: manu, members: ['riley'], title: 'Long chat' });
  for (let i = 1; i <= 250; i++) h.post(conv, i % 2 ? manu : riley, `message ${i}`);
  const ids = h.db.all<{ id: number }>('SELECT id FROM messages WHERE conversation_id=? ORDER BY id', conv).map(r => r.id);
  const tool = (who: number, args: Record<string, unknown>) => JSON.parse(String(callTool({ h, staffId: who }, 'conv_read', args)));
  const bodies = (r: any) => r.messages.map((m: any) => m.body);

  // The shared boundary: no negative, fractional or oversized limit reaches SQLite; 0 is a metadata-only read.
  for (const limit of [-1, -100, 201, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
    assert.throws(() => h.readConversation(conv, manu, { limit }), /limit must be a whole number from 0 to 200/, String(limit));
  const header = h.readConversation(conv, manu, { limit: 0 });
  assert.deepEqual(header.messages, []); assert.equal(header.total_messages, 250); assert.equal(header.title, 'Long chat');
  assert.equal(h.readConversation(conv, manu, { limit: 200 }).messages.length, 200, 'the cap itself is allowed');
  for (const [name, v] of [['before_id', 0], ['before_id', -5], ['after_id', 2.5], ['after_id', -1]] as const)
    assert.throws(() => h.readConversation(conv, manu, { [name]: v, limit: 5 }), new RegExp(`${name} must be a message ID`), `${name} ${v}`);
  // Cursor paging still works with an explicit limit.
  let page = h.readConversation(conv, manu, { before_id: ids[100], limit: 3 });
  assert.deepEqual(bodies(page), ['message 98', 'message 99', 'message 100']);
  page = h.readConversation(conv, manu, { after_id: ids[100], limit: 3 });
  assert.deepEqual(bodies(page), ['message 102', 'message 103', 'message 104']);
  console.log('ok - readConversation: limit 0-200 only (0 = header only), positive cursors, before_id/after_id paging intact');

  // MCP: an agent must name a post or give a limit. Nothing is read when it does neither.
  const marker = () => h.db.get<{ n: number }>('SELECT last_read_id n FROM conversation_members WHERE conversation_id=? AND staff_id=?', conv, riley)!.n;
  h.db.run('UPDATE conversation_members SET last_read_id=? WHERE conversation_id=? AND staff_id=?', ids[3], conv, riley);
  assert.throws(() => tool(riley, { conversation: `C-${conv}` }), new RegExp(`Say how much of C-${conv} to read: name a post \\(C-${conv}:<message id>`));
  assert.throws(() => tool(riley, { conversation: `C-${conv}`, before_id: ids[50] }), /Say how much/, 'a cursor alone is not an amount');
  assert.equal(marker(), ids[3], 'a refused read marks nothing read');
  assert.throws(() => tool(riley, { conversation: `C-${conv}`, limit: -1 }), /limit must be a whole number from 0 to 200/);
  assert.deepEqual(bodies(tool(riley, { conversation: `C-${conv}`, limit: 2 })), ['message 249', 'message 250']);
  assert.deepEqual(bodies(tool(riley, { conversation: `C-${conv}`, limit: 2, before_id: ids[10] })), ['message 9', 'message 10']);
  assert.deepEqual(tool(riley, { conversation: `C-${conv}`, limit: 0 }).messages, []);
  assert.deepEqual(bodies(tool(riley, { conversation: `C-${conv}:${ids[9]}` })), ['message 10'], 'a post reference is an amount');
  assert.deepEqual(bodies(tool(riley, { conversation: `C-${conv}`, around_id: ids[9], before: 1 })), ['message 9', 'message 10']);
  console.log('ok - agent conv_read: refused without a post or limit (nothing read); explicit limits, cursors, limit 0 and post reads work');

  // Humans keep the default page, through the tool (CLI "call") and the CLI's own read.
  assert.equal(tool(manu, { conversation: `C-${conv}` }).messages.length, 40, 'human tool read keeps the 40-message default');
  assert.equal(h.readConversation(conv, manu).messages.length, 40, 'direct (CLI) read keeps the default');
  // Browser: the conversation route still returns the latest 200 and pages with before_id.
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'manu', port: 0, onListening }); });
  try {
    let res = await fetch(`${web.url}/api/conversation/C-${conv}`);
    let body = await res.json();
    assert.equal(res.status, 200); assert.equal(body.messages.length, 200); assert.equal(body.messages[0].body, 'message 51');
    res = await fetch(`${web.url}/api/conversation/C-${conv}?before_id=${ids[50]}`);
    body = await res.json();
    assert.equal(body.messages.length, 50); assert.equal(body.messages[49].body, 'message 50');
  } finally { await web.close(); }
  console.log('ok - human tool and CLI reads keep the 40 default; the browser route keeps its 200-message pages');
} finally {
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
