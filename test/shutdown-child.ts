// Deliberately model-free child: exercises real process death with durable host state.
import { Harness } from '../src/harness.ts';
import { Host } from '../src/host.ts';
import { callTool } from '../src/tools.ts';

const h = new Harness();
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
host['usageDue'] = Infinity;
if (process.argv[2] === 'recover') {
  host.start();
  process.send?.({ sessions: h.db.all('SELECT id,status,prompt,active_prompt,sdk_session_id FROM sessions'), requests: h.db.all('SELECT * FROM requests'), notices: h.db.all('SELECT * FROM notices') });
  await host.stop(); h.db.raw.close();
  process.exit(0);
}
const runtime = process.argv[2] === 'codex' ? 'codex' : 'claude';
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
h.db.run('UPDATE sessions SET runtime=?,sdk_session_id=? WHERE id=?', runtime, `native-${runtime}`, sid);
for (const tool of ['ask_decision', 'ask_assistance']) callTool({ h, staffId: h.staff('agent').id, sessionId: sid }, tool,
  tool === 'ask_decision' ? {
    to: 'boss', working_on: 'Checking host crash recovery while a deployment decision stays open.', why_yours: 'The deployment policy belongs to you.', context: 'The fixture must preserve an unanswered request.', question: 'Which deployment?', options: ['Canary', 'Fleet'],
  } : { working_on: 'Checking host crash recovery with an unanswered hardware assistance request.', summary: 'Attach the board', instructions: 'Plug in the board and confirm the light.' });
const steers: string[] = [];
host[runtime === 'claude' ? 'runClaude' : 'runCodex'] = async () => await new Promise<any>(resolve => {
  host['running'].set(sid, {
    abort: () => setTimeout(() => resolve({ error: 'aborted by host', unanswered: steers }), 20),
    steer: async (_text, _urgent, prompt) => { steers.push(prompt); return true; },
  });
});
host.start();
const turn = host.runTurn(sid);
h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [h.staff('agent').id], summary: 'child queued steer' });
host.tick();
await Promise.resolve();
process.send?.({ ready: true, sid, idle, paused, requests: h.db.all('SELECT * FROM requests') });
process.on('message', message => {
  if (message !== 'stop') return;
  void (async () => { await host.stop(0); await turn; h.db.raw.close(); process.exit(0); })();
});
