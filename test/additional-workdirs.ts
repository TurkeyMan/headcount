import './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join, parse } from 'node:path';
import { disposableHome } from './fixtures/disposable-home.ts';
import type { CodexServer } from '../src/accounts.ts';

const root = disposableHome('harness-additional-folders-');
process.env.HARNESS_HOME = join(root, 'alpha');
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { DB } = await import('../src/db.ts');
const { CompanyContext } = await import('../src/company.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, buildSystemPrompt } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { FencedHarness } = await import('../src/web-companies.ts');
const { seedModelCatalog } = await import('./fixtures/model-catalog.ts');

const dir = (name: string) => realpathSync.native(mkdirSync(join(root, name), { recursive: true }) ?? join(root, name));
const primary = new CompanyContext(dir('alpha'), 'alpha');
const beta = new FencedHarness(new DB(new CompanyContext(dir('beta'), 'beta')));
let h = new Harness(new DB(primary));
try {
  h.setPeerCompanyHomes([beta.context.home]);
  beta.setPeerCompanyHomes([primary.home]);
  const boss = h.hire({ handle: 'operator', kind: 'human' });
  const otherBoss = beta.hire({ handle: 'operator', kind: 'human' });
  h.defineProject({ by: boss.id, slug: 'role-project', name: 'Role project' });
  h.defineProject({ by: boss.id, slug: 'ticket-project', name: 'Ticket project' });
  beta.defineProject({ by: otherBoss.id, slug: 'role-project', name: 'Peer project' });
  const roleProject = dir('role-project'), ticketProject = dir('ticket-project');
  const shared = dir('shared'), ticketPath = dir('ticket-root'), rolePath = dir('role-root');
  const personal = dir('worker-root'), perSession = dir('session-root'), replacement = dir('replacement');
  const peerPath = dir('peer-project');
  beta.saveAdditionalWorkdirs(otherBoss.id, 'project', 'role-project', [peerPath], 0);
  h.saveAdditionalWorkdirs(boss.id, 'project', 'role-project', [roleProject], 0);
  h.saveAdditionalWorkdirs(boss.id, 'project', 'ticket-project', [ticketProject], 0);
  const alias = join(root, 'alias');
  symlinkSync(primary.home, alias, 'junction');
  for (const path of ['relative', primary.home, join(primary.home, 'homes'), alias, root, parse(root).root, beta.context.home]) {
    assert.throws(() => h.saveAdditionalWorkdirs(boss.id, 'project', 'role-project', [path], 1),
      /absolute|company database|unavailable/, path);
  }
  assert.throws(() => beta.saveAdditionalWorkdirs(otherBoss.id, 'project', 'role-project', [primary.home], 1), /company database/);
  assert.throws(() => h.saveAdditionalWorkdirs(boss.id, 'project', 'role-project', [], 0), /list changed/);

  for (const provider of ['claude', 'codex'] as const) {
    const model = provider === 'claude' ? 'claude-fixture' : 'gpt-fixture';
    h.defineAccount({ name: provider, provider });
    seedModelCatalog(h, provider, model);
    h.definePosition({ slug: provider, title: provider, project: 'role-project', account: provider, model, can_manage: true });
    const worker = h.hire({ handle: provider + '-worker', kind: 'agent', position: provider });
    h.savePositionWorkdirs(provider, [rolePath], '');
    const ticket = h.createTicket({ by: boss.id, project: 'ticket-project', title: 'Fixture assignment', assignee: worker.handle, workdirs: [ticketPath] });
    const sid = h.queuePrompt(worker.id, 'Fresh turn', { ticket_id: ticket });
    assert.throws(() => h.saveAdditionalWorkdirs(worker.id, 'worker', worker.id, [personal], 0), /human manager/);
    assert.throws(() => callTool({ h, staffId: worker.id }, 'additional_workdirs_set', {}), /no such tool/i);
    h.saveAdditionalWorkdirs(boss.id, 'worker', worker.id, [personal, roleProject], 0);
    h.saveAdditionalWorkdirs(boss.id, 'session', sid, [perSession], 0);

    const observed: { prompt: string; dirs: string[]; resumed: boolean }[] = [];
    let changeDuringTurn = true;
    const host = new Host(h, { sharedWorkdirs: [shared], codexSandbox: 'confined', log: () => {}, backends: {
      query: (({ options, prompt }: any) => (async function* () {
        const input = (await prompt[Symbol.asyncIterator]().next()).value;
        observed.push({ prompt: input.message.content, dirs: options.additionalDirectories, resumed: !!options.resume });
        assert.equal((await options.canUseTool('Write', { file_path: join(personal, 'file.txt') }, {})).behavior, 'allow');
        if (changeDuringTurn) {
          changeDuringTurn = false;
          h.saveAdditionalWorkdirs(boss.id, 'session', sid, [replacement], 1);
          assert.equal((await options.canUseTool('Write', { file_path: join(perSession, 'file.txt') }, {})).behavior, 'allow');
          assert.equal((await options.canUseTool('Write', { file_path: join(replacement, 'file.txt') }, {})).behavior, 'deny');
          const linked = join(personal, 'inside-link');
          symlinkSync(primary.home, linked, 'junction');
          assert.equal((await options.canUseTool('Write', { file_path: join(linked, 'file.txt') }, {})).behavior, 'deny');
        }
        yield { type: 'system', subtype: 'init', session_id: provider + '-native', model };
        yield { ...input, isReplay: true };
        yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [input.uuid] };
      })()) as any,
      codex: () => {
        let exit!: () => void;
        let resumed: boolean;
        const app = {
          onNotify: (_event: string, _params: object) => {},
          stderr: '', async init() {}, exited: new Promise<void>(resolve => { exit = resolve; }), kill() { exit(); },
          async request(method: string, params: any) {
            if (method === 'thread/start' || method === 'thread/resume') {
              resumed = method === 'thread/resume';
              return { model, thread: { id: provider + '-native' } };
            }
            if (method === 'turn/start') {
              assert.equal(params.sandboxPolicy.type, 'workspaceWrite');
              observed.push({ prompt: params.input[0].text, dirs: params.sandboxPolicy.writableRoots, resumed });
              setImmediate(() => app.onNotify('turn/completed', { threadId: params.threadId, turn: { id: 'turn', status: 'completed' } }));
              return { turn: { id: 'turn' } };
            }
            return {};
          },
        };
        return app as unknown as CodexServer;
      },
    } });
    const fresh = [shared, ticketPath, rolePath, personal, roleProject, perSession, ticketProject];
    assert.ok(buildSystemPrompt(h, h.session(sid)).includes(JSON.stringify(perSession)));
    await host.runTurn(sid);
    assert.equal(h.session(sid).error, null);
    assert.deepEqual(observed[0].dirs, fresh);
    assert.equal(observed[0].resumed, false);
    assert.ok(observed[0].prompt.includes(JSON.stringify(perSession)));
    if (provider === 'codex') h.saveAdditionalWorkdirs(boss.id, 'session', sid, [replacement], 1);
    h.updateTicket(ticket, boss.id, { assignee: '' });
    assert.equal(h.queuePrompt(worker.id, 'Resume turn'), sid);
    await host.runTurn(sid);
    assert.equal(h.session(sid).error, null);
    assert.equal(observed[1].resumed, true);
    assert.deepEqual(observed[1].dirs, [shared, rolePath, personal, roleProject, replacement]);
    assert.ok(observed[1].prompt.includes(JSON.stringify(replacement)));
    assert.ok(!observed[1].prompt.includes(JSON.stringify(perSession)));
    const { to } = h.handOver(sid, 'The synthetic assignment has been removed and the worker and role folders remain active. Keep the replacement folder for the next turn and continue verifying dispatch.');
    assert.deepEqual(h.additionalWorkdirs(boss.id, 'session', to).configured, [replacement]);
    assert.deepEqual(h.sessionAdditionalWorkdirs(h.session(to)), [personal, roleProject, replacement]);
    assert.throws(() => h.saveAdditionalWorkdirs(boss.id, 'session', sid, [], 2), /ended/);
    assert.deepEqual(beta.additionalWorkdirs(otherBoss.id, 'project', 'role-project').configured, [peerPath]);
    await host.stop();
  }

  h.db.raw.close();
  h = new Harness(new DB(primary));
  assert.deepEqual(h.additionalWorkdirs(boss.id, 'project', 'role-project').configured, [roleProject]);
  const worker = h.staff('claude-worker');
  assert.deepEqual(h.additionalWorkdirs(boss.id, 'worker', worker.id).configured, [personal, roleProject]);
  assert.deepEqual(h.additionalWorkdirs(boss.id, 'session', h.activeSession(worker.id)!.id).configured, [replacement]);
  console.log('PASS Claude and Confined Codex turn scopes, resume and handover, company protection and persistence');
} finally {
  h.db.raw.close();
  beta.db.raw.close();
  rmSync(root, { recursive: true, force: true });
}
