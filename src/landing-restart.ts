import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { helperUrl, type ServeUpdate } from './serve-update.ts';

type Invocation = { execPath: string; execArgv: string[]; argv: string[]; cwd: string; env: NodeJS.ProcessEnv };
export type Waiter = { arm(): Promise<void>; cancel(): void };

// Runs independently of both versions of the application, with only Node built-ins until
// the replacement fails at startup; only then does it load the dependency gate module.
// A package update also gives it the staged serve-update.ts, loaded before the old Serve stops.
const bootstrap = `
  const { spawn } = require('node:child_process');
  const oldPid = Number(process.argv[1]);
  const checkout = process.argv[2];
  const gateModule = process.argv[3];
  const updateModule = process.argv[4];
  const update = process.argv[5] && JSON.parse(process.argv[5]);
  const executable = process.argv[6];
  const args = process.argv.slice(7);
  let attempts = 0;
  // T-215: a replacement that dies at startup because its dependencies do not load gets one
  // verified repair and a second start. Nothing else runs now, so npm cannot disturb a live Serve.
  // Any other early exit (a deliberate kill, a preflight refusal) is left for the operator, and
  // so is a repair that does not verify: starting again would only fail the same way.
  const recover = async () => {
    try {
      const { ServeDependencyGate } = await import(gateModule);
      const { repaired } = await new ServeDependencyGate(checkout, { log: line => console.error(line) }).ensure();
      if (!repaired) return false;
      console.error('[landing] Dependencies of', checkout, 'repaired and verified. Starting the replacement again.');
      return true;
    } catch (error) {
      console.error('[landing] Dependency repair did not verify; not starting the replacement again. Operator recovery is needed:',
        error && error.message ? error.message : error, ...(error && error.problems ? error.problems.slice(0, 5) : []));
      return false;
    }
  };
  const launch = () => spawn(executable, args, { stdio: 'inherit', env: process.env, windowsHide: true });
  const exited = (code, signal) => {
    console.error('[landing] Replacement serve exited:', signal || code);
    process.exitCode = code || (signal ? 1 : 0);
  };
  const start = () => {
    attempts++;
    const started = Date.now();
    const serve = launch();
    serve.on('error', error => { console.error('[landing] Replacement could not start:', error); process.exitCode = 1; });
    serve.on('exit', async (code, signal) => {
      exited(code, signal);
      if ((code || signal) && attempts === 1 && checkout && gateModule && Date.now() - started < 60000 && await recover()) start();
    });
  };
  const updating = updateModule ? import(updateModule) : undefined;
  const replace = async () => {
    if (!update) return start();
    try {
      const serve = await (await updating).runUpdate(update, launch);
      if (!serve) start();
      else if (serve.exitCode !== null || serve.signalCode !== null) exited(serve.exitCode, serve.signalCode);
      else serve.on('exit', exited);
    } catch (error) {
      console.error('[landing] Serve was not started. Operator recovery is needed:', error);
      process.exitCode = 1;
    }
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
          replace();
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
  if (!updating) process.send('ready');
  else updating.then(() => process.send('ready'), error => { console.error('[landing] Could not load the update:', error); process.exit(1); });
`;

export async function prepareServeRestart(dataDir: string, invocation: Invocation = {
  execPath: process.execPath, execArgv: process.execArgv, argv: process.argv.slice(1), cwd: process.cwd(), env: process.env,
}, repairCheckout = '', log = join(dataDir, 'logs', 'host-serve.out.log'), update?: ServeUpdate): Promise<Waiter> {
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, 'a');
  const gateModule = repairCheckout ? new URL('./serve-dependencies.ts', import.meta.url).href : '';
  let child;
  try {
    child = spawn(invocation.execPath, ['-e', bootstrap, String(process.pid), repairCheckout, gateModule,
      update ? helperUrl(update.stage) : '', update ? JSON.stringify(update) : '',
      invocation.execPath, ...invocation.execArgv, ...invocation.argv],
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
