import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import type { CodexServer } from '../src/accounts.ts';

const root = disposableHome('harness-session-import-');
process.env.HARNESS_HOME = join(root, 'company');
process.env.CLAUDE_CONFIG_DIR = join(root, 'default-claude-profile');
process.env.HARNESS_CODEX_BIN = fileURLToPath(new URL('./fixtures/local-codex-fork.cjs', import.meta.url));
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { CompanyContext } = await import('../src/company.ts');
const { SessionImports, claudeProfile, forkClaudeSession } = await import('../src/external-session-import.ts');
const { Host } = await import('../src/host.ts');
const { nativeSessionProfile } = await import('../src/native-session-profile.ts');
const { recordsFor } = await import('../src/records.ts');
const { callTool } = await import('../src/tools.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const h = new Harness(new DB(new CompanyContext(process.env.HARNESS_HOME)));
const other = new Harness(new DB(new CompanyContext(join(root, 'other-company'))));
try {
  const manager = h.hire({ handle: 'owner', kind: 'human' });
  const peerOwner = other.hire({ handle: 'other', kind: 'human' });
  h.definePosition({ slug: 'pool', title: 'Import pool', kind: 'worker', role_prompt: 'Fixture role guidance' });
  h.definePosition({ slug: 'agent-manager', title: 'Agent manager', can_manage: true });
  const agent = h.hire({ handle: 'agent', kind: 'agent', position: 'agent-manager' });
  h.setPeerCompanyHomes([other.context.home]);
  const repo = join(root, 'external-workspace');
  const profile = join(root, 'claude-profile');
  for (const dir of [repo, profile]) mkdirSync(dir);
  const cwd = realpathSync.native(repo);
  const defaultCodexHome = join(root, 'default-codex-profile');
  mkdirSync(defaultCodexHome);
  process.env.CODEX_HOME = defaultCodexHome;
  const model = { codex: 'gpt-fixture', claude: 'claude-fixture' };
  for (const provider of ['codex', 'claude'] as const) {
    const a = h.defineAccount({ name: provider, provider, ...(provider === 'claude' ? { kind: 'config_dir', value: profile } : {}) });
    h.setAccountUsage(a.id, { ok:true, checked_at:new Date().toISOString(), windows:[], default_model:model[provider],
      models:[{id:model[provider],effort_levels:['low','high']}] });
  }
  seedModelCatalog(other, 'claude', model.claude);
  other.definePosition({ slug:'pool', title:'Other pool', kind:'worker' });
  const peer = other.importWorker({ by:peerOwner.id, position:'pool', handle:'peer', name:'Peer session',
    account:'claude', source:'owned-elsewhere', model:model.claude, effort:null, profile:nativeSessionProfile(other.account('claude')), cwd:null });
  assert.ok(peer.session);
  const cancelled = other.importWorker({ by:peerOwner.id, position:'pool', handle:'cancelled', name:'Cancelled import',
    account:'claude', source:'cancelled-import', model:model.claude, effort:null, profile:nativeSessionProfile(other.account('claude')), cwd:null });
  other.closeSession(Number(cancelled.session.slice(2)));
  // A standing role takes an import too. The agent keeps that role and reports through it, not to whoever imported it.
  other.definePosition({ slug:'chief', title:'Chief', can_manage:true });
  other.definePosition({ slug:'lead', title:'Lead', reports_to:'chief', role_prompt:'Fixture lead guidance' });
  const chief = other.hire({ handle:'chief', kind:'agent', position:'chief' });
  for (const [handle, position, reports] of [['lead-one', 'lead', [chief.id]], ['lead-two', 'lead', [chief.id]], ['chief-two', 'chief', []]] as const) {
    const standing = other.importWorker({ by:peerOwner.id, position, handle, name:handle, account:'claude', source:'standing-' + handle,
      model:model.claude, effort:null, profile:nativeSessionProfile(other.account('claude')), cwd:null });
    const who = other.staff(handle), session = other.session(Number(standing.session.slice(2)));
    assert.equal(session.position_id, other.position(position).id);
    assert.equal(who.manager_id, null);
    assert.deepEqual(other.managersOf(who).map(m => m.id), reports);
    if (position === 'lead') assert.match(session.prompt!, new RegExp(`imported into Headcount as @${handle}, as Lead, reporting to @chief\\.`));
    else assert.match(session.prompt!, /as @chief-two, as Chief\. /);
  }
  assert.deepEqual(other.occupants(other.position('lead').id).map(s => s.handle), ['lead-one', 'lead-two'], 'importing adds to a role that is already held');

  const source = { codex: randomUUID(), claude: randomUUID() }, switchSource = randomUUID();
  process.env.FIXTURE_PAGINATED_SOURCE = source.codex;
  const forks: Partial<Record<'claude' | 'codex', string>> = {};
  const records = recordsFor(h.context);
  const projectPath = join(profile, 'projects', records.claudeProjectDir(cwd));
  mkdirSync(projectPath, { recursive:true });
  const sourceFile = join(projectPath, source.claude + '.jsonl');
  const original = JSON.stringify({type:'user',uuid:randomUUID(),parentUuid:null,isSidechain:false,sessionId:source.claude,cwd,
    timestamp:new Date().toISOString(),message:{role:'user',content:'Preserved native history'}}) + '\n';
  const header = JSON.stringify({ type:'file-history-snapshot', snapshot:{ padding:'x'.repeat(72 * 1024) } }) + '\n';
  const title = JSON.stringify({ type:'custom-title', customTitle:'Recovered session', sessionId:source.claude }) + '\n';
  const assistant = JSON.stringify({ type:'assistant', uuid:randomUUID(), parentUuid:JSON.parse(original).uuid,
    isSidechain:false, sessionId:source.claude, cwd, timestamp:new Date().toISOString(), effort:'high',
    message:{ role:'assistant', content:[], model:model.claude } }) + '\n';
  const sourceTranscript = title + header + original + assistant;
  writeFileSync(sourceFile, sourceTranscript);
  writeFileSync(join(projectPath, switchSource + '.jsonl'), original.replaceAll(source.claude, switchSource));
  const subdir = join(projectPath, source.claude, 'subagents');
  mkdirSync(subdir, { recursive:true });
  writeFileSync(join(subdir, 'agent-fixture.jsonl'), original.replace('Preserved native history', 'Preserved subagent history'));
  const escapedDir = join(root, 'outside-profile');
  mkdirSync(escapedDir);
  const outsideId = randomUUID();
  writeFileSync(join(escapedDir, outsideId + '.jsonl'), sourceTranscript.replaceAll(source.claude, outsideId));
  symlinkSync(escapedDir, join(profile, 'projects', 'aliased-project'), 'junction');
  const profileEnv = { ...process.env, CLAUDE_CONFIG_DIR:profile };
  const raw = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import { listSessions } from "@anthropic-ai/claude-agent-sdk"; console.log(JSON.stringify(await listSessions()));'],
    { cwd:join(import.meta.dirname, '..'), env:profileEnv, encoding:'utf8' });
  assert.equal(raw.status, 0, raw.stderr);
  const sdkRow = JSON.parse(raw.stdout).find((row: { sessionId:string }) => row.sessionId === source.claude);
  assert.ok(sdkRow);
  assert.equal(sdkRow.cwd, undefined, 'the long transcript must exercise tail recovery');
  const listed = await claudeProfile(profileEnv, ['list']) as {
    id:string; title?:string; cwd?:string; model?:string; effort?:string; updated?:number;
  }[];
  const recovered = listed.find(row => row.id === source.claude);
  assert.deepEqual(recovered && { ...recovered, updated:undefined },
    { id:source.claude, title:'Recovered session', cwd, model:model.claude, effort:'high', updated:undefined });
  assert.ok(!listed.some(row => row.id === outsideId));
  assert.ok(!JSON.stringify(listed).includes('Preserved native history'));
  const temp = join(root, 'temporary-workspaces');
  mkdirSync(temp);
  const generationFailures = { 'generations-mismatch':/source rollout is unavailable/, 'generations-mid-line':/ends inside a rollout entry/,
    'generations-truncated':/history is truncated/, 'generations-ordinal':/does not match its history boundary/,
    'generations-corrupt':/could not be decompressed/ };
  const generationIds = ['generations', 'generations-ancestor', ...Object.keys(generationFailures)];
  let requests = 0;
  const fixtureSessions: ConstructorParameters<typeof SessionImports>[1] = async (_h, a) => {
    requests++;
    return [
      a.provider === 'claude' ? recovered! : { id:source.codex, title:'Found session', cwd, model:model.codex, effort:'high' },
      ...(a.provider === 'codex' ? ['fork-fails', 'empty-history', 'broken-history', 'large-history', 'compacted-history', 'legacy-no-newline', 'slow-fork', ...generationIds].map(id => ({ id, cwd })) : [{ id: switchSource, cwd, model: model.claude }]),
      { id: forks[a.provider as 'codex' | 'claude'], cwd },
      { id: 'service-owned', cwd: join(h.context.homesDir, 'S-9-sample') },
      { id: 'peer-owned', cwd: join(other.context.homesDir, 'S-5-sample') },
      { id: 'owned-elsewhere', cwd },
      { id: 'protected', cwd: h.context.home },
      { id: 'cancelled-import', cwd },
    ];
  };
  const imports = new SessionImports([h, other], fixtureSessions, join(root, 'unrelated-checkout'), temp);
  // Removing the decoded history removes it, then fails, as a sharing violation or permission error could.
  const cleanupFailures: string[] = [];
  class FailingCleanup extends SessionImports {
    protected override removeSpool(path: string) {
      super.removeSpool(path);
      cleanupFailures.push(path);
      throw new Error('Simulated cleanup failure');
    }
  }
  const failingCleanup = new FailingCleanup([h, other], fixtureSessions, join(root, 'unrelated-checkout'), temp);
  const reservations = (instance: InstanceType<typeof SessionImports>) => (instance as unknown as { importing: Set<string> }).importing.size;
  await assert.rejects(imports.list(h, agent.id, 'claude'), /human manager/);
  await assert.rejects(imports.import(h, agent.id, {}), /human manager/);
  assert.equal(requests, 0);
  const rows = await imports.list(h, manager.id, 'claude');
  assert.deepEqual(rows.map(s=>[s.id,s.launch]), [[source.claude,'original'],[switchSource,'original'],['protected','unavailable'],['cancelled-import','original']]);
  const noisy = new SessionImports([h, other], async () => [
    ...Array.from({length:170}, (_, i) => ({ id:`dead-${i}`, cwd:join(root, 'deleted-workspace') })),
    { id:'owned-elsewhere', cwd },
    { id:'temporary', cwd:temp },
    { id:'worker-home', cwd:join(other.context.homesDir, 'S-12-worker') },
    ...Array.from({length:160}, (_, i) => ({ id:`repeat-${i}`, title:'Recurring session', cwd })),
    recovered!,
  ], join(root, 'unrelated-checkout'), temp);
  const normal = await noisy.list(h, manager.id, 'claude');
  assert.equal(normal.length, 160);
  assert.ok(normal.every(row => row.title === 'Recurring session'));
  assert.deepEqual((await noisy.list(h, manager.id, 'claude', 'rEcOVERed')).map(row => row.id), [source.claude]);
  assert.deepEqual((await noisy.list(h, manager.id, 'claude', source.claude)).map(row => row.id), [source.claude]);

  writeFileSync(join(defaultCodexHome, 'thread-list.json'), JSON.stringify([
    ...Array.from({length:161}, (_, i) => ({ id:`worker-home-${i}`, cwd:join(other.context.homesDir, `S-${i}-worker`) })),
    ...Array.from({length:160}, (_, i) => ({ id:`external-${i}`, name:'External session', cwd })),
    { id:'older-codex-thread', name:'Older Codex session', cwd },
  ]));
  const nativeImports = new SessionImports([h, other]);
  const codexRows = await nativeImports.list(h, manager.id, 'codex');
  assert.deepEqual(codexRows.map(row => row.id), Array.from({length:160}, (_, i) => `external-${i}`));
  const grouped = await nativeImports.list(h, manager.id, 'codex', '', true);
  assert.deepEqual(grouped.map(row => row.id), ['external-0', 'older-codex-thread']);
  const matches = await nativeImports.list(h, manager.id, 'codex', 'External session', true);
  assert.deepEqual(matches.map(row => row.id), codexRows.map(row => row.id));
  const olderMatch = await nativeImports.list(h, manager.id, 'codex', 'older-codex-thread');
  assert.deepEqual(olderMatch.map(row => row.id), ['older-codex-thread']);
  console.log('PASS Codex cursor pagination, eligibility filtering, and search past the picker limit');

  const codexPick = { position:'pool', name:'Failed import', handle:'failed-import', account:'codex', launch:'original', cwd,
    profile: nativeSessionProfile(h.account('codex')), confirmed:true };
  const assertNoWorker = () => {
    assert.throws(() => h.staff('failed-import'), /No such staff member/);
    assert.deepEqual(h.listSessions(), []);
    if (existsSync(records.RECORDS_DIR))
      assert.deepEqual(readdirSync(records.RECORDS_DIR, { recursive: true }).filter(name => name !== '.imports'), []);
    assert.equal(existsSync(h.context.homesDir), false);
  };

  {
    // Import validates the chosen thread with a point lookup. `fork-fails` passes validation and then stops at the fork,
    // so reaching "could not fork" proves the thread was accepted without publishing a worker.
    const listFile = join(defaultCodexHome, 'thread-list.json'), log = join(defaultCodexHome, 'thread-list.log');
    const filterFile = join(defaultCodexHome, 'thread-filter');
    const listing = readFileSync(listFile, 'utf8');
    writeFileSync(listFile, JSON.stringify([
      ...Array.from({length:161}, (_, i) => ({ id:`worker-home-${i}`, cwd:join(other.context.homesDir, `S-${i}-worker`) })),
      ...Array.from({length:100}, (_, i) => ({ id:`external-${i}`, name:'External session', cwd })),
      { id:'fork-fails', name:'Selected session', cwd },
      { id:'archived-thread', cwd, archived:true },
      ...Array.from({length:100}, (_, i) => ({ id:`later-${i}`, cwd })),
    ]));
    const pick = { position:'pool', name:'Looked up', handle:'looked-up', account:'codex', launch:'original', cwd,
      profile:nativeSessionProfile(h.account('codex')), confirmed:true };
    const lookups = async (id: string, expected: RegExp) => {
      rmSync(log, { force:true });
      await assert.rejects(nativeImports.import(h, manager.id, { ...pick, id }), expected);
      assertNoWorker();
      return readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    };
    const point = { limit:2, sortKey:'updated_at', archived:false, includedThreadIds:['fork-fails'] };
    const fullPages = (n: number) => Array.from({length:n}, (_, i) => ({ limit:160, sortKey:'updated_at', archived:false,
      ...(i ? { cursor:String(i * 160) } : {}) }));
    try {
      assert.deepEqual(await lookups('fork-fails', /could not fork/i), [point], 'an exact hit reads one filtered page');
      for (const id of ['archived-thread', 'missing-thread']) {
        const requests = await lookups(id, /changed.*reload/i);
        assert.deepEqual(requests[0].includedThreadIds, [id]);
        assert.equal(requests.length, 4, 'an empty point answer is confirmed with the bounded scan before it is reported gone');
      }
      // The point result is still subject to every listing check.
      await assert.rejects(nativeImports.import(h, manager.id, { ...pick, id:'fork-fails', cwd:root }), /changed.*reload/i);
      await assert.rejects(nativeImports.import(h, manager.id, { ...pick, id:'worker-home-3' }), /changed.*reload/i);
      await assert.rejects(nativeImports.import(h, manager.id, { ...pick, id:'fork-fails', launch:'home' }), /changed.*reload/i);
      for (const mode of ['ignore', 'reject', 'cursor', 'duplicate', 'no-cursor']) {
        writeFileSync(filterFile, mode);
        // The fallback stops at the page that holds the thread rather than reading the whole window.
        assert.deepEqual(await lookups('fork-fails', /could not fork/i), [point, ...fullPages(2)], `a ${mode} filter falls back`);
        // Unrelated rows from an ignored filter never stand in for the chosen thread.
        assert.equal((await lookups('worker-home-0', /changed.*reload/i)).length, 2);
        assert.equal((await lookups('missing-thread', /changed.*reload/i)).length, 4);
      }
      rmSync(filterFile);

      // A profile changed before or during the lookup refuses the import.
      await assert.rejects(nativeImports.import(h, manager.id, { ...pick, id:'fork-fails', profile:'0'.repeat(64) }), /profile changed/i);
      writeFileSync(join(defaultCodexHome, 'hold-lookup'), '');
      const held = assert.rejects(nativeImports.import(h, manager.id, { ...pick, id:'fork-fails' }), /profile changed/i);
      try {
        const until = Date.now() + 5_000;
        while (!existsSync(join(defaultCodexHome, 'lookup-started'))) {
          assert.ok(Date.now() < until, 'lookup did not start');
          await delay(10);
        }
        process.env.CODEX_HOME = join(root, 'replacement-codex-profile');
      } finally {
        writeFileSync(join(defaultCodexHome, 'release-lookup'), '');
        try { await held; } finally { process.env.CODEX_HOME = defaultCodexHome; }
      }
      assertNoWorker();
      // The lookup reads the profile the account resolves to now: another profile without the thread reports it gone.
      const replacement = join(root, 'lookup-replacement-codex-profile');
      mkdirSync(replacement);
      writeFileSync(join(replacement, 'thread-list.json'), '[]');
      process.env.CODEX_HOME = replacement;
      try {
        await assert.rejects(nativeImports.import(h, manager.id, { ...pick, id:'fork-fails',
          profile:nativeSessionProfile(h.account('codex')) }), /changed.*reload/i);
      } finally { process.env.CODEX_HOME = defaultCodexHome; }
      assertNoWorker();
    } finally {
      for (const file of ['thread-filter', 'thread-list.log', 'hold-lookup', 'lookup-started', 'release-lookup'])
        rmSync(join(defaultCodexHome, file), { force:true });
      writeFileSync(listFile, listing);
    }
    console.log('PASS Codex import validates the selected thread with a point lookup and a bounded fallback');
  }
  await assert.rejects(imports.import(h, manager.id, { ...codexPick, id:'fork-fails' }), /could not fork/i);
  assertNoWorker();
  await assert.rejects(imports.import(h, manager.id, { ...codexPick, id:'empty-history' }), /history could not be read/i);
  assertNoWorker();
  await assert.rejects(imports.import(h, manager.id, { ...codexPick, id:'broken-history' }), /ends inside a rollout entry/);
  assertNoWorker();
  await assert.rejects(imports.import(h, manager.id, { ...codexPick, id:'compacted-history' }), /conversation history could not be read/);
  assertNoWorker();
  const spools = () => readdirSync(tmpdir()).filter(name => name.startsWith('headcount-codex-import-')).length;
  const spooled = spools();
  for (const [id, failure] of Object.entries(generationFailures)) {
    await assert.rejects(imports.import(h, manager.id, { ...codexPick, id }), failure);
    assertNoWorker();
  }
  assert.equal(spools(), spooled, 'a failed import removes its decoded generations');
  // A cleanup failure keeps the original error and releases the source, so a retry reaches the same error again.
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(failingCleanup.import(h, manager.id, { ...codexPick, id:'generations-mid-line' }), /ends inside a rollout entry/);
  assert.equal(cleanupFailures.length, 2);
  assert.equal(reservations(failingCleanup), 0);
  assertNoWorker();
  console.log('PASS Codex generations with mismatched identities, invalid boundaries or corrupt compression import nothing');

  // A pending fork publishes nothing. Another company can't reserve the same source while it is in flight.
  seedModelCatalog(other, 'codex', model.codex);
  const inFlight = assert.rejects(imports.import(h, manager.id, { ...codexPick, id:'slow-fork' }), /profile changed.*reimport/i);
  try {
    const until = Date.now() + 5_000;
    while (!existsSync(join(defaultCodexHome, 'fork-started'))) {
      assert.ok(Date.now() < until, 'fork did not start');
      await delay(10);
    }
    assertNoWorker();
    await assert.rejects(imports.import(other, peerOwner.id, { ...codexPick, id:'slow-fork',
      profile: nativeSessionProfile(other.account('codex')) }), /already being imported/i);
    process.env.CODEX_HOME = join(root, 'replacement-codex-profile');
  } finally {
    writeFileSync(join(defaultCodexHome, 'finish-fork'), '');
    try { await inFlight; } finally { process.env.CODEX_HOME = defaultCodexHome; }
  }
  assertNoWorker();

  for (const provider of ['codex', 'claude'] as const) {
    const initialAccount = h.account(provider);
    const originalRow = (await imports.list(h, manager.id, provider)).find(row => row.id === source[provider])!;
    const pick = {position:'pool',name:`Imported ${provider}`,handle:`imported-${provider}`,account:provider,id:source[provider],
      profile:originalRow.profile,cwd,launch:'original',confirmed:true};
    const replacement = join(root, provider + '-replacement');
    const changeProfile = () => h.defineAccount({name:provider,kind:'config_dir',value:replacement});
    const restoreProfile = () => {
      h.defineAccount({name:provider,kind:initialAccount.kind,value:initialAccount.value});
      h.setAccountUsage(initialAccount.id, JSON.parse(initialAccount.usage_json!));
    };
    assert.equal(changeProfile().id, initialAccount.id, 'editing the profile retains the account ID');
    await assert.rejects(imports.import(h, manager.id, pick), /profile changed.*reimport/i);
    restoreProfile();
    await assert.rejects(imports.import(h, manager.id, {...pick,cwd:root}), /changed/);
    const result = await imports.import(h, manager.id, pick), worker = h.staff(result.worker.slice(1)), sid = Number(result.session.slice(2));
    await assert.rejects(imports.import(h, manager.id, {...pick,name:'Duplicate',handle:'duplicate'}), /changed/);
    assert.deepEqual(h.additionalWorkdirs(manager.id,'worker',worker.id).configured,[cwd]);
    assert.equal(h.session(sid).model,model[provider]);
    assert.equal(h.session(sid).effort,'high');
    const fork = h.session(sid).sdk_session_id!;
    assert.ok(fork && fork !== source[provider]);
    forks[provider] = fork;
    assert.equal(h.session(sid).import_pending,0);
    assert.equal(h.session(sid).turns,0);
    assert.equal(h.session(sid).home_dir,null);
    assert.match(callTool({ h, staffId: manager.id }, 'record_read', { session: result.session }),
      provider === 'codex' ? /Preserved native answer/ : /Preserved native history/);
    const sessions = h.db.all<{ id: number; status: string; sdk_session_id: string | null }>(
      'SELECT id,status,sdk_session_id FROM sessions WHERE staff_id=? ORDER BY id', worker.id);
    if (provider === 'codex') {
      const inherited = [
        { role:'user', kind:'text', text:'Preserved native history 🧪' },
        { role:'assistant', kind:'text', text:'Preserved ancestor 1' },
        { role:'assistant', kind:'text', text:'Preserved native answer' },
      ];
      assert.deepEqual(sessions.map(s => s.status), ['done', 'done', 'queued']);
      assert.deepEqual(sessions.map(s => s.sdk_session_id), [null, null, fork]);
      // Only the fork Headcount created is owned, bound to the profile the import verified; the source and its ancestors are not.
      assert.deepEqual(h.db.all('SELECT thread_id, session_id, account_id, profile, archive FROM native_threads WHERE staff_id=?', worker.id).map(r => ({ ...r })),
        [{ thread_id:fork, session_id:sid, account_id:initialAccount.id, profile:originalRow.profile, archive:null }]);
      assert.deepEqual(records.recordView(sessions[0].id), [inherited[0]]);
      assert.deepEqual(records.recordView(sessions[1].id), [inherited[1]]);
      assert.deepEqual(records.recordView(sid), [inherited[2]]);
      assert.deepEqual(records.history(sid, fork, { ancestors:true }), inherited);
      const rollout = join(defaultCodexHome, 'sessions', 'rollout-' + fork + '.jsonl');
      const newEntry = { type:'response_item', ordinal:1,
        payload:{ type:'message', role:'user', content:[{ type:'input_text', text:'New fork message' }] } };
      appendFileSync(rollout, JSON.stringify(newEntry) + '\n');
      records.forgetRecord(sid);
      assert.equal(records.captureSession(h.session(sid), defaultCodexHome, rollout).added, 1);
      assert.deepEqual(records.history(sid, fork), [inherited[2], { role:'user', kind:'text', text:'New fork message' }]);
      assert.equal(records.captureSession(h.session(sid), defaultCodexHome, rollout).added, 0);
    } else assert.deepEqual(sessions.map(s => s.id), [sid]);
    assert.equal(sessions.at(-1)?.id, sid);
    assert.ok(!(await imports.list(other, peerOwner.id, provider)).some(row => row.id === fork || row.id === source[provider]));
    let prompts = 0, runtimeStarts = 0, activeSid = sid, native = fork;
    let legacySource: string | undefined;
    let loseNativeFork = false, archived = false, denyUnarchive = false, unarchives = 0;
    let recoveryInputs = 0, archiveRefusals = 0;
    let changeProfileDuringResume = false, denyResumeAfterUnarchive = false;
    const restoredItems: unknown[] = [];
    const host = new Host(h,{codexSandbox:'confined',debounceMs:0,log:()=>{},backends:{
      forkClaude: async (env, source, dir) => {
        assert.ok(legacySource, 'the first turn of an eager import must resume its fork');
        assert.equal(source, legacySource);
        assert.equal(dir, cwd);
        native = await forkClaudeSession(env, source, dir);
        return native;
      },
      query: (({options,prompt}:any)=>(async function*(){
        runtimeStarts++;
        prompts++;
        assert.equal(options.cwd,cwd);
        assert.equal(options.resume,native);
        assert.equal(options.effort,'high');
        assert.ok(options.additionalDirectories.includes(h.session(activeSid).home_dir));
        assert.ok(options.mcpServers.harness);
        assert.match(options.systemPrompt.append,/Fixture role guidance/);
        const entries = await options.sessionStore.load({sessionId:native});
        assert.match(JSON.stringify(entries), /Preserved native history/);
        assert.ok(entries.some((entry: { sessionId?: string }) => entry.sessionId === native));
        if (!legacySource) {
          const sub = await options.sessionStore.load({ sessionId:native, subpath:'subagents/agent-fixture' });
          assert.match(JSON.stringify(sub), /Preserved subagent history/);
          assert.equal(sub[0].sessionId, native);
        }
        const input=(await prompt[Symbol.asyncIterator]().next()).value;
        if(prompts===1 || legacySource) assert.match(input.message.content,/imported into Headcount.*rest_note/s);
        yield {type:'system',subtype:'init',model:model.claude,session_id:native};
        yield {...input,isReplay:true};
        yield {type:'result',subtype:'success',is_error:false,result:'',user_message_uuids:[input.uuid]};
      })()) as any,
      codex: ()=>{
        runtimeStarts++;
        let exit!:()=>void;
        let unarchivedOnServer = false;
        const srv = {stderr:'',async init(){},onNotify:(_method:string,_params:object)=>{},
          exited:new Promise<void>(resolve=>{exit=resolve}),kill(){exit();},
          async request(method:string,params:any){
            if(method==='thread/fork'||method==='thread/resume'){
              assert.equal(params.cwd,cwd);
              assert.match(params.developerInstructions,/Fixture role guidance/);
              if (method === 'thread/fork') {
                assert.ok(legacySource, 'the first turn of an eager import must resume its fork');
                assert.equal(params.threadId,legacySource);
                native = randomUUID();
                const path = join(defaultCodexHome, 'sessions', `rollout-${native}.jsonl`);
                writeFileSync(path, records.codexItems(sid, fork, { ancestors:true }).map(payload => JSON.stringify({ type:'response_item', payload })).join('\n') + '\n');
                return {thread:{id:native,path},model:model.codex};
              }
              assert.equal(params.threadId,native);
              if (loseNativeFork) throw new Error('thread not found');
              if (archived) {
                archiveRefusals++;
                if (changeProfileDuringResume) process.env.CODEX_HOME = replacement;
                throw new Error(`thread/resume: session ${native} is archived. Run codex unarchive first.`);
              }
              if (unarchivedOnServer && denyResumeAfterUnarchive) throw new Error('Fixture refuses the second resume');
              return {thread:{id:native},model:model.codex};
            }
            if (method === 'thread/unarchive') {
              assert.equal(params.threadId, fork);
              assert.equal(archived, true);
              unarchives++;
              if (denyUnarchive) throw new Error('Fixture denies unarchive');
              archived = false;
              unarchivedOnServer = true;
              return { thread:{ id:fork } };
            }
            if (method === 'thread/start') {
              assert.equal(loseNativeFork, true);
              native = 'restored-import';
              return { thread:{ id:native }, model:model.codex };
            }
            if (method === 'thread/inject_items') restoredItems.push(...params.items);
            if(method==='turn/start'){
              prompts++;
              assert.equal(params.effort,'high');
              if (params.input[0].text.includes('Resume the archived fork once')) {
                assert.equal(params.threadId, fork);
                recoveryInputs++;
              }
              assert.ok(params.sandboxPolicy.writableRoots.includes(h.session(activeSid).home_dir));
              assert.ok(params.sandboxPolicy.writableRoots.includes(cwd));
              if(prompts===1 || legacySource) assert.match(params.input[0].text,/imported into Headcount.*rest_note/s);
              setImmediate(()=>srv.onNotify('turn/completed',{threadId:native,turn:{id:'turn',status:'completed'}}));
              return {turn:{id:'turn'}};
            }
            return {};
          }};
        return srv as unknown as CodexServer;
      },
    }});
    assert.equal(h.session(sid).import_profile, originalRow.profile);
    changeProfile();
    await host.runTurn(sid);
    assert.equal(runtimeStarts, 0, 'an account profile change is refused before opening the replacement runtime');
    assert.equal(h.session(sid).status, 'queued');
    assert.equal(h.session(sid).sdk_session_id, fork);
    assert.match(h.staff(worker.id).start_error!, /profile changed.*switch/i);
    restoreProfile();
    if (provider === 'codex') {
      process.env.CODEX_HOME = replacement;
      try {
        await host.runTurn(sid);
        assert.equal(runtimeStarts, 0, 'the default account still pins the resolved CODEX_HOME');
        assert.match(h.staff(worker.id).start_error!, /profile changed.*switch/i);
      } finally {
        process.env.CODEX_HOME = defaultCodexHome;
      }
    }
    await host.runTurn(sid);
    assert.equal(h.session(sid).error,null);
    assert.equal(h.session(sid).sdk_session_id,fork);
    assert.equal(h.session(sid).import_pending,0);
    if (provider === 'codex') {
      const resetFixtureSession = () => h.db.run(`UPDATE sessions
        SET status='idle', prompt=NULL, error=NULL, ended_at=NULL WHERE id=?`, sid);

      archived = true;
      h.db.run('UPDATE sessions SET import_fork=? WHERE id=?', randomUUID(), sid);
      assert.equal(h.queuePrompt(worker.id, 'Mismatched fork must stay archived'), sid);
      await host.runTurn(sid);
      assert.equal(archiveRefusals, 1);
      assert.equal(unarchives, 0);
      assert.equal(prompts, 1);
      assert.match(h.session(sid).error!, /is archived/);
      h.db.run('UPDATE sessions SET import_fork=? WHERE id=?', fork, sid);
      resetFixtureSession();

      // The profile can change after preflight, while App Server is answering the resume.
      changeProfileDuringResume = true;
      try {
        assert.equal(h.queuePrompt(worker.id, 'Changed profile must stay archived'), sid);
        await host.runTurn(sid);
        assert.equal(archiveRefusals, 2);
        assert.equal(unarchives, 0);
        assert.equal(prompts, 1);
        assert.match(h.session(sid).error!, /profile changed/);
      } finally {
        process.env.CODEX_HOME = defaultCodexHome;
        changeProfileDuringResume = false;
      }
      resetFixtureSession();

      denyResumeAfterUnarchive = true;
      assert.equal(h.queuePrompt(worker.id, 'Failed second resume must never dispatch'), sid);
      await host.runTurn(sid);
      assert.equal(archiveRefusals, 3);
      assert.equal(unarchives, 1);
      assert.equal(prompts, 1);
      assert.equal(h.session(sid).status, 'failed');
      assert.match(h.session(sid).error!, /Fixture refuses the second resume/);
      denyResumeAfterUnarchive = false;
      resetFixtureSession();

      archived = denyUnarchive = true;
      const text = 'Resume the archived fork once';
      const originalHistory = records.history(sid, fork, { ancestors:true });
      assert.equal(h.queuePrompt(worker.id, text), sid);
      await host.runTurn(sid);
      const failed = h.session(sid);
      assert.equal(failed.status, 'failed');
      assert.match(failed.error!, /Could not resume archived Codex fork.*original Codex profile/);
      assert.equal(failed.prompt, null);
      assert.equal(failed.active_prompt, null);
      assert.equal(recoveryInputs, 0);
      assert.equal(prompts, 1);
      assert.equal(unarchives, 2);

      // Rehearse the guarded one-off status correction with a failed imported session.
      const clearFailure = () => h.db.run(`UPDATE sessions
        SET status='idle', error=NULL, ended_at=NULL, updated_at=?
        WHERE id=? AND staff_id=? AND status='failed' AND runtime='codex' AND import_provider='codex'
          AND sdk_session_id=? AND import_fork=? AND account_id=import_account_id
          AND error=? AND prompt IS NULL AND active_prompt IS NULL AND end_requested=0
          AND EXISTS (SELECT 1 FROM staff WHERE id=? AND status='active')
          AND NOT EXISTS (SELECT 1 FROM sessions WHERE staff_id=? AND (id>? OR status IN ('queued','running','idle')))`,
        new Date().toISOString(), sid, worker.id, fork, fork, failed.error, worker.id, worker.id, sid);
      assert.equal(clearFailure().changes, 1);
      assert.equal(clearFailure().changes, 0);
      denyUnarchive = false;
      assert.equal(h.queuePrompt(worker.id, text), sid);
      await host.runTurn(sid);
      assert.equal(h.session(sid).status, 'idle');
      assert.equal(h.session(sid).error, null);
      assert.equal(h.session(sid).sdk_session_id, fork);
      assert.equal(h.session(sid).import_fork, fork);
      assert.equal(recoveryInputs, 1);
      assert.equal(unarchives, 3);
      assert.deepEqual(h.db.all<{ id: number }>('SELECT id FROM sessions WHERE staff_id=? ORDER BY id', worker.id).map(s => s.id), sessions.map(s => s.id));
      assert.deepEqual(records.history(sid, fork, { ancestors:true }), originalHistory);
    }
    loseNativeFork = provider === 'codex';
    assert.equal(h.queuePrompt(worker.id,'Second turn'),sid);
    await host.runTurn(sid);
    assert.equal(h.session(sid).error,null);
    assert.equal(prompts, provider === 'codex' ? 3 : 2);
    if (loseNativeFork) {
      assert.equal(h.session(sid).sdk_session_id, 'restored-import');
      assert.deepEqual(restoredItems, records.codexItems(sid, fork, { strip:true, ancestors:true }));
      assert.equal(restoredItems.length, 4, 'restore includes both ancestors and both messages from the selected session');
    }
    assert.ok(h.session(sid).home_dir!.startsWith(h.context.homesDir));
    for(const file of ['AGENTS.md','package.json']) assert.equal(existsSync(join(cwd,file)),false);
    h.saveAdditionalWorkdirs(manager.id,'worker',worker.id,[],1);
    h.queuePrompt(worker.id,'Third turn');
    await host.runTurn(sid);
    assert.equal(prompts, provider === 'codex' ? 3 : 2);
    assert.match(h.staff(worker.id).start_error!,/personal grant was removed/);
    h.closeSession(sid);

    // A worker imported before eager capture was deployed can still fork when its account is released.
    host['usageDue'] = Infinity;
    host['clockDue'] = Infinity;
    legacySource = randomUUID();
    if (provider === 'claude')
      writeFileSync(join(projectPath, legacySource + '.jsonl'), original.replaceAll(source.claude, legacySource));
    const pending = h.importWorker({ by:manager.id, position:'pool', name:'Pending import', handle:`pending-${provider}`,
      account:provider, model:model[provider], effort:'high', source:legacySource, profile:originalRow.profile, cwd });
    activeSid = Number(pending.session.slice(2));
    try {
      h.pauseAccount(initialAccount.id, '2099-01-01T00:00:00Z', 'limit');
      host.tick();
      assert.equal(h.session(activeSid).status, 'queued');
      assert.equal(h.session(activeSid).import_pending, 1);
      assert.equal(h.session(activeSid).sdk_session_id, null);
      assert.equal(existsSync(records.recordPath(activeSid)), false);
      h.pauseAccount(initialAccount.id, null);
      host.tick();
      const until = Date.now() + 5_000;
      while (h.session(activeSid).turns === 0) {
        assert.ok(Date.now() < until, 'the existing queued import did not finish after its hold cleared');
        await delay(10);
      }
      assert.equal(h.session(activeSid).error, null);
      assert.equal(h.session(activeSid).import_pending, 0);
      assert.equal(h.session(activeSid).sdk_session_id, native);
      assert.equal(prompts, provider === 'codex' ? 4 : 3);
      assert.match(callTool({ h, staffId:manager.id }, 'record_read', { session:pending.session }), /Preserved native history/);
    } finally {
      await host.stop();
    }
  }
  const claude = h.account('claude'), reset = '2099-01-01T00:00:00Z';
  h.pauseAccount(claude.id, reset, 'limit');
  const swapped = await imports.import(h, manager.id, { ...codexPick, account:'claude', id:switchSource,
    name:'Switch before first turn', handle:'switch-first', profile: nativeSessionProfile(claude) });
  const sid = Number(swapped.session.slice(2));
  const sourceFork = h.session(sid).sdk_session_id!;
  const previous = records.history(sid, sourceFork);
  forks.claude = sourceFork;
  assert.match(callTool({ h, staffId: manager.id }, 'record_read', { session: swapped.session }), /Preserved native history/);
  assert.equal(h.session(sid).turns, 0);
  const injected: unknown[] = [];
  const host = new Host(h, { debounceMs:0, codexSandbox:'confined', log:()=>{}, backends:{
    query: (() => { throw new Error('The held Claude account must never start'); }) as any,
    codex: () => {
      let exit!: () => void;
      const srv = { stderr:'', async init(){}, onNotify:(_method:string,_params:object)=>{},
        exited:new Promise<void>(resolve=>{exit=resolve}), kill(){exit();},
        async request(method:string, params:any) {
          if (method === 'thread/start') return { thread:{ id:'switched-thread' }, model:model.codex };
          if (method === 'thread/inject_items') injected.push(...params.items);
          if (method === 'turn/start') {
            assert.match(params.input[0].text, /moved from.*imported into Headcount.*rest_note/s);
            setImmediate(()=>srv.onNotify('turn/completed',{threadId:'switched-thread',turn:{id:'turn',status:'completed'}}));
            return {turn:{id:'turn'}};
          }
          return {};
        }};
      return srv as unknown as CodexServer;
    },
  } });
  host['usageDue'] = Infinity;
  host['clockDue'] = Infinity;
  try {
    host.tick();
    assert.equal(h.session(sid).status, 'queued', 'the source hold prevents dispatch');
    h.db.run('UPDATE sessions SET token=? WHERE id=?', 'token-from-interrupted-start', sid);
    h.defineAccount({ name:'claude', kind:'config_dir', value:join(root, 'changed-claude-profile') });
    await host.runTurn(sid);
    assert.equal(h.session(sid).status, 'queued', 'a retry must refuse the changed profile before claiming the turn');
    assert.equal(h.session(sid).sdk_session_id, sourceFork);
    assert.match(h.staff('switch-first').start_error!, /profile changed.*switch/i);
    assert.match(callTool({ h, staffId:manager.id }, 'session_switch',
      { session:swapped.session, account:'codex', model:model.codex }), /switches to/);
    host.tick();
    const until = Date.now() + 5_000;
    while (h.session(sid).turns === 0) {
      assert.ok(Date.now() < until, 'the first turn did not finish on the switch target');
      await delay(10);
    }
    assert.equal(h.session(sid).error, null);
    assert.equal(h.session(sid).runtime, 'codex');
    assert.equal(h.session(sid).account_id, h.account('codex').id);
    assert.equal(h.session(sid).sdk_session_id, 'switched-thread');
    assert.deepEqual(injected, records.toCodexItems(previous));
    assert.deepEqual(h.db.all('SELECT id FROM sessions WHERE staff_id=?', h.staff('switch-first').id).map(s => s.id), [sid]);
    assert.ok(!(await imports.list(other, peerOwner.id, 'claude')).some(row => row.id === switchSource || row.id === sourceFork));
  } finally {
    await host.stop();
  }
  assert.equal(readFileSync(sourceFile,'utf8'),sourceTranscript);

  const large = await imports.import(h, manager.id, { ...codexPick, id:'large-history', name:'Large import', handle:'large-import' });
  const largeWorker = h.staff(large.worker.slice(1));
  const largeSessions = h.db.all<{ id: number; status: string }>('SELECT id,status FROM sessions WHERE staff_id=? ORDER BY id DESC', largeWorker.id);
  assert.equal(largeSessions.length, 14);
  assert.equal(large.session, 'S-' + largeSessions[0].id);
  assert.ok(largeSessions.slice(1).every(row => row.status === 'done'));
  assert.ok(largeSessions.reduce((sum, row) => sum + statSync(records.recordPath(row.id)).size, 0) > 64 * 1024 * 1024);
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(h, { me:manager.handle, port:0, onListening }); });
  try {
    const staff = await fetch(web.url + '/api/staff/' + largeWorker.handle);
    assert.equal(staff.status, 200);
    const body = await staff.json();
    assert.equal(body.active.session, large.session);
    assert.deepEqual(body.sessions.map((row: { id: string }) => row.id), largeSessions.map(row => 'S-' + row.id));
  } finally { await web.close(); }
  console.log('PASS imported fourteen separate sessions with more than 64 MiB of saved history, all listed by Serve');

  const legacy = await imports.import(h, manager.id, { ...codexPick, id:'legacy-no-newline', name:'Legacy import', handle:'legacy-import' });
  assert.match(callTool({ h, staffId:manager.id }, 'record_read', { session:legacy.session }), /Legacy final line/);
  console.log('PASS legacy Codex import accepts a complete response item without a terminal newline');

  // An older session saved an effort the model has since dropped. Both the listing and the fork still report it.
  const codexAccount = h.account('codex'), codexUsage = JSON.parse(codexAccount.usage_json!);
  const effortPicker = new SessionImports([h], async () => [
    { id:'stale-effort', cwd, model:model.codex, effort:'high' },
    { id:'supported-effort', cwd, model:model.codex, effort:'low' },
  ], join(root, 'unrelated-checkout'), temp);
  try {
    h.setAccountUsage(codexAccount.id, { ...codexUsage, models:[{ id:model.codex, effort_levels:['low', 'medium'], default_effort:'medium' }] });
    const stale = await effortPicker.import(h, manager.id, { ...codexPick, id:'stale-effort', name:'Stale effort', handle:'stale-effort' });
    const staleSid = Number(stale.session.slice(2));
    assert.equal(h.session(staleSid).effort, null, 'a dropped saved effort falls back to inheritance');
    assert.deepEqual(h.sessionEffort(h.session(staleSid)).value, null);
    assert.equal(h.sessionEffort(h.session(staleSid)).default_effort, 'medium');
    // An explicit request is still validated strictly.
    assert.throws(() => h.setSessionEffort(manager.id, staleSid, 'high'), /Effort "high" is not reported for gpt-fixture on codex/);
    assert.equal(h.session(staleSid).effort, null);
    assert.equal(h.setSessionEffort(manager.id, staleSid, 'medium').value, 'medium');
    h.closeSession(staleSid);

    h.setAccountUsage(codexAccount.id, codexUsage);
    const kept = await effortPicker.import(h, manager.id, { ...codexPick, id:'supported-effort', name:'Supported effort', handle:'supported-effort' });
    const keptSid = Number(kept.session.slice(2));
    assert.equal(h.session(keptSid).effort, 'low', 'a saved effort the model still offers is kept over the fork default');
    assert.equal(h.sessionEffort(h.session(keptSid)).value, 'low');
    h.closeSession(keptSid);
  } finally { h.setAccountUsage(codexAccount.id, codexUsage); }
  console.log('PASS imports keep a supported saved effort and inherit the default when it is stale');

  // A fork can link to a later generation of a thread by its physical ID. That generation links to the compressed first one.
  const generations = [{ role:'user', kind:'text', text:'Original generation' }, { role:'assistant', kind:'text', text:'Later generation' }];
  const spooledBefore = spools();
  // A cleanup failure after the import commits still returns the published worker and releases the source.
  const selectedImport = await failingCleanup.import(h, manager.id, { ...codexPick, id:'generations', name:'Generations', handle:'generations' });
  assert.equal(cleanupFailures.length, 3);
  assert.equal(reservations(failingCleanup), 0);
  await assert.rejects(failingCleanup.import(h, manager.id, { ...codexPick, id:'generations', name:'Again', handle:'generations-again' }),
    /changed|already owned/i);
  const selectedSid = Number(selectedImport.session.slice(2)), selectedFork = h.session(selectedSid).sdk_session_id!;
  assert.deepEqual(h.db.all('SELECT id FROM sessions WHERE staff_id=?', h.staff('generations').id).map(s => s.id), [selectedSid],
    'both generations of the selected thread belong to the active session');
  assert.deepEqual(records.history(selectedSid, selectedFork, { ancestors:true }), generations);
  const imported = readFileSync(records.recordPath(selectedSid), 'utf8');
  assert.ok(!imported.includes('Past the saved boundary') && !imported.includes('fixture_padding'), 'nothing past a saved boundary is imported');
  const ancestorImport = await imports.import(h, manager.id, { ...codexPick, id:'generations-ancestor', name:'Ancestor generations', handle:'ancestor-generations' });
  const ancestorSid = Number(ancestorImport.session.slice(2));
  const ancestorSessions = h.db.all<{ id: number; status: string }>('SELECT id,status FROM sessions WHERE staff_id=? ORDER BY id',
    h.staff('ancestor-generations').id);
  assert.deepEqual(ancestorSessions.map(s => s.status), ['done', 'queued'], 'an earlier thread appears once, however many generations it has');
  assert.deepEqual(records.segments(ancestorSessions[0].id).map(s => s.nid), ['generations-earlier']);
  assert.deepEqual(records.recordView(ancestorSessions[0].id), generations);
  assert.deepEqual(records.recordView(ancestorSid), [{ role:'assistant', kind:'text', text:'Selected thread answer' }]);
  assert.equal(spools(), spooledBefore, 'decoded generations are removed after the import');
  console.log('PASS Codex import resolves physical generation IDs and reads compressed generations only to the saved boundary');

  for (const phase of ['before-commit', 'after-commit'] as const) {
    const context = new CompanyContext(join(root, phase));
    const publication = new Harness(new DB(context));
    const marker = join(context.recordsDir, '.imports', 'S-1');
    const path = recordsFor(context).recordPath(1);
    try {
      const owner = publication.hire({ handle:'owner', kind:'human' });
      publication.definePosition({ slug:'pool', title:'Pool', kind:'worker' });
      publication.defineAccount({ name:'codex', provider:'codex' });
      writeFileSync(join(context.home, 'rollout.jsonl'), JSON.stringify({ type:'response_item',
        payload:{ type:'message', role:'user', content:[{ type:'input_text', text:'Interrupted import history' }] } }) + '\n');
      const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',
        fileURLToPath(new URL('./fixtures/import-record-crash.ts', import.meta.url)), phase], {
        env:{ ...process.env, HARNESS_HOME:context.home }, encoding:'utf8', timeout:15_000,
      });
      assert.equal(child.status, 61, child.stderr);
      assert.ok(existsSync(marker));
      assert.ok(existsSync(path));
      if (phase === 'before-commit') {
        assert.throws(() => publication.staff('interrupted'), /No such staff member/);
        assert.deepEqual(publication.listSessions(), []);
        // Retry against a connection that was already open when the other process exited.
        const picker = new SessionImports([], async () => [{ id:'interrupted-source', cwd, model:model.codex }]);
        const [row] = await picker.list(publication, owner.id, 'codex');
        const retry = await picker.import(publication, owner.id, { ...row, position:'pool', name:'Retried worker',
          handle:'retried', account:'codex', confirmed:true });
        assert.equal(retry.session, 'S-1');
        const history = callTool({ h:publication, staffId:owner.id }, 'record_read', { session:retry.session });
        assert.match(history, /Preserved native history/);
        assert.doesNotMatch(history, /Interrupted import history/);
      } else {
        // A restart sees the committed session and clears the marker while preserving its record.
        const reopened = new Harness(new DB(context));
        try {
          assert.equal(reopened.session(1).sdk_session_id, 'interrupted-fork');
          assert.match(callTool({ h:reopened, staffId:owner.id }, 'record_read', { session:'S-1' }), /Interrupted import history/);
        } finally { reopened.db.raw.close(); }
      }
      assert.equal(existsSync(marker), false);
    } finally { publication.db.raw.close(); }
  }
  console.log('PASS eager native forks, process-exit recovery, profile guards on retry, deferred imports and in-place switching');
} finally {
  h.db.raw.close();
  other.db.raw.close();
  rmSync(root,{recursive:true,force:true});
}
