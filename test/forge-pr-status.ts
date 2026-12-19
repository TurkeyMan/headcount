// Pull request states through a company's forge account: intervals, failures, rate limits and what is never read.
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
const home = disposableHome('forge-pr-status-');
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { createForgePrStatuses } = await import('../src/forge-pr-status.ts');
const { ForgeTransportError } = await import('../src/forge-host.ts');
const h = new Harness();
try {
  const by = h.hire({ handle: 'operator', kind: 'human' }).id, project = h.defineProject({ by, slug: 'repo', name: 'Repo' });
  const projectId = typeof project === 'number' ? project : (h.project('repo').id);
  const at = new Date().toISOString();
  h.db.run(`INSERT INTO forge_accounts (id,provider,authority,installation_id,owner_id,credential_ref,generation,state,updated_at)
    VALUES (1,'github_pat','https://api.github.com','20','20','github-pat:x',1,'ok',?)`, at);
  h.db.run("INSERT INTO forge_account_repositories VALUES (1,'42','example/repository','main'),(1,'43','example/listed','main')");
  h.db.run("INSERT INTO forge_project_repositories (project_id,account_id,repo_id,base) VALUES (?,1,'42','main')", projectId);

  let time = 1_000_000, reads: number[] = [], failing: Error | undefined, checks: { name: string; publisher: string; state: string }[] | Error = [];
  const pulls: Record<number, object> = { 1: { merged: true, state: 'closed' }, 2: { state: 'closed' }, 3: { state: 'open', draft: true }, 4: { state: 'open' } };
  const forge = {
    readable: async (_h: unknown, account: number, repo: string) => { assert.deepEqual([account, repo], [1, '42']); if (failing) throw failing; return {}; },
    pull: async (_repo: unknown, number: number) => { reads.push(number); return { merged: false, draft: false, head: 'a'.repeat(40), base: 'main', ...pulls[number] }; },
    headChecks: async () => { if (checks instanceof Error) throw checks; return { checks }; },
  };
  const company = h.context.id, cache = createForgePrStatuses(id => id === company ? { h, forge: forge as never } : undefined, () => time);
  const link = (number: number, repository = 'repository') => ({ url: `https://github.com/example/${repository}/pull/${number}`, owner: 'Example', repository, number });
  const poll = async (...links: ReturnType<typeof link>[]) => {
    reads = [];
    cache.refresh(company, links);
    await new Promise(done => setTimeout(done, 20));
    return links.map(l => cache.project(company, l).state);
  };

  assert.equal(cache.project(company, link(1)).stale, true);
  assert.deepEqual(await poll(link(1), link(2), link(3), link(4)), ['merged', 'closed', 'draft', 'open']);
  assert.deepEqual(await poll(link(4), link(1)), ['open', 'merged']);
  assert.deepEqual(reads, [], 'nothing is read again before it is due');
  console.log('PASS merged, closed, draft and open; repeated polls read nothing');

  time += 91_000;
  checks = [{ name: 'Build', publisher: 'github-actions', state: 'failure' }];
  cache.refresh(company, [link(4)]);
  assert.equal(cache.project(company, link(4)).state, 'open', 'the last state stays while the next read runs');
  assert.deepEqual(await poll(link(1), link(4)), ['merged', 'failed']);
  assert.deepEqual(reads, [4], 'a merged pull request is not read at the open interval');
  h.db.run("INSERT INTO forge_account_ci_requirements VALUES (1,'42','Suite','github-actions')");
  time += 91_000;
  assert.deepEqual(await poll(link(4)), ['open'], 'only required checks count once some are set');
  checks = new ForgeTransportError(403);
  time += 91_000;
  assert.deepEqual(await poll(link(4)), ['open'], 'an account that cannot read checks still shows the pull request');
  console.log('PASS failed checks, required checks and accounts without check access');

  failing = new ForgeTransportError(429, time + 91_000 + 600_000);
  time += 91_000;
  assert.deepEqual(await poll(link(4)), ['open']);
  failing = undefined;
  time += 130_000;
  assert.deepEqual(await poll(link(3), link(4)), ['unknown', 'open'], 'other pull requests wait out the rate limit too; an old state is not shown for ever');
  assert.deepEqual(reads, []);
  time += 600_000;
  assert.deepEqual(await poll(link(4)), ['open']);
  assert.deepEqual(reads, [4]);
  console.log('PASS a rate limit holds the account until it ends');

  assert.deepEqual(await poll(link(1, 'listed'), link(1, 'elsewhere')), ['unknown', 'unknown']);
  assert.deepEqual(reads, [], 'a repository no project links is never read');
  cache.refresh('other', [link(4)]);
  assert.equal(cache.project('other', link(4)).state, 'unknown');
  h.db.run("UPDATE forge_accounts SET state='disconnected'");
  assert.deepEqual(await poll(link(4)), ['unknown']);
  h.db.run("UPDATE forge_accounts SET state='ok'");
  cache.dispose();
  assert.deepEqual(await poll(link(4)), ['unknown']);
  assert.deepEqual(reads, []);
  console.log('PASS unlinked repositories, other companies, disconnected accounts and a closed cache read nothing');
} finally { h.db.raw.close(); rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
