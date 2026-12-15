// Disposable JSON-RPC peer for the real CodexServer child-process/launch boundary. No model, network or harness tools.
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let cwd, developer;
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  let result = {};
  if (m.method === 'thread/start' || m.method === 'thread/resume') { cwd = m.params.cwd; developer = m.params.developerInstructions; result = { thread: { id: 'fixture-thread' } }; }
  if (m.method === 'turn/start') {
    writeFileSync(process.env.HOME_BOOTSTRAP_TEST_PROOF, JSON.stringify({ cwd, agents: readFileSync(join(cwd, 'AGENTS.md'), 'utf8'), claude: readFileSync(join(cwd, 'CLAUDE.md'), 'utf8'), input: m.params.input[0].text, developer, argv: process.argv.slice(2), gitCeiling: process.env.GIT_CEILING_DIRECTORIES, harnessKeys: Object.keys(process.env).filter(k => /^HARNESS_/i.test(k)).sort() }));
    send({ method: 'turn/started', params: { threadId: 'fixture-thread', turn: { id: 'fixture-turn' } } });
    result = { turn: { id: 'fixture-turn' } };
  }
  if (m.method === 'thread/read') result = { thread: { id: 'fixture-thread', turns: [] } };
  send({ id: m.id, result });
  if (m.method === 'turn/start') send({ method: 'turn/completed', params: { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed', items: [] } } });
});
