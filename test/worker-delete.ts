// T-237 / D-118: deleting a worker's records (staff_delete); T-275: one step, retiring first when needed, no typed confirmation. Disposable home only; no runtime runs.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-delete-'));
process.env.HARNESS_HOME = dir;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const outside = mkdtempSync(join(tmpdir(), 'harness-delete-outside-'));   // stands in for the live checkout a junction may point at
writeFileSync(join(outside, 'live-package.js'), 'must survive');
const codexHome = join(dir, 'codex-home');
process.env.CODEX_HOME = codexHome;                                         // the machine default for Codex in this test
process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude-default');                // never touched: sessions below use a config_dir account
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { recordsFor } = await import('../src/records.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const { secondaryAllows } = await import('../src/web-companies.ts');

const h = new Harness();
const records = recordsFor(h.context);
let step = 0;
const ok = (what: string) => console.log(`ok ${++step} - ${what}`);
const call = (by: string, tool: string, args: Record<string, unknown>) => callTool({ h, staffId: h.staff(by).id }, tool, args);
const del = (by: string, handle: string, extra: Record<string, unknown> = {}) => JSON.parse(call(by, 'staff_delete', { handle, ...extra }) as string);

h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
h.hire({ handle: 'manu', kind: 'human', position: 'manager' });
h.hire({ handle: 'morgan', kind: 'agent', position: 'manager' });
const manu = h.staff('manu').id;
const profile = join(dir, 'claude-profile');
h.db.run(`INSERT INTO accounts (name,provider,kind,value,created_at) VALUES ('profile','claude','config_dir',?,?)`, profile, new Date().toISOString());
const accountId = h.db.get<{ id: number }>("SELECT id FROM accounts WHERE name='profile'")!.id;

const at = () => new Date().toISOString();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let seq = 0;
/** A finished session with every file a real one leaves: home (with a junction out), record, log and the runtime's own transcript. */
/** Record lines as the host writes them; the first part is compressed by the real sweep, the rest stays plain, like a live record. */
function writeRecord(id: number, lines: object[], compressFirst: number) {
  const text = (ls: object[], from: number) => ls.map((l, i) => JSON.stringify({ seq: from + i + 1, at: at(), ...l })).join('\n') + '\n';
  writeFileSync(records.recordPath(id), text(lines.slice(0, compressFirst), 0));
  records.compressRecord(id);
  writeFileSync(records.recordPath(id), text(lines.slice(compressFirst), compressFirst));
  records.forgetRecord(id);
}
function session(staffId: number, handle: string, runtime: 'claude' | 'codex', ticket: number | null, opts: { home?: string; record?: (nid: string) => object[] } = {}) {
  const nid = uuid(++seq);
  const id = h.db.insert(`INSERT INTO sessions (staff_id,status,sdk_session_id,runtime,account_id,ticket_id,turns,cost_usd,created_at,updated_at,ended_at,token)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, staffId, 'done', nid, runtime, runtime === 'claude' ? accountId : null, ticket, 2, 1.5, at(), at(), at(), 'secret-token');
  const home = opts.home ?? join(h.context.homesDir, `S-${id}-${handle}`);
  h.db.run('UPDATE sessions SET home_dir=? WHERE id=?', home, id);
  mkdirSync(join(home, 'wt'), { recursive: true });
  writeFileSync(join(home, 'wt', 'file.txt'), 'work');
  symlinkSync(outside, join(home, 'wt', 'node_modules'), 'junction');      // must be unlinked, never followed
  assert.ok(lstatSync(join(home, 'wt', 'node_modules')).isSymbolicLink() && existsSync(join(home, 'wt', 'node_modules', 'live-package.js')), 'fixture junction reaches outside');
  mkdirSync(h.context.recordsDir, { recursive: true }); mkdirSync(h.context.logsDir, { recursive: true });
  const lines = opts.record?.(nid) ?? [{ src: runtime, nid, e: {} }, { src: 'harness', e: { type: 'turn' } }];
  writeRecord(id, lines, Math.max(1, lines.length - 2));
  assert.ok(existsSync(records.compressedPath(id)) && existsSync(records.recordPath(id)), 'fixture record has both parts');
  writeFileSync(join(h.context.logsDir, `S-${id}.log`), 'log');
  if (runtime === 'claude') {
    const project = join(profile, 'projects', home.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(join(project, nid, 'subagents'), { recursive: true });
    writeFileSync(join(project, `${nid}.jsonl`), '{}'); writeFileSync(join(project, nid, 'subagents', 'a.jsonl'), '{}');
    writeFileSync(join(project, `${uuid(999)}.jsonl`), 'someone else');      // a neighbour: must survive
  } else {
    mkdirSync(join(codexHome, 'sessions', '2026', '12', '14'), { recursive: true });
    writeFileSync(join(codexHome, 'sessions', '2026', '12', '14', `rollout-2026-12-14T00-00-00-${nid}.jsonl`), '{}');
    writeFileSync(join(codexHome, 'sessions', '2026', '12', '14', `rollout-2026-12-14T00-00-00-${uuid(998)}.jsonl`), 'someone else');
  }
  return { id, nid, home };
}

// ── a worker with a lasting footprint: tickets, messages, cost, review and landing evidence ──
const t1 = h.createTicket({ by: manu, title: 'Done work' });
const w1 = h.hire({ handle: 'coder-t1', kind: 'agent', position: 'coder', manager: 'morgan' });
const w2 = h.hire({ handle: 'coder-t1-2', kind: 'agent', position: 'coder', manager: 'morgan' });
h.db.run('UPDATE tickets SET assignee_id=?, owner_id=? WHERE id=?', w1.id, manu, t1);   // direct: assignment would queue a session
const conv = h.openConversation({ by: manu, members: [w1.handle], message: `Hello @${w1.handle}` });
h.post(conv, w1.id, 'Reply from the worker');
// S1 ran as three native sessions, recorded in the host's actual order (host.ts applySwitch and runtime start):
// Claude on the machine's own sign-in, then Codex on the "codex-acct" profile, then Claude on "profile".
// A `segment` marker is written when a runtime starts; on a translated switch to Claude the new id's entries are appended
// BEFORE the switch marker (appendClaude), and Claude's init then reports that same id, so no segment marker follows.
const OLD1 = uuid(501), OLD2 = uuid(502);
const codexProfile = join(dir, 'codex-profile');
h.db.run(`INSERT INTO accounts (name,provider,kind,value,created_at) VALUES ('codex-acct','codex','config_dir',?,?)`, codexProfile, at());
let CURRENT = '';
const s1 = session(w1.id, w1.handle, 'claude', t1, { record: nid => { CURRENT = nid; return [
  { src: 'harness', e: { type: 'segment', runtime: 'claude', nid: OLD1 } }, { src: 'claude', nid: OLD1, e: {} },
  { src: 'harness', e: { type: 'switch', mode: 'translated', from: { runtime: 'claude', account: null, nid: OLD1 }, to: { runtime: 'codex', account: 'codex-acct' } } },
  { src: 'harness', e: { type: 'segment', runtime: 'codex', nid: OLD2 } }, { src: 'codex', nid: OLD2, e: {} },
  { src: 'claude', nid, e: { translated: true } },   // appendClaude: before the marker, under no account yet
  { src: 'harness', e: { type: 'switch', mode: 'translated', from: { runtime: 'codex', account: 'codex-acct', nid: OLD2 }, to: { runtime: 'claude', account: 'profile' } } },
  { src: 'claude', nid, e: {} }]; } }), s2 = session(w1.id, w1.handle, 'codex', t1), s3 = session(w2.id, w2.handle, 'claude', t1);
for (const s of [s1, s2, s3]) {
  const row = h.session(s.id);
  h.recordTurn(row, { cost_usd: 1.25, tokens_in: 100, tokens_out: 50, cache_read: 10, cache_write: 5 }, [conv]);
}
// session events: one typed input (private), one ordinary
// S1's earlier native transcripts, where those runtimes keep them, plus an unrelated neighbour in the machine-default Claude dir
const defaultProject = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', s1.home.replace(/[^a-zA-Z0-9]/g, '-'));
mkdirSync(defaultProject, { recursive: true });
writeFileSync(join(defaultProject, `${OLD1}.jsonl`), '{}'); writeFileSync(join(defaultProject, `${uuid(997)}.jsonl`), 'someone else');
const day0 = join(codexProfile, 'sessions', '2026', '12', '13');
mkdirSync(day0, { recursive: true }); writeFileSync(join(day0, `rollout-2026-12-13T00-00-00-${OLD2}.jsonl`), '{}');
// Decoy where a positional parser would look: the current Claude id under the Codex profile's root. It never ran there.
const decoyProject = join(codexProfile, 'projects', s1.home.replace(/[^a-zA-Z0-9]/g, '-'));
mkdirSync(decoyProject, { recursive: true }); writeFileSync(join(decoyProject, `${CURRENT}.jsonl`), 'not this worker\'s run');
{ // the exact provenance read from that record, and an id with no marker at all
  const { nativeSegments } = await import('../src/worker-delete.ts');
  const key = (x: { runtime: string; nid: string; account: string | null }) => `${x.runtime} ${x.nid} ${x.account}`;
  const got = nativeSegments(records.readRecord(s1.id), { runtime: 'claude', nid: CURRENT, account: 'profile' });
  assert.deepEqual(got.segments.map(key).sort(), [`claude ${CURRENT} profile`, `claude ${OLD1} null`, `codex ${OLD2} codex-acct`].sort());
  assert.deepEqual(got.unproven, []);
  const bare = nativeSegments([{ src: 'claude', nid: uuid(700), e: {} }, { src: 'claude', nid: uuid(701), e: {} }], { runtime: 'claude', nid: uuid(701), account: null });
  assert.deepEqual(bare.segments.map(key), [`claude ${uuid(701)} null`]);
  assert.deepEqual(bare.unproven.map(x => x.nid), [uuid(700)], 'an id only seen in content lines is unproven, not guessed');
}
// someone who follows staff events: the purge's audit must reach them without waking them
h.hire({ handle: 'watcher', kind: 'agent', position: 'manager' });
h.subscribe(h.staff('watcher').id, 'event_type', 'staff.*');
h.emit({ type: 'session.input', entity: ['session', s1.id], actor: manu, notify: [w1.id], summary: 'private typed text', payload: { text: 'private typed text' } });
h.emit({ type: 'session.failed', entity: ['session', s2.id], summary: 'failed while quoting a prompt: secret prompt', payload: { prompt: 'secret prompt' } });
h.db.run('UPDATE tickets SET origin_session_id=? WHERE id=?', s1.id, t1);
// review and landing evidence where w2 asked and w1 reviewed (both closed)
const item = h.db.insert(`INSERT INTO items (owner_type,owner_id,kind,text,state,created_by,created_at,updated_at,reviewer_id) VALUES ('ticket',?,'check','review','done',?,?,?,?)`, t1, manu, at(), at(), w1.id);
const ev = h.emit({ type: 'review.requested', entity: ['ticket', t1], actor: w2.id, summary: 'review' });
h.db.run(`INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,created_at,submitted_at) VALUES (?,?,1,?,?,?,'x','{}',?,?)`, ev, t1, w2.id, w1.id, item, at(), at());
h.db.run(`INSERT INTO landings (requester_id,review_item_id,review_event_id,review_stamp,reviewer_id,verdict,commit_id,base_id,tree_id,state,created_at,updated_at) VALUES (?,?,?,'s',?,'approve','c','b','t','succeeded',?,?)`, w2.id, item, ev, w1.id, at(), at());
h.subscribe(w1.id, 'ticket', String(t1));
h.db.run(`INSERT INTO context (owner_type,owner_id,key,value,updated_by,updated_at) VALUES ('staff',?,'note','mine',?,?)`, w1.id, w1.id, at());
h.db.run(`INSERT INTO rest_notes (staff_id,session_id,category,reason,created_at) VALUES (?,?,'done','',?)`, w1.id, s1.id, at());
h.db.run("UPDATE tickets SET status='done' WHERE id=?", t1);   // closed; assignee stays w1
const spendBefore = { ticket: h.spendOf('ticket', t1), conv: h.spendOf('conversation', conv) };
ok('fixture: two workers with sessions, files, cost, messages, review and landing evidence');

// ── guards: each refusal writes nothing ──
const snapshot = () => JSON.stringify(['staff', 'sessions', 'ledger', 'notices', 'events', 'seats', 'reserved_handles', 'subscriptions', 'context', 'rest_notes']
  .map(t => h.db.all(`SELECT * FROM ${t} ORDER BY rowid`)));
const files = () => JSON.stringify([readdirSync(h.context.homesDir).sort(), readdirSync(h.context.recordsDir).sort(), readdirSync(h.context.logsDir).sort()]);
const refuse = (fn: () => unknown, re: RegExp) => { const db = snapshot(), fs = files(); assert.throws(fn, re); assert.equal(snapshot(), db); assert.equal(files(), fs); };
// T-275: an active worker is retired in the same step, so every staff_retire guard refuses first, phrased for delete, writing nothing
refuse(() => del('manu', w1.handle), /@coder-t1 has notices waiting to be delivered/);
h.takeNotices(w1.id); h.takeNotices(w2.id);   // delivered, as T-236's retire requires
refuse(() => del('morgan', w2.handle), /Only a human/);   // their manager may retire them, but deleting stays human-only
const tOpen = h.createTicket({ by: manu, title: 'Active worker still on it' });
h.db.run('UPDATE tickets SET assignee_id=? WHERE id=?', w2.id, tOpen);
refuse(() => del('manu', w2.handle), new RegExp(`assigned to open ticket T-${tOpen}. Reassign it or close it before deleting them`));
h.db.run("UPDATE tickets SET status='cancelled' WHERE id=?", tOpen);
h.db.run("UPDATE sessions SET status='running' WHERE id=?", s3.id);
refuse(() => del('manu', w2.handle), new RegExp(`working in S-${s3.id}. Wait for the turn to finish, or pause them, then delete`));
h.db.run("UPDATE sessions SET status='idle', prompt=NULL, active_prompt=NULL, prompt_convs='[]' WHERE id=?", s3.id);   // idle: one-step delete closes it
h.db.run("UPDATE sessions SET prompt='queued work' WHERE id=?", s3.id);
refuse(() => del('manu', w2.handle), new RegExp(`S-${s3.id} has a queued turn for @coder-t1-2. Let it run, then delete them`));
h.db.run('UPDATE sessions SET prompt=NULL WHERE id=?', s3.id);
// Blockers checked only after the retire step has run inside the transaction: the whole step rolls back (session still idle,
// still seated, not retired, subscriptions and notices kept, no staff.retired event, no files touched). refuse() asserts all of it.
h.subscribe(w2.id, 'ticket', String(t1));
const seatsBefore = h.seatsOf(w2.id).length;
assert.ok(seatsBefore > 0, 'precondition: w2 is seated');
const pendingLanding = h.db.insert(`INSERT INTO landings (requester_id,review_item_id,review_event_id,review_stamp,reviewer_id,verdict,commit_id,base_id,tree_id,state,created_at,updated_at) VALUES (?,?,?,'s',?,'approve','c','b','t','queued',?,?)`, w2.id, item, ev, h.staff('morgan').id, at(), at());
refuse(() => del('manu', w2.handle), new RegExp(`@coder-t1-2 is on landing #${pendingLanding}, which has not finished`));
h.db.run("UPDATE landings SET state='withdrawn' WHERE id=?", pendingLanding);
const tRound = h.createTicket({ by: manu, title: 'Round still pending' });
const evRound = h.emit({ type: 'review.requested', entity: ['ticket', tRound], actor: w2.id, summary: 'pending round' });
h.db.run("UPDATE tickets SET status='cancelled' WHERE id=?", tRound);
h.db.run(`INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,created_at) VALUES (?,?,1,?,?,?,'x','{}',?)`, evRound, tRound, w2.id, h.staff('morgan').id, item, at());
refuse(() => del('manu', w2.handle), new RegExp(`@coder-t1-2 is on review round T-${tRound} round 1, which is still pending`));
h.db.run('UPDATE review_rounds SET superseded_at=? WHERE request_event_id=?', at(), evRound);
assert.equal(h.session(s3.id).status, 'idle', 'the idle session was not closed');
assert.equal(h.seatsOf(w2.id).length, seatsBefore, 'still seated');
assert.equal(h.staff(w2.id).status, 'active');
assert.equal(h.db.get("SELECT 1 FROM events WHERE type='staff.retired' AND entity_id=?", w2.id), undefined, 'no retirement recorded');
assert.ok(h.db.get("SELECT 1 FROM subscriptions WHERE staff_id=?", w2.id), 'subscription kept');
assert.equal(h.staff(w2.id).admin_retired_at, null, 'refusals left w2 active');
call('manu', 'staff_retire', { handle: w1.handle });   // w1 takes the T-237 path: already retired from the menu
refuse(() => del('morgan', w1.handle), /Only a human/);
refuse(() => del('manu', 'manu'), /only agents/);
// open work blocks: an open ticket, a pending review round, a landing in flight, an unfinished session
const t2 = h.createTicket({ by: manu, title: 'Still open' });
h.db.run('UPDATE tickets SET assignee_id=? WHERE id=?', w1.id, t2);
refuse(() => del('manu', w1.handle), new RegExp(`open ticket T-${t2}`));
h.db.run("UPDATE tickets SET status='cancelled' WHERE id=?", t2);
const ev2 = h.emit({ type: 'review.requested', entity: ['ticket', t2], actor: w1.id, summary: 'review 2' });
h.db.run(`INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,created_at) VALUES (?,?,1,?,?,?,'x','{}',?)`, ev2, t2, w1.id, h.staff('morgan').id, item, at());
refuse(() => del('manu', w1.handle), /review round T-\d+ round 1, which is still pending/);
h.db.run('UPDATE review_rounds SET superseded_at=? WHERE request_event_id=?', at(), ev2);
const landing = h.db.insert(`INSERT INTO landings (requester_id,review_item_id,review_event_id,review_stamp,reviewer_id,verdict,commit_id,base_id,tree_id,state,created_at,updated_at) VALUES (?,?,?,'s',?,'approve','c','b','t','queued',?,?)`, w1.id, item, ev2, h.staff('morgan').id, at(), at());
refuse(() => del('manu', w1.handle), new RegExp(`landing #${landing}, which has not finished`));
h.db.run("UPDATE landings SET state='withdrawn' WHERE id=?", landing);
h.db.run("UPDATE sessions SET status='idle' WHERE id=?", s2.id);
refuse(() => del('manu', w1.handle), new RegExp(`S-${s2.id} of @coder-t1 has not finished`));
h.db.run("UPDATE sessions SET status='done' WHERE id=?", s2.id);
assert.equal(secondaryAllows('POST /api/tool/:name', 'staff_delete', { handle: 'x', confirm: 'x' }), false, 'runtime class: refused on secondary companies');
ok('guards: active worker (undelivered notices, open ticket, working, queued turn: the retire guards, phrased for delete; pending landing and review round after the retire step: rolled back), not human caller, human target, open ticket, pending review round, landing in flight, live session; none write anything');

// ── the purge ──
// T-222's start banner can name the account; it must not survive on the tombstone.
h.recordStartFailure(w1.id, 'Account "profile" is rate limited');
const pre = h.staff(w1.id);
assert.equal(pre.start_error, 'Account "profile" is rate limited'); assert.ok(pre.start_error_at, 'precondition: a start failure is recorded');
const r1 = del('manu', w1.handle, { confirm: 'ignored' });   // a legacy confirm argument is ignored, not checked
const r2 = del('manu', w2.handle);   // T-275: active, idle worker; retired and deleted in one call
assert.equal(r1.retired_first, undefined); assert.equal(r2.retired_first, true);
assert.ok(h.db.get("SELECT 1 FROM events WHERE type='staff.retired' AND entity_id=?", w2.id), 'the retirement is recorded');
assert.match(h.db.get<any>("SELECT summary FROM events WHERE type='staff.deleted' AND entity_id=?", w2.id)!.summary, /@manu retired and deleted worker @coder-t1-2/);
ok('one step: an active idle worker is retired (idle session closed) and deleted by one staff_delete; no typed confirmation');
const tomb1 = h.staff(w1.id), tomb2 = h.staff(w2.id);
assert.equal(r1.tombstone, `@deleted-worker-${w1.id}`);
assert.equal(tomb1.handle, `deleted-worker-${w1.id}`); assert.equal(tomb1.name, 'Deleted worker');
assert.ok(tomb1.deleted_at); assert.equal(tomb1.start_error, null); assert.equal(tomb1.start_error_at, null); assert.equal(tomb1.persona, null); assert.equal(tomb1.manager_id, null);
assert.notEqual(tomb1.id, tomb2.id, 'one tombstone per worker');
assert.equal(r1.sessions_deleted, 2); assert.equal(r2.sessions_deleted, 1);
assert.equal(r1.native_unresolved, undefined); assert.equal(r1.files_failed, undefined);
// foreign keys clean, evidence kept on distinct ids
assert.deepEqual(h.db.all('PRAGMA foreign_key_check'), []);
const lr = h.db.get<{ requester_id: number; reviewer_id: number }>("SELECT requester_id,reviewer_id FROM landings WHERE state='succeeded'")!;
assert.deepEqual([lr.requester_id, lr.reviewer_id], [w2.id, w1.id], 'closed landing still reads as two different actors');
assert.equal(h.ticket(t1).assignee_id, w1.id);
assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE author_id=?', w1.id)!.n, 1);
// cost rollups unchanged; the stub carries the ledger
assert.deepEqual({ ticket: h.spendOf('ticket', t1), conv: h.spendOf('conversation', conv) }, spendBefore);
const stub = h.db.get<any>('SELECT * FROM sessions WHERE staff_id=?', w1.id)!;
assert.equal(`S-${stub.id}`, r1.stub_session);
assert.equal(stub.status, 'done'); assert.equal(stub.runtime, null); assert.equal(stub.token, null); assert.equal(stub.home_dir, null); assert.equal(stub.sdk_session_id, null);
assert.equal(stub.cost_usd, 3); assert.equal(stub.turns, 4);
assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM ledger WHERE session_id=?', stub.id)!.n, 2);
assert.equal(h.ticket(t1).origin_session_id, stub.id);
for (const s of [s1, s2, s3]) assert.equal(h.db.get('SELECT 1 FROM sessions WHERE id=?', s.id), undefined);
// personal rows gone
for (const [t, col] of [['notices', 'staff_id'], ['subscriptions', 'staff_id'], ['rest_notes', 'staff_id'], ['seats', 'staff_id']] as const)
  assert.equal(h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${t} WHERE ${col}=?`, w1.id)!.n, 0, t);
assert.equal(h.db.get<{ n: number }>("SELECT COUNT(*) n FROM context WHERE owner_type='staff' AND owner_id=?", w1.id)!.n, 0);
// session events: the typed input is gone; the rest moved to the stub with no quoted content
assert.equal(h.db.get("SELECT 1 FROM events WHERE type='session.input' AND summary LIKE '%private%'"), undefined);
const failed = h.db.get<any>("SELECT * FROM events WHERE type='session.failed'")!;
assert.equal(failed.entity_id, stub.id); assert.equal(failed.payload, '{}'); assert.doesNotMatch(failed.summary, /secret/);
const audit = h.db.get<any>("SELECT * FROM events WHERE type='staff.deleted' AND entity_id=?", w1.id)!;
assert.equal(audit.actor_id, manu); assert.equal(JSON.parse(audit.payload).sessions, 2);
ok('purge: tombstones per worker, foreign_key_check clean, cost rollups intact, evidence kept, personal rows and private session content gone');

// ── files: homes (junction unlinked, never followed), records, logs, native transcripts; neighbours untouched ──
for (const s of [s1, s2, s3]) {
  assert.equal(existsSync(s.home), false, 'home removed');
  for (const f of [records.recordPath(s.id), records.compressedPath(s.id), join(h.context.logsDir, `S-${s.id}.log`)]) assert.equal(existsSync(f), false, f);
}
assert.equal(existsSync(join(outside, 'live-package.js')), true, 'the junction target survives');
const project = join(profile, 'projects', s1.home.replace(/[^a-zA-Z0-9]/g, '-'));
assert.equal(existsSync(join(project, `${s1.nid}.jsonl`)), false); assert.equal(existsSync(join(project, s1.nid)), false);
assert.equal(existsSync(join(project, `${uuid(999)}.jsonl`)), true, 'another session file survives');
const day = join(codexHome, 'sessions', '2026', '12', '14');
assert.deepEqual(readdirSync(day), [`rollout-2026-12-14T00-00-00-${uuid(998)}.jsonl`], 'only the deleted thread rollout went');
// earlier segments of S1: the machine-default Claude transcript and the Codex thread from before its switches
assert.equal(existsSync(join(defaultProject, `${OLD1}.jsonl`)), false, 'earlier Claude segment removed');
assert.equal(existsSync(join(defaultProject, `${uuid(997)}.jsonl`)), true, 'unrelated Claude transcript survives');
assert.deepEqual(readdirSync(day0), [], 'earlier Codex segment removed from its own profile');
assert.equal(existsSync(join(decoyProject, `${CURRENT}.jsonl`)), true, 'nothing removed under an account the id never ran under');
ok('files: homes, records, logs and every native segment (incl. pre-switch Claude and Codex) removed; junction target and neighbours untouched');

// ── containment: a home reached through a junction under the homes folder is refused; the tree outside stays byte-identical ──
const { removeTreeWithin } = await import('../src/worker-delete.ts');
const elsewhere = mkdtempSync(join(tmpdir(), 'harness-delete-elsewhere-'));
mkdirSync(join(elsewhere, 'S-0-coder-t9', 'deep'), { recursive: true });
writeFileSync(join(elsewhere, 'S-0-coder-t9', 'deep', 'precious.txt'), 'keep me');
const tree = (d: string): string[] => readdirSync(d, { recursive: true, withFileTypes: true }).map(f => join(f.parentPath, f.name))
  .map(f => f + (lstatSync(f).isFile() ? ':' + readFileSync(f, 'utf8') : '')).sort();
const elsewhereBefore = tree(elsewhere);
symlinkSync(elsewhere, join(h.context.homesDir, 'via-junction'), 'junction');
assert.throws(() => removeTreeWithin(join(h.context.homesDir, 'via-junction', 'S-0-coder-t9'), h.context.homesDir), /resolves outside/);
assert.deepEqual(tree(elsewhere), elsewhereBefore);
let posix = 'skipped (no symlink privilege on this Windows account)';
try {   // the POSIX kind of link (a directory symlink), where the account may create one
  symlinkSync(elsewhere, join(h.context.homesDir, 'via-symlink'), 'dir');
  assert.throws(() => removeTreeWithin(join(h.context.homesDir, 'via-symlink', 'S-0-coder-t9'), h.context.homesDir), /resolves outside/);
  assert.deepEqual(tree(elsewhere), elsewhereBefore);
  posix = 'checked';
} catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e; }
// through the tool: a worker whose home sits behind that junction, and a segment from an account that no longer exists
const w3 = h.hire({ handle: 'coder-t9', kind: 'agent', position: 'coder', manager: 'morgan' });
const s4 = session(w3.id, w3.handle, 'codex', null, { home: join(h.context.homesDir, 'via-junction', 'S-0-coder-t9') });
const s5 = session(w3.id, w3.handle, 'claude', null, { record: nid => [{ src: 'claude', nid: uuid(601), e: {} },
  { src: 'harness', e: { type: 'switch', mode: 'resume', from: { runtime: 'claude', account: 'retired-profile', nid: uuid(601) }, to: { runtime: 'claude', account: 'profile' } } },
  { src: 'claude', nid, e: {} }] });
const elsewhereWithHome = tree(elsewhere);
h.takeNotices(w3.id); call('manu', 'staff_retire', { handle: w3.handle });
const r3 = del('manu', w3.handle);
assert.deepEqual(tree(elsewhere), elsewhereWithHome, 'nothing outside the homes folder changed');
assert.equal(r3.files_failed.length, 1); assert.match(r3.files_failed[0], /resolves outside/);
assert.equal(r3.native_unresolved.length, 1); assert.match(r3.native_unresolved[0], new RegExp(`S-${s5.id}: native session ${uuid(601)} ran under account "retired-profile", which no longer exists`));
assert.match(r3.recovery, /deleting again is not possible/);
assert.equal(existsSync(s5.home), false, 'the other home still went');
const incomplete = h.db.get<any>("SELECT * FROM events WHERE type='staff.delete_incomplete' AND entity_id=?", w3.id)!;
const kept = JSON.parse(incomplete.payload);
assert.deepEqual({ files_failed: kept.files_failed, native_unresolved: kept.native_unresolved }, { files_failed: r3.files_failed, native_unresolved: r3.native_unresolved });
assert.equal(h.db.get("SELECT 1 FROM events WHERE type='staff.delete_incomplete' AND entity_id=?", w1.id), undefined, 'a clean purge records no leftovers');
ok(`containment: an intermediate junction cannot carry removal outside (POSIX dir symlink ${posix}); partial purge reported, retained and explained`);

// ── the audit is lazy: a subscriber gets it, but it never wakes or steers them ──
const { awarenessNoticeSql, QUIET_TYPES } = await import('../src/notices.ts');
const watcher = h.staff('watcher').id;
const audit2 = h.db.all<any>(`SELECT e.type, ${awarenessNoticeSql(QUIET_TYPES)} AS lazy FROM notices n JOIN events e ON e.id=n.event_id
  WHERE n.staff_id=? AND n.delivered_at IS NULL AND e.type IN ('staff.deleted','staff.delete_incomplete') ORDER BY n.id`, watcher);
assert.deepEqual(audit2.map(x => x.type), ['staff.deleted', 'staff.deleted', 'staff.deleted', 'staff.delete_incomplete'], 'subscribers get the audit');
assert.ok(audit2.every(x => x.lazy === 1), 'never a reason to wake: awareness only, not even a quiet batch');
assert.equal(h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM sessions WHERE staff_id=?`, watcher)!.n, 0, 'nothing queued for the watcher');
ok('audit: staff.deleted and staff.delete_incomplete reach subscribers as lazy notices only');

// ── the old handle resolves to nobody and is never reissued ──
assert.throws(() => h.staff('coder-t1'), /No such staff member/);
assert.throws(() => h.staff(`deleted-worker-${w1.id}`), /No such staff member/);
assert.throws(() => del('manu', w1.handle), /No such staff member/, 'a second delete finds nobody');
assert.throws(() => h.hire({ handle: 'coder-t1', kind: 'agent' }), /taken/);
assert.throws(() => call('manu', 'staff_hire', { handle: 'coder-t1-2', kind: 'human', position: 'manager' }), /taken/);
assert.throws(() => h.hire({ handle: 'deleted-worker-77', kind: 'agent' }), /reserved for deleted workers/);
assert.equal(h.handleTaken('coder-t1'), true);
assert.ok(!h.staffList(true).some(s => s.deleted_at), 'staff_list hides tombstones');
assert.ok(!h.graveyard().some((s: any) => s.handle?.startsWith('deleted-worker-')), 'the graveyard hides tombstones');
assert.doesNotMatch(String(call('manu', 'org_chart', {})), /deleted-worker|coder-t1\b/);
const before = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions')!.n;
h.post(conv, manu, `Are you there @coder-t1 and @deleted-worker-${w1.id}?`);
assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions')!.n, before, 'mentions start nothing');
assert.equal(h.retiredMentionWarning(`@deleted-worker-${w1.id}`), '');
// pool naming skips a reserved handle (workerName goes through handleTaken)
const t3 = h.createTicket({ by: manu, title: 'Next' });
h.db.run("INSERT INTO reserved_handles (handle,staff_id,reserved_at) VALUES (?,?,?)", `coder-t${t3}`, w1.id, at());
assert.equal((h as any).workerName(h.position('coder'), t3).handle, `coder-t${t3}-2`);
ok('handles: deleted handles resolve to nobody, are never reissued (hire, staff_hire, pool naming), tombstones hidden and never revived');

// ── the UI keeps working around the tombstone and its missing sessions ──
let listening!: () => void;
const ready = new Promise<void>(go => { listening = go; });
const server = startWeb(h, { me: 'manu', port: 0, onListening: () => listening() });
await ready;
try {
  const get = async (path: string) => { const res = await fetch(server.url + path); return { status: res.status, body: await res.json() as any }; };
  const state = await get('/api/state');
  assert.equal(state.status, 200);
  assert.ok(!state.body.staff.some((s: any) => s.handle.startsWith('deleted-worker-') || s.handle === 'coder-t1'));
  const ticket = await get(`/api/ticket/T-${t1}`);
  assert.equal(ticket.status, 200);
  assert.match(JSON.stringify(ticket.body), new RegExp(`deleted-worker-${w1.id}`));
  assert.equal((await get(`/api/conversation/C-${conv}`)).status, 200);
  assert.equal((await get(`/api/session/${stub.id}`)).status, 200);
  const gone = await get(`/api/session/${s1.id}`);
  assert.ok(gone.status >= 400 && gone.status < 500, `a deleted session is a clean not-found, got ${gone.status}`);
  const staff = await get('/api/staff/coder-t1');
  assert.ok(staff.status >= 400 && staff.status < 500);
} finally { server.close(); }
ok('web: state, ticket, conversation and stub session render; deleted sessions and handles are clean not-founds');

h.db.raw.close();
rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true });
console.log('worker-delete: all passed');
