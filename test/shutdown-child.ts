// Marks this process as a fixture first: company resolution then refuses a non-temporary (e.g. live) HARNESS_HOME.
import './fixtures/disposable-home.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
// Deliberately model-free child: exercises real process death with durable host state.
// Run only via test/host-process.ts, which forks it with a disposable home and an IPC channel.
if (!process.env.HARNESS_HOME) throw new Error('Child fixture requires an explicit temporary HARNESS_HOME');
if (!process.send) throw new Error('Child fixture must be forked by test/host-process.ts');
// Fixture identity derives from its own home, never from an inherited production company.
delete process.env.HARNESS_COMPANY;
delete process.env.HARNESS_SESSION;
delete process.env.HARNESS_TOKEN;
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { callTool } = await import('../src/tools.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');

const h = new Harness();
// T-283: in-process fixture ownership (no OS endpoint), so this fixture's existing scope is unchanged. The OS primitive's
// own process cases live in the held test/held/host-ownership-process.ts.
const ownership = fixtureHostOwnership(h.context);
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
host['usageDue'] = Infinity;
if (process.argv[2] === 'recover') {
  host.start(ownership);
  process.send?.({ company: h.context.id, home: h.context.home, sessions: h.db.all('SELECT id,status,prompt,active_prompt,sdk_session_id FROM sessions'), requests: h.db.all('SELECT * FROM requests'), notices: h.db.all('SELECT * FROM notices'), holds: h.db.all('SELECT * FROM host_recovery_holds') });
  await host.stop(); h.db.raw.close();
  process.exit(0);
}
const runtime = process.argv[2] === 'codex' ? 'codex' : 'claude';
seedModelCatalog(h, runtime, runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
h.hire({ handle: 'idle', kind: 'agent', position: 'worker' });
h.hire({ handle: 'paused', kind: 'agent', position: 'worker' });
const sid = h.queuePrompt(h.staff('agent').id, 'original child work');
const idle = h.queuePrompt(h.staff('idle').id, 'idle work');
const paused = h.queuePrompt(h.staff('paused').id, 'paused work');
h.db.run("UPDATE sessions SET status='idle',prompt=NULL WHERE id=?", idle);
h.db.run("UPDATE staff SET status='paused' WHERE handle='paused'");
const account = h.defineAccount({ name: 'fixture-runtime', provider: runtime, kind: 'default' });
h.db.run("UPDATE sessions SET runtime=?,account_id=?,model=?,sdk_session_id=?,token='fixture-token' WHERE id=?", runtime, account.id, runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5', `native-${runtime}`, sid);
for (const tool of ['ask_decision', 'ask_assistance']) callTool({ h, staffId: h.staff('agent').id, sessionId: sid }, tool,
  tool === 'ask_decision' ? {
    to: 'boss', working_on: 'Checking host crash recovery while a deployment decision stays open.', why_yours: 'The deployment policy belongs to you.', context: 'The fixture must preserve an unanswered request.', question: 'Which deployment?', options: ['Canary', 'Fleet'],
  } : { working_on: 'Checking host crash recovery with an unanswered hardware assistance request.', summary: 'Attach the board', instructions: 'Plug in the board and confirm the light.' });
const steers: string[] = [];
let signalStarted!: () => void;
const started = new Promise<void>(resolve => { signalStarted = resolve; });
host[runtime === 'claude' ? 'runClaude' : 'runCodex'] = async () => await new Promise<any>(resolve => {
  host['running'].set(sid, {
    abort: () => setTimeout(() => resolve({ error: 'aborted by host', unanswered: steers }), 20),
    steer: async (_text, _urgent, prompt) => { steers.push(prompt); return true; },
  });
  signalStarted();
});
host.start(ownership);
const turn = host.runTurn(sid);
await Promise.race([started, turn.then(() => { throw new Error('Fixture turn ended before stub runtime startup'); })]);
h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [h.staff('agent').id], summary: 'child queued steer' });
host.tick();
await Promise.resolve();
process.send?.({ ready: true, company: h.context.id, home: h.context.home, sid, idle, paused, requests: h.db.all('SELECT * FROM requests') });
process.on('message', message => {
  if (message !== 'stop') return;
  void (async () => { await host.stop(0); await turn; h.db.raw.close(); process.exit(0); })();
});
