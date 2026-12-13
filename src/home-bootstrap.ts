import { lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const HOME_PENDING = '.harness-bootstrap.pending';
export const CLAUDE_HOME_IMPORT = readFileSync(new URL('./startup/CLAUDE.md', import.meta.url), 'utf8').trimEnd() + '\n';

const stat = (path: string) => {
  try { return lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
};
const identity = (path: string) => {
  if (!isAbsolute(path)) throw new Error('Home bootstrap requires an absolute company database path');
  const canonical = realpathSync(path);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
};

/** Creation is exclusive. A pending marker gates partial publication; never repair or overwrite an existing home. */
export function prepareSessionHome(home: string, documents?: { homeText: string; taskPrompt?: string }): { created: boolean; snapshot?: string; taskPrompt?: string } {
  if (!documents) { mkdirSync(home, { recursive: true }); return { created: false }; }
  const { homeText: expected, taskPrompt } = documents;
  const old = stat(home);
  const prepared = taskPrompt === undefined ? {} : { taskPrompt };
  if (old?.isSymbolicLink()) return { created: false, ...prepared };   // preserve user-owned links; no snapshot import
  if (old && !old.isDirectory()) throw new Error('Session home exists and is not a directory');
  if (!old) {
    mkdirSync(dirname(resolve(home)), { recursive: true });
    try { mkdirSync(home); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;   // a concurrent creator owns it; never overwrite
      throw new Error('Home appeared during bootstrap preparation; preserve it and retry after creation finishes');
    }
    try { publishSessionInstructions(home, expected); }
    catch (e) { try { rmdirSync(home); } catch { /* preserve anything that appeared meanwhile */ } throw e; }
    return { created: true, snapshot: expected, ...prepared };
  }
  if (stat(join(home, HOME_PENDING))) throw new Error('Incomplete home bootstrap; preserve this home and ask the operator to resolve it');
  // A used home is never changed. Only exact approved bytes may enter Claude's explicit fallback; no @path expansion.
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const s = stat(join(home, name));
    if (!s?.isFile() || s.isSymbolicLink() || s.size !== Buffer.byteLength(name === 'AGENTS.md' ? expected : CLAUDE_HOME_IMPORT)) return { created: false, ...prepared };
  }
  const verified = readFileSync(join(home, 'AGENTS.md'), 'utf8') === expected
    && readFileSync(join(home, 'CLAUDE.md'), 'utf8') === CLAUDE_HOME_IMPORT;
  return { created: false, ...prepared, ...(verified ? { snapshot: expected } : {}) };
}

function publishSessionInstructions(home: string, expected: string) {
  // Remove the marker only when both exclusive writes succeed.
  writeFileSync(join(home, HOME_PENDING), 'Incomplete instruction scaffold; operator intervention required.\n', { flag: 'wx' });
  writeFileSync(join(home, 'AGENTS.md'), expected, { flag: 'wx' });
  writeFileSync(join(home, 'CLAUDE.md'), CLAUDE_HOME_IMPORT, { flag: 'wx' });
  unlinkSync(join(home, HOME_PENDING));
}

/** Backfill blank instruction slots in an existing, verified company home. */
export function backfillSessionInstructions(companyRoot: string, home: string, expected: string, apply: boolean) {
  if (!isAbsolute(companyRoot) || !isAbsolute(home) || dirname(resolve(home)) !== resolve(companyRoot)
    || !/^S-\d+-[a-z0-9][\w-]*$/i.test(home.slice(resolve(companyRoot).length + 1))) return 'outside company homes';
  const root = stat(companyRoot), directory = stat(home);
  if (!root?.isDirectory() || root.isSymbolicLink() || !directory?.isDirectory() || directory.isSymbolicLink()
    || dirname(identity(home)) !== identity(companyRoot)) return 'missing or unsafe home';
  if (stat(join(home, HOME_PENDING))) return 'incomplete publication';
  if (stat(join(home, 'AGENTS.md')) || stat(join(home, 'CLAUDE.md'))) return 'instruction file already exists';
  if (!apply) return 'ready';
  publishSessionInstructions(home, expected);
  return 'created';
}
