// T-243: pin a review round to the PR's current head without the author typing hashes.
// Tools are synchronous, so this is a bounded synchronous read through the operator's gh identity.
import { spawnSync } from 'node:child_process';

export type PrHead = { head: string; state: 'OPEN' | 'CLOSED' | 'MERGED' };
export type PrHeadReader = (url: string) => PrHead;

const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\/pull\/[1-9]\d*$/;
export const githubPrUrl = (url: string) => PR_URL.test(url);
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Reads one PR's head through `gh pr view`. Throws a plain Error with a short reason on any failure. */
export const ghPrHead: PrHeadReader = url => {
  if (!githubPrUrl(url)) throw new Error(`${url} is not a GitHub pull request URL`);
  const run = spawnSync('gh', ['pr', 'view', url, '--json', 'headRefOid,state'], {
    encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 65536,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
  });
  if (run.error) throw new Error(`gh could not run (${(run.error as NodeJS.ErrnoException).code ?? run.error.message})`);
  if (run.status !== 0) throw new Error(`gh pr view failed: ${String(run.stderr).trim().split(/\r?\n/).slice(-1)[0] || `exit ${run.status}`}`);
  let parsed: { headRefOid?: unknown; state?: unknown };
  try { parsed = JSON.parse(run.stdout); } catch { throw new Error('gh returned unreadable PR data'); }
  if (typeof parsed.headRefOid !== 'string' || !OID.test(parsed.headRefOid) || !['OPEN', 'CLOSED', 'MERGED'].includes(String(parsed.state)))
    throw new Error('gh returned incomplete PR data');
  return { head: parsed.headRefOid, state: parsed.state as PrHead['state'] };
};
