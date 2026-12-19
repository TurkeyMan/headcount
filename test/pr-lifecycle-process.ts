// T-247 review round 1 (P2): the real Serve drains the PR lifecycle on shutdown. The lifecycle reads GitHub through the
// company's forge account; a test preload stands in for GitHub and hangs on the PR read. SIGTERM must still give a prompt,
// clean exit, with that request aborted and nothing written after it.
// T-307: the preload sends that SIGTERM itself as soon as the read is held. The host's first tick starts it inside
// host.start(), so this lands in the startup window where the signal used to be unhandled and killed Serve outright
// (exit code null) - the CI flake when the test's own poll-then-kill happened to arrive that early.
// POSIX only: Windows has no SIGTERM handler to exercise. No network, no models (max=0).
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

if (process.platform === 'win32') {
  console.log('SKIP pr-lifecycle-process: POSIX signals only (runs in the Linux landing suite)');
  process.exit(0);
}
const root = disposableHome('harness-pr-lifecycle-process-');
const home = join(root, 'home'), tokens = join(root, 'tokens');
const githubLog = join(root, 'github.log'), held = join(root, 'github.held');
// githubAborted marks when shutdown aborts the held read. Cold Serve startup only: the fixture Codex usage probe (a host
// background task that shutdown drains) stays unanswered until the test releases it, so shutdown is still in progress when
// startup resumes.
const githubAborted = join(root, 'github.aborted'), codexRelease = join(root, 'codex.release');
const importHeld = join(root, 'import.held'), continued = join(root, 'startup.continued');
// GitHub for Serve's process: the repository and the open PR answer. The comparison with master, which only the PR lifecycle
// asks for, is held, signals Serve, and waits to be aborted.
const github = join(root, 'github-preload.mjs');
writeFileSync(github, `import { appendFileSync, writeFileSync } from 'node:fs';
const native = globalThis.fetch;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== 'https://api.github.com' && url.origin !== 'https://github.com') return native(input, init);
  appendFileSync(${JSON.stringify(githubLog)}, 'start ' + url.pathname + '\\n');
  if (url.pathname === '/repositories/101') return json({ id: 101, full_name: 'acme/widgets' });
  if (url.pathname === '/repos/acme/widgets/pulls/7') return json({ number: 7, node_id: 'PR_7', state: 'open', merged: false, draft: true,
    html_url: 'https://github.com/acme/widgets/pull/7', title: 'Widgets', head: { sha: '${'a'.repeat(40)}', ref: 'widgets', repo: { id: 101 } },
    base: { ref: 'master', repo: { id: 101, default_branch: 'master' } } });
  if (!url.pathname.startsWith('/repos/acme/widgets/compare/')) return json({ message: 'Not Found' }, 404);
  writeFileSync(${JSON.stringify(held)}, '');
  process.kill(process.pid, 'SIGTERM');
  await new Promise((resolve, reject) => {
    const nap = setTimeout(resolve, 120_000);
    init?.signal?.addEventListener('abort', () => { clearTimeout(nap); writeFileSync(${JSON.stringify(githubAborted)}, ''); reject(new Error('aborted')); });
  });
  appendFileSync(${JSON.stringify(githubLog)}, 'finished ' + url.pathname + '\\n');
  return json({});
};
`);
// Test-only module hooks (no production seam): hold Serve's first load of pr-status-startup.ts until shutdown has aborted the read,
// then mark, one event-loop turn after the module resolves, that startup's synchronous continuation has run. (Hooks load
// modules asynchronously, so the signal is handled while the web graph is still loading.)
const hooks = join(root, 'hold-import-hooks.mjs'), preload = join(root, 'hold-import.mjs');
writeFileSync(hooks, `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.endsWith('/src/pr-status-startup.ts')) return result;
  writeFileSync(${JSON.stringify(importHeld)}, '');
  while (!existsSync(${JSON.stringify(githubAborted)})) await delay(20);
  return { ...result, source: String(result.source) +
    '\\nimport { writeFileSync as fixtureMark } from "node:fs";\\nsetImmediate(() => fixtureMark(' + ${JSON.stringify(JSON.stringify(continued))} + ', ""));\\n' };
}
`);
writeFileSync(preload, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`);
const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_HOME: home, HARNESS_FORGE_TOKEN_STORE: tokens };
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN', 'HARNESS_PR_LIFECYCLE', 'HARNESS_FORGE_CONFIG', 'GH_TOKEN', 'GITHUB_TOKEN']) delete env[k];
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
  // A read-only GitHub token account links acme/widgets to the ticket's project, so the lifecycle reads that PR through it.
  {
    process.env.HARNESS_HOME = home;   // this process seeds the same company Serve opens
    const { Harness } = await import('../src/harness.ts');
    const { setProjectForgeRepository, setVerifiedGithubToken } = await import('../src/forge-config.ts');
    const { GithubTokenStore } = await import('../src/github-token-store.ts');
    const company = new Harness();
    try {
      const boss = company.staff('boss').id, ref = 'github-pat:' + randomUUID();
      new GithubTokenStore(tokens).write(company.context.id, ref, 'github_pat_' + 'Fixture0Lifecycle0Token');
      const account = setVerifiedGithubToken(company, boss, { installation_id: randomUUID(), credential_ref: ref,
        repositories: [{ name: 'acme/widgets', id: '101', base: 'master' }] }, { id: '5', login: 'octo', label: null }).accounts[0];
      company.defineProject({ by: boss, slug: 'widgets', name: 'Widgets' });
      company.db.run("UPDATE tickets SET project_id=(SELECT id FROM projects WHERE slug='widgets') WHERE id=1");
      setProjectForgeRepository(company, boss, { project: 'widgets', account_id: account.id, repository_id: '101', base: 'master' });
    } finally { company.db.raw.close(); }
  }

  // serve: the signal arrives during the first tick; Serve's web imports are warm, so its handler runs after listen.
  // serve-cold: the PR status import is held, so shutdown begins while startup awaits it, and is kept in progress (the Codex
  // usage probe is held) until startup has resumed: the post-import guard must stop it allocating the PR status cache or the listener.
  // A daemon holds no forge credentials, so it runs no PR lifecycle.
  for (const mode of ['serve', 'serve-cold'] as const) {
    for (const f of [held, githubLog, githubAborted, codexRelease, importHeld, continued]) rmSync(f, { force: true });
    const cold = mode === 'serve-cold';
    writeFileSync(env.HARNESS_CODEX_BIN, cold ? codexHeld : codexNow);
    const args = ['serve', '--max', '0', '--port', '0'];
    const serve = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', github, ...(cold ? ['--import', preload] : []), cli, ...args],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    active.add(serve); serve.once('exit', () => active.delete(serve));
    const exited = once(serve, 'exit');   // before the signal: Serve may exit before the held marker is seen
    let output = ''; serve.stdout!.on('data', d => output += d); serve.stderr!.on('data', d => output += d);
    await until(`${mode}: the host to read the PR and hang`, () => existsSync(held));
    if (cold) {
      await until(`${mode}: startup to resume after shutdown began\n${output}`, () => existsSync(continued));
      assert.ok(existsSync(importHeld) && existsSync(githubAborted), 'the import was held until shutdown aborted the read');
      assert.equal(serve.exitCode, null, `shutdown is still draining the usage probe:\n${output}`);
      assert.doesNotMatch(output, /\[web\] (GitHub PR status|http:)/, `no PR status cache or listener once shutdown began:\n${output}`);
      writeFileSync(codexRelease, '');
    }
    const t0 = Date.now();
    const [code, signal] = await Promise.race([exited, delay(15_000, undefined, { ref: false }).then(() => { throw new Error(`${mode}: shutdown did not finish with the read held:\n${output}`); })]) as [number | null, string | null];
    assert.equal(signal, null, `${mode} was killed by ${signal}, not shut down by its handler:\n${output}`);
    assert.equal(code, 0, output);
    assert.ok(Date.now() - t0 < 15_000);
    if (cold) assert.doesNotMatch(output, /\[web\] (GitHub PR status|http:)|shutdown failed/, output);
    await delay(300);
    const calls = readFileSync(githubLog, 'utf8');
    assert.match(calls, /start \/repos\/acme\/widgets\/compare\/master\.\.\.a{40}/);
    assert.ok(existsSync(githubAborted), 'shutdown aborted the held read');
    assert.doesNotMatch(calls, /finished/, 'the held read was aborted, not left to finish');
    assert.equal(JSON.parse(readFileSync(join(home, 'host.alive'), 'utf8')).clean, true);
    const after = new DatabaseSync(join(home, 'harness.db'), { readOnly: true });
    assert.equal((after.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    assert.equal((after.prepare('SELECT COUNT(*) n FROM pr_behind').get() as { n: number }).n, 0, 'nothing written after the killed read');
    after.close();
  }
  console.log('PASS pr-lifecycle-process: SIGTERM while the first tick holds a forge read (serve, serve with startup imports pending) exits cleanly; the read is aborted, nothing written after it, no listener once shutdown began');
} finally {
  writeFileSync(codexRelease, '');   // let a held fixture Codex exit even if the test failed
  for (const p of active) p.kill('SIGKILL');
}
