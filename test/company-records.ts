// Complete synthetic company/project/grant/record fixtures. No providers or children.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { Host } from '../src/host.ts';
import { recordsFor } from '../src/records.ts';
import { callTool } from '../src/tools.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = mkdtempSync(join(process.cwd(), '..', '.t92-records-'));
const fixtures: { h: Harness; host: Host; session: number; ticket: number; grant: string; profile: string }[] = [];
try {
  for (const id of ['alpha', 'beta']) {
    const h = new Harness(new DB(new CompanyContext(join(root, id), id)));
    const profile = join(h.context.home, 'synthetic-profile'); mkdirSync(profile);
    h.defineAccount({ name: 'synthetic-profile', provider: 'claude', kind: 'config_dir', value: profile });
    seedModelCatalog(h, 'synthetic-profile', 'claude-opus-5-5');
    h.definePosition({ slug: 'principal', title: `Principal ${id}`, can_manage: true });
    h.definePosition({ slug: 'worker', title: `Worker ${id}`, reports_to: 'principal', account: 'synthetic-profile' });
    h.hire({ handle: 'operator', kind: 'human', position: 'principal' });
    h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
    const by = h.staff('operator').id;
    h.defineProject({ by, slug: 'same-project', name: `Project ${id}`, lead: 'operator' });
    const grant = join(root, `repo-${id}`); mkdirSync(grant);
    const ticket = h.createTicket({ by, title: `Ticket ${id}`, project: 'same-project', assignee: 'worker', workdirs: [grant] });
    const session = h.queuePrompt(h.staff('worker').id, `Synthetic ${id}`, { ticket_id: ticket });
    const host = new Host(h, { log: () => {} });
    (host as any).runClaude = async () => ({});
    (host as any).runCodex = async () => ({});
    await host.runTurn(session);
    fixtures.push({ h, host, session, ticket, grant, profile });
  }
  const [a, b] = fixtures;
  assert.equal(a.session, b.session); assert.equal(a.ticket, b.ticket);
  assert.equal(a.h.project('same-project').id, b.h.project('same-project').id);
  assert.equal(a.h.position('worker').id, b.h.position('worker').id);
  assert.equal(a.h.staff('worker').id, b.h.staff('worker').id);
  assert.equal(a.h.project('same-project').name, 'Project alpha');
  assert.equal(b.h.project('same-project').name, 'Project beta');
  assert.equal(a.h.ticket(a.ticket).title, 'Ticket alpha');
  assert.equal(b.h.ticket(b.ticket).title, 'Ticket beta');
  assert.equal(a.h.position('worker').title, 'Worker alpha');
  assert.equal(b.h.position('worker').title, 'Worker beta');
  for (const [current, other] of [[a, b], [b, a]]) {
    const worker = current.h.staff('worker').id;
    assert.deepEqual(current.h.grantedDirs(worker), [current.grant]);
    assert.ok(!current.h.writableDirs(current.session).includes(other.grant));
    const policy = (current.host as any).policy(current.session);
    assert.equal((await policy('Write', { file_path: join(current.grant, 'owned.txt') }, {})).behavior, 'allow');
    assert.equal((await policy('Write', { file_path: join(other.grant, 'foreign.txt') }, {})).behavior, 'deny');
    assert.equal((await policy('Write', { file_path: join(other.h.context.home, 'private.txt') }, {})).behavior, 'deny');
    const env = current.h.context.childEnv({ HARNESS_HOME: other.h.context.home, HARNESS_COMPANY: other.h.context.id });
    assert.equal(env.HARNESS_HOME, current.h.context.home); assert.equal(env.HARNESS_COMPANY, current.h.context.id);
    const projectStatus = callTool({ h: current.h, staffId: current.h.staff('operator').id }, 'project_status', { project: 'same-project' });
    assert.match(projectStatus, new RegExp(`Project ${current.h.context.id}`));
    assert.doesNotMatch(projectStatus, new RegExp(`Project ${other.h.context.id}`));
  }
  console.log('PASS identical project/ticket/role/staff IDs, company-bound lookup/grants/env and denied foreign workspace');

  for (const fixture of fixtures) {
    const { h, host, session, profile } = fixture;
    const R = recordsFor(h.context), nid = 'same-native-id';
    const nativeDir = join(profile, 'projects', R.claudeProjectDir(h.session(session).home_dir!));
    mkdirSync(nativeDir, { recursive: true });
    const entry = { type: 'user', uuid: 'same-entry-id', sessionId: nid, message: { role: 'user', content: `Private ${h.context.id}` } };
    writeFileSync(join(nativeDir, `${nid}.jsonl`), JSON.stringify(entry) + '\n');
    h.db.run('UPDATE sessions SET sdk_session_id=? WHERE id=?', nid, session);
    host.captureRecord(h.session(session));
    host.captureRecord(h.session(session));
    assert.equal(R.claudeEntries(session, nid).length, 1, 'Claude reimport remains idempotent');
    assert.equal(R.readRecord(session)[0].seq, 1, 'record cache/sequence cannot collide across companies');
    assert.equal((await R.claudeStore(session).load({ sessionId: nid }))?.length, 1);
    assert.ok(R.compressRecord(session));
    assert.ok(existsSync(R.compressedPath(session))); assert.ok(!existsSync(R.recordPath(session)));
    R.recordMark(session, { type: 'synthetic-wake', company: h.context.id });
    assert.ok(existsSync(R.recordPath(session)), 'new writes append plain beside compressed part');
    R.forgetRecord(session);
    assert.equal(R.importClaude(session, nid, profile, h.session(session).home_dir), 0, 'dedup survives compressed cache reconstruction');
    const rollout = join(h.context.home, 'synthetic-rollout.jsonl');
    writeFileSync(rollout, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `Final ${h.context.id}` }] } }) + '\n');
    h.db.run('UPDATE sessions SET runtime=?,sdk_session_id=? WHERE id=?', 'codex', 'same-codex-id', session);
    (host as any).codexPaths.set('same-codex-id', rollout);
    // This is the same owner-bound capture method retained at runCodex's final boundary.
    host.captureRecord(h.session(session)); host.captureRecord(h.session(session));
    assert.equal(R.codexItems(session, 'same-codex-id').length, 1);
    assert.deepEqual(R.readRecord(session).map(line => line.seq), [1, 2, 3]);
    const visible = callTool({ h, staffId: h.staff('operator').id }, 'record_read', { session });
    assert.match(visible, new RegExp(`Private ${h.context.id}`));
    assert.match(visible, new RegExp(`Final ${h.context.id}`));
    const foreign = h.context.id === 'alpha' ? 'beta' : 'alpha';
    assert.doesNotMatch(visible, new RegExp(`Private ${foreign}|Final ${foreign}`));
  }
  const h = a.h, operator = h.staff('operator').id, worker = h.staff('worker').id;
  const manager = h.hire({ handle:'manager', kind:'agent' }).id;
  const peer = h.hire({ handle:'peer', kind:'agent' }).id;
  const recipient = h.hire({ handle:'recipient', kind:'agent' }).id;
  h.db.run('UPDATE staff SET manager_id=? WHERE id=?', manager, worker);
  h.db.run("UPDATE sessions SET status='done' WHERE id=?", a.session);

  const records = recordsFor(h.context);
  const ended = (staff: number) => h.db.insertSession(`INSERT INTO sessions
    (staff_id,status,created_at,updated_at,ended_at) VALUES (?,'done',datetime('now'),datetime('now'),datetime('now'))`, staff);
  const recent = ended(worker);
  records.appendGemini(recent, 'recent-native', [
    { kind:'text', role:'user', text:'Context before' },
    { kind:'text', role:'assistant', text:'x'.repeat(280) + ' PRIVATE alpha [literal]' },
    { kind:'call', role:'assistant', id:'call-1', name:'needle', input:'Private alpha result' },
    { kind:'text', role:'assistant', text:'Context after' },
  ]);
  records.appendGemini(recent, 'seeded-native', [
    { kind:'text', role:'assistant', text:'Private alpha duplicate seed' },
  ], { seeded:true });

  const denied = ended(peer);
  records.appendGemini(denied, 'peer-native', [{ kind:'text', role:'user', text:'Private alpha forbidden' }]);
  const handover = ended(peer);
  h.db.run('UPDATE sessions SET switch_json=? WHERE id=?',
    JSON.stringify({ live_handover:{ to:recipient, given_at:'2026-01-01T00:00:00Z' } }), handover);
  records.appendGemini(handover, 'handover-native', [{ kind:'text', role:'user', text:'Private alpha received' }]);

  const query = (as: number, args: Record<string, unknown> = {}) =>
    JSON.parse(callTool({ h, staffId:as }, 'record_query', { query:'private alpha', ...args }));
  const head = query(manager, { limit:1, context:2 });
  assert.deepEqual(head.matches.map((row: any) => [row.session, row.agent, row.entry]), [['S-' + recent, '@worker', 2]]);
  assert.match(head.matches[0].excerpt, /PRIVATE alpha \[literal\]/);
  assert.ok(head.matches[0].excerpt.length <= 242);
  assert.deepEqual(head.matches[0].context.map((row: any) => row.entry), [1, 3, 4]);
  assert.equal(query(manager, { query:'[literal]' }).matches.length, 1, 'query is literal');
  const rest = query(manager, { cursor:head.next_cursor });
  assert.deepEqual(rest.matches.map((row: any) => [row.session, row.entry]), [['S-' + recent, 3], ['S-' + a.session, 1]]);
  assert.equal(rest.next_cursor, null);
  assert.deepEqual(query(worker).matches, query(manager).matches);
  assert.deepEqual(query(recipient).matches.map((row: any) => row.session), ['S-' + handover]);
  assert.deepEqual(query(recipient, { query:'forbidden' }), { matches:[], next_cursor:null, skipped_large_records:0 });
  assert.throws(() => query(recipient, { cursor:head.next_cursor }), /cursor is invalid or expired/);
  assert.throws(() => query(manager, { query:'other phrase', cursor:head.next_cursor }), /cursor is invalid or expired/);
  const otherManager = b.h.hire({ handle:'manager', kind:'agent' }).id;
  assert.equal(otherManager, manager);
  assert.throws(() => callTool({ h:b.h, staffId:otherManager }, 'record_query', { query:'private alpha', cursor:head.next_cursor }),
    /cursor is invalid or expired/);
  assert.equal(query(operator).matches.length, 5, 'humans can also see both peer records');
  assert.equal(query(operator, { query:'private beta' }).matches.length, 0, 'company records stay isolated');
  const around = callTool({ h, staffId:manager }, 'record_read', { session:recent, offset:head.matches[0].entry - 1, limit:1 });
  assert.match(around, /#2 assistant: .*PRIVATE alpha/);

  const large = ended(worker);
  const largeLine = JSON.stringify({ seq:1, at:'2026-01-01T00:00:00Z', src:'gemini', nid:'large',
    e:{ role:'user', kind:'text', text:'private alpha ' + 'x'.repeat(17 * 1024 * 1024) } });
  writeFileSync(records.compressedPath(large), zstdCompressSync(Buffer.from(largeLine + '\n')));
  const limited = query(manager);
  assert.equal(limited.skipped_large_records, 1);
  assert.deepEqual(limited.matches, []);
  const workerLimited = query(worker);
  assert.deepEqual(query(manager, { cursor:limited.next_cursor }).matches, query(worker, { cursor:workerLimited.next_cursor }).matches);
  assert.equal(query(recipient).skipped_large_records, 0);

  const budgetRecord = (size: number, label: string) => Buffer.from(JSON.stringify({ seq:1, at:'2026-01-01T00:00:00Z',
    src:'gemini', nid:label, e:{ role:'user', kind:'text', text:`budget needle ${label} ` + 'x'.repeat(size * 1024 * 1024) } }) + '\n');
  const budgetOlder = ended(worker);
  writeFileSync(records.compressedPath(budgetOlder), zstdCompressSync(budgetRecord(8, 'archived')));
  const budgetNewer = ended(worker);
  writeFileSync(records.recordPath(budgetNewer), budgetRecord(9, 'plain'));
  const budgetFirstPage = query(manager, { query:'budget needle' });
  assert.deepEqual(budgetFirstPage.matches.map((row: any) => row.session), ['S-' + budgetNewer]);
  assert.equal(budgetFirstPage.skipped_large_records, 0);
  const budgetSecondPage = query(manager, { query:'budget needle', cursor:budgetFirstPage.next_cursor });
  assert.deepEqual(budgetSecondPage.matches.map((row: any) => row.session), ['S-' + budgetOlder]);
  assert.equal(budgetSecondPage.skipped_large_records, 0, 'a record deferred by this page still fits on the next');

  // The same readable histories must yield the same result and continuation,
  // even when hundreds of invisible records and failed handovers are added.
  const noAccess = h.hire({ handle:'no-access', kind:'agent' }).id;
  const sparseBefore = query(recipient, { limit:1 });
  const emptyBefore = query(noAccess);
  assert.deepEqual(sparseBefore.matches.map((row: any) => row.session), ['S-' + handover]);
  assert.equal(sparseBefore.next_cursor, null);
  assert.deepEqual(emptyBefore, { matches:[], next_cursor:null, skipped_large_records:0 });
  for (let i = 0; i < 300; i++) {
    const hidden = ended(peer);
    h.db.run('UPDATE sessions SET switch_json=? WHERE id=?',
      JSON.stringify({ live_handover:{ to:recipient, given_at:'2026-01-01T00:00:00Z', failure:'failed' } }), hidden);
  }
  assert.deepEqual(query(recipient, { limit:1 }), sparseBefore);
  assert.deepEqual(query(noAccess), emptyBefore);
  assert.deepEqual(query(recipient, { query:'absent phrase' }), emptyBefore);

  // An indirect role manager may read through a vacant intermediate role.
  // Occupying that role or adding an explicit manager changes access at once.
  h.definePosition({ slug:'role-lead', title:'Role lead' });
  h.definePosition({ slug:'intermediate', title:'Intermediate', reports_to:'role-lead' });
  h.definePosition({ slug:'role-worker', title:'Role worker', reports_to:'intermediate' });
  const roleLead = h.hire({ handle:'role-lead', kind:'agent', position:'role-lead' }).id;
  const roleWorker = h.hire({ handle:'role-worker', kind:'agent', position:'role-worker' }).id;
  const roleRecord = ended(roleWorker);
  records.appendGemini(roleRecord, 'role-native', [{ kind:'text', role:'user', text:'Role needle' }]);
  assert.deepEqual(query(roleLead, { query:'role needle' }).matches.map((row: any) => row.session), ['S-' + roleRecord]);
  const intermediate = h.hire({ handle:'intermediate', kind:'agent', position:'intermediate' }).id;
  assert.deepEqual(query(roleLead, { query:'role needle' }), emptyBefore);
  assert.deepEqual(query(intermediate, { query:'role needle' }).matches.map((row: any) => row.session), ['S-' + roleRecord]);
  h.db.run('UPDATE staff SET manager_id=? WHERE id=?', roleLead, roleWorker);
  assert.deepEqual(query(intermediate, { query:'role needle' }), emptyBefore);
  assert.deepEqual(query(roleLead, { query:'role needle' }).matches.map((row: any) => row.session), ['S-' + roleRecord]);
  console.log('PASS record_query paging depends only on readable sessions and respects current management and handover access');

  const Ra = recordsFor(a.h.context), Rb = recordsFor(b.h.context);
  const untouched = readFileSync(Rb.recordPath(b.session));
  Ra.recordMark(a.session, { type: 'alpha-only' });
  assert.deepEqual(readFileSync(Rb.recordPath(b.session)), untouched);
  assert.equal(Rb.readRecord(b.session).length, 3);
  console.log('PASS per-company cache, plain+zstd record parts, synchronous import/final capture, dedup/reopen and record_read authorization context');
  console.log(`Retained synthetic evidence: ${root}`);
} finally { for (const fixture of fixtures) fixture.h.db.raw.close(); }
