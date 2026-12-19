import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runBackendTests, runTestFiles } from '../src/landing-git.ts';
import { discoverTests } from '../src/landing-test-plan.ts';

const args = process.argv.slice(2);
if (args.length === 0) throw new Error('Usage: node tools/run-tests.ts backend | browser | test/file.ts [test/file.ts ...]');
const cwd = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'hc-test-'));
try {
  if (args.length === 1 && args[0] === 'backend') {
    await runBackendTests(cwd, scratch, console.log);
  } else if (args.length === 1 && args[0] === 'browser') {
    // Start longer browser scenarios first so their polling and navigation overlap the rest.
    const files = new Set(discoverTests(cwd, 'test/browser'));
    const priority = ['message-links.ts', 'decision-revise.ts', 'web-companies.ts', 'person-details-route-focus.ts',
      'start-failure.ts', 'message-panes-ordinary.ts', 'roles-clone-delete.ts', 'host-pause.ts']
      .filter(file => files.delete(file));
    await runTestFiles(cwd, scratch, [...priority, ...files].map(file => 'test/browser/' + file)
      .concat('test/burn.ts', 'test/pr-ref.ts', 'test/markup-links.ts'), console.log);
  } else {
    const files = args.map(file => file.replaceAll('\\', '/'));
    if (files.some(file => !/^test\/(browser\/)?[\w.-]+\.ts$/.test(file))) {
      throw new Error('Expected test file paths under test/ or test/browser/');
    }
    await runTestFiles(cwd, scratch, files, console.log);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
