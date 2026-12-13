// Import first in any test fixture that opens a Harness, before any src/ module loads.
// It marks the process (and children that inherit its environment) so company home resolution
// refuses anything outside the OS temp directory, including a live HARNESS_HOME inherited from a worker shell.
// Deliberately imports nothing from src/: DEFAULT_COMPANY is built when src/company.ts first loads,
// so the marker must already be set by then. Must equal FIXTURE_MARKER in src/company.ts.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const FIXTURE_MARKER = 'HARNESS_FIXTURE_HOME_ONLY';
process.env[FIXTURE_MARKER] = '1';

/** A fresh disposable company home; pass it to children explicitly. */
export const disposableHome = (prefix = 'harness-fixture-') => mkdtempSync(join(tmpdir(), prefix));
