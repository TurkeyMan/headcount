// T-247 review round 1 (P2): the real CLI daemon drains the PR lifecycle on shutdown. A fake `gh` on PATH hangs on the
// GitHub read; SIGTERM must still give a prompt, clean exit, with that gh call killed and nothing written after it.
// T-307: the fake gh sends that SIGTERM itself (to its parent, the daemon) as soon as it is held. The host's first tick starts it
// synchronously inside host.start(), so this always lands in the startup window where the signal used to be unhandled and killed
// the daemon outright (exit code null) - the CI flake when the test's own poll-then-kill happened to arrive that early.
// POSIX only: Node's execFile cannot run a script shim named `gh` on Windows. No network, no models (max=0).
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

if (process.platform === 'win32') {
  console.log('SKIP pr-lifecycle-process: POSIX-only fake gh (runs in the Linux landing suite)');
  process.exit(0);
}
const root = disposableHome('harness-pr-lifecycle-process-');
const home = join(root, 'home'), bin = join(root, 'bin');
const ghLog = join(root, 'gh.log'), held = join(root, 'gh.held');
// Cold Serve startup only: gh marks when shutdown kills it; the fixture Codex usage probe (a host background task that
// shutdown drains) stays unanswered until the test releases it, so shutdown is still in progress when startup resumes.
const ghTerm = join(root, 'gh.term'), codexRelease = join(root, 'codex.release');
const importHeld = join(root, 'import.held'), continued = join(root, 'startup.continued');
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "start $*" >> "${ghLog}"
case "$*" in *pulls/7*)
  touch "${held}"
  sleep 120 & nap=$!
  trap 'kill $nap; touch "${ghTerm}"; exit 143' TERM
  kill -TERM $PPID; wait $nap; echo "finished $*" >> "${ghLog}";;
esac
echo '{}'
`);
chmodSync(join(bin, 'gh'), 0o755);
// Test-only module hooks (no production seam): hold Serve's first load of pr-status-startup.ts until shutdown has killed gh,
// then mark, one event-loop turn after the module resolves, that startup's synchronous continuation has run. (Hooks load
// modules asynchronously, so the signal is handled while the web graph is still loading.)
const hooks = join(root, 'hold-import-hooks.mjs'), preload = join(root, 'hold-import.mjs');
writeFileSync(hooks, `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.endsWith('/src/pr-status-startup.ts')) return result;
  writeFileSync(${JSON.stringify(importHeld)}, '');
  while (!existsSync(${JSON.stringify(ghTerm)})) await delay(20);
  return { ...result, source: String(result.source) +
    '\\nimport { writeFileSync as fixtureMark } from "node:fs";\\nsetImmediate(() => fixtureMark(' + ${JSON.stringify(JSON.stringify(continued))} + ', ""));\\n' };
}
`);
writeFileSync(preload, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`);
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
  const codexNow = 'process.exit(0);\n';
  const codexHeld = `const { existsSync } = require('node:fs');\nsetInterval(() => { if (existsSync(${JSON.stringify(codexRelease)})) process.exit(0); }, 20);\n`;
  writeFileSync(env.HARNESS_CODEX_BIN, codexNow);
  // An open ticket whose result names a PR: the host's first tick reads it for the behind-master check.
  await command(['ticket_create', 'title=widgets', '--as', 'boss']);
  await command(['ticket_update', 'ticket=T-1', 'status=in_progress', 'result=PR https://github.com/acme/widgets/pull/7', '--as', 'boss']);

  // daemon / serve: the signal arrives during the first tick; Serve's web imports are warm, so its handler runs after listen.
  // serve-cold: the PR status import is held, so shutdown begins while startup awaits it, and is kept in progress (the Codex
  // usage probe is held) until startup has resumed: the post-import guard must stop it allocating the PR status cache or the listener.
  for (const mode of ['daemon', 'serve', 'serve-cold'] as const) {
    for (const f of [held, ghLog, ghTerm, codexRelease, importHeld, continued]) rmSync(f, { force: true });
    const cold = mode === 'serve-cold';
    writeFileSync(env.HARNESS_CODEX_BIN, cold ? codexHeld : codexNow);
    const args = mode === 'daemon' ? ['daemon', '--max', '0'] : ['serve', '--max', '0', '--port', '0'];
    const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...(cold ? ['--import', preload] : []), cli, ...args],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    active.add(daemon); daemon.once('exit', () => active.delete(daemon));
    const exited = once(daemon, 'exit');   // before the signal: the daemon may exit before the held marker is seen
    let output = ''; daemon.stdout!.on('data', d => output += d); daemon.stderr!.on('data', d => output += d);
    await until(`${mode}: the host to call gh and hang`, () => existsSync(held));
    if (cold) {
      await until(`${mode}: startup to resume after shutdown began\n${output}`, () => existsSync(continued));
      assert.ok(existsSync(importHeld) && existsSync(ghTerm), 'the import was held until shutdown killed gh');
      assert.equal(daemon.exitCode, null, `shutdown is still draining the usage probe:\n${output}`);
      assert.doesNotMatch(output, /\[web\] (GitHub PR status|http:)/, `no PR status cache or listener once shutdown began:\n${output}`);
      writeFileSync(codexRelease, '');
    }
    const t0 = Date.now();
    const [code, signal] = await Promise.race([exited, delay(15_000).then(() => { throw new Error(`${mode}: shutdown did not finish with gh held:\n${output}`); })]) as [number | null, string | null];
    assert.equal(signal, null, `${mode} was killed by ${signal}, not shut down by its handler:\n${output}`);
    assert.equal(code, 0, output);
    assert.ok(Date.now() - t0 < 15_000);
    if (cold) assert.doesNotMatch(output, /\[web\] (GitHub PR status|http:)|shutdown failed/, output);
    await delay(300);
    const calls = readFileSync(ghLog, 'utf8');
    assert.match(calls, /start api repos\/acme\/widgets\/pulls\/7/);
    assert.doesNotMatch(calls, /finished/, 'the held gh call was killed, not left to finish');
    assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, true);
    const after = new DatabaseSync(join(home, 'harness.db'), { readOnly: true });
    assert.equal((after.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    assert.equal((after.prepare('SELECT COUNT(*) n FROM pr_behind').get() as { n: number }).n, 0, 'nothing written after the killed read');
    after.close();
  }
  console.log('PASS pr-lifecycle-process: SIGTERM while the first tick holds gh (daemon, serve, serve with startup imports pending) exits cleanly; the call is killed, nothing written after it, no listener once shutdown began');
} finally {
  writeFileSync(codexRelease, '');   // let a held fixture Codex exit even if the test failed
  for (const p of active) p.kill('SIGKILL');
}
