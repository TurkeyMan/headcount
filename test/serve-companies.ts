// One Serve schedules every registered company. Three disposable companies with colliding local IDs (@operator, @worker,
// T-1, S-1, project "same") share one cap, one pause and their sign-ins. In-process hosts use a model-free Claude backend;
// the real Serve runs use the stub Codex app-server child.
import { FIXTURE_MARKER } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = mkdtempSync(join(tmpdir(), 'headcount-serve-companies-'));
for (const k of Object.keys(process.env)) {
  if ((/^HARNESS_/i.test(k) && k !== FIXTURE_MARKER) || /^(CLAUDE_CONFIG_DIR|CODEX_HOME|NODE_OPTIONS)$/i.test(k)) delete process.env[k];
}
process.env.HARNESS_HOME = join(root, 'default');
const { CompanyContext, companyRootKey } = await import('../src/company.ts');
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { registerCompany } = await import('../src/company-registration.ts');
const { openWebCompanies } = await import('../src/web-companies.ts');
const { ServeCompanies } = await import('../src/serve-companies.ts');
const { requestRestart } = await import('../src/host-control.ts');
type AccountUsage = import('../src/accounts.ts').AccountUsage;
type Harness = InstanceType<typeof Harness>;
type Host = InstanceType<typeof Host>;
type HostOptions = import('../src/host.ts').HostOptions;

assert.equal(process.env[FIXTURE_MARKER], '1');
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
const work = (name: string) => { const d = join(root, name); mkdirSync(d, { recursive: true }); return d; };

const IDS = ['headcount', 'beautifulcode', 'openwatt'] as const;
type Id = typeof IDS[number];
function company(id: string, name: string, home = join(root, id)) {
  const context = new CompanyContext(home, id), h = new Harness(new DB(context));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
  h.hire({ handle: 'operator', name: `${name} operator`, kind: 'human', position: 'manager' });
  h.hire({ handle: 'worker', name: `${name} worker`, kind: 'agent', position: 'coder' });
  const by = h.staff('operator').id;
  h.setStartupGuidance(by, { company: { name, text: `${name} standing guidance` } });
  h.defineProject({ slug: 'same', name: `${name} project`, by });
  registerCompany(h.db, { name, owner: 'operator' });
  const repo = work(`${id}-repo`);
  h.createTicket({ by, title: `${name} T-1`, project: 'same', assignee: 'worker', workdirs: [repo] });
  return { id, context, h, by, repo };
}
const queue = (h: Harness, handle: string, account: string, prompt: string, model = 'claude-fixture') =>
  h.db.insert(`INSERT INTO sessions (staff_id,status,prompt,prompt_convs,ticket_id,account_id,runtime,model,created_at,updated_at)
    VALUES (?,'queued',?,'[]',1,?,?,?,datetime(),datetime())`, h.staff(handle).id, prompt, h.accounts().find(a => a.name === account)!.id,
  h.accounts().find(a => a.name === account)!.provider, model);
const session = (h: Harness, id: number) => h.db.get<{ status: string; turns: number; home_dir: string | null; active_prompt: string | null }>('SELECT * FROM sessions WHERE id=?', id)!;

// A model-free Claude backend: records each call; turns stay open while their company's gate is closed.
const calls: { company: string; cwd: string; dirs: string[]; env: Record<string, string | undefined> }[] = [];
const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
const close = (id: string) => { let open!: () => void; const promise = new Promise<void>(r => { open = r; }); gates.set(id, { promise, open }); };
const release = (id: string) => { gates.get(id)?.open(); gates.delete(id); };
const backendFor = (id: string) => ({ query: (({ options, prompt }: any) => (async function* () {
  calls.push({ company: id, cwd: options.cwd, dirs: options.additionalDirectories, env: options.env });
  const input = (await prompt[Symbol.asyncIterator]().next()).value;
  yield { type: 'system', subtype: 'init', model: options.model, session_id: `${id}-native-${calls.length}` };
  yield { ...input, isReplay: true };
  const gate = gates.get(id)?.promise;
  if (gate) {
    const signal: AbortSignal | undefined = options.abortController?.signal;
    await Promise.race([gate, new Promise(r => signal?.addEventListener('abort', r))]);
    if (signal?.aborted) return;
  }
  yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [input.uuid] };
})()) as any });
const settle = () => new Promise(r => setTimeout(r, 30));

const fixtures = Object.fromEntries(IDS.map(id => [id, company(id, id === 'headcount' ? 'Headcount' : id === 'beautifulcode' ? 'BeautifulCode' : 'OpenWatt')])) as Record<Id, ReturnType<typeof company>>;
const hc = fixtures.headcount, bc = fixtures.beautifulcode, ow = fixtures.openwatt;
const registry = (over: Record<string, unknown> = {}) => ({ version: 2, revision: 'three-companies', companies: IDS.map(id =>
  ({ id, home: fixtures[id].context.home, operator: 'operator', ...(id === 'headcount' ? {} : over) })) });
const web = openWebCompanies(hc.h, 'operator', registry());

try {
  // The one-turn pilot hands BeautifulCode over only when it is disabled and holds no turn in custody.
  const { pilotCustodyClear } = await import('../src/serve-pilot.ts');
  const startup = (companyPilotPath?: string) => ({ value: companyPilotPath === undefined ? {} : { companyPilotPath } }) as any;
  assert.deepEqual(pilotCustodyClear(hc.h.context.home, web, startup()), { clear: true }, 'no pilot was ever enabled');
  const custody = work('pilot-custody'), locator = join(hc.context.home, 'company-pilot-state');
  assert.match(pilotCustodyClear(hc.h.context.home, web, startup(custody)).reason!, /pilot is enabled/);
  writeFileSync(join(custody, 'disabled'), '');
  assert.deepEqual(pilotCustodyClear(hc.h.context.home, web, startup(custody)), { clear: true }, 'configured but disabled');
  mkdirSync(join(custody, 'occupied'));
  mkdirSync(join(custody, 'enrollments'));
  writeFileSync(locator, JSON.stringify({ dir: custody, home: bc.context.home }));
  assert.deepEqual(pilotCustodyClear(hc.h.context.home, web, startup()), { clear: true }, 'spent and released custody');
  writeFileSync(join(custody, 'occupied', 'beautifulcode-S-1.json'), '{}');
  assert.match(pilotCustodyClear(hc.h.context.home, web, startup()).reason!, /holds beautifulcode-S-1\.json/);
  rmSync(join(custody, 'occupied', 'beautifulcode-S-1.json'));
  // Disabled pilot, empty occupancy, but BeautifulCode still has a claimed turn in its database: still the pilot's.
  const claimed = queue(bc.h, 'worker', 'claude', 'retained pilot claim');
  bc.h.db.run(`UPDATE sessions SET active_prompt='retained pilot claim' WHERE id=?`, claimed);
  assert.match(pilotCustodyClear(hc.h.context.home, web, startup(custody)).reason!, /running or claimed session/);
  bc.h.db.run(`UPDATE sessions SET status='running', active_prompt=NULL WHERE id=?`, claimed);
  assert.match(pilotCustodyClear(hc.h.context.home, web, startup(custody)).reason!, /running or claimed session/);
  bc.h.db.run(`UPDATE sessions SET status='idle' WHERE id=?`, claimed);   // the operator's verified release
  assert.deepEqual(pilotCustodyClear(hc.h.context.home, web, startup(custody)), { clear: true });
  writeFileSync(locator, JSON.stringify({ dir: 'relative', home: bc.context.home }));
  assert.match(pilotCustodyClear(hc.h.context.home, web, startup()).reason!, /not absolute/);
  writeFileSync(locator, JSON.stringify({ dir: custody, home: bc.context.home }));
  rmSync(join(custody, 'enrollments'), { recursive: true });
  assert.match(pilotCustodyClear(hc.h.context.home, web, startup()).reason!, /unreadable/);
  rmSync(join(custody, 'occupied'), { recursive: true });
  assert.match(pilotCustodyClear(hc.h.context.home, web, startup()).reason!, /unreadable/);
  // Once released and handed over, the locator is retired: a later claim belongs to ordinary recovery, not the pilot.
  const { retirePilotCustody } = await import('../src/serve-pilot.ts');
  retirePilotCustody(hc.h.context.home);
  assert.ok(existsSync(`${locator}.released`) && !existsSync(locator));
  bc.h.db.run(`UPDATE sessions SET status='running' WHERE id=?`, claimed);
  assert.deepEqual(pilotCustodyClear(hc.h.context.home, web, startup()), { clear: true });
  bc.h.db.run(`DELETE FROM sessions WHERE id=?`, claimed);
  rmSync(`${locator}.released`);
  pass('the pilot hands its company to ordinary scheduling only once it is disabled, its custody checks pass and no turn is held');

  // Build the Serve: the Headcount host plus one host per registered company, cap 2.
  const shared = new Map<string, HostOptions>();
  let serveStopping = false;
  // The owner's provider probe: none by default; a test sets the reading it returns (stored as refreshSignIn does).
  let probe = async (_h: Harness, _a: import('../src/harness.ts').Account): Promise<AccountUsage> => { throw new Error('no provider probe in this test'); };
  const build = (cap: number) => {
    const group = new ServeCompanies({ maxConcurrent: cap, stopping: () => serveStopping, log: () => {}, probe: (h, a) => probe(h, a) });
    const base = (id: string): HostOptions => ({ backends: backendFor(id), pollMs: 3_600_000, debounceMs: 0, batchMs: 0, accountProbes: false, log: () => {} });
    const hosts: Record<string, Host> = {};
    hosts.headcount = group.primary(hc.h, s => { shared.set('headcount', s); return new Host(hc.h, { ...base('headcount'), ...s, maxConcurrent: cap, sharedWorkdirs: [] }); });
    for (const c of web.list.filter(c => !c.primary)) hosts[c.id] = group.company(c, (h, s) => { shared.set(c.id, s); return new Host(h, { ...base(c.id), ...s }); });
    return { group, hosts };
  };
  const peers = new ServeCompanies({ maxConcurrent: 1, stopping: () => false });
  const firstPeer = peers.company(web.list[1], () => ({ busy: 0 }) as unknown as Host);
  assert.deepEqual(peers.hosts, [firstPeer]);
  peers.close();
  let { group, hosts } = build(2);
  assert.throws(() => group.company(web.list[0], () => { throw Error('unreached'); }), /is already scheduled/);
  const companyH = (id: Id) => (hosts[id] as any).h as Harness;
  assert.notEqual(companyH('beautifulcode'), web.get('beautifulcode')!.h, 'scheduling uses its own unfenced handle');
  const failing = new ServeCompanies({ maxConcurrent: 1, stopping: () => false, log: line => failures.push(line) }), failures: string[] = [];
  failing.primary(hc.h, () => ({ busy: 0 }) as unknown as Host);
  failing.company(web.list[2], () => ({ busy: 0, start() { throw Error('recovery refused'); } }) as unknown as Host);
  failing.start();
  assert.deepEqual(failures, ['[host] openwatt is not scheduled: recovery refused']);
  assert.equal(failing.hosts.length, 1, 'only the Serve company remains');
  pass('the Serve company is added once; each registered company gets its own host and database handle; one that cannot start is left out');

  // A single agy probe returns two catalogues. Exercise the Host callbacks and the public account list.
  const { callTool } = await import('../src/tools.ts');
  const { refreshSignIn } = await import('../src/accounts.ts');
  const seen = join(root, 'agy-calls.txt');
  process.env.HARNESS_AGY_BIN = join(root, 'agy.mjs');
  const quotas = ['gemini', '3p'].map(id => ({ name: id, buckets: [{ id, window: 'weekly', remaining_fraction: 0.5 }] }));
  probe = refreshSignIn;
  for (const id of IDS) companyH(id).defineAccount({ name: 'gemini', provider: 'gemini', kind: 'default' });
  const refresh = (id: Id, name: string) => shared.get(id)!.refreshUsage!(companyH(id).account(name));
  // The previous Serve copied a fresh, successful primary reading into the companion's persisted row.
  const pollute = (h: Harness) => h.setAccountUsage(h.account('gemini-3p').id, {
    ok: true, checked_at: new Date().toISOString(), models: [{ id: 'gemini-4-neon' }],
    windows: [{ key: 'gemini:gemini:weekly', label: 'Gemini', used_pct: 100, resets_at: null }],
  }, { shared: true });
  pollute(hc.h);
  bc.h.setAccountUsage(bc.h.account('gemini-3p').id, { ok: true, checked_at: '2025-01-01T00:00:00Z',
    models: [{ id: 'claude-old' }], windows: [] }, { shared: true });
  group.sync();
  assert.equal(bc.h.accountView(bc.h.account('gemini-3p')).usage!.models[0].id, 'claude-old');
  for (const id of IDS) pollute(companyH(id));
  const assertHidden = () => {
    for (const id of IDS) {
      const h = companyH(id);
      const entry = JSON.parse(callTool({ h, staffId: h.staff('operator').id }, 'account_list', {}))
        .find((a: { name: string }) => a.name === 'gemini-3p');
      assert.deepEqual([entry.models, entry.limits], [[], []]);
    }
  };
  // The fixture CLI is missing until the retry. A failed probe must not retain the invalid success.
  const failed = refresh('openwatt', 'gemini-3p');
  assertHidden();
  assert.equal((await failed as AccountUsage).ok, false);
  group.sync();
  assertHidden();
  writeFileSync(process.env.HARNESS_AGY_BIN, [
    "import { appendFileSync } from 'node:fs';",
    "const command = process.argv[2];",
    `appendFileSync(${JSON.stringify(seen)}, command + '\\n');`,
    `console.log(command === 'models' ? 'gemini-4-neon\\tNeon\\nclaude-opus\\tOpus\\ngpt-5\\tGPT' : ${JSON.stringify(JSON.stringify({ command: { data: { groups: quotas } } }))});`,
  ].join('\n'));
  const retry = refresh('beautifulcode', 'gemini-3p');
  await Promise.all([retry, ...IDS.flatMap(id => ['gemini', 'gemini-3p'].map(name => refresh(id, name)))]);
  assert.deepEqual((await retry as AccountUsage).models.map(m => m.id), ['claude-opus', 'gpt-5']);
  assert.deepEqual(ow.h.accountView(ow.h.account('gemini-3p')).usage!.models.map(m => m.id), ['claude-opus', 'gpt-5']);
  const cached = await refresh('beautifulcode', 'gemini-3p') as AccountUsage;
  assert.deepEqual(cached.models.map(m => m.id), ['claude-opus', 'gpt-5']);
  assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n').sort(), ['models', 'usage']);
  const third = hc.h.account('gemini-3p'), reset = new Date(Date.now() + 60_000).toISOString();
  assert.equal(shared.get('headcount')!.readSlots!(third), shared.get('openwatt')!.readSlots!(ow.h.account('gemini')));
  hc.h.pauseAccount(third.id, reset);
  // A turn already pinned to a registration can hit its limit after the registration is disabled.
  hc.h.db.run("UPDATE accounts SET disabled_at=datetime() WHERE id=?", third.id);
  shared.get('headcount')!.onAccountLimited!(hc.h.account(third.id));
  assert.equal(ow.h.accountPause(ow.h.account('gemini')), null);
  assert.equal(ow.h.accountPause(ow.h.account('gemini-3p'))?.until, reset);
  hc.h.db.run('UPDATE accounts SET disabled_at=NULL WHERE id=?', third.id);
  ow.h.pauseAccount(ow.h.account('gemini-3p').id, null);
  ow.h.db.run("UPDATE accounts SET usage_json=NULL WHERE name='gemini-3p'");
  group.sync();
  for (const id of IDS) {
    const h = companyH(id);
    const listed = JSON.parse(callTool({ h, staffId: h.staff('operator').id }, 'account_list', {}));
    for (const [name, bucket, models] of [['gemini', 'gemini', ['gemini-4-neon']], ['gemini-3p', '3p', ['claude-opus', 'gpt-5']]] as const) {
      const entry = listed.find((a: { name: string }) => a.name === name);
      assert.deepEqual(entry.models, models);
      assert.deepEqual(entry.limits, [`${bucket}: weekly 50% used`]);
      assert.equal(h.accountPause(h.account(name))?.until, bucket === '3p' ? reset : undefined);
    }
  }
  // A refreshed 3p reading clears only 3p, including copies whose holds would otherwise be propagated back by sync.
  for (const id of IDS) {
    const h = companyH(id);
    h.pauseAccount(h.account('gemini').id, reset, 'Gemini limit');
    h.pauseAccount(h.account('gemini-3p').id, reset, '3p limit', { since: Date.now(), keys: ['gemini:3p:weekly'] });
  }
  await settle();
  hc.h.setAccountUsage(third.id, { ok: true, checked_at: new Date().toISOString(),
    windows: [{ key: 'gemini:3p:weekly', label: '3p', used_pct: 4, resets_at: null }], models: [] });
  group.sync();
  group.sync();
  for (const id of IDS) {
    const h = companyH(id);
    assert.equal(h.accountPause(h.account('gemini'))?.until, reset);
    assert.equal(h.accountPause(h.account('gemini-3p')), null);
    h.deleteAccount('gemini');
  }
  delete process.env.HARNESS_AGY_BIN;
  probe = async () => { throw new Error('no provider probe in this test'); };
  pass('one agy probe shares separate catalogues, limits and holds for both buckets across companies');

  // Shared cap with contention: two turns in each company, at most two running in the whole Serve, every company progresses.
  for (const id of IDS) close(id);
  const queued: Record<Id, number[]> = { headcount: [], beautifulcode: [], openwatt: [] };
  for (const id of IDS) for (const n of [1, 2]) queued[id].push(queue(companyH(id), 'worker', 'claude', `${id} work ${n}`));
  assert.deepEqual(IDS.map(id => queued[id][0]), [1, 1, 1], 'the same local session ID in every company');
  hosts.headcount.start(); group.start();
  const tickAll = () => { for (const id of IDS) (hosts[id] as any).tick(); };
  const running = () => IDS.reduce((n, id) => n + hosts[id].busy, 0);
  tickAll(); await settle();
  assert.equal(running(), 2);
  assert.equal(group.load(), 2);
  assert.deepEqual(IDS.map(id => hosts[id].busy), [2, 0, 0], 'free slots go to the first company with work');
  // BeautifulCode and OpenWatt found the cap full: they take the next free slots in the order they waited, one each.
  release('headcount'); await settle();
  tickAll(); await settle();
  assert.deepEqual(IDS.map(id => hosts[id].busy), [0, 1, 1], 'each waiting company is served before any company gets a second turn');
  for (const id of IDS) release(id);
  for (let i = 0; i < 6 && IDS.some(id => queued[id].some(s => session(companyH(id), s).turns === 0)); i++) { tickAll(); await settle(); assert.ok(running() <= 2); }
  for (const id of IDS) for (const s of queued[id]) assert.equal(session(companyH(id), s).turns, 1, `${id} S-${s} ran once`);
  pass('one cap across three companies under contention, with the longest-waiting company served next and no company starved');

  // Local IDs, homes and workdirs: each turn ran in its own company with only that company's grants and no Serve environment.
  for (const id of IDS) {
    const mine = calls.filter(c => c.company === id);
    assert.equal(mine.length, 2);
    for (const call of mine) {
      assert.ok(call.cwd.startsWith(fixtures[id].context.homesDir), `${id} home under its own company`);
      assert.ok(call.dirs.includes(fixtures[id].repo));
      for (const other of IDS) if (other !== id) assert.ok(!call.dirs.includes(fixtures[other].repo), `${id} never gets ${other}'s workdir`);
      assert.ok(!Object.keys(call.env).some(k => /^HARNESS_/i.test(k)), 'no Serve company environment reaches the runtime');
    }
  }
  pass('colliding local IDs run as distinct company sessions with company-local homes and workdirs only');

  // Wake: a direct message in each company wakes that company's idle worker, and only there.
  for (const id of IDS) companyH(id).openConversation({ by: fixtures[id].by, members: ['worker'], message: `${id} direct message` });
  const before = calls.length;
  tickAll(); await settle(); tickAll(); await settle();
  assert.equal(calls.length - before, 3);
  for (const id of IDS) assert.equal(calls.slice(before).filter(c => c.company === id).length, 1);
  pass('a direct message wakes the idle worker in its own company');

  // Serve-wide pause: Headcount's pause holds every company; a company's own pause holds only that company.
  const hold = (id: Id, paused: boolean) => companyH(id).setHostPaused(fixtures[id].by, paused);
  hold('headcount', true);
  const pausedWork = Object.fromEntries(IDS.map(id => [id, queue(companyH(id), 'worker', 'claude', `${id} paused work`)])) as Record<Id, number>;
  tickAll(); await settle();
  assert.equal(running(), 0);
  assert.ok(hc.h.hostHold()?.confirmed_at, 'the Serve-wide pause is in effect once no company has a message in flight');
  hold('headcount', false);
  hold('openwatt', true);
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), pausedWork.openwatt).turns, 0, 'OpenWatt is held by its own pause');
  assert.equal(session(companyH('headcount'), pausedWork.headcount).turns, 1);
  assert.equal(session(companyH('beautifulcode'), pausedWork.beautifulcode).turns, 1);
  hold('openwatt', false);
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), pausedWork.openwatt).turns, 1);
  pass('the Serve company pause holds every company; a registered company pause holds only that company');

  // Serve restarts belong to the Serve company: a registered company's request is refused with the reason.
  assert.throws(() => requestRestart(companyH('beautifulcode'), bc.by, false), /inside the headcount Serve/);
  assert.equal(existsSync(bc.context.hostRestartPath), false);
  assert.equal(requestRestart(companyH('beautifulcode'), bc.by, true).requested, false, 'a dry run still reports');
  pass('a registered company cannot restart the Serve');

  // Sign-ins: a limit on the machine Claude sign-in in OpenWatt holds that sign-in in every company; other sign-ins keep running.
  const until = new Date(Date.now() + 3_600_000).toISOString();
  const owClaude = companyH('openwatt').accounts().find(a => a.name === 'claude')!;
  const weekly = 'claude:seven_day';
  hosts.openwatt['pauseFor'](owClaude, { until, reason: 'fixture limit', window: weekly }, companyH('openwatt').staff('worker'));
  for (const id of IDS) assert.equal(companyH(id).accountPause(companyH(id).accounts().find(a => a.name === 'claude'))?.until, until, `${id} claude held`);
  const signIn = work('separate-signin');
  companyH('beautifulcode').defineAccount({ name: 'own', kind: 'config_dir', value: signIn });
  assert.equal(companyH('beautifulcode').accountPause(companyH('beautifulcode').accounts().find(a => a.name === 'own')), null);
  const heldWork = IDS.map(id => queue(companyH(id), 'worker', 'claude', 'held by the shared sign-in'));
  const ownWork = queue(companyH('beautifulcode'), 'worker', 'own', 'own sign-in');
  tickAll(); await settle();
  for (const [i, id] of IDS.entries()) assert.equal(session(companyH(id), heldWork[i]).turns, 0, `${id} waits on the shared sign-in`);
  assert.equal(session(companyH('beautifulcode'), ownWork).turns, 1, 'a different sign-in is not held');

  const fiveHour = 'claude:five_hour';
  let usage = 100, fiveHourUsage: number | undefined, observedAt: string | undefined, claudeProbes = 0;
  probe = async (h, a) => {
    const sample: AccountUsage = { ok: true, checked_at: observedAt ?? new Date().toISOString(), models: [{ id: 'claude-fixture' }],
      windows: a.name === 'claude' ? [
        { key: weekly, label: 'Weekly', used_pct: usage, resets_at: until },
        ...(fiveHourUsage === undefined ? [] : [{ key: fiveHour, label: '5-hour', used_pct: fiveHourUsage, resets_at: until }]),
      ] : [] };
    if (a.name === 'claude') claudeProbes++;
    h.setAccountUsage(a.id, sample);
    return sample;
  };
  const owner = hosts.headcount;
  owner['opts'].accountProbes = true;
  const poll = async () => {
    owner['usageDue'] = 0;
    owner.tick();
    await Promise.all(owner['background']);
  };
  await poll();
  for (const id of IDS) assert.equal(companyH(id).accountPause(companyH(id).account('claude'))?.until, until);

  await settle();
  observedAt = new Date().toISOString();
  await settle();
  // A second in-flight turn reports a different limit with a shorter deadline.
  const bcCompany = companyH('beautifulcode'), short = new Date(Date.now() + 1_800_000).toISOString();
  hosts.beautifulcode['pauseFor'](bcCompany.account('claude'), { until: short, reason: '5-hour limit', window: fiveHour }, bcCompany.staff('worker'));
  const assertBothHolds = () => {
    for (const id of IDS) {
      const h = companyH(id);
      assert.deepEqual(h.accountHolds(h.account('claude')).map(hold => hold.until).sort(), [short, until]);
    }
  };
  assertBothHolds();
  // A delayed sample was taken before the 5-hour rejection and cannot clear it.
  fiveHourUsage = 2;
  await poll();
  assertBothHolds();
  observedAt = undefined;
  fiveHourUsage = undefined;
  // A newer, partial poll clears only weekly. The shorter hold still blocks all three companies.
  usage = 5;
  await settle();
  await poll();
  tickAll(); await settle();
  for (const [i, id] of IDS.entries()) {
    const h = companyH(id);
    assert.equal(h.accountPause(h.account('claude'))?.until, short, `${id} keeps the unmeasured 5-hour hold`);
    assert.equal(session(h, heldWork[i]).turns, 0, `${id} still waits on the shorter hold`);
  }

  hold('headcount', true);
  hold('openwatt', true);
  fiveHourUsage = 4;
  await settle();
  await poll();
  assert.equal(claudeProbes, 4, 'one Claude probe each time the owner polled');
  owner['opts'].accountProbes = false;
  for (const id of IDS) assert.equal(companyH(id).accountPause(companyH(id).account('claude')), null);
  tickAll(); await settle();
  for (const [i, id] of IDS.entries()) assert.equal(session(companyH(id), heldWork[i]).turns, 0, 'Serve-wide pause still holds work');
  hold('headcount', false);
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), heldWork[2]).turns, 0, 'its own Host pause still holds work');
  hold('openwatt', false);
  tickAll(); await settle();
  for (const [i, id] of IDS.entries()) {
    assert.equal(session(companyH(id), heldWork[i]).turns, 1, `${id} automatically resumes after quota recovery`);
    assert.equal(companyH(id).accountPause(companyH(id).account('claude')), null, 'sync does not restore the old hold');
  }
  probe = async () => { throw new Error('no provider probe in this test'); };
  pass('one usage poll releases a shared limit across all companies while Host pauses still govern dispatch');

  // A model-only limit still follows a shared sign-in, but only matching work waits on it.
  const fable = 'claude-fable-5-2', opus = 'claude-opus-5-5', fableKey = 'claude:model:Fable';
  const modelWork = IDS.map(id => {
    const h = companyH(id), account = h.account('claude');
    const fableJob = queue(h, 'worker', 'claude', 'Fable waits for its reset', fable);
    h.db.run(`UPDATE sessions SET updated_at='2025-01-01' WHERE id=?`, fableJob);
    h.hire({ handle: 'opus-worker', kind: 'agent', position: 'coder' });
    const opusJob = queue(h, 'opus-worker', 'claude', 'Opus can use the same sign-in', opus);
    return { h, account, fableJob, opusJob };
  });
  const source = companyH('openwatt');
  source.setAccountUsage(owClaude.id, { ok: true, checked_at: new Date().toISOString(), models: [{ id: fable }, { id: opus }], windows: [
    { key: fiveHour, label: '5-hour', used_pct: 32.6, resets_at: until },
    { key: weekly, label: 'Weekly', used_pct: 77.2, resets_at: until },
    { key: fableKey, label: 'Fable', used_pct: 100, resets_at: until },
  ] });
  // Match the persisted scope from the incident. The original SDK rejection was unavailable.
  source.pauseAccount(owClaude.id, until, 'weekly limit', { since: Date.now(), keys: [fableKey] });
  group.sync();
  tickAll(); await settle(); tickAll(); await settle();
  for (const { h, account, fableJob, opusJob } of modelWork) {
    assert.deepEqual(h.accountHolds(h.account(account.id)).map(hold => hold.quota?.keys), [[fableKey]], `${h.context.id} keeps the shared hold`);
    assert.equal(session(h, fableJob).status, 'queued', `${h.context.id} keeps Fable queued`);
    assert.equal(session(h, opusJob).turns, 1, `${h.context.id} dispatches Opus on the shared sign-in`);
  }
  for (const { h, account, fableJob } of modelWork) {
    h.pauseAccount(account.id, null);
    h.db.run(`UPDATE sessions SET status='done' WHERE id=?`, fableJob);
  }
  pass('a Fable-only hold follows the shared sign-in and leaves Opus eligible in every company');

  // Usage readings: the first company on a sign-in owns its reading; the others store a copy without history or alerts.
  const reading = { ok: true, checked_at: new Date().toISOString(), windows: [{ key: 'five_hour', label: '5h', used_pct: 40, resets_at: until }], models: [{ id: 'claude-fixture' }] };
  const hcClaude = hc.h.accounts().find(a => a.name === 'claude')!;
  hc.h.setAccountUsage(hcClaude.id, reading);
  const resets = (h: Harness) => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM usage_samples')!.n;
  const samples = resets(companyH('beautifulcode'));
  const bcClaude = companyH('beautifulcode').accounts().find(a => a.name === 'claude')!;
  await shared.get('beautifulcode')!.refreshUsage!(bcClaude);
  const copied = JSON.parse(companyH('beautifulcode').account(bcClaude.id).usage_json!);
  assert.deepEqual(copied.windows, reading.windows);
  assert.equal(resets(companyH('beautifulcode')), samples, 'no usage history recorded from a shared reading');
  assert.equal(shared.get('openwatt')!.readSlots!(owClaude), shared.get('headcount')!.readSlots!(hcClaude), 'one set of read slots per sign-in');
  pass('one reading per sign-in is shared to the other companies, with one set of read slots');

  // Drain and restart: a turn mid-flight in BeautifulCode is retained, requeued once by the next Serve and never duplicated.
  close('beautifulcode');
  const inFlight = queue(companyH('beautifulcode'), 'worker', 'claude', 'interrupted by the restart');
  tickAll(); await settle();
  assert.equal(session(companyH('beautifulcode'), inFlight).status, 'running');
  const startsBefore = calls.filter(c => c.company === 'beautifulcode').length;
  serveStopping = true;
  const lateWork = queue(companyH('openwatt'), 'worker', 'claude', 'arrives while stopping');
  (hosts.openwatt as any).tick(); await settle();
  assert.equal(hosts.openwatt.busy, 0, 'a stopping Serve starts nothing in any company');
  await Promise.all([group.stop(50, 5_000), hosts.headcount.stop(50, 5_000)]);
  group.close();
  for (const id of IDS) assert.equal(JSON.parse(readFileSync(fixtures[id].context.hostAlivePath, 'utf8')).clean, true, `${id} drained cleanly`);
  release('beautifulcode');
  serveStopping = false;
  ({ group, hosts } = build(2));
  const reopened = companyH('beautifulcode');
  hosts.headcount.start(); group.start(); await settle();
  tickAll(); await settle();
  assert.equal(reopened.db.get<{ n: number }>(`SELECT COUNT(*) n FROM sessions WHERE status='running'`)!.n, 0);
  const bcCalls = calls.filter(c => c.company === 'beautifulcode').length;
  assert.equal(bcCalls - startsBefore, 1, 'the interrupted turn ran again exactly once');
  assert.ok(session(reopened, inFlight).turns >= 1);
  assert.equal(session(companyH('openwatt'), lateWork).turns, 1, 'work queued while stopping runs after the restart');
  await Promise.all([group.stop(50, 5_000), hosts.headcount.stop(50, 5_000)]);
  group.close();
  pass('a Serve drain stops every company, keeps their work, and the next Serve resumes it once');

  // Holds the Serve did not set: one already in Headcount when the Serve starts holds OpenWatt's unheld account on the same
  // sign-in until it runs out; one written straight into BeautifulCode's database later holds Headcount too.
  const claudeOf = (h: Harness) => h.accounts().find(a => a.name === 'claude')!;
  const soon = new Date(Date.now() + 1_500).toISOString();
  hc.h.pauseAccount(claudeOf(hc.h).id, soon, 'held before the Serve started');
  assert.equal(ow.h.accountPause(claudeOf(ow.h)), null);
  const beforeStart = queue(ow.h, 'worker', 'claude', 'queued behind an existing hold');
  ({ group, hosts } = build(2));
  hosts.headcount.start(); group.start();
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), beforeStart).turns, 0, 'OpenWatt waits on the hold Headcount already had');
  assert.equal(companyH('openwatt').accountPause(claudeOf(companyH('openwatt')))?.until, soon);
  await new Promise(r => setTimeout(r, Date.parse(soon) - Date.now() + 50));
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), beforeStart).turns, 1, 'runs once the hold has run out');
  const later = new Date(Date.now() + 3_600_000).toISOString();
  bc.h.pauseAccount(claudeOf(bc.h).id, later, 'applied directly in BeautifulCode');
  const afterStart = queue(companyH('headcount'), 'worker', 'claude', 'queued behind a later hold');
  tickAll(); await settle();
  assert.equal(session(companyH('headcount'), afterStart).turns, 0, 'Headcount waits on the hold written into BeautifulCode');
  for (const id of IDS) assert.equal(companyH(id).accountPause(claudeOf(companyH(id)))?.until, later, `${id} claude held`);
  // A newer exhausted reading in one company is what every company's admission reads.
  const exhausted = { ok: true, checked_at: new Date().toISOString(), windows: [{ key: 'five_hour', label: '5h', used_pct: 100, resets_at: later }], models: [{ id: 'claude-fixture' }] };
  ow.h.setAccountUsage(claudeOf(ow.h).id, exhausted);
  tickAll(); await settle();
  for (const id of IDS) assert.equal(JSON.parse(claudeOf(companyH(id)).usage_json!).windows[0].used_pct, 100, `${id} reads the exhausted window`);
  for (const id of IDS) companyH(id).pauseAccount(claudeOf(companyH(id)).id, null);
  // No explicit hold now, only the known exhausted window. A failed probe by the sign-in's owner (Headcount) must not erase it.
  // An explicit account and model pair waits on known exhaustion; other work starts and a limit hit holds the account.
  const behindExhaustion = queue(companyH('openwatt'), 'worker', 'claude', 'queued behind known exhaustion');
  companyH('openwatt').setSwitchState(behindExhaustion, { explicit: true });
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), behindExhaustion).turns, 0, 'known exhaustion holds the work without a hold');
  const probed = (usage: AccountUsage) => async (h: Harness, a: import('../src/harness.ts').Account) => { h.setAccountUsage(a.id, usage); return usage; };
  probe = probed({ ok: false, checked_at: new Date().toISOString(), windows: [], models: [], error: 'fixture probe failed' });
  hc.h.db.run(`UPDATE accounts SET usage_at='2000-01-01T00:00:00Z' WHERE id=?`, claudeOf(hc.h).id);   // stale: the owner probes
  assert.equal(((await shared.get('openwatt')!.refreshUsage!(claudeOf(companyH('openwatt')))) as { ok: boolean }).ok, false);
  for (const id of ['beautifulcode', 'openwatt'] as const) assert.equal(JSON.parse(claudeOf(companyH(id)).usage_json!).ok, true, `${id} keeps its successful reading`);
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), behindExhaustion).turns, 0, 'still held after the failed probe');
  for (const id of IDS) assert.equal(JSON.parse(claudeOf(companyH(id)).usage_json!).windows[0].used_pct, 100, `${id} still reads the exhausted window`);
  // A newer successful reading that clears the window lets the work run.
  probe = probed({ ok: true, checked_at: new Date().toISOString(), windows: [{ key: 'five_hour', label: '5h', used_pct: 10, resets_at: later }], models: [{ id: 'claude-fixture' }] });
  hc.h.db.run(`UPDATE accounts SET usage_at='2000-01-01T00:00:00Z' WHERE id=?`, claudeOf(hc.h).id);
  await shared.get('openwatt')!.refreshUsage!(claudeOf(companyH('openwatt')));
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), behindExhaustion).turns, 1, 'runs once a newer reading clears the window');
  // The race at the write: while the owner's probe is pending, a newer exhausted reading lands only in the owner's database;
  // the probe then fails. The others still hold the older healthy reading, so the owner's exhausted one must survive.
  let fail!: () => void;
  const probeFails = new Promise<void>(r => { fail = r; });
  probe = async (h, a) => {
    await probeFails;
    const usage = { ok: false, checked_at: new Date().toISOString(), windows: [], models: [], error: 'fixture probe failed' };
    h.setAccountUsage(a.id, usage);
    return usage;
  };
  hc.h.db.run(`UPDATE accounts SET usage_at='2000-01-01T00:00:00Z' WHERE id=?`, claudeOf(hc.h).id);
  const pending = shared.get('openwatt')!.refreshUsage!(claudeOf(companyH('openwatt')));
  hc.h.setAccountUsage(claudeOf(hc.h).id, { ...exhausted, checked_at: new Date().toISOString() });
  for (const id of ['beautifulcode', 'openwatt'] as const) assert.equal(JSON.parse(claudeOf(companyH(id)).usage_json!).windows[0].used_pct, 10, `${id} still has the older healthy reading`);
  fail(); await pending;
  const ownerReading = JSON.parse(claudeOf(hc.h).usage_json!);
  assert.deepEqual([ownerReading.ok, ownerReading.windows[0].used_pct, ownerReading.failed_probe.error], [true, 100, 'fixture probe failed'], 'the failure is noted beside the newer successful reading');
  const behindRace = queue(companyH('openwatt'), 'worker', 'claude', 'queued during a failed probe');
  companyH('openwatt').setSwitchState(behindRace, { explicit: true });
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), behindRace).turns, 0, 'known exhaustion from the owner still holds the work elsewhere');
  for (const id of ['beautifulcode', 'openwatt'] as const) {
    const copy = JSON.parse(claudeOf(companyH(id)).usage_json!);
    assert.deepEqual([copy.windows[0].used_pct, copy.failed_probe], [100, undefined], `${id} gets the reading without the owner's probe failure`);
  }
  probe = probed({ ok: true, checked_at: new Date().toISOString(), windows: [{ key: 'five_hour', label: '5h', used_pct: 20, resets_at: later }], models: [{ id: 'claude-fixture' }] });
  hc.h.db.run(`UPDATE accounts SET usage_at='2000-01-01T00:00:00Z' WHERE id=?`, claudeOf(hc.h).id);
  await shared.get('openwatt')!.refreshUsage!(claudeOf(companyH('openwatt')));
  assert.equal(JSON.parse(claudeOf(hc.h).usage_json!).failed_probe, undefined, 'a successful reading replaces the noted failure');
  tickAll(); await settle();
  assert.equal(session(companyH('openwatt'), behindRace).turns, 1, 'runs once a newer successful reading clears the window');
  probe = async () => { throw new Error('no provider probe in this test'); };
  await Promise.all([group.stop(50, 5_000), hosts.headcount.stop(50, 5_000)]);
  group.close();
  pass('holds already present or written into one company later, and newer readings, apply to the same sign-in in every company');
} finally {
  for (const c of [() => web.close(), ...IDS.map(id => () => fixtures[id].h.db.raw.close())]) try { c(); } catch { /* cleanup */ }
}

// ── A real three-company Serve process ──
// Fresh homes; Codex stub children; one cap of 2. Pause, drain, restart and resume through the CLI's own Serve.
// OpenWatt's home sits in a folder of its own: only the registry's peer homes protect that folder in the other companies.
const owParent = join(root, 'real', 'openwatt-parent');
const real = Object.fromEntries(IDS.map(id => [id, company(id, `Real ${id}`, id === 'openwatt' ? join(owParent, id) : join(root, 'real', id))])) as Record<Id, ReturnType<typeof company>>;
const evidence = join(root, 'stub-codex.jsonl');
writeFileSync(evidence, '');
const realRegistry = join(root, 'real-registry.json');
writeFileSync(realRegistry, JSON.stringify({ version: 2, revision: 'real-three', companies: IDS.map(id => ({ id, home: real[id].context.home, operator: 'operator' })) }));
for (const id of IDS) {
  const { h, by } = real[id];
  for (const a of h.accounts()) if (a.name !== 'codex') h.setAccountDisabled(by, a.name, true, 'fixture: Codex stub only');
}
writeFileSync(real.headcount.context.configPath, JSON.stringify({ me: 'operator', companyRegistryPath: realRegistry }));
const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
// A Serve administrator with a grant in every company, for the web's company selector.
const { fixtureSession, seedFixtureLogin } = await import('./fixtures/auth-client.ts');
const authDb = join(root, 'real-auth.db');
const credentials = await seedFixtureLogin(authDb, IDS.map(id => ({ company_id: id, staff_id: real[id].by })));
const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: work('codex-profile'), HARNESS_HOME: real.headcount.context.home, HARNESS_COMPANY: 'headcount',
  HARNESS_USER: 'operator', HARNESS_PR_LIFECYCLE: 'off', HARNESS_CODEX_BIN: join(import.meta.dirname, 'fixtures', 'stub-codex-app-server.mjs'),
  STUB_CODEX_EVIDENCE: evidence, HARNESS_AUTH_DB: authDb };
const children = () => readFileSync(evidence, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const childStarts = (id: string) => children().filter(e => e.event === 'spawned' && e.env.HARNESS_COMPANY === id && e.env.HARNESS_SESSION);
const waitFor = async <T>(read: () => T | Promise<T>, failure: () => string): Promise<NonNullable<T>> => {
  const deadline = Date.now() + 25_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(failure());
    await new Promise(r => setTimeout(r, 100));
  }
};
const serveOnce = async (exercise: (output: () => string, url: string, stop: () => Promise<void>) => Promise<void>) => {
  const reserve = createServer();
  await new Promise<void>((ready, fail) => reserve.once('error', fail).listen(0, '127.0.0.1', ready));
  const { port } = reserve.address() as AddressInfo;
  await new Promise<void>((done, fail) => reserve.close(error => error ? fail(error) : done()));
  const url = `http://127.0.0.1:${port}`;
  const control = join(import.meta.dirname, 'fixtures', 'pilot-serve-stop.mjs');
  const serve = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(control).href, cli,
    'serve', '--port', String(port), '--max', '2'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  serve.stdin.on('error', error => { output += error.message; });
  serve.stdout.on('data', d => { output += d; });
  serve.stderr.on('data', d => { output += d; });
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const exited = new Promise<void>(r => serve.on('close', (code, signal) => { exit = { code, signal }; r(); }));
  const stop = async () => {
    serve.stdin.end('stop\n');
    assert.deepEqual(await waitFor(() => exit, () => output), { code: 0, signal: null }, output);
  };
  try {
    await waitFor(() => { if (serve.exitCode !== null) throw new Error(output); return output.includes(`[web] ${url}`); }, () => output);
    await exercise(() => output, url, stop);
    if (!exit) await stop();
  } finally { if (!exit) serve.kill(); await exited; }
};

const serveAdmin = async (url: string, cookie: string, name: string, input: object = {}) => {
  const response = await fetch(url + '/api/serve/' + name, { method: 'POST',
    headers: { cookie, origin: url, 'content-type': 'application/json' }, body: JSON.stringify(input) });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
};

try {
  const work1 = Object.fromEntries(IDS.map(id => [id, queue(real[id].h, 'worker', 'codex', `${id} real work`, 'gpt-fixture')])) as Record<Id, number>;
  await serveOnce(async (output, url) => {
    await waitFor(() => IDS.every(id => session(real[id].h, work1[id]).turns === 1), output);
    for (const id of IDS) {
      const [start, ...more] = childStarts(id);
      assert.equal(more.length, 0, `${id} started once`);
      assert.deepEqual([start.env.HARNESS_HOME, start.env.HARNESS_COMPANY, start.env.HARNESS_SESSION], [real[id].context.home, id, String(work1[id])]);
      assert.ok(session(real[id].h, work1[id]).home_dir!.startsWith(real[id].context.homesDir));
      const turn = children().find(e => e.event === 'turn/start' && e.pid === start.pid);
      assert.ok(turn.sandboxPolicy.writableRoots.includes(real[id].repo));
      for (const other of IDS) if (other !== id) assert.ok(!turn.sandboxPolicy.writableRoots.includes(real[other].repo));
    }
    const cookie = await fixtureSession(url, credentials);
    await serveAdmin(url, cookie, 'pause', { paused: true });
    await waitFor(async () => (await serveAdmin(url, cookie, 'status')).paused?.confirmed_at, output);
    for (const id of IDS) queue(real[id].h, 'worker', 'codex', `${id} held work`, 'gpt-fixture');
    await new Promise(r => setTimeout(r, 2_500));
    for (const id of IDS) assert.equal(session(real[id].h, 2).turns, 0, `${id} held by the Serve-wide pause`);
    for (const id of IDS) assert.ok(JSON.parse(readFileSync(real[id].context.hostAlivePath, 'utf8')).pid > 0, `${id} host alive`);
    assert.equal(JSON.parse(readFileSync(real.beautifulcode.context.hostAlivePath, 'utf8')).serveCompany, 'headcount');
  });
  for (const id of IDS) {
    assert.equal(JSON.parse(readFileSync(real[id].context.hostAlivePath, 'utf8')).clean, true, `${id} drained cleanly`);
    assert.equal(session(real[id].h, 2).status, 'queued', `${id} work retained`);
  }
  pass('a real Serve runs one child per company with company env, homes and workdirs, holds every company on pause and drains cleanly');

  // The next Serve keeps each company's data and retained work; resume runs the held work exactly once per company.
  await serveOnce(async (output, url) => {
    for (const id of IDS) assert.equal(real[id].h.staff('worker').handle, 'worker');
    await new Promise(r => setTimeout(r, 1_500));
    for (const id of IDS) assert.equal(session(real[id].h, 2).turns, 0, `${id} still paused after restart`);
    const cookie = await fixtureSession(url, credentials);
    await serveAdmin(url, cookie, 'pause', { paused: false });
    await waitFor(() => IDS.every(id => session(real[id].h, 2).turns === 1), output);
    for (const id of IDS) assert.equal(childStarts(id).length, 2, `${id}: one child per turn, none duplicated`);
    pass('the restarted Serve keeps company data and the pause, and resumes retained work once per company');

    // The web selector drives runtime actions in the selected scheduled company only: hire and pause in OpenWatt, a worker
    // spawned in BeautifulCode and started by BeautifulCode's own Host.
    const tool = async (company: Id, name: string, args: unknown) => {
      const r = await fetch(`${url}/api/company/${company}/tool/${name}`, { method: 'POST',
        headers: { cookie, origin: url, 'content-type': 'application/json' }, body: JSON.stringify(args) });
      const body = await r.json() as { ok: boolean; result?: any; error?: string };
      assert.equal(r.status, 200, `${company} ${name}: ${JSON.stringify(body)}`);
      return body.result;
    };
    const staffCount = (id: Id) => real[id].h.db.get<{ n: number }>('SELECT COUNT(*) n FROM staff')!.n;
    const before = Object.fromEntries(IDS.map(id => [id, staffCount(id)])) as Record<Id, number>;
    await tool('openwatt', 'staff_hire', { handle: 'helper', name: 'Helper', kind: 'agent', position: 'coder' });
    assert.equal(real.openwatt.h.staff('helper').kind, 'agent');
    assert.deepEqual(IDS.map(id => staffCount(id) - before[id]), [0, 0, 1], 'only OpenWatt hired');
    await tool('openwatt', 'host_pause', { paused: true });
    assert.ok(real.openwatt.h.hostHold(), 'OpenWatt paused');
    assert.ok(!real.headcount.h.hostHold() && !real.beautifulcode.h.hostHold(), 'the others are not');
    const owHeld = queue(real.openwatt.h, 'worker', 'codex', 'held by OpenWatt\'s own pause', 'gpt-fixture');
    const codex = real.beautifulcode.h.accounts().find(a => a.name === 'codex')!;
    real.beautifulcode.h.setAccountUsage(codex.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: 'gpt-fixture' }] });
    const spawned = await tool('beautifulcode', 'worker_spawn', { position: 'coder', brief: 'Spawned from the web', model: 'gpt-fixture' });
    const handle = String(spawned.worker).replace(/^@/, '');
    const sid = real.beautifulcode.h.db.get<{ id: number }>('SELECT x.id FROM sessions x JOIN staff s ON s.id=x.staff_id WHERE s.handle=?', handle)!.id;
    assert.equal(sid, owHeld, 'the spawned session has the same local ID as OpenWatt\'s held one');
    const start = await waitFor(() => childStarts('beautifulcode').find(e => e.env.HARNESS_SESSION === String(sid)), output);
    assert.equal(start.env.HARNESS_HOME, real.beautifulcode.context.home);
    assert.equal(session(real.openwatt.h, owHeld).turns, 0, 'OpenWatt\'s pause holds its own work');
    assert.deepEqual([childStarts('headcount').length, childStarts('openwatt').length], [2, 2], 'nothing started elsewhere');
    await tool('beautifulcode', 'staff_pause', { handle, paused: true });
    assert.equal(real.beautifulcode.h.staff(handle).status, 'paused');
    await tool('openwatt', 'host_pause', { paused: false });
    await waitFor(() => session(real.openwatt.h, owHeld).turns === 1, output);

    // The scheduled company keeps the registry's folder protections: the web refuses a folder holding another company's home,
    // and the Host leaves out one saved without that check.
    const folders = `${url}/api/company/beautifulcode/staff/worker/workdirs`;
    const save = async (list: string[]) => {
      const { version } = await (await fetch(folders, { headers: { cookie } })).json() as { version: number };
      const r = await fetch(folders, { method: 'POST', headers: { cookie, origin: url, 'content-type': 'application/json' },
        body: JSON.stringify({ folders: list, version }) });
      return { status: r.status, body: await r.json() as { ok?: boolean; error?: string } };
    };
    const refused = await save([owParent]);
    assert.ok(refused.status >= 400 && /company database folder/.test(refused.body.error ?? ''), JSON.stringify(refused));
    const extra = realpathSync.native(work('bc-extra')), parent = realpathSync.native(owParent);
    assert.equal((await save([extra])).status, 200);
    real.beautifulcode.h.db.run(`UPDATE staff SET additional_workdirs=? WHERE handle='worker'`, JSON.stringify([extra, parent]));
    const filtered = queue(real.beautifulcode.h, 'worker', 'codex', 'runs with filtered folders', 'gpt-fixture');
    const child = await waitFor(() => childStarts('beautifulcode').find(e => e.env.HARNESS_SESSION === String(filtered)), output);
    const roots: string[] = (await waitFor(() => children().find(e => e.event === 'turn/start' && e.pid === child.pid), output)).sandboxPolicy.writableRoots;
    assert.ok(roots.some(r => companyRootKey(r) === companyRootKey(extra)), `granted folder kept: ${roots}`);
    assert.ok(!roots.some(r => companyRootKey(r) === companyRootKey(parent)), `OpenWatt's folder left out: ${roots}`);
  });
  pass('through a real Serve, the web selector hires, spawns and pauses in the selected scheduled company only, with its folder protections');
} finally {
  for (const c of [...IDS.map(id => () => real[id].h.db.raw.close()), () => rmSync(root, { recursive: true, force: true, maxRetries: 3 })])
    try { c(); } catch (error) { console.error(`cleanup: ${(error as Error).message}`); }
}
