// T-215: Serve verifies and repairs node_modules before it restarts into a checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dependencyProblems, importProblems, importReport, lockedPackageProblems, lockedPackageReport, repairDependencies,
  ServeDependencyGate, ServeDependencyHold, settleQuarantine } from '../src/serve-dependencies.ts';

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

  // Metadata that cannot be read fails closed: the checkout cannot be shown to match its lock.
  const metadata = join(root, 'metadata');
  mkdirSync(metadata);
  const neverRun = async () => { throw new Error('no probe without a readable package.json'); };
  assert.deepEqual(lockedPackageProblems(metadata), ['package-lock.json is missing']);
  assert.deepEqual(await importProblems(metadata, neverRun), ['package.json is missing']);
  writeFileSync(join(metadata, 'package-lock.json'), '{ not json');
  assert.match(lockedPackageProblems(metadata)[0], /^package-lock\.json is unreadable: /);
  writeFileSync(join(metadata, 'package-lock.json'), JSON.stringify({ lockfileVersion: 1, dependencies: {} }));
  assert.deepEqual(lockedPackageProblems(metadata), ['package-lock.json has no packages map (lockfileVersion 2 or later is required)']);
  writeFileSync(join(metadata, 'package.json'), '{ not json');
  assert.match((await importProblems(metadata, neverRun))[0], /^package\.json is unreadable: /);
  // The gate holds rather than restarting into such a checkout (npm cannot invent the missing lock).
  await assert.rejects(new ServeDependencyGate(metadata, { log: () => {}, runner: async () => ({ code: 0, output: '' }) }).ensure(),
    (error: unknown) => error instanceof ServeDependencyHold && /package-lock\.json has no packages map/.test(error.problems.join()));
  console.log('PASS missing or unreadable package-lock.json and package.json fail closed');

  const manifest = join(installed, 'package.json'), original = readFileSync(manifest, 'utf8');
  writeFileSync(manifest, original.replace('"1.0.0"', '"0.9.0"'));
  assert.deepEqual(lockedPackageProblems(checkout), ['fixture-dep is 0.9.0, lock has 1.0.0']);
  writeFileSync(manifest, original);

  // The probe runs in a fresh process and reports the module error and the package holding it.
  rmSync(join(installed, 'index.js'));
  const probe = await importReport(checkout);
  assert.equal(probe.problems.length, 1);
  assert.match(probe.problems[0], /^import fixture-dep: ERR_MODULE_NOT_FOUND/);
  assert.deepEqual(probe.damaged, ['node_modules/fixture-dep']);
  // Manifest and version intact, entry file gone: the lock check sees it too.
  assert.deepEqual(lockedPackageReport(checkout), { problems: ['fixture-dep is missing index.js'], damaged: ['node_modules/fixture-dep'] });
  // Plain npm install regards the package as up to date and does not restore the file...
  npm(checkout, 'install', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund');
  assert.equal(existsSync(join(installed, 'index.js')), false, 'npm install alone leaves the partial damage');
  // ...so the gate moves the damaged package aside first and verifies the reinstall.
  const partialLines: string[] = [];
  assert.deepEqual(await new ServeDependencyGate(checkout, { log: line => partialLines.push(line) }).ensure(), { repaired: true });
  assert.ok(existsSync(join(installed, 'index.js')), 'the entry file is back');
  assert.match(partialLines.join('\n'), /fixture-dep is missing index\.js[\s\S]*reinstalling damaged fixture-dep[\s\S]*repaired and verified/);
  assert.equal(existsSync(join(checkout, 'node_modules', '.serve-repair')), false, 'quarantine removed');
  console.log('PASS partially damaged package (manifest intact, entry missing) is detected, reinstalled and verified');

  // Failure injection: the quarantined original is kept until it is restored or a replacement verifies.
  rmSync(join(installed, 'index.js'));
  const quarantineRoot = join(checkout, 'node_modules', '.serve-repair');
  const intact = () => readFileSync(manifest, 'utf8') === original && !existsSync(join(installed, 'index.js'));
  // npm fails outright: the original goes back as it was.
  const failed = await repairDependencies(checkout, async () => ({ code: 1, output: 'npm ERR! offline' }), ['node_modules/fixture-dep']);
  assert.equal(failed.moved.length, 1);
  assert.ok(!existsSync(installed) && existsSync(join(failed.moved[0].to, 'package.json')), 'original held in quarantine until settled');
  assert.deepEqual(settleQuarantine(failed, false), []);
  assert.ok(intact(), 'the original package directory is restored');
  assert.equal(existsSync(quarantineRoot), false);
  // The runner throws: reported as a failed repair, original restored.
  const thrown = await repairDependencies(checkout, async () => { throw new Error('spawn EPERM'); }, ['node_modules/fixture-dep']);
  assert.equal(thrown.code, null);
  assert.match(thrown.output, /spawn EPERM/);
  assert.deepEqual(settleQuarantine(thrown, false), []);
  assert.ok(intact());
  // npm leaves a partial package where the original was: the original replaces it.
  const partialCopy = async () => { mkdirSync(installed, { recursive: true }); writeFileSync(join(installed, 'half-written'), 'x'); return { code: 1, output: 'npm ERR! EIO' }; };
  const partial = await repairDependencies(checkout, partialCopy, ['node_modules/fixture-dep']);
  assert.ok(existsSync(join(installed, 'half-written')));
  assert.deepEqual(settleQuarantine(partial, false), []);
  assert.ok(intact() && !existsSync(join(installed, 'half-written')), 'partial copy replaced by the original');
  assert.equal(existsSync(quarantineRoot), false);
  // Restoration itself fails (npm's copy cannot be moved aside): the original stays in quarantine, reported, never deleted.
  const blocked = await repairDependencies(checkout, partialCopy, ['node_modules/fixture-dep']);
  mkdirSync(join(`${blocked.moved[0].to}.npm`, 'blocker'), { recursive: true });
  writeFileSync(join(`${blocked.moved[0].to}.npm`, 'blocker', 'file'), 'x');
  assert.deepEqual(settleQuarantine(blocked, false), [blocked.moved[0].to]);
  assert.equal(readFileSync(join(blocked.moved[0].to, 'package.json'), 'utf8'), original, 'the unrestorable original is kept');
  // Put it back by hand for the next cases.
  rmSync(installed, { recursive: true });
  renameSync(blocked.moved[0].to, installed);
  rmSync(quarantineRoot, { recursive: true });
  assert.ok(intact());
  // Through the gate: the hold names where the original is kept.
  const gateBlocked = new ServeDependencyGate(checkout, { log: () => {}, runner: async file => {
    if (file === process.execPath) throw new Error('lock check decides');
    const [run] = readdirSync(quarantineRoot);
    mkdirSync(join(quarantineRoot, run, '0.npm', 'blocker'), { recursive: true });
    writeFileSync(join(quarantineRoot, run, '0.npm', 'blocker', 'file'), 'x');
    return partialCopy();
  } });
  await assert.rejects(gateBlocked.ensure(), (error: unknown) => error instanceof ServeDependencyHold &&
    /could not be put back are kept at: .*\.serve-repair/.test(error.message));
  const [keptRun] = readdirSync(quarantineRoot);
  assert.equal(readFileSync(join(quarantineRoot, keptRun, '0', 'package.json'), 'utf8'), original);
  rmSync(installed, { recursive: true });
  renameSync(join(quarantineRoot, keptRun, '0'), installed);
  rmSync(quarantineRoot, { recursive: true });
  // A verified replacement drops the original.
  const verified = await new ServeDependencyGate(checkout, { log: () => {} }).ensure();
  assert.deepEqual(verified, { repaired: true });
  assert.ok(existsSync(join(installed, 'index.js')) && !existsSync(quarantineRoot));
  console.log('PASS quarantined originals survive npm failure, a throwing runner, partial copies and failed restoration');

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

  // The replacement waiter: the old Serve arms it and exits; it starts the replacement in the checkout.
  const handoff = async (name: string, script: string) => {
    const home = join(root, name), log = join(home, 'logs', 'host-serve.out.log'), entry = join(checkout, `${name}.mjs`);
    writeFileSync(entry, script);
    const old = spawn(process.execPath, ['--input-type=module', '-e', `
      import { prepareServeRestart } from ${JSON.stringify(new URL('../src/landing-restart.ts', import.meta.url).href)};
      const waiter = await prepareServeRestart(${JSON.stringify(home)}, {
        execPath: process.execPath, execArgv: [], argv: [${JSON.stringify(entry)}], cwd: ${JSON.stringify(checkout)}, env: process.env,
      }, ${JSON.stringify(checkout)});
      await waiter.arm();
      process.exit(0);
    `], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    assert.equal((await once(old, 'close'))[0], 0);
    return log;
  };
  const waitFor = async (log: string, text: RegExp, tries = 600) => {
    for (let i = 0; i < tries && !(existsSync(log) && text.test(readFileSync(log, 'utf8'))); i++) await delay(100);
    return existsSync(log) ? readFileSync(log, 'utf8') : '';
  };
  // Each start appends to its own file, then imports the dependency.
  const starter = (starts: string, then = '') => `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(starts)}, 'x');\n` +
    `await import('fixture-dep');\n${then}`;

  // Partial damage (manifest intact, entry missing): the first replacement dies, the waiter repairs,
  // verifies and starts it again.
  npm(checkout, 'install', '--ignore-scripts', '--no-audit', '--no-fund');
  rmSync(join(installed, 'index.js'));
  const repairedStarts = join(root, 'repaired-starts');
  const repairedLog = await handoff('restart-repaired', starter(repairedStarts));
  const repaired = await waitFor(repairedLog, /Replacement serve exited: 0/);
  assert.match(repaired, /Replacement serve exited: 1[\s\S]*fixture-dep is missing index\.js[\s\S]*reinstalling damaged fixture-dep[\s\S]*repaired and verified\. Starting the replacement again[\s\S]*Replacement serve exited: 0/, repaired);
  assert.equal(readFileSync(repairedStarts, 'utf8'), 'xx', 'started twice');
  assert.ok(existsSync(join(installed, 'index.js')));
  console.log('PASS replacement that dies on a partially damaged package is repaired, verified and started again');

  // A repair that does not verify is not followed by a second doomed start.
  rmSync(join(installed, 'index.js'));
  writeFileSync(join(checkout, '.npmrc'), 'dry-run=true\n');
  const heldStarts = join(root, 'held-starts');
  const heldLog = await handoff('restart-held', starter(heldStarts));
  const held = await waitFor(heldLog, /Operator recovery is needed/);
  await delay(2000);
  assert.match(held, /Replacement serve exited: 1[\s\S]*Dependency repair did not verify; not starting the replacement again\. Operator recovery is needed:.*did not fix 1 problem/, held);
  assert.equal(readFileSync(heldStarts, 'utf8'), 'x', 'started exactly once');
  assert.equal(readFileSync(manifest, 'utf8'), original, 'the damaged package was put back, not lost');
  rmSync(join(checkout, '.npmrc'));
  console.log('PASS replacement whose dependency repair does not verify is not started again');

  // An early exit with loadable dependencies (a kill, a preflight refusal) is not restarted.
  rmSync(installed, { recursive: true });
  npm(checkout, 'install', '--ignore-scripts', '--no-audit', '--no-fund');
  const otherStarts = join(root, 'other-starts');
  const otherLog = await handoff('restart-other', starter(otherStarts, 'process.exit(3);\n'));
  await waitFor(otherLog, /Replacement serve exited: 3/, 300);
  await delay(3000);
  const other = readFileSync(otherLog, 'utf8');
  assert.match(other, /Replacement serve exited: 3/);
  assert.doesNotMatch(other, /Repairing|repair/);
  assert.equal(readFileSync(otherStarts, 'utf8'), 'x', 'started exactly once');
  console.log('PASS replacement that fails with loadable dependencies is not restarted');
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
  catch (error) { console.warn(`Could not delete ${root}: ${error}`); }
}