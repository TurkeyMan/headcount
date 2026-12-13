export type GithubMasterCiPolicy = {
  repository: string;
  repositoryId: number;
  workflowId: number;
  workflowPath: string;
  workflowBlob: string;
  jobName: string;
};

export type GithubMasterCiResult =
  | { status: 'passed'; sha: string; runId: number; attempt: number }
  | { status: 'pending' | 'rejected'; reason: string };

type Run = {
  id: number;
  run_attempt: number;
  repository?: { id: number };
  head_repository?: { id: number };
  workflow_id: number;
  path: string;
  event: string;
  head_branch: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
};

type Job = {
  name: string;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
};

const oid = /^[0-9a-f]{40}$/;
const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;

export function createGithubMasterCiVerifier(policy: GithubMasterCiPolicy, fetcher: typeof fetch = fetch) {
  const { repository, repositoryId, workflowId, workflowPath, workflowBlob, jobName } = policy;
  if (!/^[A-Za-z0-9-]+\/[\w-][\w.-]*$/.test(repository) || !positiveInteger(repositoryId) || !positiveInteger(workflowId) ||
      !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflowPath) || !oid.test(workflowBlob) || !jobName.trim())
    throw new Error('Invalid GitHub master CI policy.');

  const api = `https://api.github.com/repos/${repository}`;
  async function read<T>(path: string): Promise<T> {
    const response = await fetcher(api + path, {
      redirect: 'error',
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}.`);
    return await response.json() as T;
  }

  async function latest(sha: string) {
    const query = new URLSearchParams({ branch: 'master', event: 'push', head_sha: sha, per_page: '100' });
    const { workflow_runs: runs } = await read<{ workflow_runs: Run[] }>(`/actions/workflows/${workflowId}/runs?${query}`);
    return runs.filter(run => run.head_sha === sha).sort((a, b) => b.id - a.id)[0];
  }

  function matchesPolicy(run: Run, sha: string) {
    return positiveInteger(run.id) && positiveInteger(run.run_attempt) &&
      run.repository?.id === repositoryId && run.head_repository?.id === repositoryId &&
      run.workflow_id === workflowId && run.event === 'push' && run.head_branch === 'master' && run.head_sha === sha &&
      [workflowPath, workflowPath + '@master', workflowPath + '@refs/heads/master'].includes(run.path);
  }

  return async (sha: string): Promise<GithubMasterCiResult> => {
    if (!oid.test(sha)) return { status: 'rejected', reason: 'Invalid deployment commit SHA.' };
    try {
      const run = await latest(sha);
      if (!run) return { status: 'pending', reason: 'No master push run for this commit.' };
      if (!matchesPolicy(run, sha)) return { status: 'rejected', reason: 'Workflow run identity does not match the CI policy.' };
      if (run.status !== 'completed') return { status: 'pending', reason: 'The master push run has not completed.' };
      if (run.conclusion !== 'success') return { status: 'rejected', reason: 'The latest master push run did not succeed.' };

      const workflow = await read<{ sha: string }>(`/contents/${workflowPath}?ref=${sha}`);
      if (workflow.sha !== workflowBlob) return { status: 'rejected', reason: 'Workflow content is not approved for deployment.' };

      const { jobs } = await read<{ jobs: Job[] }>(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
      const required = jobs.filter(job => job.name === jobName);
      const job = required[0];
      if (required.length !== 1 || job.run_id !== run.id || job.run_attempt !== run.run_attempt ||
          job.head_sha !== sha || job.status !== 'completed' || job.conclusion !== 'success')
        return { status: 'rejected', reason: 'The required job did not succeed in the matching run attempt.' };

      const current = await latest(sha);
      if (!current || !matchesPolicy(current, sha) || current.id !== run.id ||
          current.run_attempt !== run.run_attempt || current.status !== 'completed' || current.conclusion !== 'success')
        return { status: 'pending', reason: 'The latest CI run or attempt changed during verification.' };

      return { status: 'passed', sha, runId: run.id, attempt: run.run_attempt };
    } catch {
      return { status: 'pending', reason: 'GitHub CI evidence is temporarily unavailable.' };
    }
  };
}
