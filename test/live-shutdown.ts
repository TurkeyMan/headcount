// Paid, opt-in SDK check. Run with a signed-in DEFAULT profile against a disposable organisation DB.
// node test/live-shutdown.ts <claude|codex> [model]
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

const runtime = process.argv[2];
if (runtime !== 'claude' && runtime !== 'codex') throw new Error('Expected claude or codex');
const home = mkdtempSync(join(tmpdir(), `harness-live-${runtime}-`));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');   // T-283: in-process ownership of this disposable home
const h = new Harness();
h.defineAccount({ name: 'fixture-default', provider: runtime, kind: 'default' });
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager', account: 'fixture-default', model: process.argv[3] });
h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
const agent = h.staff('agent');
const sid = h.queuePrompt(agent.id, 'This is an isolated host shutdown test. Use your shell tool to sleep for 20 seconds in the foreground, then reply FINISHED. Do not change files or call harness tools.');
let host = new Host(h, { maxConcurrent: 0, debounceMs: 0 });
host['usageDue'] = Infinity;
let watchdog: ReturnType<typeof setTimeout> | undefined;
try {
  host.start(fixtureHostOwnership(h.context));
  watchdog = setTimeout(() => { console.error(`LIVE TEST TIMEOUT data=${home}`); process.exit(1); }, 120_000);
  const running = host.runTurn(sid);
  const deadline = Date.now() + 60_000;
  while (!h.session(sid).sdk_session_id) {
    if (!host.busy || Date.now() > deadline) throw new Error(`Native session did not start: ${h.session(sid).error}`);
    await delay(50);
  }
  await delay(3000);
  assert.equal(h.session(sid).status, 'running', 'test needs a real turn in progress');
  const native = h.session(sid).sdk_session_id;
  const ack = `ACK_${randomUUID().replaceAll('-', '')}`;
  h.emit({ type: 'test.input', entity: ['session', sid], actor: h.staff('boss').id, notify: [agent.id], summary: `durable-live-steer: when you read this, include ${ack} literally in your next response.` });
  host.tick();
  h.queuePrompt(agent.id, 'queued-live-input');
  await host.stop(0, 30_000);
  await running;
  const stopped = h.session(sid);
  assert.equal(stopped.status, 'queued');
  assert.equal(stopped.sdk_session_id, native);
  assert.equal(stopped.active_prompt, null);
  const log = readFileSync(join(home, 'logs', `S-${sid}.log`), 'utf8');
  const replies = [...log.matchAll(/\] THINKS ([\s\S]*?)(?=\r?\n\[\d{4}-|$)/g)].map(m => m[1]);
  assert.ok(stopped.prompt!.includes(ack) || replies.some(text => text.includes(ack)), 'steer is either still pending or explicitly acknowledged in model output');
  assert.match(stopped.prompt!, /queued-live-input/);
  assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, true);
  // Verify that the actual SDK can resume the saved native id; cancel the sleep task in this test's next input.
  h.db.run('UPDATE sessions SET prompt=? WHERE id=?', 'The shutdown test has resumed. Cancel the previous sleep task. Reply only RESTORED, with no tools, then stop.', sid);
  host = new Host(h, { maxConcurrent: 0, debounceMs: 0 });
  host['usageDue'] = Infinity;
  host.start(fixtureHostOwnership(h.context));
  await host.runTurn(sid);
  assert.equal(h.session(sid).status, 'idle', h.session(sid).error ?? 'resume should finish');
  assert.equal(h.session(sid).sdk_session_id, native);
  assert.match(readFileSync(join(home, 'logs', `S-${sid}.log`), 'utf8'), /RESTORED/);
  await host.stop();
  console.log(`PASS live ${runtime} graceful abort, durable steer/queue, native resume; data=${home}`);
} finally {
  if (watchdog) clearTimeout(watchdog);
  await host.stop().catch(() => {});
  h.db.raw.close();
}
