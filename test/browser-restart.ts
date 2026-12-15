// Isolated browser fixture; no models, no production DB. The restart callback drains/restarts this fixture's host in place.
// Actual CLI process replacement is covered separately by host-process.ts.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'harness-browser-restart-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');   // T-283: in-process ownership of this disposable home
const { startWeb } = await import('../src/web.ts');
const h = new Harness();
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
h.hire({ handle: 'observer', kind: 'agent', position: 'worker' }); // all humans have management authority in Harness.canManage
for (const handle of ['active', 'queued', 'idle', 'paused']) h.hire({ handle, kind: 'agent', position: 'worker' });
const ids = Object.fromEntries(['active', 'queued', 'idle', 'paused'].map(handle => [handle, h.queuePrompt(h.staff(handle).id, `${handle} fixture work`)]));
h.db.run("UPDATE sessions SET status='idle',prompt=NULL WHERE id=?", ids.idle);
h.db.run("UPDATE staff SET status='paused' WHERE handle='paused'");
h.db.run("UPDATE sessions SET sdk_session_id='fixture-native',runtime='claude' WHERE id=?", ids.active);
let restarts = 0;
const proof = join(home, 'restart-proof.json');
const save = () => writeFileSync(proof, JSON.stringify({ restarts, sessions: h.db.all('SELECT id,status,prompt FROM sessions'), staff: h.db.all('SELECT handle,status FROM staff') }, null, 2));
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, onRestart: () => {
  void (async () => { await host.stop(0); restarts++; host.start(fixtureHostOwnership(h.context)); save(); console.log(`RESTARTED ${restarts} proof=${proof}`); })().catch(e => { console.error(e); process.exitCode = 1; });
} });
host['usageDue'] = Infinity;
host['runClaude'] = async () => await new Promise<any>(resolve => {
  host['running'].set(ids.active, { abort: () => { resolve({ error: 'aborted by host' }); } });
});
host.start(fixtureHostOwnership(h.context));
void host.runTurn(ids.active);
save();
const port = Number(process.argv[2] ?? 4799);
const manager = startWeb(h, { me: 'boss', port });
const observer = startWeb(h, { me: 'observer', port: port + 1 });
console.log(`READY manager=${manager.url} observer=${observer.url} active=S-${ids.active} queued=2 proof=${proof}`);
const stop = async () => {
  await host.stop(0, 20_000, [manager.close(), observer.close()]);
  h.db.raw.close(); process.exit(0);
};
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
