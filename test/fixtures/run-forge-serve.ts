import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { inServeForgeFixture } from './in-serve-forge.ts';

/** The directory of the git executable, for a Serve that runs managed mirror fetches. */
function gitDir() {
  const found = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  return dirname(found);
}

async function portOf(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function close(server: Server) {
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections(); });
}

export async function runForgeServe<T>(fixture: Awaited<ReturnType<typeof inServeForgeFixture>>, configured: boolean,
  run: (serve: { origin: string; until(label: string, ready: () => boolean | Promise<boolean>): Promise<void>;
    heartbeat(): string | undefined; interrupt(): Promise<void> }) => Promise<T>, exitOn?: 'publish' | 'retire',
  options: { lifecycle?: boolean; allowedOrigin?: string; /** Start from the fixture root as a dedicated Serve home. */ dedicated?: boolean } = {}) {
  let mockError: unknown;
  const mock = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const data of req) chunks.push(data);
      const { url, method, headers, body, redirect } = JSON.parse(Buffer.concat(chunks).toString());
      const answer = await fixture.mock(url, { method, headers, body, redirect, signal: AbortSignal.timeout(5000) });
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(Buffer.from(await answer.arrayBuffer()));
    } catch (error) {
      mockError = error;
      res.writeHead(500); res.end();
    }
  });
  const gateway = 'http://127.0.0.1:' + await portOf(mock);
  const reserve = createServer(), port = await portOf(reserve);
  await close(reserve);
  const origin = 'http://127.0.0.1:' + port;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|WINDIR|ComSpec|PATHEXT|TEMP|TMP|TMPDIR)$/i.test(key)));
  const preload = pathToFileURL(join(import.meta.dirname, 'github-fetch-preload.ts')).href;
  const marker = join(fixture.root, 'github-token-interruption');
  if (exitOn) rmSync(marker, { force: true });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', preload,
    join(import.meta.dirname, '../../src/cli.ts'), 'serve', ...(options.dedicated ? [] : ['--as', 'operator']), '--max', '0', '--port', String(port), '--auth-db', fixture.authDb,
    ...(fixture.registryPath && !options.dedicated ? ['--companies', fixture.registryPath] : [])], {
    env: fixture.h.context.childEnv({ ...env, HARNESS_FIXTURE_HOME_ONLY: '1', HARNESS_PR_LIFECYCLE: options.lifecycle ? 'on' : 'off',
      PATH: [dirname(process.execPath), ...(fixture.git.remote ? [gitDir()] : [])].join(delimiter), HOME: fixture.root, USERPROFILE: fixture.root, APPDATA: fixture.root, LOCALAPPDATA: fixture.root,
      ProgramW6432: join(fixture.root, 'absent-program-files'),
      ...(options.allowedOrigin ? { HARNESS_ALLOWED_ORIGINS: options.allowedOrigin } : {}),
      HARNESS_FIXTURE_GITHUB_URL: gateway, ...(configured ? { HARNESS_FORGE_CONFIG: fixture.configPath } : {}),
      ...(fixture.git.remote ? { HARNESS_FIXTURE_GIT_REMOTE: fixture.git.remote, HARNESS_FIXTURE_GIT_LOG: fixture.git.log } : {}),
      ...(exitOn ? { HARNESS_FIXTURE_GITHUB_EXIT: exitOn, HARNESS_FIXTURE_GITHUB_EXIT_MARKER: marker } : {}),
      ...(options.dedicated ? { HARNESS_SERVE_HOME: fixture.root, HARNESS_HOME: undefined, HARNESS_COMPANY: undefined } : {}) }),
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  async function until(label: string, ready: () => boolean | Promise<boolean>) {
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (mockError) throw mockError;
      assert.equal(child.exitCode, null, 'Serve exited while waiting for ' + label + '\n' + output);
      if (await ready()) break;
      assert.ok(Date.now() < deadline, 'Timed out waiting for ' + label + '\n' + output + '\n' + JSON.stringify(fixture.calls));
      await delay(50);
    }
  }
  function heartbeat() {
    try {
      const marker = JSON.parse(readFileSync(fixture.h.context.hostAlivePath, 'utf8'));
      return marker.pid === child.pid ? marker.at as string : undefined;
    } catch { return undefined; }
  }
  async function interrupt() {
    assert.ok(exitOn, 'A credential interruption must be configured before Serve starts');
    await until('the credential interruption point', () => {
      try { return readFileSync(marker, 'utf8') === exitOn; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    });
    assert.ok(child.kill('SIGKILL'), 'The child should still be paused in the credential write');
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
  }
  try {
    await until('ordinary Serve startup', async () => !!heartbeat() && await fetch(origin).then(response => response.ok, () => false));
    const result = await run({ origin, until, heartbeat, interrupt });
    if (mockError) throw mockError;
    return result;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await close(mock);
  }
}
