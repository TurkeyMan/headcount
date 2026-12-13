// All inspection commands share the no-fetch boundary, including metadata probes.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';

export function readGit(repo: string, ...args: string[]): string {
  return execFileSync('git', ['--no-lazy-fetch', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', repo, ...args], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
function configured(repo: string, ...args: string[]): boolean {
  try { readGit(repo, 'config', ...args); return true; }
  catch (e) {
    if ((e as { status?: number }).status === 1) return false; // missing key
    throw e;
  }
}
export function rejectPartialClone(repo: string): void {
  // Even a false/stale marker is conservatively retained for a person to resolve.
  if (configured(repo, '--get', 'extensions.partialClone')
    || configured(repo, '--name-only', '--get-regexp', '^remote\\..*\\.promisor$')) {
    throw new Error('promisor/partial-clone configuration: inspection stopped');
  }
  const packs = readGit(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects/pack').trim();
  if (existsSync(packs) && readdirSync(packs).some(name => name.endsWith('.promisor'))) {
    throw new Error('promisor pack marker: inspection stopped');
  }
}
