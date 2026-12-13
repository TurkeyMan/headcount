import { seedModelCatalog } from './fixtures/model-catalog.ts';
// D60 first cut: new disposable model-free tests, not the denied D51 suites.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { containsPath, sharedWorkerWorkdirs, workerWorkdirsFromEnv, workerWorkspace, codexWorkspacePolicy } from '../src/worker-workdirs.ts';
const fixture = mkdtempSync(join(import.meta.dirname, 'worker-workdirs-fixture-'));
process.env.HARNESS_HOME = fixture;
process.env.HARNESS_CODEX_SANDBOX = 'confined';
delete process.env.HARNESS_WORKER_WORKDIRS;
for (const name of ['shared', 'ticket', 'role', 'home/nested', '..valid', 'sibling']) mkdirSync(join(fixture, name), { recursive: true });
const actual = (name: string) => realpathSync.native(join(fixture, name));
let count = 0;
async function test(name: string, fn: () => void | Promise<void>) { await fn(); console.log(`PASS ${++count} ${name}`); }
await test('operator config is explicit, canonical, deduplicated, and empty by default', () => {
  assert.deepEqual(workerWorkdirsFromEnv(undefined), []);
  assert.deepEqual(workerWorkdirsFromEnv(JSON.stringify([join(fixture, 'shared', '..', 'shared'), actual('shared')])), [actual('shared')]);
  assert.deepEqual(sharedWorkerWorkdirs([]), []);
});
await test('invalid config fails clearly without silently inventing broader roots', () => {
  for (const value of ['not-json', '{}', 'null', '["relative"]', '[null]']) assert.throws(() => workerWorkdirsFromEnv(value), /workdir|directory/i);
  assert.throws(() => sharedWorkerWorkdirs(new Array(1)), /absolute/);
  assert.throws(() => sharedWorkerWorkdirs([join(fixture, 'not-provisioned')]), /unavailable/);
});
await test('home and all nonredundant ticket grants survive; only home-contained roots omitted', () => {
  const plan = workerWorkspace(actual('home'), [actual('shared')], [actual('ticket'), actual('home/nested'), join(actual('home'), 'future', 'child')]);
  assert.deepEqual(plan.writableDirectories, [actual('home'), actual('shared'), actual('ticket')]);
  // An unavailable external legacy ticket root remains: no permission removal from a path lookup failure.
  assert.ok(workerWorkspace(actual('home'), [], [join(fixture, 'future-ticket')]).additionalDirectories.includes(join(fixture, 'future-ticket')));
});
await test('component boundaries preserve siblings and legitimate dot-prefix names', () => {
  assert.equal(containsPath(actual('home'), actual('home') + '-other'), false);
  assert.equal(containsPath(fixture, actual('..valid')), true);
  assert.equal(containsPath(actual('home'), actual('sibling')), false);
});
await test('explicit home-only Codex policy retains caller network choice', () => {
  assert.deepEqual(codexWorkspacePolicy([], false), { type: 'workspaceWrite', writableRoots: [], networkAccess: false });
  assert.equal(codexWorkspacePolicy([actual('shared')], true).networkAccess, true);
});

const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, buildSystemPrompt } = await import('../src/host.ts');
import type { WorkerBackends } from '../src/host.ts';
import type { CodexServer } from '../src/accounts.ts';
const h = new Harness(new DB(join(fixture, 'main.db')));
for (const slug of ['coder', 'reviewer', 'maintainer']) h.definePosition({ slug, title: slug, kind: slug === 'maintainer' ? 'standing' : 'worker' });
for (const runtime of ['codex', 'claude'] as const) h.defineAccount({ name: runtime, provider: runtime, kind: 'default' });
seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
let nonce = 0;
function session(runtime: 'codex' | 'claude', role = 'coder', resume = false) {
  const staff = h.hire({ handle: `fixture-${++nonce}`, kind: 'agent', position: role });
  const id = h.queuePrompt(staff.id, 'First-cut worker fixture', { position: role });
  const home = join(fixture, 'session-' + id); mkdirSync(join(home, 'nested'), { recursive: true });
  h.db.run('UPDATE sessions SET home_dir=?,runtime=?,account_id=?,model=?,token=?,sdk_session_id=? WHERE id=?', home, runtime, h.account(runtime).id, 'fixture-model', 'fixture-token', resume ? 'fixture-thread' : null, id);
  return id;
}
const calls: { method: string; params: any }[] = [], diagnostics: string[] = [];
const backends: WorkerBackends = {
  codex: () => {
    let exit!: () => void;
    const mock = { onNotify: (_m: string, _p: any) => {}, stderr: '', exited: new Promise<void>(r => { exit = r; }), kill() { exit(); }, async init() {},
      async request(method: string, params: any) {
        calls.push({ method, params });
        if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'fixture-thread' } };
        if (method === 'turn/start') { setTimeout(() => mock.onNotify('turn/completed', { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed' } }), 0); return { turn: { id: 'fixture-turn' } }; }
        return { data: [] };
      } };
    return mock as unknown as CodexServer;
  },
  query: ((args: any) => {
    calls.push({ method: 'query', params: args.options });
    return (async function* () {
      const next = await args.prompt.next(); yield { ...next.value, isReplay: true };
      yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [next.value.uuid] };
    })();
  }) as unknown as NonNullable<WorkerBackends['query']>,
};
const host = new Host(h, { sharedWorkdirs: [actual('shared')], backends, log: line => diagnostics.push(line) });
await test('both real Host launch paths carry shared and ticket roots, expose them, and permit Claude file-tool paths', async () => {
  for (const runtime of ['codex', 'claude'] as const) {
    const id = session(runtime), s = h.session(id), staff = h.staff(s.staff_id);
    h.createTicket({ by: staff.id, title: 'Assigned fixture workspace', assignee: staff.handle, workdirs: [actual('ticket'), join(s.home_dir!, 'nested')] });
    await host.runTurn(id); assert.equal(h.session(id).error, null);
    const view = host.workspaceView(id);
    assert.deepEqual(view.additionalDirectories, [actual('shared'), actual('ticket')]);
    assert.equal(view.status, 'configured'); assert.equal(view.backend, runtime);
    assert.ok(buildSystemPrompt(h, h.session(id), [actual('shared')]).includes(JSON.stringify(actual('shared'))));
    if (runtime === 'codex') {
      const options = calls.findLast(c => c.method === 'turn/start')!.params;
      assert.deepEqual(options.sandboxPolicy.writableRoots, view.additionalDirectories);
      assert.equal(options.sandboxPolicy.networkAccess, process.env.HARNESS_CODEX_NETWORK !== 'off');
      assert.ok(calls.findLast(c => c.method === 'thread/start')!.params.developerInstructions.includes(JSON.stringify(actual('shared'))));
    } else {
      const options = calls.findLast(c => c.method === 'query')!.params;
      assert.deepEqual(options.additionalDirectories, view.additionalDirectories);
      assert.equal((await options.canUseTool('Write', { file_path: join(actual('shared'), 'new.txt') }, {})).behavior, 'allow');
      assert.equal((await options.canUseTool('Write', { file_path: join(actual('sibling'), 'new.txt') }, {})).behavior, 'deny');
    }
  }
  assert.ok(diagnostics.some(line => line.includes('configured write roots:') && line.includes(JSON.stringify(actual('shared')))));
});
await test('shared config applies to different roles with no role grants', async () => {
  for (const role of ['reviewer', 'maintainer']) {
    const id = session('codex', role); await host.runTurn(id);
    assert.ok(host.workspaceView(id).additionalDirectories.includes(actual('shared')));
    assert.equal(h.session(id).error, null);
  }
});
await test('resumed Codex turn re-reads ticket roots; closing ticket retains shared/home access', async () => {
  const id = session('codex', 'coder', true), s = h.session(id), staff = h.staff(s.staff_id);
  const ticket = h.createTicket({ by: staff.id, title: 'Changing ticket fixture', assignee: staff.handle, workdirs: [actual('ticket')] });
  await host.runTurn(id);
  assert.ok(calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy.writableRoots.includes(actual('ticket')));
  h.db.run("UPDATE tickets SET status='done' WHERE id=?", ticket); h.queuePrompt(staff.id, 'Next turn');
  await host.runTurn(id);
  assert.deepEqual(calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy.writableRoots, [actual('shared')]);
});
await test('environment setting is consumed by normal Host construction; absent setting preserves legacy roots', () => {
  const id = session('codex');
  process.env.HARNESS_WORKER_WORKDIRS = JSON.stringify([actual('shared')]);
  assert.deepEqual(new Host(h).workspaceView(id).additionalDirectories, [actual('shared')]);
  delete process.env.HARNESS_WORKER_WORKDIRS;
  assert.deepEqual(new Host(h).workspaceView(id).additionalDirectories, []);
});
await test('home-only real Host still sends an explicit Codex turn policy', async () => {
  const id = session('codex', 'coder', true);
  await new Host(h, { backends, log: () => {} }).runTurn(id);
  const policy = calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy;
  assert.deepEqual(policy.writableRoots, []);
  assert.equal(policy.networkAccess, process.env.HARNESS_CODEX_NETWORK !== 'off');
});
await test('role grants reach both backend launch paths and removals survive re-adding the same path', async () => {
  const roleRoot = actual('role');
  const legacy = session('codex');
  const [grant] = h.savePositionWorkdirs('coder', [roleRoot], '');
  assert.deepEqual(host.workspaceView(legacy).roleWorkdirs, []);
  const unrelated = session('codex', 'reviewer');
  assert.deepEqual(host.workspaceView(unrelated).roleWorkdirs, []);
  const codex = session('codex'), claude = session('claude');
  const staff = h.staff(h.session(codex).staff_id);
  h.createTicket({ by: staff.id, title: 'Role plus ticket', assignee: staff.handle, workdirs: [actual('ticket')] });
  await host.runTurn(codex);
  assert.equal(h.session(codex).error, null);
  assert.deepEqual(calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy.writableRoots,
    [actual('shared'), actual('ticket'), roleRoot]);
  await host.runTurn(claude);
  assert.equal(h.session(claude).error, null);
  const options = calls.findLast(c => c.method === 'query')!.params;
  assert.deepEqual(options.additionalDirectories, [actual('shared'), roleRoot]);
  const write = () => options.canUseTool('Write', { file_path: join(roleRoot, 'new.txt') }, {});
  assert.equal((await write()).behavior, 'allow');
  h.savePositionWorkdirs('coder', [], String(grant.id));
  h.savePositionWorkdirs('coder', [roleRoot], '');
  assert.equal((await write()).behavior, 'deny');
  h.queuePrompt(staff.id, 'Next turn');
  await host.runTurn(codex);
  assert.deepEqual(calls.findLast(c => c.method === 'turn/start')!.params.sandboxPolicy.writableRoots, [actual('shared'), actual('ticket')]);
  const successor = h.handOver(codex, 'The assigned ticket and captured role directories were verified in this disposable session. Continue with the latest role directories and preserve the assigned ticket workspace.');
  assert.deepEqual(host.workspaceView(successor.to).roleWorkdirs, [roleRoot]);
});
await test('saving ordered grants is atomic and retains unchanged grant identities', () => {
  const initial = h.savePositionWorkdirs('reviewer', [actual('role'), actual('sibling')], '');
  const version = initial.map(grant => grant.id).join(',');
  assert.throws(() => h.savePositionWorkdirs('reviewer', [actual('ticket')], ''), /list changed/);
  assert.throws(() => h.savePositionWorkdirs('reviewer', [actual('ticket'), 'relative'], version), /absolute/);
  assert.throws(() => h.savePositionWorkdirs('reviewer', [join(fixture, 'missing-folder')], version), /unavailable/);
  assert.deepEqual(h.positionWorkdirs(h.position('reviewer').id), initial);
  const updated = h.savePositionWorkdirs('reviewer', [actual('sibling'), join(fixture, 'home', '..', 'role'), actual('role')], version);
  assert.deepEqual(updated, initial.slice().reverse());
});
console.log(`Worker workdirs: ${count} model-free groups PASS; no native model, browser or live policy changes.`);
h.db.raw.close();
