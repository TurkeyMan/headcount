import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const company = { company: 'fixture-company' };
const installation = { ...company, installationRef: 'fixture:installation' };
const target = { ...installation, generation: 4, repositoryId: '32' };
const sha = 'a'.repeat(40);
const retryAt = 1_797_462_000_000;
const checks = {
  testedSha: sha, base: 'main', checks: [{
    name: 'Build', publisher: 'github-actions', attempt: 9, state: 'success',
    url: 'https://github.com/example/project/actions/runs/9',
  }],
};
const exchanges = {
  beginConnect: {
    params: { ...company, installationId: '24' },
    result: { attempt: 'fixture-attempt', url: 'https://github.com/login/oauth/authorize?state=fixture' },
  },
  connectionStatus: {
    params: { ...company, attempt: 'fixture-attempt' },
    result: { state: 'verified', installationId: '24', ownerId: '45', installationRef: installation.installationRef },
  },
  listRepositories: {
    params: installation,
    result: [{ id: '32', name: 'example/project', base: 'main' }],
  },
  readPull: {
    params: { ...target, pullNumber: '7', etag: '"retained"' },
    result: { status: 304, etag: '"retained"' },
  },
  readChecks: {
    params: { ...target, head: sha, base: 'main' },
    result: checks,
  },
};

async function helper(mode: string) {
  assert.deepEqual(process.argv.slice(4), ['client']);
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const lines = input.split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '', 'one request with a terminating LF');
  const request = JSON.parse(lines[0]);
  const exchange = exchanges[request.method as keyof typeof exchanges];
  assert.ok(exchange, 'the request names a supported operation');
  assert.match(request.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(request, { version: 1, id: request.id, method: request.method, params: exchange.params });
  const reply = { version: 1, id: request.id, ok: true, result: exchange.result };
  const encoded = JSON.stringify(reply);
  const frames: Record<string, string> = {
    valid: encoded + '\n',
    malformed: '{\n',
    unterminated: encoded,
    crlf: encoded + '\r\n',
    duplicate: encoded + '\n' + encoded + '\n',
    mismatch: JSON.stringify({ ...reply, id: 'f5aec407-d1b4-4bf1-85e5-0919bc97a9d7' }) + '\n',
    version: JSON.stringify({ ...reply, version: 2 }) + '\n',
    invalidResult: JSON.stringify({ ...reply, result: { unexpected: true } }) + '\n',
    missingResult: JSON.stringify({ ...reply, result: undefined }) + '\n',
    noChecks: JSON.stringify({ ...reply, result: null }) + '\n',
    rateLimit: JSON.stringify({ ...reply, ok: false, result: undefined, error: { code: 'rate_limited', status: 429, retryAt } }) + '\n',
    refused: JSON.stringify({ ...reply, ok: false, result: undefined, error: { code: 'unavailable' } }) + '\n',
    nonzero: encoded + '\n',
    timeout: encoded + '\n',
    oversized: 'x'.repeat(256 * 1024 + 1) + '\n',
  };
  assert.ok(Object.hasOwn(frames, mode));
  process.stdout.write(frames[mode]);
  if (mode === 'nonzero') process.exitCode = 3;
  if (mode === 'timeout') await setTimeout(20_000);
}

async function checkDiscovery() {
  if (process.platform !== 'win32') return;
  const { openWindowsForgeClient } = await import('../src/forge-windows-client.ts');
  const programFiles = await mkdtemp(join(tmpdir(), 'harness-forge-discovery-'));
  const previous = process.env.ProgramW6432;
  process.env.ProgramW6432 = programFiles;
  try {
    assert.equal(openWindowsForgeClient(), undefined, 'an absent helper leaves GitHub unavailable');
    const installed = join(programFiles, 'HeadcountForge');
    await mkdir(installed);
    await writeFile(join(installed, 'HeadcountForge.exe'), '');
    assert.ok(openWindowsForgeClient(), 'installation alone makes the helper available to Serve');
  } finally {
    if (previous === undefined) delete process.env.ProgramW6432;
    else process.env.ProgramW6432 = previous;
    await rm(programFiles, { recursive: true, force: true });
  }
}

async function test() {
  const { createWindowsForgeClient } = await import('../src/forge-windows-client.ts');
  const { ForgeTransportError } = await import('../src/forge-host.ts');
  await checkDiscovery();
  const file = fileURLToPath(import.meta.url);
  const client = (mode: string, timeoutMs?: number) =>
    createWindowsForgeClient(process.execPath, { prefixArgs: [file, '--helper', mode], timeoutMs });
  const valid = client('valid');
  assert.deepEqual(await valid.beginConnect(exchanges.beginConnect.params), exchanges.beginConnect.result);
  assert.deepEqual(await valid.connectionStatus(exchanges.connectionStatus.params), exchanges.connectionStatus.result);
  assert.deepEqual(await valid.listRepositories(exchanges.listRepositories.params), exchanges.listRepositories.result);
  assert.deepEqual(await valid.readPull(exchanges.readPull.params), exchanges.readPull.result);
  assert.deepEqual(await valid.readChecks(exchanges.readChecks.params), checks);
  assert.equal(await client('noChecks').readChecks(exchanges.readChecks.params), undefined);

  const unavailable = { message: 'The Windows forge service is unavailable.' };
  for (const mode of ['malformed', 'unterminated', 'crlf', 'duplicate', 'mismatch', 'version',
    'invalidResult', 'refused', 'nonzero', 'oversized']) {
    await assert.rejects(client(mode).beginConnect(exchanges.beginConnect.params), unavailable, mode);
  }
  await assert.rejects(client('missingResult').readChecks(exchanges.readChecks.params), unavailable, 'missing result');
  await assert.rejects(client('timeout', 500).beginConnect(exchanges.beginConnect.params), unavailable, 'timeout');
  await assert.rejects(client('rateLimit').readPull(exchanges.readPull.params),
    error => error instanceof ForgeTransportError && error.status === 429 && error.retryAt === retryAt);
  console.log('Windows forge client subprocess protocol fixtures passed');
}

if (process.argv[2] === '--helper') await helper(process.argv[3]);
else await test();
