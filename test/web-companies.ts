// T-219: one normal web app over every registered company database, through real ordinary HTTP.
// Disposable homes only; no Host, provider, probe or child execution.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { startWeb } from './fixtures/web-authenticated.ts';
import { registerCompany } from '../src/company-registration.ts';
import { FencedHarness, openStartupWebCompanies, openWebCompanies, secondaryAllows, SECONDARY_TOOLS, SECONDARY_ROUTES } from '../src/web-companies.ts';
import { TOOLS } from '../src/tools.ts';
const TOOL_NAMES = TOOLS.map(t => t.name);

const root = mkdtempSync(join(tmpdir(), 'headcount-web-companies-'));
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
const NAMES: Record<string, string> = { headcount: 'Headcount', openwatt: 'OpenWatt', beautifulcode: 'BeautifulCode' };

/** A company home with colliding local IDs: every company has @operator, project "same", ticket T-1 and conversation C-1. */
function company(id: string, register = true) {
  const context = new CompanyContext(join(root, id), id), h = new Harness(new DB(context));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  h.hire({ handle: 'operator', name: `${NAMES[id]} operator`, kind: 'human', position: 'manager' });
  h.hire({ handle: 'peer', name: 'Peer', kind: 'human', position: 'manager' });
  const by = h.staff('operator').id;
  h.defineProject({ slug: 'same', name: `${NAMES[id]} project`, by });
  h.createTicket({ by, title: `${NAMES[id]} ticket`, project: 'same', tags: ['company-fixture'] });
  if (register) registerCompany(h.db, { name: NAMES[id], owner: 'operator' });
  return { context, h };
}
const config = (entries: { id: string; home: string; operator?: string }[]) => ({ version: 2, revision: 'fixture-v1',
  companies: entries.map(e => ({ operator: 'operator', ...e })) });
async function listen(h: Harness, companies?: ReturnType<typeof openWebCompanies>, extra: { scheduled?: (id: string) => Harness | undefined } = {}) {
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, companies, onListening, ...extra }); });
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(web.url + path, body === undefined ? { redirect: 'manual' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json, headers: r.headers };
  };
  return { web, call };
}

// 1. Before registration: legacy app unchanged, no selector, no company routes.
const legacy = company('legacy', false);
{
  const companies = openWebCompanies(legacy.h, 'operator', undefined);
  assert.equal(companies.list.length, 0);
  const { web, call } = await listen(legacy.h, companies);
  assert.deepEqual((await call('/api/company-registry')).json, { companies: [] });
  assert.equal((await call('/api/state')).json.me, 'operator');
  assert.equal((await call('/api/company/legacy/state')).status, 404);
  assert.equal((await call('/c/legacy/')).status, 404);
  await web.close();
  assert.equal(legacy.h.db.raw.isOpen, true, 'borrowed primary handle stays open after web close');
  pass('unregistered database keeps the legacy app; company routes and pages are absent');
}

// 2. Headcount alone: same routes and data through the company prefix as unprefixed.
const headcount = company('headcount');
{
  const companies = openWebCompanies(headcount.h, 'operator', undefined);
  assert.deepEqual(companies.list.map(c => [c.id, c.name, c.primary]), [['headcount', 'Headcount', true]]);
  const { web, call } = await listen(headcount.h, companies);
  assert.deepEqual((await call('/api/company-registry')).json, { companies: [{ id: 'headcount', name: 'Headcount', primary: true }] });
  for (const path of ['state', 'ticket/T-1', 'tickets', 'positions', 'conversation-page', 'inbox', 'accounts', 'settings', 'staff/operator']) {
    const [plain, scoped] = [await call('/api/' + path), await call('/api/company/headcount/' + path)];
    assert.equal(scoped.status, 200, path);
    // Volatile fields aside, the prefixed read is the same read.
    const strip = (v: any) => JSON.stringify(v, (k, x) => ['since', 'updated_at', 'port', 'checked_at', 'at', 'observed_at'].includes(k) ? undefined : x);
    assert.ok(strip(scoped.json) === strip(plain.json), `prefixed read differs: ${path}`);
  }
  const created = await call('/api/company/headcount/tool/ticket_create', { title: 'Headcount via prefix' });
  assert.equal(created.status, 200);
  assert.ok(headcount.h.db.get("SELECT 1 FROM tickets WHERE title='Headcount via prefix'"));
  // Headcount keeps runtime tools: worker_spawn reaches its handler (failing for its own reasons), never the secondary 403.
  assert.notEqual((await call('/api/company/headcount/tool/worker_spawn', { position: 'coder' })).status, 403);
  assert.equal((await call('/c/headcount/')).status, 200);
  assert.equal((await call('/c/headcount')).status, 308);
  await web.close();
  assert.equal(headcount.h.db.raw.isOpen, true);
  pass('Headcount alone: prefixed reads equal legacy reads, writes land in its DB, runtime tools unchanged');
}

// 3. Three companies with colliding local IDs.
const openwatt = company('openwatt'), beautifulcode = company('beautifulcode');
// OpenWatt has a retired worker in a conversation: a human message to it would revive it (queue a session).
{
  const h = openwatt.h;
  h.hire({ handle: 'oldworker', kind: 'agent', position: 'coder' });
  h.openConversation({ by: h.staff('operator').id, members: ['peer', 'oldworker'], title: 'retired member' });
  h.db.run("UPDATE staff SET status='retired' WHERE handle='oldworker'");
  // An active agent with running, queued and idle session rows (e.g. an imported database): pause/resume would touch them.
  h.hire({ handle: 'busy', kind: 'agent', position: 'coder' });
  h.hire({ handle: 'idleagent', kind: 'agent', position: 'manager' });   // standing agent, no session (T-221 would start it under a Host)
  for (const status of ['running', 'queued', 'stopped'])
    h.db.run('INSERT INTO sessions (staff_id,status,prompt,created_at,updated_at) VALUES (?,?,?,?,?)', h.staff('busy').id, status, 'fixture', '2026-01-01', '2026-01-01');
}
openwatt.h.db.raw.close(); beautifulcode.h.db.raw.close();
const three = config([{ id: 'headcount', home: headcount.context.home }, { id: 'openwatt', home: openwatt.context.home },
  { id: 'beautifulcode', home: beautifulcode.context.home }]);
{
  const companies = openWebCompanies(headcount.h, 'operator', three);
  const { web, call } = await listen(headcount.h, companies);
  assert.deepEqual((await call('/api/company-registry')).json.companies.map((c: any) => c.name), ['Headcount', 'OpenWatt', 'BeautifulCode']);
  for (const id of ['headcount', 'openwatt', 'beautifulcode']) {
    assert.equal((await call(`/api/company/${id}/ticket/T-1`)).json.title, `${NAMES[id]} ticket`);
    assert.equal((await call(`/api/company/${id}/state`)).json.staff[0].name, `${NAMES[id]} operator`);
    const posted = await call(`/api/company/${id}/tool/ticket_note`, { ticket: 'T-1', text: `note for ${id}` });
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
  }
  const notes = (h: Harness) => h.db.all<{ body: string }>("SELECT body FROM ticket_log WHERE body LIKE 'note for %'").map(r => r.body);
  assert.deepEqual(notes(headcount.h), ['note for headcount']);
  assert.deepEqual(notes(companies.get('openwatt')!.h), ['note for openwatt']);
  assert.deepEqual(notes(companies.get('beautifulcode')!.h), ['note for beautifulcode']);
  // Attachments and review reports are plain URLs; the prefix alone selects the database.
  const attach = (id: string) => companies.get(id)!.h;
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const opened = await call('/api/company/openwatt/tool/conv_open', { members: ['peer'], title: 'image', message: 'image', images: [{ data: png, name: 'ow.png' }] });
  assert.equal(opened.status, 200, JSON.stringify(opened.json).slice(0, 300));
  assert.equal(attach('openwatt').db.get<{ n: number }>('SELECT COUNT(*) n FROM attachments')!.n, 1);
  assert.equal(attach('beautifulcode').db.get<{ n: number }>('SELECT COUNT(*) n FROM attachments')!.n, 0);
  assert.equal((await call('/api/company/openwatt/attachment/A-1')).status, 200);
  assert.equal((await call('/api/company/beautifulcode/attachment/A-1')).status, 400);
  // Unknown or malformed company never falls back.
  for (const path of ['/api/company/nope/state', '/api/company//state', '/api/company/openwatt', '/api/company/NOPE/tool/ticket_create'])
    assert.equal((await call(path, path.includes('/tool/') ? { title: 'x' } : undefined)).status, 404, path);
  assert.equal((await call('/c/nope/')).status, 404);
  assert.equal(headcount.h.db.get<{ n: number }>("SELECT COUNT(*) n FROM tickets WHERE title='x'")!.n, 0);
  pass('three companies: same local IDs resolve and write per company; attachments bind by prefix; unknown company 404 without fallback');

  // 4. Secondary action table: runtime, probe and unclassified operations fail closed before the handler.
  const sessions = (h: Harness) => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions')!.n;
  const before = sessions(attach('openwatt'));
  const denied: [string, unknown?][] = [
    ['/api/company/openwatt/tool/worker_spawn', { position: 'coder' }], ['/api/company/openwatt/tool/session_input', { session: 'S-1', text: 'x' }],
    ['/api/company/openwatt/tool/session_switch', { session: 'S-1' }], ['/api/company/openwatt/tool/session_handover', { session: 'S-1' }],
    ['/api/company/openwatt/tool/review_request', { ticket: 'T-1' }], ['/api/company/openwatt/tool/host_restart', { dry_run: false }],
    ['/api/company/openwatt/tool/account_define', { name: 'x' }], ['/api/company/openwatt/tool/land_request', {}],
    ['/api/company/openwatt/tool/vault_store', {}], ['/api/company/openwatt/tool/future_tool', {}],
    ['/api/company/openwatt/tool/broadcast_notice', { recipients: ['@operator'], message: 'x', delivery: 'wake_related_idle' }],
    ['/api/company/openwatt/tool/broadcast_notice', { recipients: ['@operator'], message: 'x', delivery: 'wake_all_idle' }],
    ['/api/company/openwatt/tool/position_delete', { slug: 'manager', expected_occupants: ['operator'] }],
    ['/api/company/openwatt/tool/staff_pause', { handle: 'busy', now: true }], ['/api/company/openwatt/tool/staff_pause', { handle: 'busy', paused: false }],
    ['/api/company/openwatt/tool/staff_retire', { handle: 'busy' }],
    ['/api/company/openwatt/tool/host_pause', { paused: true }],   // T-266: the hold is the primary host's only
    ['/api/company/openwatt/tool/staff_hire', { handle: 'bot', kind: 'agent', position: 'manager' }],
    ['/api/company/openwatt/accounts/refresh', {}],
  ];
  // A denied operation changes nothing at all in the company database (no notice, wake, session or row of any kind).
  const snapshot = (h: Harness) => JSON.stringify(h.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '%fts%' ORDER BY name").map(({ name }) => [name, h.db.get(`SELECT COUNT(*) n FROM "${name}"`)]));
  const rows = snapshot(attach('openwatt'));
  const sessionRows = (h: Harness) => JSON.stringify(h.db.all('SELECT * FROM sessions ORDER BY id'));
  const sessionsBefore = sessionRows(attach('openwatt'));
  for (const [path, body] of denied) assert.equal((await call(path, body)).status, 403, path);
  assert.equal(snapshot(attach('openwatt')), rows);
  assert.equal(sessionRows(attach('openwatt')), sessionsBefore, 'running/queued/idle session rows unchanged');
  assert.equal(attach('openwatt').staff('busy').status, 'active');
  // Behind the table, the fence refuses the direct session writers too.
  assert.throws(() => attach('openwatt').setPaused(attach('openwatt').staff('operator').id, 'busy', true, { now: true }), /unavailable/);
  assert.equal(sessionRows(attach('openwatt')), sessionsBefore);
  assert.equal(sessions(attach('openwatt')), before);
  const roleEdit = '/api/company/openwatt/tool/position_define';
  attach('openwatt').definePosition({ slug: 'manager', codex_sandbox: 'confined' });
  for (const value of ['full', null]) {
    assert.equal((await call(roleEdit, { slug: 'manager', codex_sandbox: value })).status, 403);
    assert.equal(attach('openwatt').position('manager').codex_sandbox, 'confined');
  }
  assert.equal((await call(roleEdit, { slug: 'manager', description: 'Ordinary role edit' })).status, 200);
  assert.equal(attach('openwatt').position('manager').description, 'Ordinary role edit');
  assert.equal((await call('/api/company/openwatt/tool/staff_hire', { handle: 'person', kind: 'human', position: 'manager' })).status, 200);
  assert.equal((await call('/api/company/openwatt/tool/broadcast_notice', { recipients: ['@person'], message: 'hello' })).status, 200);
  // The fence behind the table: any indirect path that would create a session throws and the tool's transaction rolls back.
  assert.throws(() => attach('openwatt').queuePrompt(attach('openwatt').staff('operator').id, 'x'), /Runtime work is unavailable/);
  assert.equal(sessions(attach('openwatt')), before);
  // Indirect revival through an allowed tool: posting an image to the retired worker's conversation reaches the fence.
  // SQLite rolls back and the attachment file it placed is removed; nothing remains.
  const ow = attach('openwatt'), dir = ow.context.attachmentsDir, files = () => existsSync(dir) ? readdirSync(dir).sort() : [];
  const [rowsBefore, filesBefore] = [snapshot(ow), files()];
  const conv = ow.db.get<{ id: number }>("SELECT id FROM conversations WHERE title='retired member'")!.id;
  const revived = await call('/api/company/openwatt/tool/conv_post', { conversation: `C-${conv}`, message: '@oldworker hello', images: [{ data: png, name: 'x.png' }] });
  assert.equal(revived.status, 400);
  assert.match(revived.json.error, /Runtime work is unavailable/);
  assert.equal(snapshot(ow), rowsBefore);
  assert.deepEqual(files(), filesBefore);
  assert.equal(ow.staff('oldworker').status, 'retired');
  // Only this call's files: a file another writer adds to the same directory during a failing call is kept.
  const foreign = join(dir, 'foreign-upload.png');
  assert.throws(() => (ow as FencedHarness).runTool(() => {
    ow.post(conv, ow.staff('operator').id, 'own', false, [{ name: 'own.png', bytes: Buffer.from(png.split(',')[1], 'base64') } as any]);
    writeFileSync(foreign, 'other request');
    throw new Error('late failure');
  }), /late failure/);
  assert.deepEqual(files(), [...filesBefore, 'foreign-upload.png'].sort());
  rmSync(foreign);
  // T-221: a human's direct message or @mention starts an agent with no live session, but only in a Host. A secondary
  // has none: the message and its notice are stored, nothing is queued or started.
  const sessionsBeforeMention = sessionRows(ow);
  const mention = await call('/api/company/openwatt/tool/conv_open', { members: ['idleagent'], title: 'direct', message: '@idleagent please look' });
  assert.equal(mention.status, 200, JSON.stringify(mention.json).slice(0, 200));
  assert.equal(sessionRows(ow), sessionsBeforeMention);
  assert.ok(ow.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', ow.staff('idleagent').id)!.n > 0, 'notice stored, undelivered');
  // Every current tool is classified or refused by omission; a newly added tool is refused until classified.
  for (const name of TOOL_NAMES) assert.equal(secondaryAllows('POST /api/tool/:name', name, {}), Object.hasOwn(SECONDARY_TOOLS, name) && name !== 'staff_hire', name);
  assert.equal(secondaryAllows('POST /api/tool/:name', 'broadcast_notice', { delivery: 'next_turn' }), true);
  assert.equal(secondaryAllows('POST /api/tool/:name', 'inbox', { mark_read: true }), true);
  assert.ok(Object.keys(SECONDARY_TOOLS).every(name => TOOL_NAMES.includes(name)), 'table names only existing tools');
  assert.equal(Object.hasOwn(SECONDARY_ROUTES, 'POST /api/accounts/refresh'), false);
  pass('secondary runtime, probe, file and unclassified operations refused before handlers; session fence rolls back');

  // 5. Lifecycle: web close settles and closes owned secondaries only.
  const owned = ['openwatt', 'beautifulcode'].map(id => companies.get(id)!.h.db.raw);
  // An admitted handler paused after parsing, whose client then disconnects: close waits for it before closing the
  // owned DB, which stays open until the handler settles (T-203 case).
  {
    const owh = companies.get('openwatt')!.h as any;
    let release!: (v: unknown) => void, entered!: () => void;
    const inHandler = new Promise<void>(ok => { entered = ok; });
    owh.stoppages = () => { entered(); return new Promise(ok => { release = ok; }); };
    const abort = new AbortController();
    const pending = fetch(web.url + '/api/company/openwatt/stoppages', { signal: abort.signal }).catch(() => 'aborted');
    await inHandler;
    abort.abort(); assert.equal(await pending, 'aborted');
    const closing = web.close();
    await new Promise(ok => setTimeout(ok, 200));
    assert.equal(owned[0].isOpen, true, 'owned DB stays open while an admitted handler is pending');
    assert.equal(owh.db.get('SELECT COUNT(*) n FROM staff').n > 0, true, 'handler can still use its DB');
    release([]);
    await closing;
    assert.deepEqual(owned.map(raw => raw.isOpen), [false, false]);
  }
  // An admitted request whose client goes away mid-body (parser case), against a fresh listener: close still waits for it.
  {
  const again = openWebCompanies(headcount.h, 'operator', three);
  const { web } = await listen(headcount.h, again);
  const owned = ['openwatt', 'beautifulcode'].map(id => again.get(id)!.h.db.raw);
  const socket = connect(Number(new URL(web.url).port), '127.0.0.1');
  await new Promise(ok => socket.once('connect', ok));
  socket.write('POST /api/company/openwatt/tool/ticket_note HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"ticket":');
  await new Promise(ok => setTimeout(ok, 100));
  const closing = web.close();
  socket.destroy();
  await Promise.race([closing, new Promise((_, bad) => setTimeout(() => bad(new Error('close hung on an aborted request')), 5000))]);
  assert.deepEqual(owned.map(raw => raw.isOpen), [false, false]);
  }
  assert.equal(headcount.h.db.raw.isOpen, true);
  pass('web close closes owned secondary handles and leaves the borrowed Headcount handle to its CLI lifecycle');
}

// Scheduled companies: when this Serve runs BeautifulCode's Host, the web's runtime actions for BeautifulCode go to that
// company through its scheduling handle. OpenWatt stays a mount only. Colliding IDs: every company has @operator, coder, T-1.
{
  const companies = openWebCompanies(headcount.h, 'operator', three);
  const bcRun = new Harness(new DB(beautifulcode.context));   // as the Serve's scheduler holds it: unfenced
  const { web, call } = await listen(headcount.h, companies, { scheduled: id => id === 'beautifulcode' ? bcRun : undefined });
  const ow = companies.get('openwatt')!.h;
  const counts = (h: Harness) => JSON.stringify(['staff', 'sessions', 'notices', 'host_hold'].map(t => {
    try { return h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${t}`)!.n; } catch { return null; }
  }));
  const others = () => [counts(headcount.h), counts(ow)];
  const untouched = others();
  const bc = (tool: string, args: unknown) => call(`/api/company/beautifulcode/tool/${tool}`, args);

  // Hire and start: an agent hire and a worker spawn land in BeautifulCode only.
  const hired = await bc('staff_hire', { handle: 'helper', name: 'Helper', kind: 'agent', position: 'coder' });
  assert.equal(hired.status, 200, JSON.stringify(hired.json));
  assert.equal(bcRun.staff('helper').kind, 'agent');
  assert.throws(() => headcount.h.staff('helper'));
  assert.throws(() => ow.staff('helper'));
  const claude = bcRun.accounts().find(a => a.name === 'claude')!;
  bcRun.setAccountUsage(claude.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: 'claude-fixture' }] });
  const spawned = await bc('worker_spawn', { position: 'coder', brief: 'Web spawn in BeautifulCode' });
  assert.equal(spawned.status, 200, JSON.stringify(spawned.json));
  const worker = String(spawned.json.result.worker).replace(/^@/, '');
  const queued = bcRun.db.get<{ id: number; status: string }>('SELECT x.id, x.status FROM sessions x JOIN staff s ON s.id=x.staff_id WHERE s.handle=?', worker)!;
  assert.equal(queued.status, 'queued', 'the spawned worker waits for BeautifulCode\'s own Host');
  // Pause: the worker, then the whole company, through the selector.
  assert.equal((await bc('staff_pause', { handle: worker, paused: true })).status, 200);
  assert.equal(bcRun.staff(worker).status, 'paused');
  assert.equal((await bc('staff_pause', { handle: worker, paused: false })).status, 200);
  assert.equal((await bc('host_pause', { paused: true })).status, 200);
  assert.ok(bcRun.hostHold(), 'BeautifulCode paused');
  assert.ok(!headcount.h.hostHold(), 'the Serve company is not paused');
  assert.ok(!ow.hostHold(), 'OpenWatt is not paused');
  assert.equal((await bc('host_pause', { paused: false })).status, 200);
  assert.ok(!bcRun.hostHold());
  // Lifecycle, session and wake actions reach their handlers in BeautifulCode.
  const retired = await bc('staff_retire', { handle: 'helper' });
  assert.equal(retired.status, 200, JSON.stringify(retired.json));
  assert.equal(bcRun.staff('helper').status, 'retired');
  assert.equal((await bc('broadcast_notice', { recipients: [`@${worker}`], message: 'wake up', delivery: 'wake_all_idle' })).status, 200);
  const input = await bc('session_input', { session: `S-${queued.id}`, text: 'more context' });
  assert.equal(input.status, 200, JSON.stringify(input.json));
  // A queued model swap is requested and withdrawn in BeautifulCode.
  const swap = await bc('session_switch', { session: `S-${queued.id}`, model: 'claude-fixture', account: 'claude' });
  assert.equal(swap.status, 200, JSON.stringify(swap.json));
  assert.ok(bcRun.switchState(bcRun.session(queued.id)).pending);
  const cancelled = await bc('session_switch', { session: `S-${queued.id}`, cancel: true });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  assert.equal(bcRun.switchState(bcRun.session(queued.id)).pending, undefined);
  assert.equal((await call('/api/company/openwatt/tool/session_switch', { session: 'S-1', cancel: true })).status, 403, 'an unscheduled mount cannot cancel');
  // A running turn is stopped in BeautifulCode: the request waits for its own Host; the session view sees it as stopping.
  assert.notEqual((await bc('session_interrupt', { session: `S-${queued.id}` })).status, 200, 'only a running turn can be stopped');
  bcRun.db.run("UPDATE sessions SET status='running' WHERE id=?", queued.id);
  const interrupted = await bc('session_interrupt', { session: `S-${queued.id}` });
  assert.equal(interrupted.status, 200, JSON.stringify(interrupted.json));
  assert.ok(bcRun.session(queued.id).interrupt_by, 'recorded for BeautifulCode\'s Host');
  assert.equal((await call(`/api/company/beautifulcode/session/S-${queued.id}`)).json.interrupting, true);
  bcRun.db.run("UPDATE sessions SET status='queued', interrupt_by=NULL WHERE id=?", queued.id);
  assert.equal((await call('/api/company/openwatt/tool/session_interrupt', { session: 'S-1' })).status, 403, 'an unscheduled mount cannot stop a turn');
  assert.deepEqual(others(), untouched, 'Headcount and OpenWatt are unchanged');

  // A company this Serve runs has every company capability: each of these reaches its own handler in BeautifulCode (which
  // may still refuse the arguments), never the fence. OpenWatt, with no runtime here, keeps refusing them all.
  const companyWide: [string, unknown][] = [
    ['tool/host_restart', { dry_run: true }], ['tool/review_request', { ticket: 'T-1' }], ['tool/review_rebase', { ticket: 'T-1' }],
    ['tool/land_request', {}], ['tool/account_define', { name: 'x' }], ['tool/vault_store', {}], ['tool/vault_fetch', {}],
    ['tool/pr_policy_set', {}], ['tool/forge_connection_get', {}], ['tool/forge_project_repository_set', {}],
    ['tool/forge_ci_policy_set', {}], ['tool/position_define', { slug: 'manager', codex_sandbox: 'full' }],
  ];
  const owShell = ow.position('manager').codex_sandbox;
  for (const [path, body] of companyWide) {
    const r = await call(`/api/company/beautifulcode/${path}`, body);
    assert.doesNotMatch(JSON.stringify(r.json), /Not available for company/, path);
    assert.notEqual(r.status, 403, path);
    const fenced = await call(`/api/company/openwatt/${path}`, body);
    assert.equal(fenced.status, 403, path);
    assert.match(fenced.json.error, /no runtime here/, path);
  }
  assert.equal(bcRun.position('manager').codex_sandbox, 'full', 'Shell access is set where Serve runs the company');
  assert.equal(ow.position('manager').codex_sandbox, owShell);
  assert.equal((await call('/api/company/beautifulcode/state')).json.host_restartable, false,
    'only a Host that can restart Serve offers it');
  for (const path of ['forge/accounts', 'project/same/forge']) {
    assert.equal((await call(`/api/company/beautifulcode/${path}`)).status, 200, path);
    assert.equal((await call(`/api/company/openwatt/${path}`)).status, 403, path);
  }
  for (const prefix of ['/api/company', '/api/companies']) {
    const path = prefix + '/openwatt/session-import';
    assert.equal((await call(path + '/accounts')).status, 403);
    assert.equal((await call(path + '/list?account=codex')).status, 403);
    assert.equal((await call(path, {})).status, 403);
  }
  assert.equal((await call('/api/company/openwatt/state')).json.can_import_session, false);
  // The page learns which companies run their agents here, so it offers spawning only where it can succeed.
  assert.deepEqual(await Promise.all(['headcount', 'beautifulcode', 'openwatt'].map(async id => (await call(`/api/company/${id}/state`)).json.worker_controls)),
    [true, true, false]);
  // An unscheduled mount keeps refusing runtime actions, with its own reason.
  for (const [tool, args] of [['worker_spawn', { position: 'coder' }], ['staff_hire', { handle: 'helper', kind: 'agent', position: 'manager' }], ['host_pause', { paused: true }]] as const) {
    const r = await call(`/api/company/openwatt/tool/${tool}`, args);
    assert.equal(r.status, 403, tool);
    assert.match(r.json.error, /no runtime here/, tool);
  }
  assert.deepEqual(others(), untouched);
  await web.close();
  bcRun.db.raw.close();
  pass('a scheduled company has every company capability through the selector, as the Serve company does; unscheduled mounts stay fenced');
}

// 6. Bad bindings refuse startup and leave no secondary handle open.
{
  const closedAfter = (bad: unknown, pattern: RegExp) => {
    assert.throws(() => openWebCompanies(headcount.h, 'operator', bad), pattern);
    // On Windows an open SQLite file cannot be renamed; on every platform rename proves nothing of ours holds it.
    for (const f of [openwatt, beautifulcode]) { renameSync(f.context.dbPath, f.context.dbPath + '.moved'); renameSync(f.context.dbPath + '.moved', f.context.dbPath); }
  };
  closedAfter(config([{ id: 'openwatt', home: openwatt.context.home }]), /first company must be the Serve database/);
  closedAfter(config([{ id: 'headcount', home: headcount.context.home }, { id: 'wrongid', home: openwatt.context.home }]), /different company|does not match its runtime context/);
  closedAfter(config([{ id: 'headcount', home: headcount.context.home, operator: 'nobody' }]), /Serve operator/);
  closedAfter(config([{ id: 'headcount', home: headcount.context.home }, { id: 'openwatt', home: openwatt.context.home, operator: 'nobody' }]), /no active local human/);
  closedAfter(config([{ id: 'headcount', home: headcount.context.home }, { id: 'openwatt', home: openwatt.context.home }, { id: 'again', home: openwatt.context.home }]), /overlapping|distinct/);
  const unregistered = company('unregistered', false); unregistered.h.db.raw.close();
  closedAfter(config([{ id: 'headcount', home: headcount.context.home }, { id: 'openwatt', home: openwatt.context.home }, { id: 'unregistered', home: unregistered.context.home }]), /no company record/);
  assert.throws(() => openWebCompanies(headcount.h, 'operator', { ...three, version: 1 }));
  pass('mismatched ID, operator, overlap, missing record or wrong first company refuse startup and close every owned handle');
}

// 7. The existing Serve invocation reads a fresh registry path from its home at startup.
{
  const primaryConfig = headcount.context.configPath;
  const registryPath = join(headcount.context.home, 'registry.json');
  const flagPath = join(root, 'flag-registry.json');
  const setPath = (companyRegistryPath?: string | number) =>
    writeFileSync(primaryConfig, JSON.stringify({ me: 'operator', companyRegistryPath }));
  const filteredTickets = 'tickets?filters=1&project=same&tag=company-fixture';
  const check = async (ids: string[], flag?: string) => {
    const { web, call } = await listen(headcount.h, openStartupWebCompanies(headcount.h, 'operator', flag));
    try {
      assert.deepEqual((await call('/api/company-registry')).json.companies.map((c: { id: string }) => c.id), ids);
      assert.equal((await call('/api/company/headcount/state')).json.me, 'operator');
      for (const id of ids) {
        const page = await call(`/api/company/${id}/${filteredTickets}`);
        assert.equal(page.status, 200, id);
        assert.equal(page.json.total, 1, id);
        assert.deepEqual(page.json.tickets.map(({ ref, title }: { ref: string; title: string }) => [ref, title]),
          [['T-1', `${NAMES[id]} ticket`]], id);
      }
      const primaryPage = await call(`/api/${filteredTickets}`);
      assert.equal(primaryPage.status, 200);
      assert.equal(primaryPage.json.total, 1);
      assert.deepEqual(primaryPage.json.tickets.map(({ ref, title }: { ref: string; title: string }) => [ref, title]),
        [['T-1', 'Headcount ticket']]);
      assert.equal((await call(`/api/company/nope/${filteredTickets}`)).status, 404);
      for (const secondary of ['openwatt', 'beautifulcode']) {
        if (!ids.includes(secondary)) {
          assert.equal((await call(`/api/company/${secondary}/state`)).status, 404);
          assert.equal((await call(`/api/company/${secondary}/${filteredTickets}`)).status, 404);
        }
      }
    } finally {
      await web.close();
    }
  };
  writeFileSync(registryPath, JSON.stringify(three));
  writeFileSync(flagPath, JSON.stringify({ ...three, companies: three.companies.slice(0, 2) }));
  setPath('registry.json');
  await check(['headcount', 'openwatt', 'beautifulcode']);
  setPath(3);
  await check(['headcount', 'openwatt'], flagPath);
  await check(['headcount']);
  setPath('missing.json');
  await check(['headcount']);
  setPath('registry.json');
  writeFileSync(registryPath, '{');
  assert.throws(() => openStartupWebCompanies(headcount.h, 'operator', registryPath), SyntaxError);
  await check(['headcount']);
  writeFileSync(registryPath, JSON.stringify({ ...three, version: 1 }));
  await check(['headcount']);
  writeFileSync(registryPath, JSON.stringify(three));
  await check(['headcount', 'openwatt'], flagPath);
  // Dropping the flag alone activates the alternate config registry.
  await check(['headcount', 'openwatt', 'beautifulcode']);
  setPath();
  await check(['headcount']);
  pass('registry precedence and rollback preserve company-scoped ticket filters, including Headcount and 404s for absent companies');
}

legacy.h.db.raw.close(); headcount.h.db.raw.close();
rmSync(root, { recursive: true, force: true, maxRetries: 5 });
console.log(`PASS web-companies ${groups} groups`);
