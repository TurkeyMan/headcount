import { githubPrLink, type PrIdentity, type PrObservation, type PrObserver } from './pr-status.ts';
const oid = /^[0-9a-f]{40}$/;
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;

/** Explicitly constructed read-only provider. Never activated from a row URL or ambient credentials. */
export function createGithubPrStatusObserver(options: { fetcher?: typeof fetch; now?: () => number;
  requestsPerMinute?: number; responseBytes?: number } = {}): PrObserver {
  const fetcher = options.fetcher ?? fetch, now = options.now ?? Date.now;
  const requestLimit = options.requestsPerMinute ?? 60, responseLimit = options.responseBytes ?? 262144;
  if (!Number.isSafeInteger(requestLimit) || requestLimit < 1 || requestLimit > 120 ||
      !Number.isSafeInteger(responseLimit) || responseLimit < 1024 || responseLimit > 1048576) throw Error('Invalid GitHub read bounds');
  let starts: number[] = [], active = 0;
  return async (policy, link, external, onIdentity) => {
    if (!githubPrLink(`https://github.com/${policy.owner}/${policy.repository}/pull/1`) || !positive(policy.repositoryId) ||
        !positive(policy.workflowId) || !positive(policy.appId) || !oid.test(policy.workflowBlob) ||
        !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(policy.workflowPath) || !policy.companyId ||
        !positive(link.number) || link.owner.toLowerCase() !== policy.owner.toLowerCase() || link.repository.toLowerCase() !== policy.repository.toLowerCase())
      throw Error('Unregistered PR metadata target');
    const signal = AbortSignal.any([external, AbortSignal.timeout(15000)]);
    const root = `/repos/${policy.owner}/${policy.repository}`; let calls = 0;
    async function read(path: string): Promise<any> {
      starts = starts.filter(at => now() - at < 60000);
      if (++calls > 12 || starts.length >= requestLimit || active >= 2 || signal.aborted) throw Error('GitHub observation budget unavailable');
      if (!path.startsWith(root + '/') && path !== root) throw Error('Unregistered GitHub resource');
      starts.push(now()); active++;
      try {
        const response = await fetcher('https://api.github.com' + path, { method: 'GET', redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Cache-Control': 'no-cache' } });
        if (!response.ok || !response.body || Number(response.headers.get('content-length') || 0) > responseLimit) {
          await response.body?.cancel().catch(() => {});
          throw Error('GitHub response unavailable');
        }
        const reader = response.body.getReader(), parts: Uint8Array[] = []; let bytes = 0;
        try {
          while (true) {
            const part = await reader.read(); if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > responseLimit) throw Error('GitHub response exceeds bound');
            parts.push(part.value);
          }
        } finally { await reader.cancel().catch(() => {}); }
        return JSON.parse(Buffer.concat(parts).toString('utf8'));
      } finally { active--; }
    }
    const repo = await read(root);
    if (repo.private !== false || repo.id !== policy.repositoryId || String(repo.full_name).toLowerCase() !== `${policy.owner}/${policy.repository}`.toLowerCase())
      throw Error('GitHub repository identity changed');
    function observation(pr: any): PrObservation {
      if (!positive(pr.id) || pr.number !== link.number || pr.base?.repo?.id !== policy.repositoryId ||
          !positive(pr.head?.repo?.id) || !oid.test(pr.head?.sha) || !oid.test(pr.base?.sha) ||
          !['open', 'closed'].includes(pr.state) || typeof pr.draft !== 'boolean' || typeof pr.merged !== 'boolean')
        throw Error('Incomplete PR identity');
      const identity: PrIdentity = { head: pr.head.sha, base: pr.base.sha,
        preview: pr.mergeable === true && oid.test(pr.merge_commit_sha) ? pr.merge_commit_sha : null };
      return { repositoryId: policy.repositoryId, number: link.number, identity,
        state: pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open' };
    }
    const pr = await read(`${root}/pulls/${link.number}`), initial = observation(pr);
    onIdentity(initial);
    if (initial.state !== 'open' || !initial.identity.preview) return initial;
    const { head: H, base: B, preview: M } = initial.identity;
    const commit = await read(`${root}/git/commits/${M}`);
    if (commit.sha !== M || commit.parents?.length !== 2 || commit.parents[0]?.sha !== B || commit.parents[1]?.sha !== H) return initial;
    const workflow = await read(`${root}/contents/${policy.workflowPath}?ref=${M}`);
    if (workflow.sha !== policy.workflowBlob) return initial;
    const runsPath = `${root}/actions/workflows/${policy.workflowId}/runs?event=pull_request&head_sha=${H}&per_page=25`;
    const latest = async () => {
      const data = await read(runsPath);
      if (!Array.isArray(data.workflow_runs) || data.workflow_runs.length > 25) throw Error('Unbounded workflow result');
      return [...data.workflow_runs].sort((a, b) => Number(b.id) - Number(a.id))[0];
    };
    const run = await latest();
    const association = (value: any) => value?.id === pr.id && value.number === link.number &&
      value.head?.sha === H && value.head?.repo?.id === pr.head.repo.id &&
      value.base?.sha === B && value.base?.repo?.id === policy.repositoryId && value.base?.ref === pr.base.ref;
    if (!run || !positive(run.id) || !positive(run.run_attempt) || !positive(run.check_suite_id) ||
        run.repository?.id !== policy.repositoryId || run.head_repository?.id !== pr.head.repo.id ||
        run.workflow_id !== policy.workflowId || run.event !== 'pull_request' || ![H, M].includes(run.head_sha) ||
        ![policy.workflowPath, `${policy.workflowPath}@refs/pull/${link.number}/merge`].includes(run.path) ||
        run.status !== 'completed' || !Array.isArray(run.pull_requests) || !run.pull_requests.some(association)) return initial;
    const jobs = await read(`${root}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    if (!Array.isArray(jobs.jobs) || jobs.jobs.length > 100 || jobs.total_count > 100) return initial;
    const matching = jobs.jobs.filter((job: any) => job.name === policy.jobName), job = matching[0];
    const failures = ['failure', 'timed_out', 'startup_failure', 'action_required'];
    if (matching.length !== 1 || !positive(job.id) || job.run_id !== run.id || job.run_attempt !== run.run_attempt ||
        ![H, M].includes(job.head_sha) || job.status !== 'completed' || !failures.includes(job.conclusion)) return initial;
    const checkPrefix = `https://api.github.com${root}/check-runs/`;
    if (typeof job.check_run_url !== 'string' || !job.check_run_url.startsWith(checkPrefix) ||
        !/^[1-9][0-9]*$/.test(job.check_run_url.slice(checkPrefix.length))) return initial;
    const checkId = Number(job.check_run_url.slice(checkPrefix.length));
    const check = await read(`${root}/check-runs/${checkId}`);
    // H-only run/job/check metadata is not proof that this attempt tested preview M.
    if (check.id !== checkId || check.name !== policy.jobName || check.app?.id !== policy.appId ||
        check.check_suite?.id !== run.check_suite_id || check.head_sha !== M ||
        check.status !== 'completed' || check.conclusion !== job.conclusion) return initial;
    const freshPr = await read(`${root}/pulls/${link.number}`), fresh = observation(freshPr);
    if (freshPr.id !== pr.id || freshPr.head.repo.id !== pr.head.repo.id || freshPr.base.ref !== pr.base.ref ||
        JSON.stringify(fresh.identity) !== JSON.stringify(initial.identity) || fresh.state !== 'open') {
      onIdentity(fresh); return fresh;
    }
    const currentRun = await latest();
    if (currentRun?.id !== run.id || currentRun.run_attempt !== run.run_attempt || currentRun.status !== 'completed' ||
        currentRun.check_suite_id !== run.check_suite_id || !currentRun.pull_requests?.some(association)) return initial;
    return { ...initial, state: 'failed', ciVerified: true };
  };
}
