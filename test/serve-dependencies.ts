// T-215: Serve verifies and repairs node_modules before it restarts into a checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dependencyProblems, importProblems, lockedPackageProblems, ServeDependencyGate, ServeDependencyHold } from '../src/serve-dependencies.ts';

const root = mkdtempSync(join(tmpdir(), 'harness-serve-deps-'));
const npm = (cwd: string, ...args: string[]) => process.platform === 'win32'
  ? execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd, stdio: 'pipe', windowsHide: true, encoding: 'utf8' })
  : execFileSync('npm', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

/** A checkout whose only runtime dependency installs offline from a local tarball. */
function dependencyCheckout(dir: string) {
  const vendor = join(dir, 'vendor-src');
  mkdirSync(vendor, { recursive: true });
  writeFileSync(join(vendor, 'package.json'), JSON.stringify({ name: 'fixture-dep', version: '1.0.0', type: 'module', main: 'index.js' }));
  writeFileSync(join(vendor, 'index.js'), 'export const fixture = true;\n');
  npm(vendor, 'pack', '--pack-destination', dir, '--silent');
  rmSync(vendor, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-checkout', private: true, type: 'module',
    dependencies: { 'fixture-dep': 'file:fixture-dep-1.0.0.tgz' } }, null, 2));
  npm(dir, 'install', '--ignore-scripts', '--no-audit', '--no-fund');
  assert.ok(existsSync(join(dir, 'node_modules', 'fixture-dep', 'package.json')));
  return join(dir, 'node_modules', 'fixture-dep');
}

try {
  const checkout = join(root, 'checkout');
  mkdirSync(checkout);
  const installed = dependencyCheckout(checkout);
  const lockText = readFileSync(join(checkout, 'package-lock.json'), 'utf8'), lock = JSON.parse(lockText);
  // Entries npm skips here or links must not count as missing.
  lock.packages['node_modules/optional-elsewhere'] = { version: '1.0.0', optional: true };
  lock.packages['node_modules/other-platform'] = { version: '1.0.0', os: [process.platform === 'win32' ? 'linux' : 'win32'] };
  lock.packages['node_modules/linked'] = { link: true, resolved: 'packages/linked' };
  writeFileSync(join(checkout, 'package-lock.json'), JSON.stringify(lock, null, 2));
  assert.deepEqual(lockedPackageProblems(checkout), []);
  assert.deepEqual(await importProblems(checkout), []);
  assert.deepEqual(await dependencyProblems(checkout), []);
  writeFileSync(join(checkout, 'package-lock.json'), lockText);

  const manifest = join(installed, 'package.json'), original = readFileSync(manifest, 'utf8');
  writeFileSync(manifest, original.replace('"1.0.0"', '"0.9.0"'));
  assert.deepEqual(lockedPackageProblems(checkout), ['fixture-dep is 0.9.0, lock has 1.0.0']);
  writeFileSync(manifest, original);

  // The probe runs in a fresh process and reports the module error.
  rmSync(join(installed, 'index.js'));
  const probe = await importProblems(checkout);
  assert.equal(probe.length, 1);
  assert.match(probe[0], /^import fixture-dep: ERR_MODULE_NOT_FOUND/);

  rmSync(installed, { recursive: true });
  assert.deepEqual(lockedPackageProblems(checkout), ['fixture-dep is missing']);

  // Real repair: npm install restores the package from the lock without deleting node_modules.
  const sentinel = join(checkout, 'node_modules', '.keep-me');
  writeFileSync(sentinel, 'not deleted');
  const lines: string[] = [];
  const gate = new ServeDependencyGate(checkout, { log: line => lines.push(line) });
  const [first, second] = await Promise.all([gate.ensure(), gate.ensure()]);
  assert.deepEqual(first, { repaired: true });
  assert.equal(second, first, 'concurrent restarts share one check and repair');
  assert.ok(existsSync(join(installed, 'index.js')));
  assert.equal(readFileSync(sentinel, 'utf8'), 'not deleted');
  assert.match(lines.join('\n'), /fixture-dep is missing[\s\S]*Repairing[\s\S]*repaired and verified/);
  assert.deepEqual(await gate.ensure(), { repaired: false });
  console.log('PASS dependency check finds missing, mismatched and unloadable packages and npm install restores them');

  // A repair that does not help holds the restart, and is not rerun on every poll.
  rmSync(installed, { recursive: true });
  let clock = 0, npmRuns = 0;
  const failing = new ServeDependencyGate(checkout, { log: () => {}, now: () => clock, runner: async (file, args) => {
    if (file === process.execPath) throw new Error('the lock check must decide before the probe');
    npmRuns++;
    assert.ok(args.includes('install') && args.includes('--ignore-scripts') && args.includes('--no-save') && !args.includes('ci'));
    return { code: 1, output: 'npm ERR! offline' };
  } });
  await assert.rejects(failing.ensure(), (error: unknown) => error instanceof ServeDependencyHold &&
    /did not fix 1 problem.*current Serve keeps running.*npm install failed \(1\): npm ERR! offline/.test(error.message) &&
    error.problems[0] === 'fixture-dep is missing');
  clock += 60_000;
  await assert.rejects(failing.ensure(), /still broken after a recent repair attempt/);
  assert.equal(npmRuns, 1);
  clock += 10 * 60_000;
  await assert.rejects(failing.ensure(), ServeDependencyHold);
  assert.equal(npmRuns, 2, 'repair is retried after the backoff');
  console.log('PASS failed repair holds the restart with backoff');

  // The replacement waiter repairs dependencies and retries once when the new Serve dies at startup.
  const replacementHome = join(root, 'restart');
  const log = join(replacementHome, 'logs', 'host-serve.out.log');
  const proof = join(root, 'replacement-started');
  const replacement = join(checkout, 'replacement.mjs');
  writeFileSync(replacement, `import 'fixture-dep';\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(proof)}, 'started');\n`);
  assert.ok(!existsSync(installed));
  const old = spawn(process.execPath, ['--input-type=module', '-e', `
    import { prepareServeRestart } from ${JSON.stringify(new URL('../src/landing-restart.ts', import.meta.url).href)};
    const waiter = await prepareServeRestart(${JSON.stringify(replacementHome)}, {
      execPath: process.execPath, execArgv: [], argv: [${JSON.stringify(replacement)}], cwd: ${JSON.stringify(checkout)}, env: process.env,
    }, ${JSON.stringify(checkout)});
    await waiter.arm();
    process.exit(0);
  `], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  assert.equal((await once(old, 'close'))[0], 0);
  for (let tries = 0; tries < 600 && !readFileSync(log, 'utf8').includes('Replacement serve exited: 0'); tries++) await delay(100);
  const handoff = readFileSync(log, 'utf8');
  assert.match(handoff, /Replacement serve exited: 1[\s\S]*Repairing dependencies[\s\S]*Dependency repair exited: 0[\s\S]*Replacement serve exited: 0/, handoff);
  assert.equal(readFileSync(proof, 'utf8'), 'started');
  assert.ok(existsSync(join(installed, 'index.js')));
  console.log('PASS replacement that fails at startup is repaired and started again');

  // An early exit with loadable dependencies (a kill, a preflight refusal) is not restarted.
  const otherHome = join(root, 'restart-other'), otherLog = join(otherHome, 'logs', 'host-serve.out.log');
  const crashing = join(checkout, 'crashing.mjs'), starts = join(root, 'starts');
  writeFileSync(crashing, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(starts)}, 'x');\nprocess.exit(3);\n`);
  const oldOther = spawn(process.execPath, ['--input-type=module', '-e', `
    import { prepareServeRestart } from ${JSON.stringify(new URL('../src/landing-restart.ts', import.meta.url).href)};
    const waiter = await prepareServeRestart(${JSON.stringify(otherHome)}, {
      execPath: process.execPath, execArgv: [], argv: [${JSON.stringify(crashing)}], cwd: ${JSON.stringify(checkout)}, env: process.env,
    }, ${JSON.stringify(checkout)});
    await waiter.arm();
    process.exit(0);
  `], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  assert.equal((await once(oldOther, 'close'))[0], 0);
  for (let tries = 0; tries < 300 && !readFileSync(otherLog, 'utf8').includes('Replacement serve exited: 3'); tries++) await delay(100);
  await delay(3000);
  const otherHandoff = readFileSync(otherLog, 'utf8');
  assert.match(otherHandoff, /Replacement serve exited: 3/);
  assert.doesNotMatch(otherHandoff, /Repairing dependencies/);
  assert.equal(readFileSync(starts, 'utf8'), 'x', 'started exactly once');
  console.log('PASS replacement that fails with loadable dependencies is not restarted');
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
  catch (error) { console.warn(`Could not delete ${root}: ${error}`); }
}
