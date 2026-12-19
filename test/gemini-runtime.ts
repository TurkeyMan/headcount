// Gemini agent sessions through the Antigravity CLI's ACP server. Disposable fixtures only: the agent is an in-process fake
// built with the same ACP library, so no agy binary, sign-in or network is used.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent, methods } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const dir = mkdtempSync(join(tmpdir(), 'harness-gemini-runtime-'));
process.env.HARNESS_HOME = dir;
delete process.env.HARNESS_COMPANY; delete process.env.HARNESS_SESSION; delete process.env.HARNESS_TOKEN; delete process.env.HARNESS_ACCOUNT;
const { Harness } = await import('../src/harness.ts');
const { noRuntimeReason } = await import('../src/providers.ts');
const { DB } = await import('../src/db.ts');
const { accountProcessEnv, parseAgyModels, parseAgyUsage } = await import('../src/accounts.ts');
const { Host } = await import('../src/host.ts');
const { modelConfig } = await import('../src/gemini-runtime.ts');
const { agyWindowCovers, selectWorker } = await import('../src/worker-selection.ts');
const { effectiveNetwork } = await import('../src/network.ts');
const { agyBucketReading } = await import('../src/agy-accounts.ts');
import type { WorkerBackends } from '../src/host.ts';

// ── agy output parsing: catalogue and quota ──
const MODELS = ['gemini-4-neon-high\tGemini 4 Neon (High)', 'gemini-4-neon-low\tGemini 4 Neon (Low)', 'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)', 'Fetching available models...'].join('\n');
const models = parseAgyModels(MODELS);
assert.deepEqual(models.map(m => m.id), ['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-pro-orchestrator', 'claude-opus-5-5-high', 'gemini-4-neon', 'claude-opus-5-5']);
assert.deepEqual(models.find(m => m.id === 'gemini-4-neon')!.effort_levels, ['low', 'high'], 'levels only where agy offered them');
assert.equal(models.find(m => m.id === 'gemini-pro-orchestrator')!.effort_levels, undefined, 'no levels invented');
const usageJson = (buckets: object[]) => JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [
  { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Orchestrator (Carbon)', buckets },
  { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1 }] },
] } } });
const quota = parseAgyUsage(usageJson([
  { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.25, reset_time: '2030-01-08T00:00:00Z' },
  { id: 'gemini-weekly', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1.5 },
  { id: 'odd', window: 'weekly', remaining_fraction: 'lots' },
]));
assert.equal(quota.windows[0].used_pct, 75); assert.equal(quota.windows[0].resets_at, '2030-01-08T00:00:00.000Z');
assert.equal(quota.windows[0].key, 'gemini:gemini-weekly:weekly');
assert.equal(quota.windows[1].key, 'gemini:gemini-weekly:5h', 'one bucket ID in two windows keeps two keys');
assert.equal(quota.windows[1].used_pct, null, 'a fraction above 1 is unknown, not zero');
assert.equal(quota.windows[1].resets_at, null, 'no reset time stays unknown');
assert.equal(quota.windows[2].used_pct, null, 'a non-number fraction is unknown');
assert.equal(quota.windows[3].resets_at, null);
assert.match(parseAgyUsage('not json').error!, /unreadable/);
console.log('PASS agy parsing: exact catalogue IDs, levels where offered, fractions validated, unknowns kept, window in key');

// ── model selection inside an agy session ──
const CONFIG: any = [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }, { value: 'claude-opus-5-5' }] },
  { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] }];
assert.deepEqual(modelConfig(CONFIG, 'gemini-4-carbon', null).writes, [{ configId: 'model', value: 'gemini-4-carbon' }]);
assert.deepEqual(modelConfig(CONFIG, 'gemini-4-carbon-low', null).writes, [{ configId: 'model', value: 'gemini-4-carbon' }, { configId: 'thought_level', value: 'low' }]);
assert.deepEqual(modelConfig(CONFIG, 'gemini-4-neon', 'low').writes, [{ configId: 'thought_level', value: 'low' }]);
assert.deepEqual(modelConfig(CONFIG, null, 'xhigh').writes, [], 'an effort the session lacks is not sent');
assert.match(modelConfig(CONFIG, 'gemini-9', null).error!, /not offered/, 'never a silent fallback');
console.log('PASS session model config: base or combined IDs, effort only where offered, unknown model refused');

const h = new Harness(new DB(join(dir, 'harness.db')));
try {
  h.ensureDefaultAccounts();
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker' });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  const boss = h.staff('boss').id;

  // ── accounts: agy sign-ins run agents, API keys list models only, no crossing, no implicit default ──
  const profile = join(dir, 'profiles', 'gem-b');
  const gem = h.defineAccount({ name: 'gem-b', provider: 'gemini', kind: 'default' });
  const third = h.account('gem-b-3p');
  const gemProfile = h.defineAccount({ name: 'gem-p', provider: 'gemini', kind: 'config_dir', value: profile });
  const keyOnly = h.defineAccount({ name: 'gem-key', provider: 'gemini', value: 'GEMINI_KEY_FIXTURE' });
  assert.equal(h.accountView(gem).runnable, true); assert.equal(h.accountView(keyOnly).runnable, false);
  // A separate agy profile lists models and usage but runs nothing until two different sign-ins are shown isolated.
  assert.equal(h.accountView(gemProfile).runnable, false);
  assert.match(noRuntimeReason(gemProfile) ?? '', /separate Antigravity profiles .* not yet qualified/);
  h.setAccountUsage(gemProfile.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: 'gemini-4-neon-high' }] });
  assert.equal(selectWorker(['gemini-4-neon-high', { account_id: gemProfile.id, model: 'gemini-4-neon-high' }], [h.account('gem-p')], new Map()).choice ?? null, null, 'a profile is never selected');
  assert.throws(() => (h as any).target('gemini-4-neon-high', 'gem-p'), /cannot run agent sessions/);
  assert.throws(() => h.defineAccount({ name: 'gem-p', kind: 'default' }), /register a new account/);
  assert.throws(() => h.defineAccount({ name: 'gem-key', kind: 'config_dir' }), /register a new account/);
  assert.throws(() => h.defineAccount({ name: 'gem-b', provider: 'claude' }), /register a new account/);
  assert.equal(h.defaultAccount()?.provider, 'claude', 'a Gemini profile is never the implicit default');
  process.env.GEMINI_API_KEY = 'fixture-env-key'; process.env.GOOGLE_APPLICATION_CREDENTIALS = 'fixture.json';
  assert.match(accountProcessEnv(h, gemProfile).error ?? '', /cannot run agent sessions/, 'no worker environment for a profile');
  const env = accountProcessEnv(h, gemProfile, true).env;
  assert.equal(env.HOME, profile); assert.equal(env.USERPROFILE, profile);
  assert.equal('GEMINI_API_KEY' in env, false, 'no API key switches agy away from its own sign-in');
  assert.equal('GOOGLE_APPLICATION_CREDENTIALS' in env, false);
  assert.notEqual(accountProcessEnv(h, gem).env.HOME, profile, 'the machine sign-in keeps the machine home');
  assert.equal('GEMINI_API_KEY' in accountProcessEnv(h, gem).env, false);
  delete process.env.GEMINI_API_KEY; delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  console.log('PASS accounts: the machine agy sign-in runs; separate profiles and API keys list only; no crossing, never the implicit default, Google keys withheld');

  // ── catalogue is authoritative: a Claude ID on a Gemini account belongs to that account ──
  const reading = (u: object) => ({ ok: true, checked_at: new Date().toISOString(), models, ...u });
  const fullReading = { ok: true, checked_at: new Date().toISOString(), models, windows: quota.windows, quota_groups: quota.groups };
  h.setAccountUsage(gem.id, agyBucketReading(fullReading, 'gemini'));
  h.setAccountUsage(third.id, agyBucketReading(fullReading, '3p'));
  assert.equal(h.offers(h.account('gem-b'), 'claude-opus-5-5-high'), false, 'the primary excludes third-party models');
  assert.equal(h.offers(h.account(third.id), 'claude-opus-5-5-high'), true, 'the companion offers the exact catalogue ID');
  assert.equal(h.offers(h.account(third.id), 'claude-sonnet-5-5'), false, 'a name it does not list is not');
  h.hire({ handle: 'gw', kind: 'agent', position: 'worker' });
  h.setStaff('gw', { account: third.name, model: 'claude-opus-5-5-high' });
  assert.equal(h.runtimeFor(h.staff('gw')).provider, 'gemini');
  assert.equal(h.runtimeFor(h.staff('gw')).model, 'claude-opus-5-5-high', 'the account decides the route, not the name');
  // Quota groups apply only where verified: Neon is in the Gemini group, the orchestrator by display name, an unknown ID nowhere.
  const u = JSON.parse(h.account('gem-b').usage_json!);
  assert.equal(agyWindowCovers(u, 'gemini:gemini-weekly:weekly', 'gemini-4-neon-high'), true);
  assert.equal(agyWindowCovers(fullReading, 'gemini:gemini-weekly:weekly', 'claude-opus-5-5-high'), false);
  assert.equal(agyWindowCovers(u, 'gemini:nope:weekly', 'gemini-4-neon-high'), null, 'unmatched group: unknown');
  h.setAccountUsage(gem.id, reading({ windows: [{ key: 'gemini:gemini-weekly:weekly', label: 'w', used_pct: 100, resets_at: '2030-01-08T00:00:00.000Z', duration_ms: 7 * 86400_000 },
    { key: 'gemini:mystery:weekly', label: 'm', used_pct: 100, resets_at: '2030-01-08T00:00:00.000Z', duration_ms: 7 * 86400_000 }], quota_groups: quota.groups }));
  const pick = (model: string, id = gem.id) => selectWorker([{ account_id: id, model }], [h.account(id)], new Map());
  assert.match(pick('gemini-4-neon-high').excluded[0]?.reason ?? '', /exhausted/, 'a verified exhausted group excludes its model');
  assert.equal(pick('claude-opus-5-5-high', third.id).choice?.model, 'claude-opus-5-5-high', 'the primary hold does not reach the companion');
  // A model named without an account reaches agy only when it is a Gemini model; the pair above uses the whole catalogue.
  assert.equal(selectWorker(['claude-opus-5-5-high'], [h.account('gem-b')], new Map()).choice ?? null, null, "a Claude name alone never lands on agy");
  h.setAccountUsage(gem.id, agyBucketReading(fullReading, 'gemini'));
  assert.equal(selectWorker(['gemini-4-neon-high'], [h.account('gem-b')], new Map()).choice?.account.id, gem.id, 'a Gemini name alone does');
  // An agy catalogue listing a Claude ID never makes it ambiguous for a named Claude or Codex account.
  h.setAccountUsage(h.account('claude').id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: 'claude-opus-5-5-high' }] });
  assert.throws(() => (h as any).target('claude-opus-5-5-high', 'codex'), /is not a codex model/);
  assert.equal((h as any).target('claude-opus-5-5-high', 'claude').provider, 'claude');
  assert.equal((h as any).target('claude-opus-5-5-high', third.name).provider, 'gemini');
  assert.throws(() => (h as any).target('unreported-model', 'gem-b'), /not a model gem-b offers/);
  console.log('PASS catalogue routing and quota groups: exact IDs, verified group mapping only, Claude names alone stay off agy');

  // ── an installed agy registers its own sign-in once, like Claude and Codex, and never as the default account ──
  const fresh = new Harness(new DB(':memory:'));
  fresh.ensureAgyAccount(); fresh.ensureAgyAccount();
  const seeded = fresh.db.all<{ name: string; kind: string }>(`SELECT name, kind FROM accounts WHERE provider='gemini'`);
  assert.deepEqual(seeded.map(r => ({ ...r })), [{ name: 'gemini', kind: 'default' }, { name: 'gemini-3p', kind: 'default' }]);
  assert.equal(fresh.accountView(fresh.account('gemini')).runnable, true);
  assert.equal(fresh.defaultAccount()?.provider, 'claude');
  assert.equal(h.ensureAgyAccount(), null);
  assert.equal(h.db.all(`SELECT 1 FROM accounts WHERE provider='gemini' AND kind='default'`).length, 2, 'an existing agy sign-in pair is kept');
  // Upgrade: an API-key account already named "gemini" stays as it is; Host.start registers the sign-in under a free name, once.
  const upgraded = new Harness(new DB(join(dir, 'upgrade.db')));
  const keyAcct = upgraded.defineAccount({ name: 'gemini', provider: 'gemini', value: 'GEMINI_KEY_UPGRADE' });
  process.env.HARNESS_AGY_BIN = process.execPath;   // "installed" for the lookup; nothing runs it here
  const logs: string[] = [];
  for (let i = 0; i < 2; i++) {
    const starter = new Host(upgraded, { log: line => logs.push(line), accountProbes: true });
    (starter as any).usageDue = Infinity; (starter as any).clockDue = Infinity;
    try { starter.start(); } finally { await starter.stop(0); }
  }
  delete process.env.HARNESS_AGY_BIN;
  const after = upgraded.db.all<{ name: string; kind: string; value: string }>(`SELECT name, kind, value FROM accounts WHERE provider='gemini' ORDER BY id`).map(r => ({ ...r }));
  assert.deepEqual(after, [{ name: 'gemini', kind: 'api_key_env', value: 'GEMINI_KEY_UPGRADE' }, { name: 'agy', kind: 'default', value: '' },
    { name: 'agy-3p', kind: 'default', value: '' }]);
  assert.equal(upgraded.account('gemini').id, keyAcct.id);
  assert.equal(logs.filter(l => /registered this machine's Antigravity CLI sign-in as account agy/.test(l)).length, 1, 'registered once across restarts');
  console.log('PASS agy sign-in registered once when installed, under a free name beside an existing "gemini" account, never the implicit default');

  // ── turns through a fake ACP agent ──
  type Seen = { method: string; params: any };
  const seen: Seen[] = [];
  let script: (ctx: any, sessionId: string) => Promise<any> = async () => ({ stopReason: 'end_turn' });
  let exitNow: (() => void) | undefined;
  let appendCap = true;
  const fakeAgent = () => {
    let n = 0;
    return agent({ name: 'fake-agy' })
      .onRequest(methods.agent.initialize, ({ params }) => { seen.push({ method: 'initialize', params }); return { protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, ...(appendCap ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}) }, authMethods: [] }; })
      .onRequest(methods.agent.session.new, ({ params }) => { seen.push({ method: 'session/new', params }); return { sessionId: `acp-${++n}`, configOptions: CONFIG }; })
      .onRequest(methods.agent.session.resume, ({ params }) => { seen.push({ method: 'session/resume', params }); return { configOptions: CONFIG }; })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => { seen.push({ method: 'set_config', params }); return { configOptions: CONFIG }; })
      .onNotification(methods.agent.session.cancel, ({ params }) => { seen.push({ method: 'cancel', params }); })
      .onRequest(methods.agent.session.prompt, async ctx => { seen.push({ method: 'session/prompt', params: ctx.params }); return script(ctx.client, ctx.params.sessionId); });
  };
  const envs: NodeJS.ProcessEnv[] = [];
  const backends: WorkerBackends = { gemini: (e) => {
    envs.push(e);
    let exit!: () => void;
    const exited = new Promise<void>(r => { exit = r; });
    exitNow = exit;
    return { target: fakeAgent(), kill: () => exit(), exited, stderr: () => 'fatal: fixture crash' };
  },
  // Plan allocation probes: each read after a turn shows 1% more of the Gemini weekly limit used.
  agyQuota: async () => ({ buckets: { 'gemini-weekly': { remaining: quotaLeft, reset: '2026-12-22T05:32:52.000Z' }, '3p-weekly': { remaining: 1, reset: null } } }) };
  let quotaLeft = 0.9;
  // The Codex host default must never grant native approvals to a Gemini role that inherits its access.
  const host = new Host(h, { backends, accountProbes: false, codexSandbox: 'full', log: () => {} });
  const turn = async (prompt: string) => {
    const id = h.queuePrompt(h.staff('gw').id, prompt, { position: 'worker' });
    const s = h.session(id);
    if (!s.home_dir) { const home = join(dir, `home-${id}`); mkdirSync(home, { recursive: true }); h.db.run('UPDATE sessions SET home_dir=? WHERE id=?', home, id); }
    h.db.run(`UPDATE sessions SET runtime='gemini', account_id=?, model=?, token=COALESCE(token,'fixture-token') WHERE id=?`, gem.id, 'gemini-4-neon-low', id);
    await host.runTurn(id);
    return h.session(id);
  };
  // The shapes agy 1.5.30 sends (observed): MCP calls as its call_mcp_tool tool routed by ServerName; native tools by their own name.
  const permission = async (client: any, sessionId: string, rawInput: object, title: string, name = 'call_mcp_tool') => client.request(methods.client.session.requestPermission, {
    sessionId, toolCall: { toolCallId: title, title, name, kind: 'execute', status: 'pending', rawInput },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] });
  const decisions: any[] = [];
  script = async (client, sid) => {
    const bridge = seen.find(x => x.method === 'session/new')!.params.mcpServers[0].name;
    decisions.push(await permission(client, sid, { ServerName: bridge, ToolName: 'inbox', Arguments: {} }, 'MCP Tool inbox'));
    decisions.push(await permission(client, sid, { ServerName: bridge, ToolName: 'tool_schema', Arguments: { tools: ['ticket_get'] } }, 'Headcount schema lookup'));
    decisions.push(await permission(client, sid, { ServerName: bridge, ToolName: 'tool_schema' }, 'Native file read posing as schema lookup', 'read_file'));
    decisions.push(await permission(client, sid, {}, 'Native web tool', 'read_url'));
    decisions.push(await permission(client, sid, { CommandLine: 'rm -rf /' }, 'Run command', 'run_command'));
    decisions.push(await permission(client, sid, { CommandLine: 'rm -rf /', ServerName: bridge, ToolName: 'inbox' }, 'Native tool posing as the bridge', 'run_command'));
    decisions.push(await permission(client, sid, { ServerName: 'evil', ToolName: 'inbox' }, 'MCP Tool other server'));
    decisions.push(await permission(client, sid, { ServerName: 'harness', ToolName: 'inbox' }, 'MCP Tool on a user server named harness'));
    decisions.push(await permission(client, sid, { ServerName: bridge, ToolName: 'nonexistent_tool' }, 'MCP Tool unknown'));
    decisions.push(await permission(client, 'acp-other', { ServerName: bridge, ToolName: 'inbox' }, 'MCP Tool wrong session'));
    await client.notify(methods.client.session.update, { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } });
    return { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 80, cachedReadTokens: 900, cachedWriteTokens: 0, thoughtTokens: 30, totalTokens: 2180 } };
  };
  h.defineAccount({ name: gem.name, plan: 'ai-pro' });
  const prompted = script;
  script = async (client, sid) => { const r = await prompted(client, sid); quotaLeft = 0.89; return r; };
  const first = await turn('First task');
  script = prompted;
  assert.equal(first.error, null, String(first.error));
  await host.quota.drain();
  const allocation = h.db.get<any>('SELECT e.status, e.usd FROM quota_estimates e JOIN ledger l ON l.id=e.ledger_id WHERE l.session_id=?', first.id);
  assert.equal(allocation.status, 'estimated', 'the turn joined a quota cluster that its probes measured');
  assert.ok(Math.abs(allocation.usd - 19.99 * 12 / 52 * 0.5 * 0.01) < 1e-9, 'half the weekly amount × the Gemini fraction used');
  assert.equal(first.sdk_session_id, 'acp-1', 'the ACP session is kept for resume');
  const init = seen.find(x => x.method === 'initialize')!.params;
  assert.deepEqual(init.clientCapabilities.fs, { readTextFile: false, writeTextFile: false }, 'no host file capability');
  assert.equal(init.clientCapabilities.terminal, false, 'no host terminal capability');
  const opened = seen.find(x => x.method === 'session/new')!.params;
  assert.equal(opened.mcpServers.length, 1); assert.match(opened.mcpServers[0].name, /^harness_[0-9a-f]{12}$/, 'an unguessable per-session bridge name');
  const mcpEnv = Object.fromEntries(opened.mcpServers[0].env.map((e: any) => [e.name, e.value]));
  assert.equal(mcpEnv.HARNESS_SESSION, String(first.id)); assert.equal(mcpEnv.HARNESS_TOKEN, 'fixture-token');
  assert.match(opened._meta.antigravity.systemPrompt.append, /Confined denies native tool permission requests/, 'guidance and the permission policy reach agy');
  const bootstrap = { ServerName: opened.mcpServers[0].name, ToolName: 'tool_schema', Arguments: { tools: ['ticket_get'] } };
  assert.ok(opened._meta.antigravity.systemPrompt.append.includes(JSON.stringify(bootstrap)), 'schema lookup arguments are visible before any call');
  assert.equal(Object.keys(envs[0]).some(k => /^HARNESS_/.test(k)), false, 'agy itself gets no harness credentials');
  assert.deepEqual(seen.filter(x => x.method === 'set_config').map(x => x.params.value), ['low'], 'the pinned level is selected; the model is already current');
  assert.deepEqual(decisions.map(d => d.outcome.optionId ?? d.outcome.outcome),
    ['allow', 'allow', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny'], 'only known tools on this session\'s bridge are allowed');
  const row = h.db.get<any>('SELECT * FROM ledger WHERE session_id=? ORDER BY id DESC LIMIT 1', first.id);
  assert.deepEqual([row.tokens_in, row.tokens_out, row.cache_read, row.cache_write, row.cost_usd], [1200, 80, 900, 0, null], 'reported tokens recorded once; cost unreported, not zero');
  assert.equal(h.db.all('SELECT 1 FROM ledger WHERE session_id=?', first.id).length, 1, 'one ledger row for one turn');
  console.log('PASS turn: harness MCP only, default-deny permissions, no fs/terminal, model pinned, tokens recorded once');

  // Exercise the actual session-scoped MCP child with the command and identity from session/new.
  const mcp = new Client({ name: 'schema-test', version: '1' });
  const configured = opened.mcpServers[0];
  try {
    await mcp.connect(new StdioClientTransport({ command: configured.command, args: configured.args, env: mcpEnv }));
    const listed = new Map((await mcp.listTools()).tools.map(t => [t.name, t]));
    assert.ok(listed.get('tool_schema')?.annotations?.readOnlyHint);
    const names = ['ticket_get', 'conv_read', 'conv_post', 'status_update', 'rest_note'];
    const reply = await mcp.callTool({ name: 'tool_schema', arguments: { tools: names } });
    assert.ok(!reply.isError);
    const schemas = JSON.parse((reply.content as {text: string}[])[0].text);
    assert.deepEqual(schemas, names.map(name => {
      const { description, inputSchema } = listed.get(name)!;
      return { name, description, inputSchema };
    }), 'lookup returns the same schemas advertised by tools/list');
    assert.deepEqual(schemas.map((schema: any) => schema.inputSchema.required), [
      ['ticket'], ['conversation'], ['conversation', 'message'], ['text'], ['category'],
    ]);
    const hidden = await mcp.callTool({ name: 'tool_schema', arguments: { tools: ['session_input', 'missing_tool'] } });
    const restricted = JSON.parse((hidden.content as {text: string}[])[0].text);
    assert.ok(!listed.has('session_input'), 'fixture includes a human-only tool');
    assert.ok(restricted.every((entry: any) => entry.error && !entry.inputSchema));
  } finally { await mcp.close(); }
  console.log('PASS session MCP lookup returns exact tool schemas and excludes unavailable tools');

  // Resume on the same profile.
  seen.length = 0;
  script = async () => ({ stopReason: 'end_turn' });
  h.queuePrompt(h.staff('gw').id, 'Second task', { position: 'worker' });
  await host.runTurn(first.id);
  assert.equal(seen.filter(x => x.method === 'session/resume').length, 1, 'resumed, not a new session');
  assert.equal(seen.find(x => x.method === 'session/resume')!.params.sessionId, 'acp-1');
  assert.ok(seen.find(x => x.method === 'session/resume')!.params._meta.antigravity.systemPrompt.append.includes(JSON.stringify(bootstrap)),
    'existing sessions receive the schema lookup bootstrap on resume');
  assert.equal(seen.some(x => x.method === 'session/new'), false);
  console.log('PASS resume: same profile continues its ACP session');

  const nativeProbes = ['run_command', 'read_file', 'write_file', 'edit_file', 'search_web', 'invoke_subagent', 'read_resource', 'unknown_native_tool'];
  process.env.HARNESS_AGY_FIXTURE = 'host marker';
  process.env.GEMINI_KEY_FIXTURE = 'withheld marker';
  for (const [access, network, expected] of [
    ['full', null, ['allow', 'allow', 'allow', 'allow', 'allow']],
    ['full', false, ['allow', 'allow', 'allow', 'allow', 'deny']],
    ['confined', null, ['deny', 'deny', 'deny', 'deny', 'deny']],
    [null, null, ['deny', 'deny', 'deny', 'deny', 'deny']],
  ] as const) {
    h.definePosition({ slug: 'worker', title: 'Worker', codex_sandbox: access, network });
    const picks: string[] = [];
    script = async (client, sid) => {
      const tests = await Promise.all([
        ...nativeProbes.map(name => permission(client, sid, {}, name, name)),
        permission(client, sid, { ServerName: bootstrap.ServerName, ToolName: 'inbox' }, 'Native request with an MCP target', 'run_command'),
        permission(client, sid, { ServerName: 'other', ToolName: 'inbox' }, 'Other MCP server'),
        permission(client, 'another-session', {}, 'Native request for another session', 'run_command'),
        permission(client, sid, { ServerName: bootstrap.ServerName, ToolName: 'inbox' }, 'Session MCP server'),
      ]);
      picks.push(...tests.map(d => d.outcome.optionId));
      return { stopReason: 'end_turn' };
    };
    seen.length = 0;
    const resumed = await turn(`Test ${access ?? 'inherited'} access`);
    assert.equal(resumed.sdk_session_id, first.sdk_session_id);
    assert.deepEqual(picks, [...expected, 'deny', 'deny', 'deny', 'deny', 'deny', 'deny', 'allow']);
    assert.match(seen.find(x => x.method === 'session/resume')!.params._meta.antigravity.systemPrompt.append,
      access === 'full' ? /Full access approves native shell and file requests/ : /Confined denies native tool permission requests/);
    assert.equal(Object.keys(envs.at(-1)!).some(k => /^HARNESS_/i.test(k)), false);
    assert.equal(Object.hasOwn(envs.at(-1)!, 'GEMINI_KEY_FIXTURE'), false);
  }
  delete process.env.HARNESS_AGY_FIXTURE;
  delete process.env.GEMINI_KEY_FIXTURE;
  console.log('PASS native ACP approvals follow the current explicit role access on resume, with the bridge and environment filtered');

  // The two quota accounts share the same sign-in and ACP session.
  assert.match(h.requestSwitch(boss, 'S-' + first.id, { account: third.name, model: 'claude-opus-5-5-high' }), /resumes the same Antigravity session/);
  const kept = first.sdk_session_id;
  h.queuePrompt(h.staff('gw').id, 'Switch quota buckets', { position: 'worker' });
  seen.length = 0;
  script = async () => ({ stopReason: 'end_turn' });
  await host.runTurn(first.id);
  assert.equal(h.session(first.id).account_id, third.id);
  assert.equal(h.session(first.id).sdk_session_id, kept);
  assert.ok(seen.some(x => x.method === 'session/resume' && x.params.sessionId === kept));
  assert.throws(() => h.requestSwitch(boss, first.id, { account: gemProfile.name }), /separate Antigravity profiles/);
  assert.match(h.requestSwitch(boss, `S-${first.id}`, { account: 'gem-b', model: 'gemini-4-neon' }), /switches to/, 'a model change on the same profile is fine');
  assert.ok(h.requestHandover(boss, `S-${first.id}`, { account: 'claude', model: 'claude-opus-5-5' }), 'handover to another runtime is allowed');
  console.log('PASS same-sign-in swap resumes the ACP session across buckets; profile execution remains gated');

  // Abort mid-prompt: the agent is told to cancel, the outcome is the host's.
  script = async (_client, sid) => { await new Promise(r => setTimeout(r, 300)); return { stopReason: seen.some(x => x.method === 'cancel' && x.params.sessionId === sid) ? 'cancelled' : 'end_turn' }; };
  seen.length = 0;
  const rowsBefore = h.db.all('SELECT 1 FROM ledger').length;
  const running = turn('Abortable task');
  for (let i = 0; i < 50 && !seen.some(x => x.method === 'session/prompt'); i++) await new Promise(r => setTimeout(r, 10));
  for (const live of (host as any).running.values()) live.abort();
  const aborted = await running;
  assert.ok(seen.some(x => x.method === 'cancel'), 'session/cancel sent');
  assert.ok(h.db.all('SELECT 1 FROM ledger').length - rowsBefore <= 1, 'never two ledger rows for one turn');
  assert.ok(aborted.id);
  console.log('PASS abort: cancel reaches the agent; one outcome');

  // Stop turn on request: the host cancels the prompt and the session lands idle on the same ACP session, without a retry.
  seen.length = 0;
  const stopping = turn('Task to stop');
  for (let i = 0; i < 50 && !seen.some(x => x.method === 'session/prompt'); i++) await new Promise(r => setTimeout(r, 10));
  const stoppedId = h.activeSession(h.staff('gw').id)!.id, nativeBefore = h.session(stoppedId).sdk_session_id;
  assert.equal(h.session(stoppedId).status, 'running');
  assert.match(h.interruptTurn(boss, `S-${stoppedId}`), /Stopping/);
  host.tick();
  const stopped = await stopping;
  assert.ok(seen.some(x => x.method === 'cancel'), 'session/cancel sent');
  assert.equal(stopped.status, 'idle');
  assert.equal(stopped.prompt, null, 'the stopped turn is not requeued');
  assert.equal(stopped.interrupt_by, null);
  assert.equal(stopped.sdk_session_id, nativeBefore, 'the ACP session is kept');
  assert.equal(h.staff('gw').status, 'active');
  console.log('PASS stop turn: cancel reaches the agent; the session goes idle, not requeued or failed');

  // The agent process dies mid-turn.
  script = async () => { exitNow!(); return new Promise(() => {}); };
  const crashed = await turn('Crash task');
  assert.match(crashed.error ?? '', /Antigravity exited unexpectedly: fatal: fixture crash/);
  assert.match(crashed.prompt ?? '', /ended with an error in the runtime/, 'the agent is told on its next turn');
  console.log('PASS child exit: reported, not hung');

  // An agy that cannot take the harness guidance runs no prompt at all.
  appendCap = false; seen.length = 0;
  script = async () => { throw new Error('no prompt may run without guidance'); };
  const unguided = await turn('Unguided task');
  assert.match(unguided.error ?? '', /does not accept harness guidance/);
  assert.deepEqual(seen.map(x => x.method), ['initialize'], 'no session opened and no prompt sent');
  appendCap = true;
  console.log('PASS guidance: a turn fails before any session or prompt when the system-prompt append is not offered');

  // agy reports a used-up quota as an ordinary reply: the account is held until the reset it names, and the input waits.
  const reply = async (client: any, sid: string, text: string) => client.notify(methods.client.session.update,
    { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
  script = async (client, sid) => {
    await reply(client, sid, '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 68h17m26s.\n');
    return { stopReason: 'end_turn' };
  };
  const spent = await turn('Task on an empty quota');
  assert.equal(spent.status, 'queued');
  assert.equal(spent.error, null);
  assert.match(spent.prompt ?? '', /Task on an empty quota/, 'what was never read is kept');
  const hold = h.accountPause(h.account(gem.id))!;
  assert.equal(hold.reason, 'Individual quota reached');
  assert.ok(Math.abs(Date.parse(hold.until) - Date.now() - 245_846_000) < 60_000, 'held until the reset agy named');
  assert.equal(h.db.all("SELECT 1 FROM events WHERE type='account.limited'").length, 1);
  h.pauseAccount(gem.id, null);
  script = async (client, sid) => { await reply(client, sid, 'The log said "⚠ Individual quota reached." so I waited. Done.'); return { stopReason: 'end_turn' }; };
  const talked = await turn('Talk about quota');
  assert.equal(talked.status, 'idle');
  assert.equal(h.accountPause(h.account(gem.id)), null, 'an agent may mention it');
  console.log('PASS quota: agy\'s quota reply holds the account and keeps the input');

  // Effective limits are stated, not implied.
  const networkOpts = { role: 0, runtime: 'gemini', codexSandbox: 'full', codexNetworkEnv: true } as const;
  assert.match(effectiveNetwork(networkOpts).label, /Confined.*agy may auto-approve web searches/);
  assert.match(effectiveNetwork({ ...networkOpts, geminiFullAccess: true }).label, /Full access.*host network/);
  console.log('PASS diagnostics: Gemini network labels describe the ACP permission boundary');
} finally {
  try { (h.db as any).raw?.close?.(); } catch { /* closing */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold files briefly */ }
}
