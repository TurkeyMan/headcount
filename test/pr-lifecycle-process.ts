// T-247 review round 1 (P2): the real CLI daemon drains the PR lifecycle on shutdown. A fake `gh` on PATH hangs on the
// GitHub read; SIGTERM must still give a prompt, clean exit, with that gh call killed and nothing written after it.
// POSIX only: Node's execFile cannot run a script shim named `gh` on Windows. No network, no models (max=0).
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

if (process.platform === 'win32') {
  console.log('SKIP pr-lifecycle-process: POSIX-only fake gh (runs in the Linux landing suite)');
  process.exit(0);
}
const root = disposableHome('harness-pr-lifecycle-process-');
const home = join(root, 'home'), bin = join(root, 'bin');
const ghLog = join(root, 'gh.log'), held = join(root, 'gh.held');
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "start $*" >> "${ghLog}"
case "$*" in *pulls/7*) touch "${held}"; sleep 120; echo "finished $*" >> "${ghLog}";; esac
echo '{}'
`);
chmodSync(join(bin, 'gh'), 0o755);
const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_HOME: home, PATH: `${bin}:${process.env.PATH}` };
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN', 'HARNESS_PR_LIFECYCLE', 'GH_TOKEN', 'GITHUB_TOKEN']) delete env[k];
const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
const active = new Set<ChildProcess>();
async function command(args: string[]) {
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  active.add(p); p.once('exit', () => active.delete(p));
  let output = ''; p.stdout!.on('data', d => output += d); p.stderr!.on('data', d => output += d);
  const [code] = await once(p, 'exit');
  assert.equal(code, 0, output); return output;
}
const until = async (what: string, test: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!test()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await delay(50); }
};
try {
  await command(['init', '--company-name', 'Fixture company', '--me', 'boss', '--name', 'Fixture manager']);
  const db = new DatabaseSync(join(home, 'harness.db'));
  db.exec("UPDATE accounts SET kind='api_key_env', value='HARNESS_FIXTURE_UNUSED_CREDENTIAL' WHERE provider='claude' AND kind='default'");
  db.prepare("UPDATE accounts SET kind='config_dir', value=? WHERE provider='codex' AND kind='default'").run(join(home, 'codex-fixture'));
  db.close();
  env.HARNESS_CODEX_BIN = join(home, 'fixture-codex.cjs');
  writeFileSync(env.HARNESS_CODEX_BIN, 'process.exit(0);\n');
  // An open ticket whose result names a PR: the host's first tick reads it for the behind-master check.
  await command(['ticket_create', 'title=widgets', '--as', 'boss']);
  await command(['ticket_update', 'ticket=T-1', 'status=in_progress', 'result=PR https://github.com/acme/widgets/pull/7', '--as', 'boss']);

  const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'daemon', '--max', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  active.add(daemon); daemon.once('exit', () => active.delete(daemon));
  let output = ''; daemon.stdout!.on('data', d => output += d); daemon.stderr!.on('data', d => output += d);
  await until('the host to call gh and hang', () => existsSync(held));
  const exited = once(daemon, 'exit'), t0 = Date.now();
  daemon.kill('SIGTERM');
  const [code] = await Promise.race([exited, delay(15_000).then(() => { throw new Error(`shutdown did not finish with gh held:\n${output}`); })]) as [number];
  assert.equal(code, 0, output);
  assert.ok(Date.now() - t0 < 15_000);
  await delay(300);
  const calls = readFileSync(ghLog, 'utf8');
  assert.match(calls, /start api repos\/acme\/widgets\/pulls\/7/);
  assert.doesNotMatch(calls, /finished/, 'the held gh call was killed, not left to finish');
  assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, true);
  const after = new DatabaseSync(join(home, 'harness.db'), { readOnly: true });
  assert.equal((after.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  assert.equal((after.prepare('SELECT COUNT(*) n FROM pr_behind').get() as { n: number }).n, 0, 'nothing written after the killed read');
  after.close();
  console.log('PASS pr-lifecycle-process: SIGTERM with a held gh call exits promptly and cleanly; the call is killed, nothing written after it');
} finally {
  for (const p of active) p.kill('SIGKILL');
}
