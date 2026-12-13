import assert from 'node:assert/strict';
import { createGithubMasterCiVerifier } from '../src/github-master-ci.ts';

const sha = 'a'.repeat(40);
const policy = {
  repository: 'fixture/headcount',
  repositoryId: 101,
  workflowId: 22,
  workflowPath: '.github/workflows/full-suite.yml',
  workflowBlob: 'b'.repeat(40),
  jobName: 'Linux landing suite',
};
const run = {
  id: 34, run_attempt: 1, repository: { id: 101 }, head_repository: { id: 101 },
  workflow_id: 22, path: policy.workflowPath, event: 'push', head_branch: 'master',
  head_sha: sha, status: 'completed', conclusion: 'success',
};
const job = {
  name: policy.jobName, run_id: 34, run_attempt: 1, head_sha: sha,
  status: 'completed', conclusion: 'success',
};

type Calls = { runs?: typeof run[]; after?: typeof run[]; jobs?: typeof job[]; blob?: string; code?: number };

function fixture({ runs = [run], after = runs, jobs = [job], blob = policy.workflowBlob, code = 200 }: Calls = {}) {
  let lists = 0;
  return createGithubMasterCiVerifier(policy, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(init?.redirect, 'error');
    if (code !== 200) return new Response(null, { status: code });
    if (url.pathname === '/repos/fixture/headcount/actions/workflows/22/runs') {
      assert.equal(url.searchParams.get('head_sha'), sha);
      assert.equal(url.searchParams.get('branch'), 'master');
      assert.equal(url.searchParams.get('event'), 'push');
      return Response.json({ workflow_runs: lists++ ? after : runs });
    }
    if (url.pathname === '/repos/fixture/headcount/contents/.github/workflows/full-suite.yml') {
      assert.equal(url.searchParams.get('ref'), sha);
      return Response.json({ sha: blob });
    }
    assert.equal(url.pathname, '/repos/fixture/headcount/actions/runs/34/attempts/1/jobs');
    return Response.json({ jobs });
  });
}

assert.deepEqual(await fixture()(sha), { status: 'passed', sha, runId: 34, attempt: 1 });
for (const patch of [
  { repository: { id: 9 } }, { head_repository: { id: 9 } }, { workflow_id: 9 },
  { path: '.github/workflows/other.yml' }, { head_branch: 'topic' }, { event: 'pull_request' },
  { conclusion: 'failure' }, { conclusion: 'cancelled' }, { conclusion: 'skipped' },
])
  assert.equal((await fixture({ runs: [{ ...run, ...patch }] })(sha)).status, 'rejected');

for (const runs of [[], [{ ...run, head_sha: 'c'.repeat(40) }], [{ ...run, status: 'in_progress' }]])
  assert.equal((await fixture({ runs })(sha)).status, 'pending');

for (const jobs of [
  [], [job, job], [{ ...job, conclusion: 'skipped' }], [{ ...job, run_attempt: 2 }],
  [{ ...job, head_sha: 'c'.repeat(40) }], [{ ...job, run_id: 35 }],
])
  assert.equal((await fixture({ jobs })(sha)).status, 'rejected');

assert.equal((await fixture({ code: 503 })(sha)).status, 'pending');
assert.equal((await fixture({ blob: 'c'.repeat(40) })(sha)).status, 'rejected');
assert.equal((await fixture({ after: [{ ...run, run_attempt: 2 }] })(sha)).status, 'pending');
assert.equal((await fixture({ runs: [run, { ...run, id: 35, conclusion: 'failure' }] })(sha)).status, 'rejected');
assert.equal((await fixture()('invalid')).status, 'rejected');
console.log('PASS exact master push CI accepts only the pinned workflow and successful latest attempt');
