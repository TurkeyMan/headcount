// A stand-in Codex app-server for fixtures: a real child process speaking the JSON-lines protocol the host uses,
// with no model, account or network. It appends what it was given (environment, thread and turn parameters) to the
// file named by STUB_CODEX_EVIDENCE, then completes the turn or holds it for a shutdown test.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const evidence = process.env.STUB_CODEX_EVIDENCE;
const record = (entry) => { if (evidence) appendFileSync(evidence, JSON.stringify({ pid: process.pid, ...entry }) + '\n'); };
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
record({ event: 'spawned', argv: process.argv.slice(2), cwd: process.cwd(),
  env: Object.fromEntries(['HARNESS_HOME', 'HARNESS_COMPANY', 'HARNESS_SESSION', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'].map(k => [k, process.env[k] ?? null])) });

let turns = 0;
createInterface({ input: process.stdin }).on('line', line => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;   // notifications such as "initialized"
  const p = m.params ?? {};
  switch (m.method) {
    case 'thread/start':
      record({ event: 'thread/start', cwd: p.cwd, model: p.model, sandbox: p.sandbox });
      return send({ id: m.id, result: { thread: { id: 'stub-thread' }, model: p.model } });
    case 'thread/resume':
      return send({ id: m.id, result: { thread: { id: p.threadId }, model: p.model } });
    case 'turn/start': {
      const turn = `stub-turn-${++turns}`;
      const pilotMarker = /Include the smoke marker ([0-9a-f]{32})/.exec(JSON.stringify(p.input))?.[1];
      record({ event: 'turn/start', threadId: p.threadId, sandboxPolicy: p.sandboxPolicy, pilotMarker });
      send({ id: m.id, result: { turn: { id: turn } } });
      send({ method: 'turn/started', params: { threadId: p.threadId, turn: { id: turn } } });
      if (pilotMarker && process.env.STUB_CODEX_HOLD_PILOT === '1') {
        record({ event: 'turn/held', threadId: p.threadId, turnId: turn, pilotMarker });
        return;
      }
      return send({ method: 'turn/completed', params: { threadId: p.threadId, turn: { id: turn, status: 'completed' } } });
    }
    case 'turn/interrupt':
      record({ event: 'turn/interrupt', threadId: p.threadId, turnId: p.turnId });
      send({ id: m.id, result: {} });
      return send({ method: 'turn/completed', params: { threadId: p.threadId, turn: { id: p.turnId, status: 'interrupted' } } });
    default:
      return send({ id: m.id, result: {} });
  }
});
