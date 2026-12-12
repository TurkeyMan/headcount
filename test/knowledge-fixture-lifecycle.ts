// A terminating check for the persistent manual fixture's startup and owned shutdown.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { once } from 'node:events';

const testDir = import.meta.dirname;
assert.equal(existsSync(join(testDir, 'knowledge-fixture.ts')), false, 'manual server must not be a root-level auto-test');
const reserve = createServer();
reserve.listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = (reserve.address() as { port: number }).port;
await new Promise<void>((ok, bad) => reserve.close(e => e ? bad(e) : ok()));
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(testDir, 'fixtures', 'knowledge-server.ts')], {
  env: { ...process.env, T131_PORT: String(port), T131_MANIFEST: '' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
let home: string | undefined, output = '';
child.stdout!.on('data', b => output += b.toString()); child.stderr!.on('data', b => output += b.toString());
const closed = once(child, 'close');
const deadline = setTimeout(() => child.kill(), 15_000);
try {
  const [manifest] = await Promise.race([once(child, 'message'), closed.then(() => { throw Error('Fixture exited before READY: ' + output); })]);
  home = (manifest as { home: string }).home;
  assert.equal((manifest as { port: number }).port, port);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/knowledge-base.mjs`)).status, 200);
  child.send('stop');
  const [code] = await closed;
  assert.equal(code, 0, output);
  await assert.rejects(() => fetch(`http://127.0.0.1:${port}/`), /fetch failed/);
  console.log('PASS: nested manual fixture reaches READY, serves HTTP, closes server/DB/IPC and exits; root landing test terminates.');
} finally {
  clearTimeout(deadline);
  if (child.exitCode === null && child.signalCode === null) { child.kill(); await closed; }
  if (home) {
    assert.equal(dirname(resolve(home)), resolve(tmpdir()));
    assert.ok(basename(home).startsWith('harness-t131-'));
    rmSync(home, { recursive: true, force: true });
  }
}
