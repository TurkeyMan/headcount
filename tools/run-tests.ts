import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runBackendTests, runTestFiles } from '../src/landing-git.ts';

const args = process.argv.slice(2);
if (args.length === 0) throw new Error('Usage: node tools/run-tests.ts backend | test/file.ts [test/file.ts ...]');
const cwd = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'hc-test-'));
try {
  if (args.length === 1 && args[0] === 'backend') {
    await runBackendTests(cwd, scratch, console.log);
  } else {
    const files = args.map(file => file.replaceAll('\\', '/'));
    if (files.some(file => !/^test\/[\w.-]+\.ts$/.test(file))) {
      throw new Error('Expected test file paths under test/');
    }
    await runTestFiles(cwd, scratch, files, console.log);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
