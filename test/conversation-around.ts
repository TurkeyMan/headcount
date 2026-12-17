// T-314: a centered transcript read (conv_read C-n:m / around_id, and GET /api/conversation/C-n?around_id=) on a disposable home.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'conversation-around-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { Harness, parseConversationRef, AROUND_DEFAULT } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const { seedModelCatalog } = await import('./fixtures/model-catalog.ts');
const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
try {
  h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', reports_to: 'principal' });
  h.hire({ handle: 'manu', kind: 'human', position: 'principal' });
  h.hire({ handle: 'riley', kind: 'agent', position: 'coder' });
  h.hire({ handle: 'guest', kind: 'agent', position: 'coder' });
  const manu = h.staff('manu').id, riley = h.staff('riley').id;
  const conv = h.openConversation({ by: manu, members: ['riley'], title: 'Long chat' });
  const other = h.openConversation({ by: manu, members: ['riley'], title: 'Another chat' });
  for (let i = 1; i <= 30; i++) h.post(conv, i % 2 ? manu : riley, `message ${i}`);
  h.post(other, manu, 'elsewhere');
  const ids = h.db.all<{ id: number }>('SELECT id FROM messages WHERE conversation_id=? ORDER BY id', conv).map(r => r.id);
  const foreign = h.db.get<{ id: number }>('SELECT id FROM messages WHERE conversation_id=?', other)!.id;
  const as = (handle: string) => (args: Record<string, unknown>) => callTool({ h, staffId: h.staff(handle).id }, 'conv_read', args);
  const read = (args: Record<string, unknown>) => JSON.parse(String(as('riley')(args)));
  const bodies = (r: any) => r.messages.map((m: any) => m.body);

  // Reference parsing: C-n stays a conversation; C-n:m names a post; other conversation tools keep parseId.
  assert.deepEqual(parseConversationRef('C-14'), { conversation: 14 });
  assert.deepEqual(parseConversationRef(14), { conversation: 14 });
  assert.deepEqual(parseConversationRef(' C-14:7619 '), { conversation: 14, message: 7619 });
  assert.throws(() => parseConversationRef('C-14:0'), /Bad reference/);
  assert.throws(() => parseConversationRef('C-14:x'), /Bad reference/);
  assert.throws(() => callTool({ h, staffId: manu }, 'conv_post', { conversation: `C-${conv}:${ids[3]}`, message: 'x' }), /Bad reference/,
    'posting does not accept a post reference');

  // By default a post reference selects exactly that post (C-748); the reader widens it with before/after.
  const target = ids[14];
  assert.equal(AROUND_DEFAULT, 0);
  let r = read({ conversation: `C-${conv}:${target}` });
  assert.deepEqual(bodies(r), ['message 15']);
  assert.deepEqual(r.window, { around_id: target, before: 0, after: 0, more_before: true, more_after: true });
  assert.equal(r.id, `C-${conv}`); assert.equal(r.total_messages, 30);
  r = read({ conversation: `C-${conv}:${target}`, before: 3, after: 3 });
  assert.deepEqual(bodies(r), ['message 12', 'message 13', 'message 14', 'message 15', 'message 16', 'message 17', 'message 18'], 'oldest first');
  // around_id is the same as the composite reference; the same anchor twice is fine, a conflicting one is refused.
  assert.deepEqual(read({ conversation: `C-${conv}`, around_id: target, before: 3, after: 3 }).messages, r.messages);
  assert.deepEqual(read({ conversation: `C-${conv}:${target}`, around_id: target, before: 3, after: 3 }).messages, r.messages);
  assert.throws(() => read({ conversation: `C-${conv}:${target}`, around_id: ids[2] }), /conflicts/);
  // Chosen counts, zero included; edges report no more.
  r = read({ conversation: `C-${conv}:${target}`, before: 0, after: 0 });
  assert.deepEqual(bodies(r), ['message 15']); assert.equal(r.window.more_before, true); assert.equal(r.window.more_after, true);
  r = read({ conversation: `C-${conv}:${ids[1]}`, before: 5, after: 1 });
  assert.deepEqual(bodies(r), ['message 1', 'message 2', 'message 3']); assert.equal(r.window.more_before, false); assert.equal(r.window.more_after, true);
  r = read({ conversation: `C-${conv}:${ids[29]}`, before: 1, after: 100 });
  assert.deepEqual(bodies(r), ['message 29', 'message 30']); assert.equal(r.window.more_before, true); assert.equal(r.window.more_after, false);
  r = read({ conversation: `C-${conv}:${ids[26]}`, before: 0, after: 3 });
  assert.equal(r.window.more_after, false, 'exactly reaching the end is not "more"');
  // Bounds and mixed cursor modes.
  for (const bad of [{ before: -1 }, { after: 101 }, { before: 1.5 }, { after: Number.NaN }])
    assert.throws(() => read({ conversation: `C-${conv}:${target}`, ...bad }), /must be a whole number from 0 to 100|expected number/, JSON.stringify(bad));
  assert.throws(() => h.readConversation(conv, riley, { around_id: target, before: Number.NaN }), /must be a whole number from 0 to 100/, 'the shared boundary checks too');
  for (const mixed of [{ before_id: target }, { after_id: target }, { limit: 5 }])
    assert.throws(() => read({ conversation: `C-${conv}:${target}`, ...mixed }), /around_id reads a window by itself/, JSON.stringify(mixed));
  assert.throws(() => read({ conversation: `C-${conv}`, before: 3 }), /need around_id/);
  assert.throws(() => read({ conversation: `C-${conv}`, around_id: -4 }), /positive whole number/);
  // Missing targets: a post from another conversation, an unknown post, an unknown conversation. Nothing of the transcript returns.
  assert.throws(() => read({ conversation: `C-${conv}:${foreign}` }), new RegExp(`Message ${foreign} is not in C-${conv}`));
  assert.throws(() => read({ conversation: `C-${conv}:999999` }), /Message 999999 is not in/);
  assert.throws(() => read({ conversation: `C-99999:${target}` }), /C-99999|No such|not found/i);
  // Ordinary reads are unchanged.
  r = read({ conversation: `C-${conv}`, limit: 2 });
  assert.deepEqual(bodies(r), ['message 29', 'message 30']); assert.equal(r.window, undefined);
  console.log('ok - conv_read C-n:m / around_id: bounded centered window, counts 0-100, conflicts and mixed modes refused, missing targets explicit');

  // A centered read never moves last_read_id (it can skip unread history); an ordinary read still does.
  const marker = () => h.db.get<{ n: number }>('SELECT last_read_id n FROM conversation_members WHERE conversation_id=? AND staff_id=?', conv, manu)!.n;
  h.db.run('UPDATE conversation_members SET last_read_id=? WHERE conversation_id=? AND staff_id=?', ids[2], conv, manu);
  JSON.parse(String(callTool({ h, staffId: manu }, 'conv_read', { conversation: `C-${conv}:${ids[20]}` })));
  assert.equal(marker(), ids[2], 'centered read leaves the unread marker alone');
  callTool({ h, staffId: manu }, 'conv_read', { conversation: `C-${conv}`, limit: 3 });
  assert.equal(marker(), ids[29]);
  // An outsider who was mentioned and reads around a post is still counted as paging (mention.paged).
  h.post(conv, manu, '@guest can you look at this?');
  const mention = h.db.get<{ id: number }>('SELECT id FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1', conv)!.id;
  const brief = h.takeNotices(h.staff('guest').id).map(n => n.body).join('\n');
  assert.match(brief, new RegExp(`mentioned you in C-${conv}:${mention} "Long chat"`), 'the mention brief names the post');
  assert.match(brief, new RegExp(`conv_read C-${conv}:${mention} and before`));
  const paged = () => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM events WHERE type='mention.paged' AND entity_id=?`, conv)!.n;
  const before = paged();
  as('guest')({ conversation: `C-${conv}:${mention}`, before: 10 });
  assert.equal(paged(), before + 1, 'an outsider centred read is recorded as mention.paged');
  // Member notices name the post too.
  h.post(conv, riley, 'a reply');
  const reply = h.db.get<{ id: number }>('SELECT id FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1', conv)!.id;
  assert.ok(h.takeNotices(manu).some(n => n.body.startsWith(`@riley in C-${conv}:${reply} "Long chat"`)), 'message notices carry C-n:m');
  // A retired worker woken by a direct message is told the post, not a bare conversation read.
  h.definePosition({ slug: 'pool', title: 'Pool', kind: 'worker', reports_to: 'principal' });
  h.hire({ handle: 'sleeper', kind: 'agent', position: 'pool' });
  const dm = h.openConversation({ by: manu, members: ['sleeper'], title: 'Wake up' });
  h.db.run(`UPDATE staff SET status='retired' WHERE handle='sleeper'`);
  h.post(dm, manu, 'are you there?');
  const wake = h.db.get<{ id: number }>('SELECT id FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1', dm)!.id;
  const revived = h.activeSession(h.staff('sleeper').id);
  assert.ok(revived, 'revived');
  assert.match(String(revived!.prompt), new RegExp(`conv_read C-${dm}:${wake} \\(add before`), 'revival prompt names the post');
  console.log('ok - centered reads keep last_read_id and mention.paged; mention briefs, message notices and revival prompts carry C-n:m');

  // HTTP: the same window and validation through the ordinary and the company-qualified route shape.
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'manu', port: 0, onListening }); });
  try {
    const get = async (q: string) => { const res = await fetch(`${web.url}/api/conversation/C-${conv}${q}`); return { status: res.status, body: await res.json() }; };
    let res = await get(`?around_id=${target}&before=2&after=1`);
    assert.equal(res.status, 200);
    assert.deepEqual(bodies(res.body), ['message 13', 'message 14', 'message 15', 'message 16']);
    assert.equal(res.body.window.more_before, true); assert.ok('ticket_refs' in res.body && 'spend' in res.body);
    res = await get(`?around_id=${target}`);
    assert.deepEqual(bodies(res.body), ['message 15'], 'HTTP default matches conv_read: the post alone');
    for (const q of [`?around_id=0`, `?around_id=abc`, `?around_id=${target}&before=-1`, `?around_id=${target}&after=101`, `?around_id=${target}&before=1e2`,
      `?around_id=${target}&before_id=${target}`, `?before=3`]) {
      res = await get(q);
      assert.equal(res.status, 400, q); assert.equal(typeof res.body.error, 'string', q);
    }
    res = await get(`?around_id=${foreign}`);
    assert.equal(res.status, 400); assert.match(res.body.error, new RegExp(`Message ${foreign} is not in C-${conv}`));
    assert.equal(res.body.messages, undefined, 'a missing target returns no transcript');
    res = await get('');
    assert.equal(res.status, 200); assert.equal(res.body.window, undefined, 'the latest page is unchanged');
    console.log('ok - GET /api/conversation/C-n?around_id: same window, bounds, mixed-mode refusal and missing-target error as conv_read');
  } finally { await web.close(); }
} finally {
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
