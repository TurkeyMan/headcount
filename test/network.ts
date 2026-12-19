// T-8: per-role network access. Disposable temp home and fake backends only; no provider calls.
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { effectiveNetwork, networkNotice } from '../src/network.ts';
const fixture = mkdtempSync(join(import.meta.dirname, 'network-fixture-'));
process.env.HARNESS_HOME = fixture;
delete process.env.HARNESS_WORKER_WORKDIRS;
delete process.env.HARNESS_CODEX_SANDBOX;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { usageHistory } = await import('../src/usage.ts');
const { callTool } = await import('../src/tools.ts');
const { parseManagedCommand } = await import('../src/management-writes.ts');
import type { WorkerBackends } from '../src/host.ts';
import type { CodexServer } from '../src/accounts.ts';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
let count = 0;
async function test(name: string, fn: () => void | Promise<void>) { await fn(); console.log(`PASS ${++count} ${name}`); }

  await test('effective network: default on, role can remove, operator ceiling wins, full access and Claude are labelled honestly', () => {
    const net = (role: number | null, runtime: string, codexSandbox: 'confined' | 'full' = 'confined', codexNetworkEnv = true) =>
      effectiveNetwork({ role, runtime, codexSandbox, codexNetworkEnv });
    assert.deepEqual([net(null, 'codex').on, net(1, 'codex').on, net(0, 'codex').on], [true, true, false]);
    assert.equal(net(1, 'codex', 'confined', false).on, false, 'a role cannot grant past HARNESS_CODEX_NETWORK=off');
    assert.equal(net(1, 'codex', 'confined', false).label, 'Network off (operator setting)');
    assert.equal(net(0, 'codex').label, 'Network off (role)');
    assert.deepEqual(net(0, 'codex', 'full'), { role: false, on: true, enforced: 'none', label: 'Network on: full access, role setting not enforced' });
    assert.equal(net(0, 'claude').on, false);
    assert.equal(net(0, 'claude').enforced, 'web-tools');
    assert.match(net(0, 'claude').label, /shell network not enforced/);
    assert.equal(net(null, 'claude', 'confined', false).on, true, 'the Codex ceiling does not apply to Claude');
    assert.equal(networkNotice(net(0, 'codex').label, net(0, 'codex')), undefined);
    assert.match(networkNotice(null, net(0, 'codex'))!, /Network off \(role\)/, 'a restriction is announced on the first turn');
    assert.equal(networkNotice(null, net(null, 'codex')), undefined, 'the default is not');
    assert.match(networkNotice('Network off (role)', net(null, 'codex'))!, /Network on\./, 'a change back is');
  });

  await test('migration adds positions.network and sessions.network_told to an older database without touching rows', () => {
    const path = join(fixture, 'old.db');
    const old = new DB(path);
    old.run("INSERT INTO positions (slug,title,created_at) VALUES ('legacy','Legacy','2026-01-01')");
    old.raw.exec('ALTER TABLE positions DROP COLUMN network; ALTER TABLE positions DROP COLUMN codex_sandbox; ALTER TABLE sessions DROP COLUMN network_told;');
    old.raw.close();
    const reopened = new DB(path);
    const cols = (t: string) => reopened.all<{ name: string }>(`PRAGMA table_info(${t})`).map(c => c.name);
    assert.ok(cols('positions').includes('network'));
    assert.equal(reopened.get<{codex_sandbox: string | null}>("SELECT codex_sandbox FROM positions WHERE slug='legacy'")?.codex_sandbox, null);
    assert.ok(cols('sessions').includes('network_told'));
    assert.deepEqual({ ...reopened.get<object>('SELECT slug,title,network FROM positions WHERE slug=?', 'legacy') }, { slug: 'legacy', title: 'Legacy', network: null });
    reopened.raw.close();
    new DB(path).raw.close();   // idempotent on a migrated database
  });

  const h = new Harness(new DB(join(fixture, 'main.db')));
  h.definePosition({ slug: 'operator-role', title: 'Operator', can_manage: true });
  const boss = h.hire({ handle: 'boss', kind: 'human', position: 'operator-role' });

  await test('position_define sets, keeps and clears the knob; the managed (company) write path accepts it', () => {
    h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
    assert.equal(h.position('coder').network, null);
    callTool({ h, staffId: boss.id }, 'position_define', { slug: 'coder', network: false });
    assert.equal(h.position('coder').network, 0);
    h.definePosition({ slug: 'coder', description: 'unrelated edit' });
    assert.equal(h.position('coder').network, 0, 'omitting network keeps it');
    h.definePosition({ slug: 'coder', network: null });
    assert.equal(h.position('coder').network, null);
    assert.equal(parseManagedCommand({ name: 'position_define', args: { slug: 'coder', network: false } }).args.network, false);
    assert.throws(() => h.definePosition({ slug: 'coder', network: 'no' as never }), /network must be/);
  });

  h.defineAccount({ name: 'codex', provider: 'codex', kind: 'default' });
  h.defineAccount({ name: 'claude', provider: 'claude', kind: 'default' });
  seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
  let nonce = 0;
  const session = (runtime: 'codex' | 'claude') => {
    const staff = h.hire({ handle: `net-${++nonce}`, kind: 'agent', position: 'coder' });
    const id = h.queuePrompt(staff.id, 'Network fixture', { position: 'coder' });
    const home = join(fixture, `session-${id}`); mkdirSync(home);
    h.db.run('UPDATE sessions SET home_dir=?,runtime=?,account_id=?,model=?,token=? WHERE id=?', home, runtime, h.account(runtime).id, runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-fixture', 'fixture-token', id);
    return id;
  };
  const calls: { method: string; params: any }[] = [], configs: string[][] = [], prompts: string[] = [];
  const backends: WorkerBackends = {
    codex: options => {
      configs.push(options.config ?? []);
      let exit!: () => void;
      const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
        async request(method: string, params: any) {
          calls.push({ method, params });
          if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'fixture-thread' } };
          if (method === 'turn/start') {
            prompts.push(params.input[0].text);
            setTimeout(() => mock.onNotify('turn/completed', { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed' } }), 0);
            return { turn: { id: 'fixture-turn' } };
          }
          return { data: [] };
        } };
      return mock as unknown as CodexServer;
    },
    query: ((args: any) => {
      calls.push({ method: 'query', params: args.options });
      return (async function* () {
        const next = await args.prompt.next(); prompts.push(next.value.message.content); yield { ...next.value, isReplay: true };
        yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [next.value.uuid] };
      })();
    }) as unknown as NonNullable<WorkerBackends['query']>,
  };
  const host = new Host(h, { codexSandbox: 'confined', codexNetwork: true, backends, log: () => {} });
  const turn = async (id: number, text = 'next') => { if (h.session(id).status !== 'queued') h.queuePrompt(h.session(id).staff_id, text, { position: 'coder' }); await host.runTurn(id); assert.equal(h.session(id).error, null); };

  await test('Codex: role setting reaches turn/start and the launch config every turn; a change is announced once', async () => {
    h.definePosition({ slug: 'coder', network: null });
    const id = session('codex');
    await turn(id);
    const policy = () => calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy;
    assert.equal(policy().networkAccess, true);
    assert.ok(configs.at(-1)!.includes('sandbox_workspace_write.network_access=true'));
    assert.doesNotMatch(prompts.at(-1)!, /\[Host\] Network/, 'the default is not announced on a first turn');
    assert.equal(h.session(id).network_told, 'Network on', 'but it is recorded, so a later change is detected');
    await turn(id);
    assert.doesNotMatch(prompts.at(-1)!, /\[Host\] Network/, 'unchanged: not repeated');
    h.definePosition({ slug: 'coder', network: false });
    await turn(id);
    assert.equal(policy().networkAccess, false);
    assert.ok(configs.at(-1)!.includes('sandbox_workspace_write.network_access=false'));
    assert.match(prompts.at(-1)!, /\n\n\[Host\] Network access for this session: Network off \(role\)\.$/, 'appended after the work');
    assert.equal(h.session(id).network_told, 'Network off (role)');
  });

  await test('Codex sandbox override persists on resume and inherits the Serve setting when cleared', async () => {
    const manager = h.hire({ handle: 'agent-manager', kind: 'agent', position: h.definePosition({
      slug: 'managers', title: 'Managers', can_manage: true,
    }).slug });
    assert.throws(() => callTool({ h, staffId: manager.id }, 'position_define', { slug: 'coder', codex_sandbox: 'full' }), /human manager/);
    const member = h.hire({ handle: 'member', kind: 'human' });
    for (const value of ['full', null])
      assert.throws(() => callTool({ h, staffId: member.id }, 'position_define', { slug: 'coder', codex_sandbox: value }), /human manager/);
    callTool({ h, staffId: boss.id }, 'position_define', { slug: 'coder', codex_sandbox: 'full' });
    h.definePosition({ slug: 'coder', description: 'An unrelated edit', network: false });
    assert.equal(h.position('coder').codex_sandbox, 'full');

    const id = session('codex');
    const verify = (method: string, mode: string, notice: RegExp) => {
      const launch = calls.findLast(c => c.method === method)!.params;
      assert.equal(launch.sandbox, mode);
      assert.match(launch.developerInstructions, notice);
      assert.equal(host.workspaceView(id).codexSandbox, mode === 'danger-full-access' ? 'full' : 'confined');
    };
    await turn(id);
    verify('thread/start', 'danger-full-access', /Codex sandbox: full/);
    assert.deepEqual(calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy, { type: 'dangerFullAccess' });
    assert.ok(!configs.at(-1)!.some(option => option.startsWith('sandbox_workspace_write.network_access=')));

    await turn(id);
    verify('thread/resume', 'danger-full-access', /Codex sandbox: full/);
    assert.deepEqual(calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy, { type: 'dangerFullAccess' });

    callTool({ h, staffId: boss.id }, 'position_define', { slug: 'coder', codex_sandbox: null });
    await turn(id);
    verify('thread/resume', 'workspace-write', /Codex sandbox: confined/);
    assert.equal(calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy.type, 'workspaceWrite');
    assert.ok(configs.at(-1)!.includes('sandbox_workspace_write.network_access=false'));

    const fullByDefault = new Host(h, { codexSandbox: 'full', backends, log: () => {} });
    assert.equal(fullByDefault.workspaceView(id).codexSandbox, 'full');
    h.definePosition({ slug: 'coder', codex_sandbox: 'confined' });
    assert.equal(fullByDefault.workspaceView(id).codexSandbox, 'confined');
    h.definePosition({ slug: 'coder', codex_sandbox: null });
  });

  await test('Codex: operator ceiling off keeps network off even for a role set on', async () => {
    h.definePosition({ slug: 'coder', network: true });
    const ceiling = new Host(h, { codexSandbox: 'confined', codexNetwork: false, backends, log: () => {} });
    const id = session('codex');
    await ceiling.runTurn(id);
    assert.equal(calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy.networkAccess, false);
    assert.equal(ceiling.network(h.session(id)).label, 'Network off (operator setting)');
  });

  const backgroundTools = ['Monitor', 'ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger'];
  const claudeOptions = (): Options => calls.findLast(c => c.method === 'query')!.params;

  await test('Claude always disallows background tools and disallows web tools when network is off', async () => {
    h.definePosition({ slug: 'coder', network: false });
    const id = session('claude');
    await turn(id);
    assert.deepEqual(claudeOptions().disallowedTools, [...backgroundTools, 'WebFetch', 'WebSearch']);
    assert.match(prompts.at(-1)!, /Web tools off \(role\); shell network not enforced/);
    h.definePosition({ slug: 'coder', network: null });
    await turn(id);
    assert.deepEqual(claudeOptions().disallowedTools, backgroundTools);
    assert.match(prompts.at(-1)!, /Network on\./);
  });

  await test('Claude PreToolUse denies background work and permits foreground Bash and Agent', async () => {
    await turn(session('claude'));
    const hook = claudeOptions().hooks!.PreToolUse![0].hooks[0];
    const useTool = (tool_name: string, tool_input: unknown) => hook({
      hook_event_name: 'PreToolUse', session_id: 'fixture-session', transcript_path: '', cwd: fixture,
      tool_name, tool_input, tool_use_id: 'fixture-tool',
    }, 'fixture-tool', { signal: new AbortController().signal });

    const denied: [string, object][] = [
      ...backgroundTools.map((name): [string, object] => [name, {}]),
      ['Bash', { run_in_background: true }],
      ['Agent', {}],
      ['Agent', { run_in_background: true }],
      ['Agent', { run_in_background: 'false' }],
      ['Agent', { run_in_background: false, isolation: 'remote' }],
    ];
    for (const [name, input] of denied) {
      const result = await useTool(name, input);
      const output = 'hookSpecificOutput' in result ? result.hookSpecificOutput : undefined;
      assert.equal(output?.hookEventName, 'PreToolUse');
      assert.equal(output.permissionDecision, 'deny', `${name} ${JSON.stringify(input)}`);
      assert.match(output.permissionDecisionReason!, /foreground Bash.*timeout.*Agent.*run_in_background: false/);
    }
    assert.deepEqual(await useTool('Bash', { command: 'pwd' }), {});
    assert.deepEqual(await useTool('Bash', { run_in_background: false }), {});
    assert.deepEqual(await useTool('Agent', { run_in_background: false }), {});
    assert.deepEqual(await useTool('Agent', { run_in_background: false, isolation: 'worktree' }), {});
  });

  await test('account usage windows carry the Codex API-equivalent estimate beside reported spend', () => {
    const a = h.account('codex'), at = '2026-12-14T10:00:00.000Z';
    h.db.run("INSERT INTO usage_samples (account_id,account_name,provider,window_key,label,used_pct,resets_at,sampled_at,duration_ms,source,period_started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      a.id, a.name, 'codex', 'codex:5h', '5h', 10, null, '2026-12-14T12:00:00.000Z', null, 'fixture', '2026-12-14T09:00:00.000Z');
    h.db.run('DELETE FROM ledger WHERE account_id=?', a.id);
    h.db.run(`INSERT INTO ledger (session_id,staff_id,ticket_id,conversation_ids,runtime,model,account_id,cost_usd,tokens_in,tokens_out,cache_read,cache_write,at)
      SELECT id,staff_id,NULL,'[]','codex','gpt-6.1-sol',?,NULL,1000000,1000000,0,0,? FROM sessions WHERE runtime='codex' LIMIT 1`, a.id, at);
    const spend = usageHistory(h, a.id).windows[0].current_spend;
    assert.equal(spend.cost_usd, null);
    assert.equal(spend.tokens_in, 1000000, 'raw tokens kept');
    assert.equal(spend.api_estimate!.usd, 12, 'gpt-6.1-sol: $2/M input + $10/M output');
    assert.equal(spend.api_estimate!.covered_turns, 1);
  });

  await test('coordinated provider company: the setting is stored, not applied or announced, and every surface says so', async () => {
    const { createFreshProviderHarness } = await import('../src/provider-entry.ts');
    const { managementValue } = await import('../src/management-resources.ts');
    const { NETWORK_NOT_APPLIED } = await import('../src/network.ts');
    const parent = join(fixture, 'coordinated'); mkdirSync(parent);
    const ch = createFreshProviderHarness(realpathSync.native(parent), 'netco', 'netco');
    ch.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
    ch.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager', network: false, codex_sandbox: 'full' });
    const op = ch.hire({ handle: 'operator', kind: 'human', position: 'manager' });
    const a = ch.defineAccount({ name: 'fixture', provider: 'codex', kind: 'default' });
    ch.setAccountUsage(a.id, { ok: true, checked_at: new Date().toISOString(), models: [{ id: 'gpt-6-sol' }], windows: [] });
    ch.hire({ handle: 'agent', kind: 'agent', position: 'worker' }); ch.setStaff('agent', { account: 'fixture', model: 'gpt-6-sol' });
    const sid = ch.queuePrompt(ch.staff('agent').id, 'coordinated work', {});
    const pins: any[] = [];
    const coordinated = { mode: 'disposable-in-process' as const,
      turn: async (pin: any) => { pins.push(pin); return { kind: 'denied' as const, reason: 'fixture: no capacity' }; },
      probe: async () => ({ kind: 'denied' as const, reason: 'fixture' }) };
    const ch_host = new Host(ch, { coordinated, maxConcurrent: 0, debounceMs: 0, log: () => {} });
    Object.assign(ch_host, { runClaude: async () => { throw Error('direct Claude fallback'); }, runCodex: async () => { throw Error('direct Codex fallback'); } });
    await ch_host.runTurn(sid);
    assert.equal(pins.length, 1);
    assert.ok(!('network' in pins[0]), 'the provider contract carries no network setting');
    assert.doesNotMatch(pins[0].prompt, /\[Host\] Network/, 'not announced: it would not be true');
    assert.equal(ch.session(sid).network_told, null);
    assert.equal(ch.position('worker').network, 0, 'stored');
    assert.equal(callTool({ h: ch, staffId: op.id }, 'position_define', { slug: 'worker', network: false }), `Position worker "Worker" saved. Network: ${NETWORK_NOT_APPLIED}`);
    assert.equal(callTool({ h: ch, staffId: op.id }, 'position_define', { slug: 'worker', description: 'x' }), 'Position worker "Worker" saved', 'no note when network is not touched');
    for (const value of ['confined', null])
      assert.throws(() => callTool({ h: ch, staffId: op.id }, 'position_define', { slug: 'worker', codex_sandbox: value }), /local Host/);
    assert.equal(ch.position('worker').codex_sandbox, 'full');
    const { startWeb } = await import('./fixtures/web-authenticated.ts');
    const web = await new Promise<ReturnType<typeof startWeb>>(resolve => {
      const instance = startWeb(ch, { me: 'operator', port: 0, onListening: () => resolve(instance) });
    });
    try {
      const roles = await (await fetch(web.url + '/api/positions')).json();
      const role = roles.find((p: { slug: string }) => p.slug === 'worker');
      assert.equal(role.codex_sandbox_editable, false);
      assert.deepEqual(role.workdirs.codex, [], 'a stored full override does not change the coordinated workdir display');
      const reply = await fetch(web.url + '/api/positions/worker/workdirs', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: web.url },
        body: JSON.stringify({ folders: [], version: role.workdirs.version }),
      });
      assert.equal(reply.status, 200);
      assert.deepEqual((await reply.json()).codex, [], 'workdir saves use the same display policy');
    } finally { await web.close(); }
    assert.equal((managementValue(ch, op.id, { resource: 'role-editor', target: 'role-editor/worker', role: 'worker' }) as any).network_applies, false);
    assert.equal((managementValue(h, boss.id, { resource: 'role-editor', target: 'role-editor/coder', role: 'coder' }) as any).network_applies, true);
    assert.equal(callTool({ h, staffId: boss.id }, 'position_define', { slug: 'coder', network: null }), 'Position coder "Coder" saved', 'ordinary company: no note');
    ch.db.raw.close();
  });
h.db.raw.close();
rmSync(fixture, { recursive: true, force: true, maxRetries: 3 });
