import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export const backendNpmScript = 'node --disable-warning=ExperimentalWarning tools/run-tests.ts backend';

const manualFixtures = new Set([
  'browser-restart.ts', 'codex-cost-browser.ts', 'draft-fixture.ts',
  'gemini-switch-live.ts', 'live-shutdown.ts', 'migrate-live-copy.ts', 'shutdown-child.ts',
]);

export function discoverTests(cwd: string, directory: string): string[] {
  return readdirSync(join(cwd, directory), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => entry.name)
    .sort();
}

export function discoverBackendTests(cwd: string): string[] {
  return discoverTests(cwd, 'test').filter(file => !manualFixtures.has(file));
}
// Only fold npm commands whose entire script is an ordinary, argument-free
// suite invocation. Hooks and other commands keep the npm lifecycle.
export function directNpmTests(scripts: Record<string, unknown> | undefined): string[] | undefined {
  if (typeof scripts?.test !== 'string' || Object.hasOwn(scripts, 'pretest') || Object.hasOwn(scripts, 'posttest'))
    return undefined;

  const files: string[] = [];
  for (let command of scripts.test.split(' && ')) {
    const alias = /^npm run (test:[\w-]+)$/.exec(command)?.[1];
    if (alias) {
      if (Object.hasOwn(scripts, 'pre' + alias) || Object.hasOwn(scripts, 'post' + alias)) return undefined;
      const script = scripts[alias];
      if (typeof script !== 'string') return undefined;
      command = script;
    }
    const file = /^node --disable-warning=ExperimentalWarning test\/([\w-][\w.-]*\.ts)$/.exec(command)?.[1];
    if (!file || files.includes(file)) return undefined;
    files.push(file);
  }
  return files;
}
