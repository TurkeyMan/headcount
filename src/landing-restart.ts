import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';

type Invocation = { execPath: string; execArgv: string[]; argv: string[]; cwd: string; env: NodeJS.ProcessEnv };
export type Waiter = { arm(): Promise<void>; cancel(): void };

// Runs independently of both versions of the application, with only Node built-ins.
const bootstrap = `
  const { spawn, spawnSync } = require('node:child_process');
  const oldPid = Number(process.argv[1]);
  const checkout = process.argv[2];
  const executable = process.argv[3];
  const args = process.argv.slice(4);
  let attempts = 0;
  // Imports the checkout's runtime dependencies in a fresh process: true when they all load.
  const dependenciesLoad = () => {
    let specifiers;
    try { specifiers = Object.keys(JSON.parse(require('node:fs').readFileSync(require('node:path').join(checkout, 'package.json'), 'utf8').replace(/^\\uFEFF/, '')).dependencies || {}); }
    catch { return true; }
    const probe = 'for (const s of JSON.parse(process.argv[1])) await import(s);';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(specifiers)],
      { cwd: checkout, stdio: 'inherit', windowsHide: true, timeout: 60000 });
    return result.status === 0;
  };
  // T-215: a replacement that dies at startup because its dependencies do not load gets one
  // repair and a second start. Nothing else runs now, so npm cannot disturb a live Serve.
  // Any other early exit (a deliberate kill, a preflight refusal) is left for the operator.
  const start = () => {
    attempts++;
    const started = Date.now();
    const serve = spawn(executable, args, { stdio: 'inherit', env: process.env, windowsHide: true });
    serve.on('error', error => { console.error('[landing] Replacement could not start:', error); process.exitCode = 1; });
    serve.on('exit', (code, signal) => {
      console.error('[landing] Replacement serve exited:', signal || code);
      if ((code || signal) && attempts === 1 && checkout && Date.now() - started < 60000 && !dependenciesLoad()) {
        console.error('[landing] Replacement failed during startup and its dependencies do not load. Repairing dependencies in', checkout, 'and starting it again.');
        const npm = ['install', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund'];
        const repair = process.platform === 'win32'
          ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npm.cmd', ...npm], { cwd: checkout, stdio: 'inherit', windowsHide: true, timeout: 300000 })
          : spawnSync('npm', npm, { cwd: checkout, stdio: 'inherit', timeout: 300000 });
        console.error('[landing] Dependency repair exited:', repair.error ? repair.error.message : repair.status);
        start();
        return;
      }
      process.exitCode = code || 1;
    });
  };
  let armed = false;
  process.on('disconnect', () => { if (!armed) process.exit(1); });
  process.on('message', message => {
    if (message !== 'arm' || armed) return;
    armed = true;
    process.send('armed');
    const deadline = Date.now() + 120000;
    const timer = setInterval(() => {
      try { process.kill(oldPid, 0); }
      catch (error) {
        if (error.code === 'ESRCH') {
          clearInterval(timer);
          console.log('[landing] Old PID exited. Starting replacement serve.');
          start();
          return;
        }
        if (error.code !== 'EPERM') {
          console.error('[landing] Could not check old PID:', error);
          process.exit(1);
        }
      }
      if (Date.now() >= deadline) {
        console.error('[landing] Old PID did not exit before restart timeout:', oldPid);
        process.exit(1);
      }
    }, 100);
  });
  console.log('[landing] Replacement waiter ready for old PID', oldPid);
  process.send('ready');
`;

export async function prepareServeRestart(dataDir: string, invocation: Invocation = {
  execPath: process.execPath, execArgv: process.execArgv, argv: process.argv.slice(1), cwd: process.cwd(), env: process.env,
}, repairCheckout = ''): Promise<Waiter> {
  const log = join(dataDir, 'logs', 'host-serve.out.log');
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, 'a');
  let child;
  try {
    child = spawn(invocation.execPath, ['-e', bootstrap, String(process.pid), repairCheckout, invocation.execPath, ...invocation.execArgv, ...invocation.argv],
      { cwd: invocation.cwd, env: invocation.env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd, 'ipc'] });
  } finally { closeSync(fd); }
  const cancel = () => { if (child.connected) child.disconnect(); child.kill(); };
  let failure: Error | undefined;
  child.on('error', error => { failure = error; });
  const wait = (expected: string, send?: string) => new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('exit', exit);
      child.off('error', finish);
      if (error) reject(error);
      else resolve();
    };
    const message = (value: unknown) => { if (value === expected) finish(); };
    const exit = () => finish(new Error(`Replacement waiter exited before reporting ${expected}. See ${log}`));
    const timer = setTimeout(() => finish(new Error(`Replacement waiter timed out before reporting ${expected}. See ${log}`)), 5000);
    child.on('message', message).once('exit', exit).once('error', finish);
    if (failure || child.exitCode !== null || child.signalCode !== null || !child.connected)
      finish(failure ?? new Error(`Replacement waiter is unavailable. See ${log}`));
    else if (send) child.send(send, error => { if (error) finish(error); });
  });
  try { await wait('ready'); }
  catch (error) { cancel(); throw error; }
  return {
    async arm() {
      await wait('armed', 'arm');
      child.disconnect();
      child.unref();
    },
    cancel,
  };
}

export async function restartServe(prepare: () => Promise<Waiter>, shutdown: () => Promise<void>) {
  const waiter = await prepare();
  try {
    await waiter.arm();
    await shutdown();
  } catch (error) {
    waiter.cancel();
    throw error;
  }
}
