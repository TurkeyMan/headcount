// The import picker's cached Codex listing: cold and warm answers, one shared background refresh, failures, profile
// changes, per-answer eligibility and a fresh check at import. Native listings come from a gated in-process fake, and the
// cold-start retry runs the real listing against the local App Server fixture.
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = disposableHome('harness-import-cache-');
process.env.HARNESS_HOME = join(root, 'company');
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
process.env.HARNESS_CODEX_BIN = fileURLToPath(new URL('./fixtures/local-codex-fork.cjs', import.meta.url));
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { CompanyContext } = await import('../src/company.ts');
const { SessionImports, nativeSessionList } = await import('../src/external-session-import.ts');
const { nativeSessionProfile } = await import('../src/native-session-profile.ts');
const { CodexServer } = await import('../src/accounts.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

type Row = { id: string; title?: string; cwd: string };
type Pending = { profile: string; resolve: (rows: Row[]) => void; reject: (error: Error) => void };

const h = new Harness(new DB(new CompanyContext(process.env.HARNESS_HOME)));
const peer = new Harness(new DB(new CompanyContext(join(root, 'peer-company'))));
try {
  const manager = h.hire({ handle: 'owner', kind: 'human' });
  h.definePosition({ slug: 'pool', title: 'Import pool', kind: 'worker' });
  h.definePosition({ slug: 'agent-manager', title: 'Agent manager', can_manage: true });
  const agent = h.hire({ handle: 'agent', kind: 'agent', position: 'agent-manager' });
  const codexHome = join(root, 'codex-profile'), claudeHome = join(root, 'claude-profile'), repo = join(root, 'workspace');
  for (const dir of [codexHome, claudeHome, repo]) mkdirSync(dir);
  const cwd = realpathSync.native(repo);
  h.defineAccount({ name: 'codex', provider: 'codex', kind: 'config_dir', value: codexHome });
  h.defineAccount({ name: 'claude', provider: 'claude', kind: 'config_dir', value: claudeHome });
  seedModelCatalog(h, 'codex', 'gpt-fixture');
  seedModelCatalog(h, 'claude', 'claude-fixture');
  const coldHome = join(root, 'cold-profile');
  mkdirSync(coldHome);
  h.defineAccount({ name: 'cold', provider: 'codex', kind: 'config_dir', value: coldHome });
  seedModelCatalog(h, 'cold', 'gpt-fixture');
  const peerOwner = peer.hire({ handle: 'other', kind: 'human' });
  peer.definePosition({ slug: 'pool', title: 'Peer pool', kind: 'worker' });
  peer.defineAccount({ name: 'codex', provider: 'codex' });
  seedModelCatalog(peer, 'codex', 'gpt-fixture');

  // Codex listings wait for the test unless `gated` is off; Claude answers at once.
  let gated = true, calls = 0;
  let native: Row[] = [];
  const pending: Pending[] = [];
  const logged: string[] = [];
  const imports = new SessionImports([peer], async (_h, account) => {
    if (account.provider !== 'codex') return [{ id: 'claude-session', title: 'Claude work', cwd }];
    calls++;
    if (!gated) return native;
    return new Promise<Row[]>((resolve, reject) => pending.push({ profile: nativeSessionProfile(account), resolve, reject }));
  }, join(root, 'unrelated-checkout'), join(root, 'temp'), line => logged.push(line));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const release = async (rows: Row[]) => { pending.shift()!.resolve(rows); await settle(); };
  const fail = async (message: string) => { pending.shift()!.reject(new Error(message)); await settle(); };
  const cached = (opts: { q?: string; group?: boolean; refresh?: boolean; by?: number } = {}) =>
    imports.cachedList(h, opts.by ?? manager.id, 'codex', opts.q ?? '', opts.group ?? false, opts.refresh ?? false);
  const ids = (answer: { sessions: { id: string }[] }) => answer.sessions.map(s => s.id);

  const rowsA = [
    { id: 'thread-1', title: 'Fix the build', cwd },
    { id: 'thread-2', title: 'fix  the BUILD', cwd },
    { id: 'thread-3', title: 'Write docs', cwd },
    // A peer company's worker home is never offered.
    { id: 'peer-home', title: 'Peer worker', cwd: join(peer.context.homesDir, 'S-3-worker') },
  ];

  // Cold: nothing listed yet, so the answer is empty and reports the refresh it started.
  assert.deepEqual(await cached({ refresh: true }), { sessions: [], refreshing: true });
  assert.equal(calls, 1);
  // Polls, searches and further refresh requests share the running refresh.
  assert.deepEqual(await cached(), { sessions: [], refreshing: true });
  assert.deepEqual(await cached({ q: 'docs' }), { sessions: [], refreshing: true });
  assert.deepEqual(await cached({ refresh: true }), { sessions: [], refreshing: true });
  assert.equal(calls, 1, 'one native listing serves concurrent opens, polls and searches');
  await release(rowsA);
  assert.deepEqual(ids(await cached()), ['thread-1', 'thread-2', 'thread-3']);
  assert.equal((await cached()).refreshing, false);
  assert.deepEqual(ids(await cached({ group: true })), ['thread-1', 'thread-3'], 'title grouping applies to cached rows');
  assert.deepEqual(ids(await cached({ q: 'DOCS', group: true })), ['thread-3'], 'search returns individual sessions');
  assert.equal(calls, 1, 'warm polls and searches do not list again');
  console.log('PASS cold open lists once in the background; polls and searches share it');

  // Warm: an open answers from the snapshot at once while the new listing runs.
  let started = performance.now();
  const warm = await cached({ refresh: true, group: true });
  const warmMs = performance.now() - started;
  assert.deepEqual(ids(warm), ['thread-1', 'thread-3']);
  assert.equal(warm.refreshing, true);
  assert.equal(calls, 2);
  assert.ok(warmMs < 250, `warm answer took ${warmMs.toFixed(1)} ms`);
  await release([...rowsA, { id: 'thread-4', title: 'New thread', cwd }]);
  assert.deepEqual(ids(await cached({ q: 'new' })), ['thread-4']);
  console.log(`PASS warm open answers from the snapshot in ${warmMs.toFixed(1)} ms and picks up refreshed rows`);

  // Failure: cached choices stay; the error is reported once the refresh has finished, and cleared by the next one.
  await cached({ refresh: true });
  assert.equal((await cached()).refresh_error, undefined, 'no error while the refresh runs');
  await fail('app-server exited at C:\\private\\folder');
  assert.equal((await cached()).refreshing, true, 'a failed attempt is retried within the same refresh');
  assert.equal((await cached()).refresh_error, undefined);
  await fail('app-server exited at C:\\private\\folder');
  const failed = await cached();
  assert.deepEqual(ids(failed), ['thread-1', 'thread-2', 'thread-3', 'thread-4']);
  assert.equal(failed.refreshing, false);
  assert.match(failed.refresh_error!, /Could not list sessions/);
  assert.doesNotMatch(failed.refresh_error!, /app-server exited/, 'internal failure text is not echoed');
  assert.deepEqual(logged.splice(0).map(line => line.replace(h.context.id, 'company').replace(/\d+ ms/, 'N ms')), [
    '[session-import] company/codex: Codex listing attempt 1 of 2 failed after N ms (Error); retrying',
    '[session-import] company/codex: Codex listing attempt 2 of 2 failed after N ms (Error); giving up',
  ], 'diagnostics carry no failure text');
  const callsAfterFailure = calls;
  await cached();
  assert.equal(calls, callsAfterFailure, 'a poll after a failure does not retry by itself');
  const retry = await cached({ refresh: true });
  assert.equal(retry.refreshing, true);
  assert.equal(retry.refresh_error, undefined, 'a new refresh clears the old error');
  await release(rowsA);
  console.log('PASS refresh failure keeps cached choices and reports a short error until the next refresh');

  // Eligibility is applied to every answer from current company data, not stored with the snapshot.
  h.setAccountDisabled(manager.id, 'codex', true, 'retired for the fixture');
  await assert.rejects(cached(), /runnable account/);
  h.setAccountDisabled(manager.id, 'codex', false);
  h.importWorker({ by: manager.id, position: 'pool', handle: 'taken', name: 'Taken', account: 'codex', source: 'thread-2',
    model: 'gpt-fixture', effort: null, profile: nativeSessionProfile(h.account('codex')), cwd: null });
  const callsBefore = calls;
  assert.deepEqual(ids(await cached()), ['thread-1', 'thread-3']);
  assert.equal(calls, callsBefore);
  await assert.rejects(cached({ by: agent.id }), /human manager/);
  assert.deepEqual(ids(await cached()), ['thread-1', 'thread-3']);
  // A mounted peer company that takes a cached session hides it from the next answer too.
  peer.importWorker({ by: peerOwner.id, position: 'pool', handle: 'peer-taken', name: 'Peer taken', account: 'codex',
    source: 'thread-3', model: 'gpt-fixture', effort: null, profile: nativeSessionProfile(peer.account('codex')), cwd: null });
  assert.deepEqual(ids(await cached()), ['thread-1']);
  assert.deepEqual(ids(await cached({ q: 'peer' })), [], 'peer worker homes stay hidden');
  assert.equal(calls, callsBefore);
  console.log('PASS each answer applies current ownership (including peer companies), caller and account eligibility');

  // A profile that changes during a refresh and is restored before the next answer keeps its earlier rows,
  // and the rows read while it was changed are rejected.
  const goodProfile = nativeSessionProfile(h.account('codex'));
  await cached({ refresh: true });
  renameSync(codexHome, codexHome + '-away');
  mkdirSync(codexHome);
  await release([{ id: 'read-while-changed', title: 'Changed profile', cwd }]);
  rmSync(codexHome, { recursive: true });
  renameSync(codexHome + '-away', codexHome);
  assert.equal(nativeSessionProfile(h.account('codex')), goodProfile);
  const restored = await cached();
  assert.deepEqual(ids(restored), ['thread-1']);
  assert.equal(restored.refreshing, false);
  assert.match(restored.refresh_error!, /profile changed/);
  console.log('PASS a refresh that finishes under a changed profile is rejected; the restored profile keeps its rows');

  // A replaced profile starts cold. A listing of the old profile that finishes later is discarded.
  await cached({ refresh: true });
  const oldProfile = nativeSessionProfile(h.account('codex'));
  renameSync(codexHome, codexHome + '-old');
  mkdirSync(codexHome);
  assert.notEqual(nativeSessionProfile(h.account('codex')), oldProfile);
  const switched = await cached();
  assert.deepEqual(switched, { sessions: [], refreshing: true }, 'old rows are not shown for the new profile');
  assert.equal(pending.length, 2);
  await release([{ id: 'stale-thread', title: 'Old profile', cwd }]);
  assert.deepEqual(await cached(), { sessions: [], refreshing: true });
  await release([{ id: 'thread-b', title: 'New profile', cwd }]);
  assert.deepEqual(ids(await cached()), ['thread-b']);
  // A profile that changes while its own listing runs keeps nothing from that listing.
  await cached({ refresh: true });
  renameSync(codexHome, codexHome + '-older');
  mkdirSync(codexHome);
  const raced = await cached();
  assert.deepEqual(raced, { sessions: [], refreshing: true });
  pending.shift()!.resolve([{ id: 'raced-thread', title: 'Raced', cwd }]);
  await settle();
  await release([{ id: 'thread-c', title: 'Newest profile', cwd }]);
  assert.deepEqual(ids(await cached()), ['thread-c']);
  console.log('PASS a profile change starts cold and discards listings from the previous profile');

  // Other runtimes keep listing directly, wrapped in the same shape.
  assert.deepEqual(await imports.cachedList(h, manager.id, 'claude', '', false, true),
    { sessions: (await imports.list(h, manager.id, 'claude')), refreshing: false });
  console.log('PASS other runtimes answer directly with refreshing false');

  // A first refresh that fails leaves an empty list with a finished error, does not retry by itself, and an explicit
  // refresh clears the error and tries again.
  const cold = (refresh = false) => imports.cachedList(h, manager.id, 'cold', '', false, refresh);
  assert.equal(pending.length, 0);
  assert.deepEqual(await cold(), { sessions: [], refreshing: true });
  const coldCalls = calls;
  await fail('app-server exited');
  assert.equal(calls, coldCalls + 1, 'the first refresh retries once by itself');
  await fail('app-server exited');
  const coldFailed = await cold();
  assert.deepEqual({ ...coldFailed, refresh_error: undefined }, { sessions: [], refreshing: false, refresh_error: undefined });
  assert.match(coldFailed.refresh_error!, /Could not list sessions/);
  assert.equal((await cold()).refresh_error, coldFailed.refresh_error);
  assert.equal(calls, coldCalls + 1, 'polls after an exhausted first refresh do not retry');
  assert.deepEqual(await cold(true), { sessions: [], refreshing: true });
  assert.equal(calls, coldCalls + 2);
  await release([{ id: 'cold-thread', title: 'Cold', cwd }]);
  assert.deepEqual(ids(await cold()), ['cold-thread']);
  assert.equal((await cold()).refresh_error, undefined);
  logged.length = 0;
  console.log('PASS an exhausted first refresh reports an empty list and a finished error until an explicit retry');

  // Import checks a fresh native listing, not the snapshot.
  const [picked] = (await cached()).sessions;
  gated = false;
  native = [{ ...picked, cwd: join(root, 'moved') }];
  mkdirSync(join(root, 'moved'));
  const fresh = calls;
  await assert.rejects(imports.import(h, manager.id, { position: 'pool', name: 'Moved', handle: 'moved', account: 'codex',
    id: picked.id, profile: picked.profile, cwd: picked.cwd, launch: picked.launch, confirmed: true }), /changed/);
  assert.equal(calls, fresh + 1, 'import listed the profile again');
  native = [];
  await assert.rejects(imports.import(h, manager.id, { position: 'pool', name: 'Gone', handle: 'gone', account: 'codex',
    id: picked.id, profile: picked.profile, cwd: picked.cwd, launch: picked.launch, confirmed: true }), /changed/);
  assert.deepEqual(ids(await cached()), ['thread-c'], 'the cached row stays listed until a refresh');
  console.log('PASS import validates the selected session against a fresh listing');

  // HTTP: cache=1 returns the object; the legacy call keeps its array.
  gated = true;
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me: manager.handle, port: 0, sessionImports: imports, onListening }); });
  try {
    const get = async (query: string) => {
      const response = await fetch(web.url + '/api/session-import/list?' + query);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    started = performance.now();
    const opened = await get('account=codex&group_titles=1&cache=1&refresh=1');
    const httpMs = performance.now() - started;
    assert.deepEqual({ ids: ids(opened), refreshing: opened.refreshing }, { ids: ['thread-c'], refreshing: true });
    assert.equal((await get('account=codex&q=newest&cache=1')).refreshing, true);
    await release([{ id: 'thread-c', title: 'Newest profile', cwd }, { id: 'thread-d', title: 'Another', cwd }]);
    const polled = await get('account=codex&group_titles=1&cache=1');
    assert.deepEqual({ ids: ids(polled), refreshing: polled.refreshing }, { ids: ['thread-c', 'thread-d'], refreshing: false });
    assert.deepEqual(await get('account=claude&cache=1&refresh=1'), { sessions: await get('account=claude'), refreshing: false });
    gated = false;
    native = [{ id: 'legacy', cwd }];
    assert.deepEqual((await get('account=codex')).map((row: { id: string }) => row.id), ['legacy'], 'legacy calls list directly');
    console.log(`PASS HTTP cache=1 contract; warm open answered in ${httpMs.toFixed(1)} ms with the native listing still pending`);
  } finally { await web.close(); }

  // A real App Server process (the local fixture) under a short deadline. A fault file makes it stall or exit.
  const served: string[] = [];
  const process_ = new SessionImports([peer], nativeSessionList(2_000), join(root, 'unrelated-checkout'), join(root, 'temp'),
    line => served.push(line.replace(h.context.id, 'company').replace(/\d+ ms/g, 'N ms')));
  const appServer = (name: string, fault?: string) => {
    const home = join(root, name);
    mkdirSync(home);
    // 200 threads take two pages of 160.
    writeFileSync(join(home, 'thread-list.json'), JSON.stringify(Array.from({ length: 200 }, (_, i) =>
      ({ id: `${name}-${i}`, name: `Thread ${i}`, cwd, updatedAt: 1_800_000_000 - i }))));
    if (fault) writeFileSync(join(home, 'listing-fault'), fault);
    h.defineAccount({ name, provider: 'codex', kind: 'config_dir', value: home });
    seedModelCatalog(h, name, 'gpt-fixture');
    return home;
  };
  const settled = async (name: string) => {
    for (let i = 0; i < 400; i++) {
      const answer = await process_.cachedList(h, manager.id, name);
      if (!answer.refreshing) return answer;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('the refresh did not finish');
  };

  // Cold start: the first App Server stalls in initialize past the deadline. The same refresh retries and recovers.
  appServer('stalls-once', 'hang initialize once');
  assert.deepEqual(await process_.cachedList(h, manager.id, 'stalls-once', '', false, true), { sessions: [], refreshing: true });
  const recovered = await settled('stalls-once');
  assert.equal(recovered.refresh_error, undefined);
  assert.equal(recovered.sessions.length, 160, 'the picker limit applies to the recovered listing');
  assert.equal(recovered.sessions[0].id, 'stalls-once-0');
  assert.deepEqual(served.splice(0), [
    '[session-import] company/stalls-once: Codex listing attempt 1 of 2 stopped at initialize by deadline after N ms (0 pages, 0 rows read); retrying',
    '[session-import] company/stalls-once: Codex listing recovered on attempt 2 in N ms',
  ]);
  console.log('PASS a cold App Server that misses its deadline is retried once in the same refresh and recovers');

  // A listing that always stalls on its second page gives up after the bounded retry and reports the short error.
  appServer('stalls-always', 'hang page 2');
  await process_.cachedList(h, manager.id, 'stalls-always', '', false, true);
  const exhausted = await settled('stalls-always');
  assert.deepEqual({ ...exhausted, refresh_error: undefined }, { sessions: [], refreshing: false, refresh_error: undefined });
  assert.match(exhausted.refresh_error!, /Could not list sessions/);
  assert.deepEqual(served.splice(0), [1, 2].map(attempt => `[session-import] company/stalls-always: Codex listing attempt ${attempt} of 2 ` +
    `stopped at page 2 by deadline after N ms (1 pages, 160 rows read); ${attempt === 1 ? 'retrying' : 'giving up'}`));
  assert.ok(!served.join('').includes('Thread'), 'diagnostics carry no session data');
  console.log('PASS a listing that keeps failing stops after one retry and logs where each attempt stopped');

  // An App Server that exits is reported as an exit, and recovers the same way.
  appServer('exits-once', 'exit initialize once');
  await process_.cachedList(h, manager.id, 'exits-once', '', false, true);
  assert.equal((await settled('exits-once')).sessions.length, 160);
  assert.match(served.splice(0)[0], /attempt 1 of 2 stopped at initialize by exit after N ms \(0 pages, 0 rows read\); retrying$/);
  console.log('PASS an App Server that exits during startup is retried and recovers');

  // An App Server that ignores termination and answers after the deadline: the attempt still fails at the deadline, the
  // retry starts within it, and the late answer never continues the expired listing.
  const unkillable: InstanceType<typeof CodexServer>[] = [];
  const stubborn = new SessionImports([peer], nativeSessionList(2_000, env => {
    const srv = new CodexServer({ env });
    if (!unkillable.length) { unkillable.push(srv); srv.kill = () => {}; }
    return srv;
  }), join(root, 'unrelated-checkout'), join(root, 'temp'), line => served.push(line.replace(h.context.id, 'company').replace(/\d+ ms/g, 'N ms')));
  const lateHome = appServer('answers-late', 'late initialize once');
  writeFileSync(join(lateHome, 'requests.log'), '');
  try {
    started = performance.now();
    await stubborn.cachedList(h, manager.id, 'answers-late', '', false, true);
    let answer;
    for (let i = 0; i < 400 && (answer = await stubborn.cachedList(h, manager.id, 'answers-late')).refreshing; i++)
      await new Promise(resolve => setTimeout(resolve, 25));
    const lateMs = performance.now() - started;
    assert.equal(answer!.sessions.length, 160);
    assert.ok(lateMs < 2_900, `the retry finished in ${lateMs.toFixed(0)} ms, before the stalled App Server answered`);
    assert.deepEqual(served.splice(0), [
      '[session-import] company/answers-late: Codex listing attempt 1 of 2 stopped at initialize by deadline after N ms (0 pages, 0 rows read); retrying',
      '[session-import] company/answers-late: Codex listing recovered on attempt 2 in N ms',
    ]);
    // Let the stalled App Server answer, then check it was never asked for a page.
    await new Promise(resolve => setTimeout(resolve, 3_500 - lateMs));
    const requests = readFileSync(join(lateHome, 'requests.log'), 'utf8').trim().split('\n').map(line => line.split(' '));
    const first = requests[0][0];
    assert.deepEqual(requests.filter(([pid]) => pid === first).map(([, method]) => method).filter(m => m !== 'initialized'),
      ['initialize'], 'the expired App Server received no listing request');
    assert.ok(requests.some(([pid, method]) => pid !== first && method === 'thread/list'));
    console.log(`PASS an App Server that ignores termination fails at the deadline; the retry recovered in ${lateMs.toFixed(0)} ms`);
  } finally { CodexServer.prototype.kill.call(unkillable[0]); }
} finally {
  h.db.raw.close();
  peer.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
