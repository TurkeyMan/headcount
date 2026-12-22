import { disposableHome, FIXTURE_MARKER } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fixtureSession, seedFixtureLogin } from './fixtures/auth-client.ts';
import type { Harness as Company } from '../src/harness.ts';

const root = disposableHome('peer-chat-');
process.env.HARNESS_HOME = join(root, 'unused');
const { CompanyContext } = await import('../src/company.ts');
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { registerCompany } = await import('../src/company-registration.ts');
const { ServeCompanies } = await import('../src/serve-companies.ts');
const { openWebCompanies } = await import('../src/web-companies.ts');
const { startWeb } = await import('../src/web.ts');
const { queryKnowledge } = await import('../src/knowledge-query.ts');
const { requestPeerSend } = await import('../src/peer-chat-requests.ts');

function company(id: string) {
  const h = new Harness(new DB(new CompanyContext(join(root, id), id)));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', reports_to: 'manager' });
  h.definePosition({ slug: 'other', title: 'Other' });
  h.hire({ kind: 'human', handle: 'boss', position: 'manager' });
  h.hire({ kind: 'agent', handle: 'alex', position: 'worker', account: 'codex', model: 'gpt-5' });
  h.hire({ kind: 'agent', handle: 'outsider', position: 'other' });
  h.hire({ kind: 'human', handle: 'pat' });
  registerCompany(h.db, { name: id, owner: 'boss' });
  h.setStartupGuidance(h.staff('boss').id, { company: { name: id, text: 'Test company' } });
  return h;
}
const alpha = company('alpha'), betaDb = company('beta'), mounted = company('mounted');
const companies = openWebCompanies(alpha, 'boss', { version: 2, revision: 'test',
  companies: [alpha, betaDb, mounted].map(h => ({ id: h.context.id, home: h.context.home, operator: 'boss' })) });
const group = new ServeCompanies({ maxConcurrent: 0, stopping: () => false });
const source = group.primary(alpha, shared => new Host(alpha, { ...shared, accountProbes: false, maxConcurrent: 0 }));
const target = group.company(companies.list[1], (h, shared) => new Host(h, { ...shared, accountProbes: false, debounceMs: 0 }));
const beta = group.harnessOf('beta')!;
const tool = (h: Company, handle: string, name: string, args: object) => callTool({ h, staffId: h.staff(handle).id }, name, args);
const grant = (h: Company, value: boolean) => tool(h, 'boss', 'position_define', { slug: 'worker', cross_company_send: value });
const open = (h: Company, recipient: string, extra = {}) =>
  tool(h, 'alex', 'conv_open', { members: [recipient], message: 'First', ...extra });
const post = (h: Company, conversation: number, message: string) => tool(h, 'alex', 'conv_post', { conversation, message });
const read = (h: Company, conversation: number) => JSON.parse(tool(h, 'alex', 'conv_read', { conversation, limit: 30 }));
const count = (h: Company, table: string) => h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`)!.n;
const alex = alpha.staff('alex').id, recipient = beta.staff('alex').id;
const manager = beta.staff('boss').id, outsider = beta.staff('outsider').id;
const authDb = join(root, 'auth.db');
let web: ReturnType<typeof startWeb> | undefined;
try {
  assert.equal(alpha.position('worker').cross_company_send, 0);
  assert.throws(() => tool(alpha, 'alex', 'position_define', { slug: 'worker', cross_company_send: true }), /management rights/);
  let lookups = 0;
  const route = alpha.peerChats.route!;
  alpha.peerChats.route = id => { lookups++; return route(id); };
  for (const address of ['@beta:alex', '@beta:nobody', '@missing:nobody'])
    assert.throws(() => open(alpha, address), /role does not allow/);
  assert.equal(lookups, 0);
  alpha.peerChats.route = route;
  grant(alpha, true);
  tool(alpha, 'boss', 'position_define', { slug: 'worker', description: 'Still enabled' });
  tool(alpha, 'boss', 'position_clone', { source: 'worker', slug: 'copy', title: 'Copy' });
  assert.equal(alpha.position('copy').cross_company_send, 0);
  for (const address of ['@beta:nobody', '@missing:alex', '@mounted:alex'])
    assert.throws(() => open(alpha, address), /recipient unavailable/);
  for (const address of ['@beta:alex:extra', 'beta:alex', '@alpha:alex'])
    assert.throws(() => open(alpha, address));
  for (const bad of [{ members: ['@beta:alex', '@boss'] }, { about: ['T-1'] }, { tags: ['secret'] },
      { collaboration_id: 'local' }, { images: [{ name: 'foo', path: 'foo' }] }])
    assert.throws(() => open(alpha, '@beta:alex', bad), /Peer chats/);
  assert.equal(count(alpha, 'conversations'), 0);
  assert.equal(count(beta, 'conversations'), 0);
  assert.equal(count(mounted, 'conversations'), 0);

  // A different local chat and message occupy the source IDs here.
  beta.openConversation({ by: manager, members: ['pat'], message: 'Ordinary local post' });
  for (const h of [alpha, beta]) {
    h.subscribe(h.staff('outsider').id, 'event_type', '*');
    h.subscribe(h.staff('boss').id, 'event_type', 'message.*');
  }
  const body = 'Hiddenpayload @outsider @boss @alpha:alex T-1 C-1 [image A-1: private.png]';
  assert.equal(open(alpha, '@beta:alex', { title: 'Privatetopic', message: body, urgent: true, by: 3 }), 'Opened C-1');
  const from = read(alpha, 1), to = read(beta, 2);
  assert.deepEqual(from.members, ['@alex', '@beta:alex']);
  assert.deepEqual(to.members, ['@alex', '@alpha:alex']);
  assert.equal(from.messages[0].author, '@alex');
  assert.equal(to.messages[0].author, '@alpha:alex');
  assert.equal(to.messages[0].body, body);
  assert.equal(to.messages[0].at, from.messages[0].at);
  assert.equal(to.messages[0].id, 2);
  assert.equal(to.cross_company, true);
  assert.equal(count(beta, 'staff'), 4);
  assert.equal(beta.db.get('SELECT author_id FROM messages WHERE id=2')!.author_id, null);
  const notices = beta.peekNotices(recipient);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].actor_id, null);
  assert.deepEqual(beta.inbox(recipient)[0].origin, { type: 'conversation', id: 2 });
  assert.equal(beta.inbox(recipient)[0].cross_company, true);
  assert.equal(notices[0].urgent, 1);
  assert.match(notices[0].body, /@alpha:alex in C-2:2/);
  assert.equal(beta.peekNotices(outsider).length, 0);
  assert.equal(beta.peekNotices(manager).length, 0);
  assert.equal(alpha.peekNotices(alex).length, 0);
  assert.equal(alpha.peekNotices(alpha.staff('outsider').id).length, 0);
  target.tick();
  const queued = beta.activeSession(recipient)!;
  assert.equal(queued.status, 'queued');
  assert.match(queued.prompt!, /Hiddenpayload/);
  assert.equal(beta.mayReadRecord(manager, queued), true);
  assert.equal(beta.mayReadRecord(outsider, queued), false);
  assert.equal(beta.sessionNotices(manager, queued.id).notices?.length, 0);
  assert.equal(beta.sessionNotices(recipient, queued.id).notices?.length, 1);
  assert.throws(() => post(beta, 2, 'unauthorized'), /role does not allow/);
  grant(beta, true);
  assert.equal(post(beta, 2, 'Reply'), 'Posted');
  assert.deepEqual(read(alpha, 1).messages.map((m: any) => m.author), ['@alex', '@beta:alex']);
  assert.match(alpha.peekNotices(alex)[0].body, /@beta:alex in C-1:2/);
  grant(beta, false);
  assert.throws(() => post(beta, 2, 'revoked'), /role does not allow/);
  assert.equal(read(beta, 2).messages.length, 2);
  grant(beta, true);
  beta.seat(recipient, 'other');
  beta.db.run('UPDATE sessions SET position_id=? WHERE id=?', beta.position('other').id, queued.id);
  assert.throws(() => post(beta, 2, 'wrong role'), /role does not allow/);
  beta.db.run('UPDATE sessions SET position_id=? WHERE id=?', beta.position('worker').id, queued.id);
  beta.unseat(recipient, 'worker');
  assert.throws(() => post(beta, 2, 'expired seat'), /role does not allow/);
  beta.seat(recipient, 'worker');
  assert.equal(post(beta, 2, 'restored'), 'Posted');
  console.log('PASS same handles, independent IDs, effective role, one local wake and qualified replies');

  for (const viewer of ['outsider', 'boss']) {
    const asViewer = (name: string, args: object) => tool(beta, viewer, name, args);
    for (const [name, args] of Object.entries({
      conv_read: { conversation: 'C-2:2' }, conv_post: { conversation: 2, message: 'Join' },
      conv_invite: { conversation: 2, members: ['outsider'] }, conv_edit: { conversation: 2, title: 'Changed' },
      conv_conclude: { conversation: 2, summary: 'Done' }, subscribe: { target_type: 'conversation', target: 'C-2' },
    })) assert.throws(() => asViewer(name, args), /No such conversation/);
    assert.throws(() => asViewer('conv_read', { conversation: 2, limit: 0 }), /No such conversation/);
    assert.doesNotMatch(asViewer('conv_list', { mine: false }), /Privatetopic/);
    assert.doesNotMatch(asViewer('search', { query: 'Hiddenpayload Privatetopic' }), /Privatetopic|Hiddenpayload/);
    const member = beta.staff(viewer).id;
    assert.deepEqual(beta.conversationPage({ mode: 'discover', member, query: 'Hiddenpayload' }).rows, []);
    assert.equal(queryKnowledge(beta, member, { query: 'Privatetopic' }).counts.conversations, 0);
    assert.doesNotMatch(JSON.stringify(beta.whoKnows('Privatetopic', member)), /C-2/);
    assert.throws(() => beta.addLink('C-2', 'C-1', member), /No such conversation/);
  }
  assert.doesNotMatch(JSON.stringify(beta.recentEvents()), /Hiddenpayload|Privatetopic|Cross-company/);
  assert.match(tool(beta, 'alex', 'search', { query: 'Hiddenpayload' }), /@alpha:alex/);
  assert.equal(queryKnowledge(beta, recipient, { query: 'Privatetopic' }).counts.conversations, 1);
  assert.equal(JSON.parse(tool(beta, 'alex', 'conv_read', { conversation: 'C-2:2' })).messages[0].body, body);
  assert.throws(() => beta.invite(2, recipient, ['outsider']));
  assert.throws(() => beta.post(2, recipient, 'x', false, [{ name: 'x', bytes: Buffer.from('x') }]));
  assert.equal(beta.readConversation(1, outsider).messages[0].body, 'Ordinary local post');
  console.log('PASS participant-only reads, discovery, subscriptions and edits with ordinary local access preserved');

  // Simulate both failure windows. SQLite triggers abort an actual write inside the destination
  // transaction and then lose the acknowledgement after a successful destination commit.
  beta.db.raw.exec(`CREATE TRIGGER reject_notice BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT,'offline'); END;`);
  const before = count(beta, 'messages');
  assert.match(post(alpha, 1, 'oldest'), /Delivery failed/);
  assert.equal(read(alpha, 1).delivery, 'failed');
  assert.throws(() => post(beta, 2, 'out of order'), /in transit/);
  assert.equal(count(beta, 'messages'), before);
  assert.equal(count(alpha, 'peer_chat_outbox'), 1);
  beta.db.raw.exec('DROP TRIGGER reject_notice');
  assert.match(post(alpha, 1, 'newest'), /Delivery failed/);
  assert.equal(count(beta, 'messages'), before);
  alpha.db.raw.exec(`CREATE TRIGGER lose_ack BEFORE DELETE ON peer_chat_outbox BEGIN SELECT RAISE(ABORT,'lost'); END;`);
  alpha.db.run('UPDATE peer_chat_outbox SET retry_at=NULL');
  alpha.peerChats.drain();
  assert.equal(count(beta, 'messages'), before + 1);
  assert.equal(count(alpha, 'peer_chat_outbox'), 2);
  const received = count(beta, 'notices');
  alpha.db.raw.exec('DROP TRIGGER lose_ack');
  const reopened = new Harness(new DB(alpha.context));
  try {
    reopened.peerChats.route = route;
    reopened.db.run('UPDATE peer_chat_outbox SET retry_at=NULL');
    reopened.peerChats.drain();
    assert.equal(count(beta, 'notices'), received);
    assert.equal(count(beta, 'messages'), before + 1);
    reopened.peerChats.drain();
    assert.equal(count(beta, 'notices'), received + 1);
    assert.equal(count(alpha, 'peer_chat_outbox'), 0);
    assert.deepEqual(read(beta, 2).messages.slice(-2).map((m: any) => m.body), ['oldest', 'newest']);
  } finally { reopened.db.raw.close(); }
  const total = count(alpha, 'messages');
  alpha.db.raw.exec(`CREATE TRIGGER reject_send BEFORE INSERT ON peer_chat_outbox BEGIN SELECT RAISE(ABORT,'failed'); END;`);
  assert.throws(() => post(alpha, 1, 'rolled back'), /failed/);
  assert.equal(count(alpha, 'messages'), total);
  alpha.db.raw.exec('DROP TRIGGER reject_send');
  console.log('PASS atomic sender, ordered retry, destination rollback and restart after lost acknowledgement');

  // Exercise the same child process and host tick that a hosted Codex or Gemini turn uses.
  const session = alpha.queuePrompt(alex, 'Running');
  const token = randomUUID();
  alpha.db.run("UPDATE sessions SET status='running',token=? WHERE id=?", token, session);
  const remoteText = 'Webreply @boss T-1 [image A-1: example.png]';
  const client = new Client({ name: 'peer-test', version: '1' });
  const clock = setInterval(() => source.tick(), 50);
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'src', 'cli.ts'), 'mcp'],
      env: { [FIXTURE_MARKER]: '1', TMPDIR: root, TEMP: root, HARNESS_HOME: alpha.context.home, HARNESS_COMPANY: 'alpha',
        HARNESS_SESSION: String(session), HARNESS_TOKEN: token } }));
    const response = await client.callTool({ name: 'conv_open', arguments: { members: ['@beta:pat'], message: remoteText } });
    assert.ok(!response.isError, JSON.stringify(response.content));
    assert.match((response.content as { text: string }[])[0].text, /Opened C-2/);
    const reply = await client.callTool({ name: 'conv_post', arguments: { conversation: 'C-2', message: 'Second' } });
    assert.ok(!reply.isError);
    grant(alpha, false);
    assert.ok((await client.callTool({ name: 'conv_post', arguments: { conversation: 2, message: 'revoked' } })).isError);
    grant(alpha, true);
    alpha.db.run('UPDATE sessions SET token=? WHERE id=?', randomUUID(), session);
    assert.ok((await client.callTool({ name: 'conv_post', arguments: { conversation: 2, message: 'stale' } })).isError);
  } finally { clearInterval(clock); await client.close(); }
  const refreshed = randomUUID();
  alpha.db.run('UPDATE sessions SET token=? WHERE id=?', refreshed, session);
  const pending = requestPeerSend(alpha, session, refreshed, 'conv_open', { members: ['@beta:pat'], by: 1 });
  grant(alpha, false);
  source.tick();
  await assert.rejects(pending, /role does not allow/);
  grant(alpha, true);
  const rejected = requestPeerSend(alpha, session, token, 'conv_open', { members: ['@beta:pat'] });
  source.tick();
  await assert.rejects(rejected, /unavailable/);
  assert.equal(count(alpha, 'peer_chat_requests'), 0);
  console.log('PASS hosted stdio opens and replies, role revocation and stale session rejection');

  beta.createTicket({ by: manager, title: 'Local ticket title' });
  const login = await seedFixtureLogin(authDb, [{ company_id: 'beta', staff_id: beta.staff('pat').id }]);
  let ready!: () => void;
  const listening = new Promise<void>(resolve => { ready = resolve; });
  web = startWeb(alpha, { me: 'boss', companies, scheduled: id => group.harnessOf(id), authDb, port: 0, onListening: ready });
  await listening;
  const cookie = await fixtureSession(web.url, login);
  const api = (path: string, args?: object) => fetch(web!.url + '/api/company/' + path, {
    headers: { cookie, origin: web!.url, 'content-type': 'application/json' },
    ...(args ? { method: 'POST', body: JSON.stringify(args) } : {}) });
  const inbox = await (await api('beta/inbox')).json();
  const notice = inbox.find((n: any) => n.cross_company && n.body.includes('Webreply'));
  assert.deepEqual(notice.origin, { type: 'conversation', id: 3 });
  const chat = await (await api('beta/conversation/C-' + notice.origin.id)).json();
  assert.equal(chat.messages[0].body, remoteText);
  assert.equal(chat.cross_company, true);
  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages[0].author, '@alpha:alex');
  assert.deepEqual(chat.ticket_refs, {});
  assert.equal((await api('beta/conversation/C-2')).status, 400);
  assert.equal((await api('beta/conversation/C-2?around_id=2')).status, 400);
  assert.doesNotMatch(await (await api('beta/conversations')).text(), /Privatetopic/);
  assert.equal((await api('alpha/conversation/C-2')).status, 404);
  assert.equal((await api('alpha/session/S-' + session + '/record')).status, 404);
  assert.equal((await api('beta/tool/conv_post', { conversation: 3, message: 'From signed-in human', by: manager })).status, 200);
  assert.equal(read(alpha, 2).messages.at(-1).author, '@beta:pat');
  assert.equal((await api('beta/tool/conv_post', { conversation: 2, message: 'illegal' })).status, 400);
  assert.equal((await api('beta/positions')).status, 200);
  assert.equal((await (await api('beta/positions')).json()).find((p: any) => p.slug === 'worker').cross_company_send, true);
  console.log('PASS signed-in human reply, literal remote references, no additional company or session grants');

  const priorChats = count(beta, 'conversations'), priorNotices = count(beta, 'notices');
  alpha.db.raw.exec(`CREATE TRIGGER lost_open BEFORE DELETE ON peer_chat_outbox BEGIN SELECT RAISE(ABORT,'lost'); END;`);
  assert.match(open(alpha, '@beta:alex', { message: undefined, agenda: 'Discuss the handoff' }), /Delivery failed/);
  assert.equal(count(beta, 'conversations'), priorChats + 1);
  assert.equal(count(beta, 'notices'), priorNotices + 1);
  assert.equal(beta.peekNotices(recipient).at(-1)!.type, 'conversation.opened');
  assert.deepEqual(read(beta, 4).messages, []);
  alpha.db.raw.exec('DROP TRIGGER lost_open');
  alpha.db.run('UPDATE peer_chat_outbox SET retry_at=NULL');
  source.tick();
  assert.equal(count(beta, 'conversations'), priorChats + 1);
  assert.equal(count(beta, 'notices'), priorNotices + 1);
  assert.equal(post(beta, 4, 'First message'), 'Posted');
  assert.equal(read(alpha, 3).messages[0].body, 'First message');
  console.log('PASS opening retry reuses the linked chat and one local opening notice');

  const { waitInputs, waitingOn } = await import('../src/waiting.ts');
  assert.equal(open(alpha, '@boss', { message: '@boss can you check?' }), 'Opened C-4');
  const questions = () => waitingOn(alpha.staff(alex), 'stopped', waitInputs(alpha))
    .filter(w => w.why === 'question').map(w => [w.who, w.ref]);
  assert.deepEqual(questions(), [['@boss', 'C-4']]);
  post(alpha, 1, 'Peer update @outsider');
  assert.deepEqual(questions(), [['@boss', 'C-4']]);
  console.log('PASS peer sends preserve unresolved local mentions');
} finally {
  if (web) await web.close();
  else companies.close();
  group.close();
  for (const h of [alpha, betaDb, mounted]) h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
