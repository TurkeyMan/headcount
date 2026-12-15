// Run where child processes are permitted: real kill/reopen plus CLI process replacement.
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fork, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const root = disposableHome('harness-process-');
const active = new Set<ChildProcess>();
function fixtureEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_HOME: home };
  delete env.HARNESS_COMPANY;
  delete env.HARNESS_SESSION;
  delete env.HARNESS_TOKEN;
  return env;
}
const fixtureCompany = (home: string) => `home-${createHash('sha256').update(process.platform === 'win32' ? home.toLowerCase() : home).digest('hex').slice(0, 24)}`;
function child(mode: string, home: string) {
  const p = fork(join(import.meta.dirname, 'shutdown-child.ts'), [mode], { env: fixtureEnv(home), execArgv: ['--disable-warning=ExperimentalWarning'], silent: true });
  active.add(p); p.once('exit', () => active.delete(p));
  p.stderr?.on('data', data => process.stderr.write(data));
  return p;
}
function message(p: ChildProcess): Promise<any> {
  return new Promise((ok, bad) => {
    const timeout = setTimeout(() => { cleanup(); bad(new Error('fixture message timeout')); }, 15_000);
    const done = (v: unknown) => { cleanup(); ok(v); };
    const exited = () => { cleanup(); bad(new Error('fixture exited before message')); };
    const cleanup = () => { clearTimeout(timeout); p.off('message', done); p.off('exit', exited); };
    p.once('message', done); p.once('exit', exited);
  });
}
try {
  for (const runtime of ['claude', 'codex']) for (const graceful of [false, true]) {
    const home = join(root, `${runtime}-${graceful ? 'graceful' : 'kill'}`);
    const p = child(runtime, home);
    const ready = await message(p);
    assert.equal(ready.ready, true);
    assert.equal(ready.home, home);
    assert.equal(ready.company, fixtureCompany(home));
    const exited = once(p, 'exit');
    if (graceful) p.send('stop'); else p.kill('SIGKILL'); // Windows uses TerminateProcess, the equivalent uncatchable kill.
    await exited;
    const recover = child('recover', home);
    const recoveredExit = once(recover, 'exit');
    const recovered = await message(recover);
    await recoveredExit;
    assert.equal(recovered.home, home);
    assert.equal(recovered.company, ready.company);
    const s = recovered.sessions.find((s: any) => s.id === ready.sid);
    assert.equal(s.sdk_session_id, `native-${runtime}`);
    if (graceful) {
      // T-283: a clean handoff bound to the previous owner's nonce: requeued as before.
      assert.equal(s.status, 'queued');
      assert.match(s.prompt, /original child work/);
      const copies = (s.prompt.match(/child queued steer/g) ?? []).length + recovered.notices.filter((n: any) => n.body.includes('child queued steer') && !n.delivered_at && !n.claimed_session).length;
      assert.equal(copies, 1, 'steer exists in queued text or unclaimed notice, once');
      assert.deepEqual(recovered.holds, []);
    } else {
      // T-283: without a clean handoff from the killed owner, the row and claims are held untouched.
      assert.equal(s.status, 'running');
      assert.match(s.active_prompt, /original child work/);
      assert.ok(recovered.notices.some((n: any) => n.body.includes('child queued steer') && n.claimed_session === ready.sid && !n.delivered_at), 'claim preserved');
      assert.deepEqual(recovered.holds.map((x: any) => [x.session_id, x.proof]), [[ready.sid, 'unclean']]);
    }
    assert.equal(recovered.sessions.find((s: any) => s.id === ready.idle).status, 'idle');
    assert.equal(recovered.sessions.find((s: any) => s.id === ready.paused).status, 'queued');
    assert.deepEqual(recovered.requests, ready.requests);
    assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, true);
    console.log(`PASS ${runtime} ${graceful ? 'graceful stop' : 'uncatchable kill'} + process recovery, queued steer, paused session, idle session, open requests`);
  }
  // The real CLI replacement uses an empty fixture database and max=0: no models are called.
  const home = join(root, 'cli');
  const env = fixtureEnv(home);
  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
  async function command(args: string[]) {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    active.add(p); p.once('exit', () => active.delete(p));
    let output = ''; p.stdout.on('data', d => output += d); p.stderr.on('data', d => output += d);
    const [code] = await once(p, 'exit');
    assert.equal(code, 0, output); return output;
  }
  await command(['init', '--company-name', 'Fixture company', '--me', 'boss', '--name', 'Fixture manager']);
  delete env.HARNESS_FIXTURE_UNUSED_CREDENTIAL;
  const fixtureDb = new DatabaseSync(join(home, 'harness.db'));
  fixtureDb.exec("UPDATE accounts SET kind='api_key_env', value='HARNESS_FIXTURE_UNUSED_CREDENTIAL' WHERE provider='claude' AND kind='default'");
  fixtureDb.prepare("UPDATE accounts SET kind='config_dir', value=? WHERE provider='codex' AND kind='default'").run(join(home, 'codex-fixture'));
  fixtureDb.close();
  env.HARNESS_CODEX_BIN = join(home, 'fixture-codex.cjs');
  writeFileSync(env.HARNESS_CODEX_BIN, 'process.exit(0);\n');
  const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'daemon', '--max', '0'], { env, windowsHide: true, stdio: 'ignore' });
  active.add(daemon); daemon.once('exit', () => active.delete(daemon));
  type Marker = { pid: number; clean: boolean };
  let markerReads = 0;
  let incompleteRead = 0;
  const marker = (): Marker | null => {
    try {
      const contents = ++markerReads === incompleteRead ? '{"pid":' : readFileSync(join(home, 'host.alive'), 'utf8');
      return JSON.parse(contents);
    } catch { return null; }
  };
  const waitForMarker = async (matches: (state: Marker) => boolean): Promise<Marker> => {
    const end = Date.now() + 20_000;
    while (true) {
      const state = marker();
      if (state && matches(state)) return state;
      if (Date.now() > end) throw new Error('CLI restart timed out');
      await delay(50);
    }
  };
  await waitForMarker(state => state.pid === daemon.pid);
  const dry = JSON.parse(await command(['restart', '--dry-run', '--as', 'boss']));
  assert.equal(dry.dry_run, true);
  await command(['restart', '--as', 'boss']);
  // Simulate a read during a heartbeat rewrite on the first replacement poll.
  incompleteRead = markerReads + 1;
  let matchedRead = 0;
  let matchedPid: number | undefined;
  const replacement = await waitForMarker(state => {
    if (!state.pid || state.pid === daemon.pid || state.clean) return false;
    matchedRead = markerReads;
    matchedPid = state.pid;
    return true;
  });
  const cleanupPid = replacement.pid;
  try {
    assert.equal(daemon.exitCode, 0);
    const db = new DatabaseSync(join(home, 'harness.db'), { readOnly: true });
    assert.equal((db.prepare('PRAGMA integrity_check').get() as any).integrity_check, 'ok'); db.close();
  } finally { process.kill(cleanupPid, 'SIGKILL'); }
  assert.ok(matchedRead > incompleteRead, 'replacement wait retries the incomplete heartbeat');
  assert.equal(cleanupPid, matchedPid, 'cleanup uses the matching heartbeat PID');
  assert.equal(markerReads, matchedRead, 'no heartbeat read after the replacement matches');
  console.log(`PASS CLI restart dry-run + process replacement, including incomplete heartbeat retry; data=${root}`);
} finally {
  for (const p of active) p.kill('SIGKILL');
}
