import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { codexSandbox } from '../src/codex-sandbox.ts';
import type { CodexSandbox } from '../src/codex-sandbox.ts';
import type { CodexServer } from '../src/accounts.ts';
const fixture = mkdtempSync(join(import.meta.dirname, 'codex-sandbox-fixture-'));
process.env.HARNESS_HOME = fixture;
delete process.env.HARNESS_WORKER_WORKDIRS;
delete process.env.HARNESS_CODEX_SANDBOX;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, buildSystemPrompt } = await import('../src/host.ts');
const h = new Harness(new DB(join(fixture, 'main.db')));
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
h.defineAccount({ name: 'codex', provider: 'codex', kind: 'default' });
seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
let count = 0, nonce = 0;
async function test(name: string, fn: () => void | Promise<void>) { await fn(); console.log(`PASS ${++count} ${name}`); }
function session(resume: boolean) {
  const staff = h.hire({ handle: `sandbox-${++nonce}`, kind: 'agent', position: 'coder' });
  const id = h.queuePrompt(staff.id, 'Disposable sandbox fixture', { position: 'coder' });
  const home = join(fixture, `session-${id}`); mkdirSync(home);
  h.db.run('UPDATE sessions SET home_dir=?,runtime=?,account_id=?,model=?,token=?,sdk_session_id=? WHERE id=?', home, 'codex', h.account('codex').id, 'fixture-model', 'fixture-token', resume ? 'fixture-thread' : null, id);
  return id;
}
await test('default and explicit confined; exact opt-in rejects unknown/coercible settings', () => {
  for (const value of [undefined, '', 'confined']) assert.equal(codexSandbox(value), 'confined');
  assert.equal(codexSandbox('full'), 'full');
  for (const value of ['off', 'FULL', 'danger-full-access', false, ['full'], null]) assert.throws(() => codexSandbox(value), /confined or full/);
  assert.throws(() => new Host(h, { codexSandbox: 'invalid' as CodexSandbox }), /confined or full/);
});
for (const mode of ['confined', 'full'] as const) for (const resume of [false, true]) await test(`${mode}: ${resume ? 'resume' : 'new'} thread and turn agree without policy fallback`, async () => {
  const calls: { method: string; params: any }[] = [], configs: string[][] = [], logs: string[] = [];
  const host = new Host(h, { codexSandbox: mode, log: line => logs.push(line), backends: { codex: options => {
    configs.push(options.config ?? []);
    let exit!: () => void;
    const mock = { onNotify: (_method: string, _params: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
      async request(method: string, params: any) {
        calls.push({ method, params });
        if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'fixture-thread' } };
        if (method === 'turn/start') { setTimeout(() => mock.onNotify('turn/completed', { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed' } }), 0); return { turn: { id: 'fixture-turn' } }; }
        return { data: [] };
      } };
    return mock as unknown as CodexServer;
  } } });
  const id = session(resume);
  await host.runTurn(id);
  assert.equal(h.session(id).error, null);
  const thread = calls.find(c => c.method === (resume ? 'thread/resume' : 'thread/start'))!.params;
  assert.equal(thread.sandbox, mode === 'full' ? 'danger-full-access' : 'workspace-write');
  assert.equal(thread.approvalPolicy, 'never');
  assert.match(thread.developerInstructions, new RegExp(`Codex sandbox: ${mode}`));
  const policy = calls.find(c => c.method === 'turn/start')!.params.sandboxPolicy;
  if (mode === 'full') {
    assert.deepEqual(policy, { type: 'dangerFullAccess' });
    assert.ok(configs[0].every(v => !v.startsWith('windows.sandbox=') && !v.startsWith('sandbox_workspace_write.')));
  } else {
    assert.equal(policy.type, 'workspaceWrite');
    assert.equal(policy.networkAccess, process.env.HARNESS_CODEX_NETWORK !== 'off');
    assert.ok(configs[0].includes(`sandbox_workspace_write.network_access=${process.env.HARNESS_CODEX_NETWORK !== 'off'}`));
    if (process.platform === 'win32') assert.ok(configs[0].some(v => v.startsWith('windows.sandbox=')));
  }
  assert.equal(host.workspaceView(id).codexSandbox, mode);
  assert.ok(logs.some(v => v.includes(`Codex sandbox: ${mode}`)));
  assert.equal(calls.filter(c => c.method === 'turn/start').length, 1);
});
await test('Host snapshots operator environment and explicit confined overrides it', () => {
  const id = session(false);
  process.env.HARNESS_CODEX_SANDBOX = 'full';
  const host = new Host(h);
  delete process.env.HARNESS_CODEX_SANDBOX;
  assert.equal(host.workspaceView(id).codexSandbox, 'full');
  process.env.HARNESS_CODEX_SANDBOX = 'full';
  assert.equal(new Host(h, { codexSandbox: 'confined' }).workspaceView(id).codexSandbox, 'confined');
  assert.match(buildSystemPrompt(h, h.session(id)), /host process identity/);
  const s = { ...h.session(id), runtime: 'claude' as const };
  assert.ok(!buildSystemPrompt(h, s).includes('Codex sandbox:'));
  delete process.env.HARNESS_CODEX_SANDBOX;
});
h.db.raw.close();
console.log(`Codex sandbox: ${count} model-free groups PASS. Native identity/keyring/worktree checks NOT RUN.`);
