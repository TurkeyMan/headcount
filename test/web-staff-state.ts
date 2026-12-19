import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { CodexServer } from '../src/accounts.ts';

const home = disposableHome('headcount-staff-state-');
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const h = new Harness(new DB());
let web: ReturnType<typeof startWeb> | undefined;
let dispatched = deferred<string>();
let finishTurn = deferred();
const host = new Host(h, { log: () => {}, backends: {
  codex: () => {
    const exit = deferred();
    const app = {
      stderr: '', async init() {}, onNotify: (_method: string, _params: object) => {},
      exited: exit.promise, kill: () => exit.resolve(),
      async request(method: string, params: { model?: string; effort?: string }) {
        if (method === 'thread/start' || method === 'thread/resume')
          return { thread: { id: 'badge-fixture' }, model: params.model };
        if (method === 'turn/start') {
          dispatched.resolve(params.effort ?? '');
          await finishTurn.promise;
          setImmediate(() => app.onNotify('turn/completed', { threadId: 'badge-fixture', turn: { id: 'badge-turn', status: 'completed' } }));
          return { turn: { id: 'badge-turn' } };
        }
        return {};
      },
    };
    return app as unknown as CodexServer;
  },
} });
try {
  const owner = h.hire({ handle: 'owner', kind: 'human' });
  const pinned = h.defineAccount({ name: 'pinned', provider: 'codex' });
  const configured = h.defineAccount({ name: 'configured', provider: 'codex' });
  const unreported = h.defineAccount({ name: 'unreported', provider: 'codex' });
  const model = 'gpt-fixture';
  const otherModel = 'gpt-other-fixture';
  h.setAccountUsage(pinned.id, { ok: true, checked_at: new Date().toISOString(), windows: [],
    models: [{ id: model, effort_levels: ['low', 'medium', 'high'], default_effort: 'medium' }] });
  h.setAccountUsage(configured.id, { ok: true, checked_at: new Date().toISOString(), windows: [],
    models: [{ id: otherModel, effort_levels: ['low', 'medium'], default_effort: 'low' }] });
  h.definePosition({ slug: 'badge', title: 'Badge', account: configured.name, model: otherModel,
    worker_model_pairs: [{ account_id: configured.id, model: otherModel, effort: 'medium' }] });
  const live = h.hire({ handle: 'live', kind: 'agent', position: 'badge', account: pinned.name, model });
  const preview = h.hire({ handle: 'preview', kind: 'agent', position: 'badge' });
  h.hire({ handle: 'unknown', kind: 'agent', account: unreported.name, model });
  const unpinned = h.hire({ handle: 'unpinned', kind: 'agent' });
  h.queuePrompt(unpinned.id, 'Queued without pinned settings');
  const session = h.queuePrompt(live.id, 'Queued with a session override', { effort: 'high' });
  h.setStaff(live.handle, { account: configured.name, model: otherModel, effort: 'medium' });

  await new Promise<void>(onListening => { web = startWeb(h, { me: owner.handle, port: 0, onListening }); });
  const read = async (path: string) => {
    const response = await fetch(web!.url + path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const badge = ({ model, account, effort, default_effort }: Record<string, unknown>) => ({ model, account, effort, default_effort });
  const state = await read('/api/state');
  const row = (handle: string) => {
    const found = state.staff.find((s: { handle: string }) => s.handle === handle);
    assert.ok(found, handle);
    return found;
  };
  const pinnedModel = { name: model, runtime: 'codex', source: 'session' };
  assert.deepEqual(badge(row(live.handle)), { model: pinnedModel, account: pinned.name, effort: 'high', default_effort: 'medium' });
  assert.ok(state.accounts.some((account: { name: string }) => account.name === row(live.handle).account));
  assert.deepEqual(badge(row(preview.handle)), { model: { name: otherModel, runtime: 'codex', source: 'default' },
    account: configured.name, effort: 'medium', default_effort: 'low' });
  assert.equal(h.activeSession(preview.id), undefined);
  assert.deepEqual(badge(row('unknown')), { model: { name: model, runtime: 'codex', source: 'default' },
    account: unreported.name, effort: null, default_effort: null });
  assert.deepEqual(badge(row(unpinned.handle)), { model: { name: null, runtime: null, source: 'session' },
    account: null, effort: null, default_effort: null });

  const detail = await read('/api/staff/' + live.handle);
  assert.deepEqual({ account: detail.account, model: detail.model, effort: detail.effort },
    { account: configured.name, model: otherModel, effort: 'medium' });
  assert.equal(Object.hasOwn(detail, 'default_effort'), false);

  const liveRow = async () => (await read('/api/state')).staff.find((s: { handle: string }) => s.handle === live.handle);
  const startTurn = async (expected: string, check: () => Promise<void>) => {
    dispatched = deferred<string>();
    finishTurn = deferred();
    const turn = host.runTurn(session);
    try {
      const actual = await Promise.race([dispatched.promise, turn.then(() => assert.fail('Turn ended before dispatch'))]);
      assert.equal(actual, expected);
      assert.equal((await liveRow()).state, 'working');
      assert.equal((await liveRow()).effort, expected);
      await check();
    } finally {
      finishTurn.resolve();
      await turn;
    }
  };
  await startTurn('high', async () => {
    h.setSessionEffort(owner.id, session, 'low');
    assert.equal((await liveRow()).effort, 'high', 'A running turn keeps the effort it was sent.');
  });
  assert.equal(h.queuePrompt(live.id, 'Dispatch with the newly saved effort'), session);
  await startTurn('low', async () => {
    assert.equal((await liveRow()).default_effort, 'medium');
  });
  h.setSessionEffort(owner.id, session, null);
  h.setStaff(live.handle, { effort: null });
  assert.deepEqual(badge(await liveRow()), { model: pinnedModel, account: pinned.name, effort: 'medium', default_effort: 'medium' });
  console.log('PASS shared staff state shows dispatched effort, configured previews, and unknown values');
} finally {
  finishTurn.resolve();
  await host.stop();
  await web?.close();
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
