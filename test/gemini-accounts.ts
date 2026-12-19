// T-311: Gemini API-key accounts list models and usage only (design agreed with Riley in C-868). Disposable fixtures; no network:
// fetch is replaced by a stub that serves the documented models.list shape.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-gemini-accounts-'));
process.env.HARNESS_HOME = dir;
delete process.env.HARNESS_COMPANY; delete process.env.HARNESS_SESSION; delete process.env.HARNESS_TOKEN; delete process.env.HARNESS_ACCOUNT;
const { Harness, RoleAccountUnavailableError } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { callTool } = await import('../src/tools.ts');
const { refreshAccounts, accountEnv, accountProcessEnv, withheldKeyVariables, GEMINI_ORIGIN } = await import('../src/accounts.ts');
const { Host } = await import('../src/host.ts');
import type { WorkerBackends } from '../src/host.ts';
import type { CodexServer } from '../src/accounts.ts';
const { modelOptions } = await import('../src/model-options.ts');
const { modelFits } = await import('../src/providers.ts');
const { selectWorker } = await import('../src/worker-selection.ts');

const KEY_A = 'fixture-key-a-0123456789', KEY_B = 'fixture-key-b-9876543210';
process.env.GEMINI_KEY_TEAM_A = KEY_A; process.env.GEMINI_KEY_TEAM_B = KEY_B; delete process.env.GEMINI_KEY_MISSING;

// ── the stub Gemini API: per-key catalogues, paginated ──
type Call = { url: string; key: string | undefined; redirect: unknown };
const calls: Call[] = [];
const model = (id: string, methods = ['generateContent', 'countTokens']) => ({ name: `models/${id}`, displayName: id.toUpperCase(), supportedGenerationMethods: methods });
const pages: Record<string, any[]> = {
  [KEY_A]: [
    { models: [model('gemini-3-pro'), model('text-embedding-005', ['embedContent'])], nextPageToken: 'p2' },
    { models: [model('gemini-3-flash'), model('gemini-3-pro')], nextPageToken: '' },
  ],
  [KEY_B]: [{ models: [model('gemini-3-flash-lite')] }],
};
let mode: 'ok' | 'invalid' | 'down' | 'loop' | 'empty' = 'ok';
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input)), key = init.headers?.['x-goog-api-key'];
  calls.push({ url: url.toString(), key, redirect: init.redirect });
  assert.equal(url.origin, GEMINI_ORIGIN, 'fixed origin');
  assert.equal(url.pathname, '/v1beta/models');
  assert.ok(!url.toString().includes(KEY_A) && !url.toString().includes(KEY_B), 'the key never goes in the URL');
  if (mode === 'down') throw new TypeError(`fetch failed for key ${key}`);
  if (mode === 'invalid') return new Response(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: `API key not valid: ${key}` } }), { status: 400 });
  if (mode === 'loop') return new Response(JSON.stringify({ models: [model('gemini-3-pro')], nextPageToken: 'same' }), { status: 200 });
  if (mode === 'empty') return new Response(JSON.stringify({}), { status: 200 });
  const list = pages[key!] ?? [];
  const index = url.searchParams.get('pageToken') === 'p2' ? 1 : 0;
  return new Response(JSON.stringify(list[index] ?? { models: [] }), { status: 200 });
}) as typeof fetch;

const h = new Harness(new DB(join(dir, 'test.db')));
try {
  h.ensureDefaultAccounts();
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  const boss = h.staff('boss').id, define = (args: object) => JSON.parse(callTool({ h, staffId: boss }, 'account_define', args));

  // ── registration: api_key_env only, the variable NAME only, never a default model or a seeded account ──
  assert.equal(h.accounts().some(a => a.provider === 'gemini'), false, 'no Gemini account is seeded');
  const a = define({ name: 'gemini-a', provider: 'gemini', value: 'GEMINI_KEY_TEAM_A' });
  assert.equal(a.provider, 'gemini'); assert.equal(a.kind, 'api_key_env', 'kind defaults to api_key_env'); assert.equal(a.runnable, false);
  assert.match(a.no_runtime_reason, /list models and usage only/);
  assert.ok(!JSON.stringify(a).includes(KEY_A), 'the key itself is never returned');
  const b = define({ name: 'gemini-b', provider: 'gemini', kind: 'api_key_env', value: 'GEMINI_KEY_TEAM_B' });
  define({ name: 'gemini-missing', provider: 'gemini', value: 'GEMINI_KEY_MISSING' });
  assert.throws(() => h.defineAccount({ name: 'gemini-a', kind: 'default' }), /lists models only; register a new account/, 'an API-key account cannot start running agents');
  assert.throws(() => h.defineAccount({ name: 'gemini-x', provider: 'gemini', value: KEY_A.replace(/-/g, ' ') }), /NAME of an environment variable/);
  assert.throws(() => h.defineAccount({ name: 'gemini-x', provider: 'gemini', value: 'GEMINI_KEY_TEAM_A', default_model: 'gemini-3-pro' }), /no default model/);
  assert.throws(() => h.defineAccount({ name: 'gemini-a', provider: 'claude' }), /register a new account/, 'a Gemini account cannot become runnable');
  assert.throws(() => h.defineAccount({ name: 'codex', provider: 'gemini' }), /register a new account/, 'a runnable account cannot become Gemini');
  assert.throws(() => h.defineAccount({ name: 'gemini-x', provider: 'vertex' as any }), /"claude", "codex" or "gemini"/);
  assert.ok(accountEnv(h.account('gemini-a')).error, 'no session environment is built for a Gemini account');
  console.log('PASS registration: api_key_env NAME only, no seed, no default model, no provider crossing');

  // ── model discovery: two accounts, paginated, generateContent only, models/ prefix normalized ──
  // Probe only the accounts served by this test's Gemini fetch stub.
  await Promise.all(['gemini-a', 'gemini-b', 'gemini-missing'].map(name => refreshAccounts(h, name)));
  const view = (name: string) => h.accountView(h.account(name)).usage!;
  assert.equal(view('gemini-a').ok, true);
  assert.deepEqual(view('gemini-a').models.map(m => m.id), ['gemini-3-pro', 'gemini-3-flash'], 'paged, filtered, deduplicated');
  assert.equal(view('gemini-a').models[0].name, 'GEMINI-3-PRO');
  assert.deepEqual(view('gemini-b').models.map(m => m.id), ['gemini-3-flash-lite'], 'each account keeps its own catalogue');
  const aCalls = calls.filter(c => c.key === KEY_A);
  assert.equal(aCalls.length, 2, 'two pages for account A');
  assert.equal(new URL(aCalls[1].url).searchParams.get('pageToken'), 'p2');
  assert.ok(calls.every(c => c.redirect === 'error'), 'redirects are refused');
  // usage: explicit unavailable state, never zero; no synthetic windows or samples
  const ua = view('gemini-a');
  assert.deepEqual(ua.windows, []);
  assert.deepEqual(ua.unavailable!.map(x => x.field), ['quota', 'credits', 'tokens']);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM usage_samples WHERE provider=?', 'gemini')!.n, 0, 'no usage samples');
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM ledger l JOIN accounts a ON a.id=l.account_id WHERE a.provider=?', 'gemini')!.n, 0, 'no ledger rows');
  const listed = JSON.parse(callTool({ h, staffId: boss }, 'account_list', {})).find((x: any) => x.name === 'gemini-a');
  assert.equal(listed.runnable, false); assert.deepEqual(listed.limits, []); assert.equal(listed.unavailable.length, 3);
  assert.deepEqual(listed.models, ['gemini-3-pro', 'gemini-3-flash']);
  // missing key: a failed refresh, distinct from an empty catalogue
  const missing = view('gemini-missing');
  assert.equal(missing.ok, false); assert.match(missing.error!, /GEMINI_KEY_MISSING.*not set/);
  assert.equal(calls.some(c => c.key === undefined), false, 'no request without a key');
  console.log('PASS discovery: two accounts, pagination, generateContent filter; usage unavailable, not zero; missing key fails');

  // ── failures: sanitized, kept distinct from a successful empty list ──
  const refreshB = async () => { await refreshAccounts(h, 'gemini-b'); return view('gemini-b'); };
  mode = 'invalid';
  let r = await refreshB();
  assert.equal(r.ok, false); assert.match(r.error!, /HTTP 400 INVALID_ARGUMENT/); assert.ok(!r.error!.includes(KEY_B), 'key redacted from provider errors');
  mode = 'down';
  r = await refreshB();
  assert.equal(r.ok, false); assert.match(r.error!, /unreachable/); assert.ok(!r.error!.includes(KEY_B), 'key redacted from transport errors');
  mode = 'loop';
  r = await refreshB();
  assert.equal(r.ok, false); assert.match(r.error!, /repeated a page token/, 'pagination is bounded');
  mode = 'empty';
  r = await refreshB();
  assert.equal(r.ok, true); assert.deepEqual(r.models, [], 'a successful empty catalogue is ok with no models');
  mode = 'ok';
  r = await refreshB();
  assert.deepEqual(r.models.map(m => m.id), ['gemini-3-flash-lite']);
  console.log('PASS failures: invalid key, unreachable, looping pages are sanitized failures; empty list is a success');

  // ── naming: Gemini IDs never fit Codex; Codex aliases still do ──
  for (const id of ['gemini-3-pro', 'models/gemini-3-flash', 'gemma-3-27b-it']) {
    assert.equal(modelFits('codex', id), false, `${id} is not Codex`); assert.equal(modelFits('gemini', id), true);
  }
  for (const id of ['gpt-6.1-sol', 'o3', 'codex-mini', 'astra-2']) assert.equal(modelFits('codex', id), true, `${id} still fits Codex`);
  assert.equal(modelFits('claude', 'gemini-3-pro'), false);
  console.log('PASS naming: Gemini IDs rejected by the Codex matcher without breaking Codex aliases');

  // ── pickers: only runnable accounts are offered ──
  const options = modelOptions(h);
  assert.equal(options.models.some(m => m.provider === 'gemini' || m.id.startsWith('gemini')), false, 'no Gemini models in runnable pickers');

  // ── explicit writes are refused server-side ──
  h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker' });
  assert.throws(() => h.definePosition({ slug: 'worker', account: 'gemini-a' }), /cannot run agent sessions/, 'role account');
  assert.throws(() => h.definePosition({ slug: 'worker', worker_model_pairs: [{ account_id: a.id, model: 'gemini-3-pro' }] }), /cannot run agent sessions/, 'role pair');
  h.hire({ handle: 'agent-one', kind: 'agent', position: 'worker' });
  assert.throws(() => h.setStaff('agent-one', { account: 'gemini-a' }), /cannot run agent sessions/, 'staff default');
  assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', account: 'gemini-a' }), /cannot run agent sessions/, 'spawn account');
  assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model: 'gemini-3-pro' }), /listed only by gemini-a, which cannot run agent sessions/, 'spawn model');
  // a live session: switch and handover targets
  const claudeUsage = { ok: true, checked_at: new Date().toISOString(), models: [{ id: 'claude-opus-5-5', default: true }], default_model: 'claude-opus-5-5',
    windows: [{ label: 'Weekly', key: 'claude:seven_day', used_pct: 10, duration_ms: 7 * 86400_000, resets_at: new Date(Date.now() + 3 * 86400_000).toISOString() }] };
  h.setAccountUsage(h.account('claude').id, claudeUsage);
  const spawned = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work' });
  const sid = Number(spawned.session.slice(2));
  assert.equal(h.session(sid).runtime, 'claude', 'normal selection still works beside Gemini accounts');
  const selected = JSON.parse(h.db.get<{ payload: string }>(`SELECT payload FROM events WHERE type='session.selected' AND entity_id=? ORDER BY id DESC LIMIT 1`, sid)!.payload);
  for (const name of ['gemini-a', 'gemini-b']) assert.ok(selected.excluded.some((x: any) => x.account === name && /list models and usage only/.test(x.reason)), `${name} shown as excluded once`);
  assert.equal(selected.excluded.filter((x: any) => x.account === 'gemini-a').length, 1);
  assert.throws(() => h.requestSwitch(boss, `S-${sid}`, { account: 'gemini-a' }), /cannot run agent sessions/, 'switch account');
  assert.throws(() => h.requestSwitch(boss, `S-${sid}`, { model: 'gemini-3-pro' }), /listed only by gemini-a, which cannot run agent sessions/, 'switch model');
  assert.throws(() => h.requestHandover(boss, `S-${sid}`, { account: 'gemini-b', model: 'gemini-3-flash-lite' }), /cannot run agent sessions/, 'handover target');
  // tool surface
  assert.throws(() => callTool({ h, staffId: boss }, 'position_define', { slug: 'worker', account: 'gemini-a' }), /cannot run agent sessions/, 'tool surface');
  assert.throws(() => callTool({ h, staffId: boss }, 'staff_set', { handle: 'agent-one', model: 'gemini-3-flash' }), /listed only by gemini-a, which cannot run agent sessions/, 'staff model');
  console.log('PASS explicit choices: role account/pairs, staff, spawn, switch and handover refuse Gemini; selection lists it as excluded');

  // ── Gemini key variables never reach worker processes (review round 1) ──
  {
    process.env.ANTHROPIC_KEY_TEAM_C = 'fixture-anthropic-c';
    const claudeKey = h.defineAccount({ name: 'claude-key', provider: 'claude', kind: 'api_key_env', value: 'ANTHROPIC_KEY_TEAM_C' });
    assert.deepEqual(withheldKeyVariables(h).sort(), ['GEMINI_KEY_MISSING', 'GEMINI_KEY_TEAM_A', 'GEMINI_KEY_TEAM_B']);
    const leaks = (env: Record<string, string | undefined>) => Object.entries(env).filter(([, v]) => v === KEY_A || v === KEY_B).map(([k]) => k);
    for (const account of [h.account('claude'), h.account('codex'), claudeKey, null]) {
      const { env } = accountProcessEnv(h, account);
      assert.deepEqual(leaks(env), [], `no Gemini key in the ${account?.name ?? 'default'} worker environment`);
    }
    assert.equal(accountProcessEnv(h, claudeKey).env.ANTHROPIC_API_KEY, 'fixture-anthropic-c', 'a Claude API key account still gets its key');
    assert.equal(process.env.GEMINI_KEY_TEAM_A, KEY_A, 'the host keeps the key for its own probe');
    // A disabled Gemini account's variable stays withheld.
    h.setAccountDisabled(boss, b.id, true, 'fixture');
    assert.deepEqual(leaks(accountProcessEnv(h, h.account('claude')).env), []);
    h.setAccountDisabled(boss, b.id, false);
    if (process.platform === 'win32') {   // names are case-insensitive on Windows
      h.defineAccount({ name: 'gemini-lower', provider: 'gemini', value: 'gemini_key_team_a' });
      h.defineAccount({ name: 'gemini-a', value: 'GEMINI_KEY_UNSET' });
      // Only gemini-lower now names GEMINI_KEY_TEAM_A, in lower case; it must still be withheld.
      assert.deepEqual(leaks(accountProcessEnv(h, h.account('claude')).env), [], 'withheld under another casing');
      h.defineAccount({ name: 'gemini-a', value: 'GEMINI_KEY_TEAM_A' });
      h.deleteAccount('gemini-lower');
    }
    // Both real Host launch paths: the environment handed to the Claude SDK and to the Codex app-server.
    const seen: { runtime: string; env: Record<string, string | undefined> }[] = [];
    const backends: WorkerBackends = {
      codex: (options) => {
        seen.push({ runtime: 'codex', env: { ...options.env } });
        let exit!: () => void;
        const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
          async request(method: string) {
            if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'fixture-thread' } };
            if (method === 'turn/start') { setTimeout(() => mock.onNotify('turn/completed', { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed' } }), 0); return { turn: { id: 'fixture-turn' } }; }
            return { data: [] };
          } };
        return mock as unknown as CodexServer;
      },
      query: ((args: any) => {
        seen.push({ runtime: 'claude', env: { ...args.options.env } });
        return (async function* () {
          const next = await args.prompt.next(); yield { ...next.value, isReplay: true };
          yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [next.value.uuid] };
        })();
      }) as unknown as NonNullable<WorkerBackends['query']>,
    };
    const host = new Host(h, { backends, log: () => {} });
    let n = 0;
    for (const runtime of ['claude', 'codex'] as const) {
      const staff = h.hire({ handle: `env-${runtime}-${++n}`, kind: 'agent', position: 'worker' });
      const id = h.queuePrompt(staff.id, 'Environment fixture', { position: 'worker' });
      const home = join(dir, `session-${id}`); mkdirSync(home, { recursive: true });
      h.db.run('UPDATE sessions SET home_dir=?,runtime=?,account_id=?,model=?,token=? WHERE id=?', home, runtime, h.account(runtime).id, runtime === 'claude' ? 'claude-opus-5-5' : 'gpt-fixture', 'fixture-token', id);
      await host.runTurn(id);
    }
    assert.deepEqual(seen.map(x => x.runtime).sort(), ['claude', 'codex'], 'both launch paths ran');
    for (const { runtime, env } of seen) {
      assert.deepEqual(leaks(env), [], `the ${runtime} worker process cannot read either Gemini key`);
      for (const name of ['GEMINI_KEY_TEAM_A', 'GEMINI_KEY_TEAM_B']) assert.equal(name in env, false, `${name} absent for ${runtime}`);
    }
    delete process.env.ANTHROPIC_KEY_TEAM_C;
    console.log('PASS Gemini key variables withheld from Claude and Codex worker environments (helper and both Host launch paths)');
  }

  // ── stored Gemini references: an explicit person pair, and Gemini among a role's alternatives during exhaustion migration ──
  // Writes refuse Gemini, so these rows are stored directly, as data written before the rule (or by hand) would be.
  for (const mode of ['swap', 'handover', 'gemini-only'] as const) {
    const g = new Harness(new DB(':memory:'));
    const reading = (ids: string[]) => ({ ok: true, checked_at: new Date().toISOString(), windows: [], models: ids.map(id => ({ id })) });
    const alpha = g.defineAccount({ name: 'alpha', provider: 'claude', kind: 'config_dir', value: join(dir, 'r6-alpha') });
    const beta = g.defineAccount({ name: 'beta', provider: 'claude', kind: 'config_dir', value: join(dir, 'r6-beta') });
    const gem = g.defineAccount({ name: 'gem', provider: 'gemini', value: 'GEMINI_KEY_TEAM_A' });
    for (const [acc, ids] of [[alpha, ['claude-opus-5-5']], [beta, ['claude-opus-5-5']], [gem, ['gemini-3-pro', 'claude-opus-5-5']]] as const) g.setAccountUsage(acc.id, reading([...ids]));
    g.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
    g.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager', kind: 'worker', exhaustion_migration: mode === 'handover' ? 'handover' : 'swap',
      worker_model_pairs: [{ account_id: alpha.id, model: 'claude-opus-5-5' }, ...(mode === 'gemini-only' ? [] : [{ account_id: beta.id, model: 'claude-opus-5-5' }])] });
    // Gemini listed before the runnable alternative, with a model a runnable account also lists, so order or name alone cannot save it.
    const pairs = JSON.parse(g.position('worker').worker_model_pairs!);
    pairs.splice(1, 0, { account_id: gem.id, account: 'gem', model: 'claude-opus-5-5' }, { account_id: gem.id, account: 'gem', model: 'gemini-3-pro' });
    g.db.run('UPDATE positions SET worker_model_pairs=? WHERE slug=?', JSON.stringify(pairs), 'worker');
    const bossR6 = g.hire({ handle: 'boss', kind: 'human', position: 'manager' });
    const me = g.hire({ handle: 'agent', kind: 'agent', position: 'worker', manager: 'boss' });

    if (mode === 'swap') {
      // Explicit person pair stored on the Gemini account: refused before and inside explicit selection; nothing is queued on it.
      const pinned = g.hire({ handle: 'pinned', kind: 'agent', position: 'worker', manager: 'boss' });
      g.db.run('UPDATE staff SET account_id=?, model=? WHERE id=?', gem.id, 'gemini-3-pro', pinned.id);
      assert.throws(() => g.queuePrompt(pinned.id, 'pinned task', { position: 'worker' }),
        (e: Error) => e instanceof RoleAccountUnavailableError && /gem.*cannot run agent sessions.*list models and usage only/.test(e.message), 'stored explicit Gemini pair refused');
      assert.throws(() => (g as any).explicitSelection(g.staff('pinned'), g.position('worker'), g.account('gem'), 'gemini-3-pro'),
        (e: Error) => e instanceof RoleAccountUnavailableError && /list models and usage only/.test(e.message), 'explicit selection itself refuses it');
      assert.equal(g.db.all('SELECT 1 FROM sessions WHERE staff_id=?', pinned.id).length, 0, 'no session created on Gemini');
    }

    const sid = g.queuePrompt(me.id, 'original task', { position: 'worker' });
    g.db.run("UPDATE sessions SET account_id=?, model='claude-opus-5-5', runtime='claude', sdk_session_id='native-1' WHERE id=?", alpha.id, sid);
    g.pauseAccount(alpha.id, '2099-01-01T00:00:00.000Z', 'weekly limit reached');
    const hostR6 = new Host(g, { maxConcurrent: 5, debounceMs: 0, log: () => {} });
    (hostR6 as any).usageDue = Infinity; (hostR6 as any).clockDue = Infinity;
    const dispatched: number[] = [];
    (hostR6 as any).runTurn = async (id: number) => { dispatched.push(id); };
    for (let i = 0; i < 3; i++) hostR6.tick();
    const rows = g.db.all<{ id: number; account_id: number | null; runtime: string | null; status: string; switch_json: string | null }>('SELECT id, account_id, runtime, status, switch_json FROM sessions WHERE staff_id=? ORDER BY id', me.id);
    for (const r of rows) {
      assert.notEqual(r.account_id, gem.id, `${mode}: no session is placed on the Gemini account`);
      assert.notEqual(r.runtime, 'gemini', `${mode}: no session runs a Gemini runtime`);
      const pending = r.switch_json ? JSON.parse(r.switch_json).pending : undefined;
      assert.notEqual(pending?.account_id, gem.id, `${mode}: no pending switch targets Gemini`);
    }
    for (const id of dispatched) assert.notEqual(g.session(id).account_id, gem.id, `${mode}: nothing dispatched on Gemini`);
    if (mode === 'swap') {
      assert.equal(g.switchState(g.session(sid)).pending?.account_id, beta.id, 'swap moves to the runnable alternative, skipping Gemini');
      const note = await (hostR6 as any).applySwitch(g.session(sid), join(dir, 'r6-swap-home'), me);
      assert.ok(note); assert.equal(g.session(sid).account_id, beta.id); assert.equal(g.session(sid).runtime, 'claude');
    } else if (mode === 'handover') {
      const next = rows.find(r => r.id !== sid)!;
      assert.equal(g.session(sid).status, 'done'); assert.equal(next.status, 'queued');
      assert.equal(g.switchState(g.session(next.id)).pending?.account_id, beta.id, 'the successor targets the runnable alternative');
    } else {
      assert.equal(rows.length, 1); assert.equal(g.session(sid).account_id, alpha.id, 'with only Gemini as an alternative the work waits on its account');
      assert.equal(g.switchState(g.session(sid)).pending, undefined);
      assert.deepEqual(dispatched, [], 'and nothing is dispatched');
      const waiting = g.db.all<{ summary: string }>("SELECT summary FROM events WHERE type='session.migration_waiting'");
      assert.ok(waiting.some(e => /eligible/i.test(e.summary) && /gem.*list models and usage only/.test(e.summary)), 'the wait says Gemini was excluded');
    }
    void bossR6;
  }
  console.log('PASS stored Gemini references: explicit pair refused; exhaustion swap/handover skip Gemini, and with only Gemini left the work waits');

  // ── only Gemini configured: default/auto selection fails visibly, never runs on Gemini ──
  h.setStaff('agent-one', { account: '' });
  for (const name of ['claude', 'codex']) h.setAccountDisabled(boss, h.account(name).id, true, 'fixture: only Gemini left');
  process.env.HARNESS_ACCOUNT = 'gemini-a';
  assert.equal(h.defaultAccount(), null, 'a Gemini HARNESS_ACCOUNT is never the default');
  assert.match(h.disabledDefaultAccountWarning()!, /cannot run sessions/);
  assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'Work' }),
    (e: Error) => e instanceof RoleAccountUnavailableError && /gemini-a.*list models and usage only/.test(e.message));
  const direct = selectWorker([{ account_id: a.id, model: null }, 'gemini-3-pro'], [h.account('gemini-a')], new Map());
  assert.equal(direct.choice, undefined); assert.equal(direct.excluded.length, 1);
  delete process.env.HARNESS_ACCOUNT;
  console.log('PASS only Gemini configured: no default, no selection, visible reason');
} finally {
  globalThis.fetch = realFetch;
  try { (h.db as unknown as { raw: { close(): void } }).raw.close(); rmSync(dir, { recursive: true, force: true }); } catch { /* a temp dir left behind is harmless */ }
}
