// Offline probes only: no browser/CDP, socket listener, provider or host process.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

for (const script of ['browser-diagnostics.mjs', 'browser-ui.mjs']) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, script)], {
    cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 30000,
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${script} failed`);
}
