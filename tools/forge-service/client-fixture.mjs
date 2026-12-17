import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';

assert.equal(process.platform, 'win32');
const executable = process.argv[2];
assert.ok(executable, 'Supply the reviewed fixture build of HeadcountForge.exe.');
const pipe = '\\\\.\\pipe\\HeadcountForge.v1';
const sc = join(process.env.SystemRoot, 'System32', 'sc.exe');

async function impostorFixture() {
  assert.throws(() => execFileSync(sc, ['query', 'HeadcountForge'], { stdio: 'pipe' }),
    error => error.status === 1060 || /\b1060\b/.test(String(error.stdout)),
    'Run only with no registered HeadcountForge service.');
  let received = 0, peer;
  const impostor = createServer(socket => {
    peer = socket;
    socket.on('data', bytes => { received += bytes.length; });
  }).listen(pipe);
  await once(impostor, 'listening');
  try {
    const child = spawn(executable, ['client'], { windowsHide: true, stdio: 'pipe' });
    try {
      child.stdin.end(JSON.stringify({ version: 1, id: randomUUID(), method: 'beginConnect',
        params: { company: 'fixture' } }) + '\n');
      const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(8000) });
      assert.equal(code, 1);
      assert.equal(received, 0, 'The helper must send no request to an unregistered pipe');
    } finally { if (child.exitCode === null) child.kill(); }
    console.log('PASS native client refused a competing same-user pipe before writing a request');
  } finally {
    peer?.destroy();
    await new Promise(resolve => impostor.close(resolve));
  }
}

const dummyCompany = 'headcount-forge-dummy';
const dummyRef = 'F'.repeat(32);
function envelope(method, params = {}) {
  return { version: 1, id: randomUUID(), method, params: { company: dummyCompany, ...params } };
}

async function installedDummyFixture() {
  // The fixed dummy company must be accepted first. Remaining requests never require GitHub.
  const inventory = envelope('listRepositories', { installationRef: dummyRef });
  const raw = execFileSync(executable, ['client'], { input: JSON.stringify(inventory) + '\n',
    encoding: 'utf8', windowsHide: true, timeout: 12000 });
  assert.deepEqual(JSON.parse(raw), {
    version: 1, id: inventory.id, ok: true, result: [{ id: '40', name: 'fixture/dummy', base: 'main' }],
  }, 'Only run against the installed dummy configuration described in the runbook.');

  async function direct(request, incomplete = false) {
    const socket = createConnection({ path: pipe, signal: AbortSignal.timeout(6000) });
    try {
      socket.write(typeof request === 'string' ? request : JSON.stringify(request) + '\n');
      socket.setEncoding('utf8');
      let output = '';
      for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
        output += chunk;
        if (output.length > 8192) throw Error('Unexpected oversized reply');
        if (output.includes('\n')) {
          assert.equal(incomplete, false, 'An incomplete request cannot receive a reply');
          assert.match(output, /^[^\r\n]+\n$/);
          socket.write('.\n');
          return JSON.parse(output);
        }
      }
      assert.equal(incomplete, true, 'The request closed without a reply');
    } finally { socket.destroy(); }
  }

  for (const method of ['enroll', 'resolveApp', 'getToken', 'sign', 'fetch', 'push']) {
    const request = envelope(method);
    assert.deepEqual(await direct(request),
      { version: 1, id: request.id, ok: false, error: { code: 'unsupported_method' } });
  }
  for (const [method, params, code] of [
    ['listRepositories', { installationRef: dummyRef, company: 'fixture-other' }, 'invalid_request'],
    ['readPull', { installationRef: dummyRef, repositoryId: '41', generation: 1, pullNumber: '7' }, 'repository_scope'],
    ['readChecks', { installationRef: 'X'.repeat(32), repositoryId: '40', generation: 1 }, 'installation_scope'],
  ]) {
    assert.deepEqual((await direct(envelope(method, params))).error, { code });
  }
  await direct('{"version":1', true);
  assert.equal((await direct(inventory)).ok, true, 'The service accepts a new client after dropping the stalled request');
  console.log('PASS registered dummy service refused direct forbidden operations and recovered after an incomplete pipe frame');
}

if (process.argv[3] === '--installed-dummy') await installedDummyFixture();
else await impostorFixture();
