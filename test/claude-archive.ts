// Archiving retired workers' Claude sessions, against disposable Claude profiles. The archive itself runs the real Agent SDK
// through Headcount's helper process; only the turn is a fixture, which writes a local transcript the way Claude Code does.
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkerBackends } from '../src/host.ts';
const fixture = mkdtempSync(join(import.meta.dirname, 'claude-archive-fixture-'));
process.env.HARNESS_HOME = fixture;
delete process.env.HARNESS_WORKER_WORKDIRS;
delete process.env.CLAUDE_CONFIG_DIR;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { ARCHIVE_ATTEMPTS, ThreadArchiver, setClaudeArchived } = await import('../src/thread-archive.ts');
const { nativeSessionProfile } = await import('../src/native-session-profile.ts');
type Row = { id: number; runtime: string; thread_id: string; session_id: number; account_id: number; profile: string; archive: string | null; attempts: number; next_at: string | null; error: string | null };

{
  const h = new Harness(new DB(join(fixture, 'main.db')));
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  const profileA = join(fixture, 'profile-a'), profileB = join(fixture, 'profile-b'), elsewhere = join(fixture, 'profile-moved');
  for (const dir of [profileA, profileB, elsewhere]) mkdirSync(dir);
  h.defineAccount({ name: 'claude-a', provider: 'claude', kind: 'config_dir', value: profileA });
  h.defineAccount({ name: 'claude-b', provider: 'claude', kind: 'config_dir', value: profileB });
  seedModelCatalog(h, 'claude-a', 'claude-sonnet-5-5');
  seedModelCatalog(h, 'claude-b', 'claude-sonnet-5-5');
  const lead = h.hire({ handle: 'lead', kind: 'human' });

  let count = 0, nonce = 0;
  const test = async (name: string, fn: () => void | Promise<void>) => { await fn(); console.log(`PASS ${++count} ${name}`); };

  /** Where Claude Code keeps a session's local transcript in a profile. */
  const transcript = (profile: string, cwd: string, id: string) => join(profile, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
  function writeTranscript(profile: string, cwd: string, id: string, text = 'Disposable archive fixture') {
    const file = transcript(profile, cwd, id);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify({ type: 'user', uuid: randomUUID(), parentUuid: null, isSidechain: false, sessionId: id, cwd,
      timestamp: new Date().toISOString(), message: { role: 'user', content: text } }) + '\n', { flag: 'a' });
    return file;
  }
  /**
   * The Agent SDK's query: a new session, or the resumed one, written to the profile the turn's environment names. With
   * `local` off, a resume is served from Headcount's store alone and writes nothing to the profile.
   */
  let local = true;
  const query = (({ options, prompt }: any) => (async function* () {
    const input = (await prompt[Symbol.asyncIterator]().next()).value;
    const sid = options.resume ?? randomUUID();
    if (local || !options.resume) writeTranscript(options.env.CLAUDE_CONFIG_DIR, options.cwd, sid, input.message.content);
    yield { type: 'system', subtype: 'init', model: options.model, session_id: sid };
    yield { ...input, isReplay: true };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', user_message_uuids: [input.uuid] };
  })()) as WorkerBackends['query'];
  const host = () => new Host(h, { accountProbes: false, log: () => {}, backends: { query } });

  function worker(account = 'claude-a') {
    const staff = h.hire({ handle: `w-${++nonce}`, kind: 'agent', position: 'coder', manager: 'lead' });
    h.setStaff(staff.handle, { account, model: 'claude-sonnet-5-5' });
    return staff;
  }
  async function turn(staffId: number, account = 'claude-a') {
    const id = h.queuePrompt(staffId, `Turn of worker ${staffId}`, { position: 'coder' });
    const home = join(fixture, `session-${id}`); mkdirSync(home);
    h.db.run('UPDATE sessions SET home_dir=?,runtime=?,account_id=?,model=? WHERE id=?', home, 'claude', h.account(account).id, 'claude-sonnet-5-5', id);
    await host().runTurn(id);
    assert.equal(h.session(id).error, null);
    return { sid: id, home, thread: h.session(id).sdk_session_id! };
  }
  const rows = (staffId: number) => h.db.all<Row>("SELECT * FROM native_threads WHERE staff_id=? ORDER BY id", staffId);
  const dueNow = () => h.db.run("UPDATE native_threads SET next_at=? WHERE archive='pending'", new Date(0).toISOString());
  async function drain(archiver: InstanceType<typeof ThreadArchiver>) {
    h.db.run("UPDATE native_threads SET next_at=? WHERE archive='pending' AND attempts=0", new Date(0).toISOString());
    for (let work = archiver.tick(); work; work = archiver.tick()) await work;
  }
  /** The archived mark as the SDK reads it back in this profile, from a separate process. */
  async function marked(profile: string, id: string) {
    const { execFileSync } = await import('node:child_process');
    const sdk = 'import { getSessionInfo } from "@anthropic-ai/claude-agent-sdk"; const i = await getSessionInfo(process.argv[1]); console.log(JSON.stringify(i ? { archived: i.archived === true } : null));';
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', sdk, id],
      { cwd: join(import.meta.dirname, '..'), env: { ...process.env, CLAUDE_CONFIG_DIR: profile }, encoding: 'utf8' }));
  }
  const recordOf = (sid: number) => readFileSync(join(fixture, 'records', `S-${sid}.jsonl`), 'utf8');

  await test('a turn records its Claude session in its profile; retirement archives it there and leaves every transcript as it was', async () => {
    const logs: string[] = [];
    const archiver = new ThreadArchiver(h, { log: line => logs.push(line) });
    const w = worker(), { sid, home, thread } = await turn(w.id);
    const [row] = rows(w.id);
    assert.deepEqual([row.runtime, row.thread_id, row.account_id, row.profile, row.archive],
      ['claude', thread, h.account('claude-a').id, nativeSessionProfile(h.account('claude-a')), null]);
    const local = readFileSync(transcript(profileA, home, thread), 'utf8'), record = recordOf(sid);
    assert.deepEqual(await marked(profileA, thread), { archived: false });

    h.closeSession(sid);   // session_end of a temporary worker retires it
    assert.equal(h.staff(w.id).status, 'retired');
    assert.equal(rows(w.id)[0].archive, 'pending');
    assert.equal(archiver.tick(), undefined, 'nothing runs during the revival hold');
    await drain(archiver);
    assert.equal(rows(w.id)[0].archive, 'archived');
    assert.deepEqual(await marked(profileA, thread), { archived: true }, 'Claude lists the session as archived');
    assert.ok(logs.some(l => l.includes(`archived Claude session ${thread} of S-${sid}`)));
    assert.equal(readFileSync(transcript(profileA, home, thread), 'utf8'), local, 'the local transcript is unchanged');
    assert.equal(recordOf(sid), record, "Headcount's record is unchanged");

    // Archiving is reversible on the same session, and a second retirement does not archive it again.
    assert.equal(await setClaudeArchived({ ...process.env, CLAUDE_CONFIG_DIR: profileA }, thread, false), 'unarchived');
    assert.deepEqual(await marked(profileA, thread), { archived: false });
    assert.equal(readFileSync(transcript(profileA, home, thread), 'utf8'), local);
    h.retireWorker(lead.id, w.handle);
    await drain(archiver);
    assert.deepEqual(await marked(profileA, thread), { archived: false }, 'an archived row is not archived twice');
  });

  await test('only the retiring worker’s sessions are archived, each in its own profile; external sessions are left alone', async () => {
    const archiver = new ThreadArchiver(h, { log: () => {} });
    const a = worker('claude-a'), b = worker('claude-b'), c = worker('claude-a');
    const ta = await turn(a.id, 'claude-a'), tb = await turn(b.id, 'claude-b'), tc = await turn(c.id, 'claude-a');
    // A session of the user's own in the same profile, and a copy of a's session id in another profile.
    const own = randomUUID(); writeTranscript(profileA, fixture, own);
    writeTranscript(profileB, ta.home, ta.thread);
    h.retireWorker(lead.id, a.handle);
    h.retireWorker(lead.id, b.handle);
    await drain(archiver);
    assert.deepEqual([rows(a.id)[0].archive, rows(b.id)[0].archive, rows(c.id)[0].archive], ['archived', 'archived', null]);
    assert.deepEqual(await marked(profileA, ta.thread), { archived: true });
    assert.deepEqual(await marked(profileB, tb.thread), { archived: true });
    assert.deepEqual(await marked(profileA, tc.thread), { archived: false }, 'a working colleague keeps its session');
    assert.deepEqual(await marked(profileA, own), { archived: false }, "the user's own session is untouched");
    assert.deepEqual(await marked(profileB, ta.thread), { archived: false }, 'the same id in another profile is untouched');
  });

  await test('an archive that fails backs off, gives up visibly, and retiring the worker again retries it', async () => {
    let fail = true; const calls: string[] = [];
    const archiver = new ThreadArchiver(h, { log: () => {}, claude: async (env, id, archived) => {
      calls.push(`${env.CLAUDE_CONFIG_DIR}|${id}|${archived}`);
      if (fail) throw new Error('Command failed: the profile is locked');
      return setClaudeArchived(env, id, archived);
    } });
    const w = worker(), { sid, thread } = await turn(w.id);
    h.retireWorker(lead.id, w.handle);
    await drain(archiver);
    let [row] = rows(w.id);
    assert.deepEqual([row.archive, row.attempts], ['pending', 1]);
    assert.match(row.error!, /profile is locked/);
    assert.ok(Date.parse(row.next_at!) > Date.now(), 'the retry waits');
    assert.equal(archiver.tick(), undefined);
    for (let i = 1; i < ARCHIVE_ATTEMPTS; i++) { dueNow(); await drain(archiver); }
    [row] = rows(w.id);
    assert.deepEqual([row.archive, row.attempts], ['failed', ARCHIVE_ATTEMPTS]);
    const event = h.db.get<{ id: number; summary: string }>("SELECT id, summary FROM events WHERE type='claude.archive_failed' AND entity_id=?", sid)!;
    assert.match(event.summary, new RegExp(`Could not archive Claude session ${thread} of retired worker @${w.handle}.*profile is locked.*Retire @${w.handle} again`));
    assert.ok(h.db.get('SELECT 1 FROM notices WHERE event_id=? AND staff_id=?', event.id, lead.id), 'the manager is told');
    assert.ok(calls.every(c => c === `${profileA}|${thread}|true`), 'every attempt targets the owning profile');

    fail = false;
    assert.equal(h.retireWorker(lead.id, w.handle).already_retired, true);
    await drain(archiver);
    assert.equal(rows(w.id)[0].archive, 'archived');
    assert.deepEqual(await marked(profileA, thread), { archived: true });
  });

  await test('a session gone from its profile is recorded as missing; an unconfirmed archive is retried', async () => {
    const w = worker(), { home, thread } = await turn(w.id);
    rmSync(transcript(profileA, home, thread));
    h.retireWorker(lead.id, w.handle);
    await drain(new ThreadArchiver(h, { log: () => {} }));
    assert.equal(rows(w.id)[0].archive, 'missing');
    assert.ok(!existsSync(transcript(profileA, home, thread)), 'nothing is created in its place');

    const v = worker(); await turn(v.id);
    h.retireWorker(lead.id, v.handle);
    await drain(new ThreadArchiver(h, { log: () => {}, claude: async () => 'unconfirmed' }));
    assert.deepEqual([rows(v.id)[0].archive, rows(v.id)[0].attempts], ['pending', 1]);
    assert.match(rows(v.id)[0].error!, /did not report the session as archived/);
  });

  await test('a session is never archived from a profile its account no longer points to', async () => {
    const calls: string[] = [];
    const archiver = new ThreadArchiver(h, { log: () => {}, claude: async (_env, id) => { calls.push(id); return 'archived'; } });
    const w = worker('claude-b'), { thread } = await turn(w.id, 'claude-b');
    h.db.run('UPDATE accounts SET value=? WHERE name=?', elsewhere, 'claude-b');
    try {
      h.retireWorker(lead.id, w.handle);
      for (let i = 0; i < ARCHIVE_ATTEMPTS; i++) { dueNow(); await drain(archiver); }
      assert.ok(!calls.includes(thread), 'no archive is attempted in the other profile');
      assert.equal(rows(w.id)[0].archive, 'failed');
      assert.match(rows(w.id)[0].error!, /different Claude profile than the one the Claude session was created in/);
      assert.deepEqual(await marked(profileB, thread), { archived: false });
    } finally { h.db.run('UPDATE accounts SET value=? WHERE name=?', profileB, 'claude-b'); }
  });

  await test('a revival within the hold continues the session and cancels its archive', async () => {
    const archiver = new ThreadArchiver(h, { log: () => {} });
    const w = worker(), { sid, thread } = await turn(w.id);
    h.closeSession(sid);
    assert.equal(rows(w.id)[0].archive, 'pending');
    h.openConversation({ by: lead.id, members: [w.handle], message: 'One more thing.' });
    assert.equal(h.activeSession(w.id)!.id, sid, 'the same session continues');
    assert.deepEqual(rows(w.id).map(r => r.archive), [null]);
    dueNow(); await drain(archiver);
    assert.deepEqual(await marked(profileA, thread), { archived: false });
  });

  await test('a session resumed in another profile stays owned by the profile that created it', async () => {
    const archiver = new ThreadArchiver(h, { log: () => {} });
    const fingerprintA = nativeSessionProfile(h.account('claude-a'));
    /** A first turn in profile A, then the same session resumed under the account for profile B. */
    async function moved(materialize: boolean) {
      const w = worker(), first = await turn(w.id);
      const copy = transcript(profileB, first.home, first.thread);
      if (materialize) writeTranscript(profileB, first.home, first.thread, 'A copy already in profile B');
      h.db.run('UPDATE sessions SET account_id=?, native_profile=? WHERE id=?', h.account('claude-b').id, nativeSessionProfile(h.account('claude-b')), first.sid);
      local = materialize;
      try {
        assert.equal(h.queuePrompt(w.id, 'Carry on', { position: 'coder' }), first.sid, 'the same session continues');
        await host().runTurn(first.sid);
      } finally { local = true; }
      assert.equal(h.session(first.sid).error, null);
      assert.equal(h.session(first.sid).sdk_session_id, first.thread, 'it resumed the same session');
      assert.deepEqual(rows(w.id).map(r => [r.thread_id, r.profile]), [[first.thread, fingerprintA]], 'no claim in profile B');
      return { w, ...first, copy, before: materialize ? readFileSync(copy, 'utf8') : null };
    }
    const kept = await moved(true), storeOnly = await moved(false);
    assert.ok(!existsSync(storeOnly.copy), 'a resume from the store alone wrote nothing to profile B');
    // Sessions run before recording began have no creation evidence, so they are never archived.
    const legacy = worker(), old = await turn(legacy.id);
    h.db.run('DELETE FROM native_threads WHERE staff_id=?', legacy.id);

    for (const w of [kept.w, storeOnly.w, legacy]) h.retireWorker(lead.id, w.handle);
    await drain(archiver);
    assert.deepEqual([...rows(kept.w.id), ...rows(storeOnly.w.id)].map(r => [r.profile, r.archive]), [[fingerprintA, 'archived'], [fingerprintA, 'archived']]);
    assert.deepEqual(await marked(profileA, kept.thread), { archived: true });
    assert.deepEqual(await marked(profileA, storeOnly.thread), { archived: true });
    assert.deepEqual(await marked(profileB, kept.thread), { archived: false }, 'the copy in profile B is untouched');
    assert.equal(readFileSync(kept.copy, 'utf8'), kept.before);
    assert.ok(!existsSync(storeOnly.copy), 'nothing is created in profile B');
    assert.deepEqual(rows(legacy.id), []);
    assert.deepEqual(await marked(profileA, old.thread), { archived: false });
  });

  await test('an import is archived as its fork; the original it came from never is', async () => {
    const archiver = new ThreadArchiver(h, { log: () => {} });
    const original = randomUUID(); writeTranscript(profileA, fixture, original, 'The user’s own session');
    // A lazy import: the first turn forks the original into the account's profile.
    const forkClaude = async (env: NodeJS.ProcessEnv, source: string, cwd: string) => {
      assert.equal(source, original);
      const nid = randomUUID();
      const file = transcript(env.CLAUDE_CONFIG_DIR!, cwd, nid);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, readFileSync(transcript(profileA, fixture, original), 'utf8').replaceAll(original, nid));
      return nid;
    };
    const w = worker(), s = h.queuePrompt(w.id, 'Imported', { position: 'coder' });
    const home = join(fixture, `session-${s}`); mkdirSync(home);
    h.db.run(`UPDATE sessions SET home_dir=?,runtime='claude',account_id=?,model=?,import_source=?,import_provider='claude',
      import_profile=?,import_account_id=?,import_pending=1 WHERE id=?`, home, h.account('claude-a').id, 'claude-sonnet-5-5',
      original, nativeSessionProfile(h.account('claude-a')), h.account('claude-a').id, s);
    await new Host(h, { accountProbes: false, log: () => {}, backends: { query, forkClaude } }).runTurn(s);
    assert.equal(h.session(s).error, null);
    const fork = h.session(s).sdk_session_id!;
    assert.notEqual(fork, original);
    assert.deepEqual(rows(w.id).map(r => r.thread_id), [fork]);
    h.retireWorker(lead.id, w.handle);
    await drain(archiver);
    assert.deepEqual(await marked(profileA, fork), { archived: true });
    assert.deepEqual(await marked(profileA, original), { archived: false });

    // A turn that reports the import's original as its session does not claim it.
    const v = worker(), r = h.queuePrompt(v.id, 'Resume', { position: 'coder' });
    const vhome = join(fixture, `session-${r}`); mkdirSync(vhome);
    h.db.run("UPDATE sessions SET home_dir=?,runtime='claude',account_id=?,model=?,import_source=?,sdk_session_id=? WHERE id=?",
      vhome, h.account('claude-a').id, 'claude-sonnet-5-5', original, original, r);
    await host().runTurn(r);
    assert.deepEqual(rows(v.id), []);
  });

  await test('a database recorded before Claude sessions keeps its Codex threads, marked as Codex', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const path = join(fixture, 'before.db'), old = new DatabaseSync(path);
    old.exec(`CREATE TABLE codex_threads (id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, session_id INTEGER NOT NULL, staff_id INTEGER NOT NULL,
        account_id INTEGER NOT NULL, profile TEXT NOT NULL, created_at TEXT NOT NULL, archive TEXT CHECK(archive IN ('pending','archived','missing','failed')),
        generation INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT, error TEXT, archived_at TEXT, UNIQUE(profile, thread_id));
      CREATE INDEX codex_threads_staff ON codex_threads(staff_id);
      CREATE INDEX codex_threads_pending ON codex_threads(next_at) WHERE archive='pending';
      INSERT INTO codex_threads (thread_id,session_id,staff_id,account_id,profile,created_at,archive,generation) VALUES ('t-old',1,1,1,'p','2026-12-20','pending',3);`);
    old.close();
    const db = new DB(path);
    assert.deepEqual(db.all('SELECT runtime, thread_id, archive, generation FROM native_threads').map(r => ({ ...r })),
      [{ runtime: 'codex', thread_id: 't-old', archive: 'pending', generation: 3 }]);
    assert.deepEqual(db.all("SELECT name FROM sqlite_master WHERE name LIKE 'codex_threads%'"), []);
    db.raw.close();
    const again = new DB(path);   // opening it again changes nothing
    assert.equal(again.all('SELECT * FROM native_threads').length, 1);
    again.raw.close();
  });

  h.db.raw.close();
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
  console.log(`Claude archive: ${count} groups PASS, archiving through the real Agent SDK in disposable profiles.`);
}
