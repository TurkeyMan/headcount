// Opt-in verification. Run with node test/gemini-switch-live.ts on a signed-in agy machine.
// Uses live Antigravity prompts and quota, a disposable Headcount database and a fixture Claude backend.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerBackends } from '../src/host.ts';

const home = mkdtempSync(join(tmpdir(), 'harness-gemini-switch-live-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN', 'HARNESS_ACCOUNT']) delete process.env[key];
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { recordsFor } = await import('../src/records.ts');
const { parseAgyModels, runAgy } = await import('../src/accounts.ts');
const { callTool } = await import('../src/tools.ts');
const h = new Harness();
let host: InstanceType<typeof Host> | undefined;
try {
  const records = recordsFor(h.context);
  h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker' });
  const operator = h.hire({ handle: 'operator', kind: 'human', position: 'operator' });
  const worker = h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
  const claude = h.defineAccount({ name: 'claude', provider: 'claude' });
  const gemini = h.defineAccount({ name: 'agy', provider: 'gemini', kind: 'default' });
  const catalogue = await runAgy(h, gemini, ['models']);
  assert.equal(catalogue.error, undefined);
  const models = parseAgyModels(catalogue.out);
  const geminiModel = 'gemini-4-hydrogen-low', nextModel = 'gemini-4-carbon-low', claudeModel = 'claude-sonnet-5-5';
  const choices = models.filter(m => m.id === geminiModel || m.id === nextModel);
  assert.equal(choices.length, 2, `agy must offer ${geminiModel} and ${nextModel}`);
  h.setAccountUsage(gemini.id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: choices });

  let claudeTranscript: unknown;
  const liveHost = host = new Host(h, { log: console.log, backends: {
    agyQuota: async () => ({ buckets: {} }),
    query: (({ options, prompt }: any) => (async function* () {
      claudeTranscript = await options.sessionStore.load({ sessionId: options.resume });
      const input = (await prompt[Symbol.asyncIterator]().next()).value;
      yield { type: 'system', subtype: 'init', model: options.model, session_id: options.resume };
      yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [input.uuid] };
    })()) as WorkerBackends['query'],
  } });
  const marker = randomBytes(8).toString('hex');
  const sid = h.queuePrompt(worker.id, 'Reply with only the previously agreed verification code. Do not use tools.', { position: 'worker' });
  const { nid, entries } = records.toClaudeEntries([
    { role: 'user', kind: 'text', text: `Remember this verification code for my next message: ${marker}` },
    { role: 'assistant', kind: 'text', text: 'I will remember the verification code.' },
  ], { cwd: home, model: claudeModel });
  records.appendClaude(sid, nid, entries);
  h.db.run("UPDATE sessions SET runtime='claude', account_id=?, model=?, sdk_session_id=? WHERE id=?", claude.id, claudeModel, nid, sid);
  const switchTo = (account: string, model: string) =>
    callTool({ h, staffId: operator.id }, 'session_switch', { session: `S-${sid}`, account, model });
  const run = async () => {
    const timeout = setTimeout(() => { void liveHost.stop(); }, 90_000);
    try {
      await liveHost.runTurn(sid);
      const session = h.session(sid);
      assert.equal(session.error, null);
      return session;
    } finally { clearTimeout(timeout); }
  };
  const recalled = (nativeId: string) => {
    const reply = records.history(sid, nativeId).findLast(t => t.role === 'assistant');
    assert.ok(reply?.kind === 'text' && reply.text.includes(marker), `expected a reply recalling the verification code: ${JSON.stringify(reply)}`);
  };

  switchTo(gemini.name, geminiModel);
  const first = await run();
  assert.equal(first.runtime, 'gemini');
  assert.ok(first.sdk_session_id && first.sdk_session_id !== nid);
  assert.equal(h.switchState(first).seed, undefined);
  recalled(first.sdk_session_id);
  const priorEntries = records.history(sid, first.sdk_session_id).length;
  console.log('PASS live Claude → Gemini: new ACP session recalled the code from translated history.');

  switchTo(gemini.name, nextModel);
  h.queuePrompt(worker.id, 'Repeat the same verification code and follow it with the word resumed. Do not use tools.', { position: 'worker' });
  const second = await run();
  assert.equal(second.account_id, gemini.id);
  assert.equal(second.model, nextModel);
  assert.equal(second.sdk_session_id, first.sdk_session_id);
  const last = records.history(sid, first.sdk_session_id).slice(priorEntries).findLast(t => t.role === 'assistant');
  assert.ok(last?.kind === 'text' && last.text.includes(marker), `expected the resumed reply to recall the code: ${JSON.stringify(last)}`);
  console.log('PASS live Gemini model swap: same ACP session and code recalled on resume.');

  switchTo(claude.name, claudeModel);
  h.queuePrompt(worker.id, 'Continue on Claude', { position: 'worker' });
  const final = await run();
  assert.equal(final.runtime, 'claude');
  assert.ok(JSON.stringify(claudeTranscript).includes(JSON.stringify(last.text).slice(1, -1)));
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE staff_id=?', worker.id)?.n, 1);
  console.log('PASS live Gemini → fixture Claude: translated transcript contains the resumed Gemini reply, under the original Headcount session.');
} finally {
  await host?.quota.drain();
  h.db.raw.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
