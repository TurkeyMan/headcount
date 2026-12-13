// Read-only provider evidence, independent of Serve deployment and cleanup authority.
import { createHash } from 'node:crypto';
import type { CodeRef } from './code-refs.ts';
import { inspectIdentity, observePullRequest, type Observation, type ObservationRequest, type RepositoryIdentity } from './landing-observation.ts';
import { readGit } from './git-inspection.ts';

export interface ReviewedPrUnit {
  company: string; ticket: number; sourceId: string; prNumber: number;
  referenceOrigin: 'review-packet' | 'code-ref';
  request: ObservationRequest;
  codeReferenceSnapshot?: CodeRef;
}
export interface GithubPrPolicy {
  repository: string; repositoryId: number; baseBranch: string;
  history: RepositoryIdentity; masterRef: string;
}
type Pr = { number: number; merged: boolean; merged_at: string | null; merge_commit_sha: string | null;
  head: { sha: string }; base: { ref: string; repo: { id: number } } };
const oid = (s: unknown): s is string => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const fullRef = (s: string) => /^refs\/[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(s)
  && !s.includes('..') && !s.includes('//') && !s.endsWith('/') && !s.endsWith('.lock');
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
  return value;
}
/** Bind the full supplied review/code-reference snapshot, not only its mutable URL. */
export function reviewedUnitBinding(unit: ReviewedPrUnit): string {
  return createHash('sha256').update(JSON.stringify(canonical(unit))).digest('hex');
}
const prIdentity = (pr: Pr) => JSON.stringify([pr.number, pr.merged, pr.merged_at, pr.merge_commit_sha, pr.head?.sha, pr.base?.ref, pr.base?.repo?.id]);

export function createGithubPrObserver(input: GithubPrPolicy, injectedFetcher?: typeof fetch) {
  const policy = structuredClone(input);
  const fetcher = injectedFetcher ?? fetch;
  if (!/^[A-Za-z0-9-]+\/[\w.-]+$/.test(policy.repository) || !positive(policy.repositoryId)
    || !fullRef(`refs/heads/${policy.baseBranch}`) || !fullRef(policy.masterRef)) throw new Error('Invalid pinned GitHub observation policy.');
  const api = `https://api.github.com/repos/${policy.repository}`;
  async function read<T>(path: string): Promise<T> {
    const response = await fetcher(api + path, { redirect: 'error', signal: AbortSignal.timeout(10_000),
      // 2026-03-10 removed merge_commit_sha. Pin the supported contract needed
      // for this proof; an absent field remains unconfirmed, never guessed.
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Cache-Control': 'no-cache' } });
    if (!response.ok) throw new Error(`Provider HTTP ${response.status}`);
    return await response.json() as T;
  }
  return async (inputUnit: ReviewedPrUnit, currentBinding?: () => string): Promise<Observation> => {
    const unit = structuredClone(inputUnit), binding = reviewedUnitBinding(unit), req = unit.request;
    const initial = observePullRequest(req);
    const evidence: Record<string, unknown> = { company: unit.company, ticket: unit.ticket, sourceId: unit.sourceId, binding,
      repository: policy.repository, repositoryId: policy.repositoryId, prNumber: unit.prNumber,
      reviewedUnit: unit, currentness: 'not-established',
      productionProviderProof: !injectedFetcher,
      provenance: 'pinned GitHub HTTPS API plus registered local history; caller supplies review and registration authority' };
    const out = (code: string, nextAction: string): Observation => {
      evidence.observationKey = createHash('sha256').update(JSON.stringify([binding, policy.repositoryId, unit.prNumber,
        code, evidence.localMaster ?? null, evidence.providerMaster ?? null, evidence.merge ?? null])).digest('hex');
      return { ...initial, observedAt: new Date().toISOString(), adapter: 'github-pr-v1',
        evidenceClass: injectedFetcher ? 'synthetic-test-only' : 'github-api-read-only', outcome: 'unconfirmed', reasonCode: code, nextAction, evidence };
    };
    if (initial.reasonCode !== 'provider_unavailable') return out(initial.reasonCode, initial.nextAction);
    const current = () => {
      if (!currentBinding) return 'unavailable';
      try { return reviewedUnitBinding(inputUnit) === binding && currentBinding() === binding ? 'current' : 'changed'; }
      catch { return 'unavailable'; }
    };
    try {
      if (!unit.company.trim() || !positive(unit.ticket) || req.reviewedReference.ticketId !== `T-${unit.ticket}` || !/^[a-f0-9]{64}$/.test(unit.sourceId)
        || !positive(unit.prNumber) || req.reviewedReference.baseRef !== `refs/heads/${policy.baseBranch}`) {
        return out('review_binding_missing', 'Bind company, ticket, effective review/source, PR and explicit base to the reviewed unit.');
      }
      const pointer = new URL(req.reviewedReference.prUrl ?? '');
      if (pointer.origin !== 'https://github.com' || pointer.username || pointer.password || pointer.search || pointer.hash
        || pointer.pathname.replace(/\/$/, '').toLowerCase() !== `/${policy.repository}/pull/${unit.prNumber}`.toLowerCase()) {
        return out('source_identity_mismatch', 'Correct the PR pointer against the pinned provider repository and PR number.');
      }
      const row = unit.codeReferenceSnapshot;
      if (!['review-packet', 'code-ref'].includes(unit.referenceOrigin) || (unit.referenceOrigin === 'code-ref' && !row)) {
        return out('review_binding_missing', 'Identify the immutable review-packet pointer or retain the complete code-reference row.');
      }
      if (row && (row.ticket_id !== unit.ticket || row.id !== req.reviewedReference.id || row.version !== req.reviewedReference.version
        || row.repo_url !== (req.reviewedReference.repoUrl ?? null) || row.local_path !== (req.reviewedReference.localPath ?? null)
        || row.branch !== (req.reviewedReference.branch ?? null) || row.base_ref !== (req.reviewedReference.baseRef ?? null)
        || row.pr_url !== (req.reviewedReference.prUrl ?? null))) return out('review_drift', 'Reconcile the complete frozen code-reference row with this review.');
      const before = current();
      if (before === 'unavailable') return out('current_binding_unavailable', 'Provide a trusted live effective-review/code-reference reader; a frozen input is insufficient.');
      if (before !== 'current') return out('review_drift', 'The effective review or code reference changed; rebuild the observation from its actual approved source.');
      const identity = inspectIdentity(policy.history);
      const localMaster = readGit(identity.root, 'rev-parse', '--verify', `${policy.masterRef}^{commit}`).trim();
      const repo = await read<{ id: number; full_name: string }> ('');
      if (repo.id !== policy.repositoryId || repo.full_name.toLowerCase() !== policy.repository.toLowerCase()) return out('source_identity_mismatch', 'Verify the immutable repository identity before trusting this source.');
      const remote = await read<{ object: { sha: string } }>(`/git/ref/heads/${encodeURIComponent(policy.baseBranch)}`);
      evidence.localMaster = localMaster; evidence.providerMaster = remote.object?.sha;
      if (!oid(localMaster) || remote.object?.sha !== localMaster) return out('stale_source', 'Refresh the approved history source outside this read-only inspector, then retry.');
      evidence.master = localMaster; evidence.history = identity;
      const pr = await read<Pr>(`/pulls/${unit.prNumber}`);
      if (pr.number !== unit.prNumber || pr.base?.repo?.id !== policy.repositoryId || pr.base?.ref !== policy.baseBranch) return out('source_identity_mismatch', 'Verify PR repository, number and base against the approved source.');
      if (pr.merged !== true || !pr.merged_at || !Number.isFinite(Date.parse(pr.merged_at)) || Date.parse(pr.merged_at) > Date.now()) return out('not_merged', 'Wait for a completed PR merge; closed or queued state is insufficient.');
      if (pr.head?.sha !== req.reviewedRevision) return out('reviewed_head_mismatch', 'Locate the review that actually covered the merged head; do not use a newer or changed head.');
      if (!oid(pr.merge_commit_sha)) return out('merge_result_unconfirmed', 'The provider has not supplied a valid completed merge commit.');
      evidence.merge = pr.merge_commit_sha; evidence.mergedAt = pr.merged_at;
      let parents: string[];
      try { parents = readGit(identity.root, 'rev-list', '--parents', '-n', '1', pr.merge_commit_sha).trim().split(' '); }
      catch { return out('commit_unavailable', 'Expose the actual merge history through the approved source; no lazy fetch is enabled.'); }
      if (parents.length !== 3 || parents[0] !== pr.merge_commit_sha) return out('unsupported_merge_history', 'Squash, rebase or unknown merge history needs separately approved exact reviewed-head evidence.');
      if (parents[2] !== req.reviewedRevision) return out('reviewed_head_mismatch', 'The actual merge second parent differs from the reviewed head; resolve the unit binding.');
      try { readGit(identity.root, 'merge-base', '--is-ancestor', pr.merge_commit_sha, localMaster); }
      catch { return out('merge_result_unconfirmed', 'Prove that the actual merge commit is reachable on the pinned master source.'); }
      const again = await read<Pr>(`/pulls/${unit.prNumber}`);
      const masterAgain = await read<{ object: { sha: string } }>(`/git/ref/heads/${encodeURIComponent(policy.baseBranch)}`);
      if (prIdentity(again) !== prIdentity(pr) || masterAgain.object?.sha !== localMaster
        || readGit(identity.root, 'rev-parse', '--verify', policy.masterRef).trim() !== localMaster
        || JSON.stringify(inspectIdentity(policy.history)) !== JSON.stringify(identity)) return out('stale_source', 'Review/reference or source moved during observation; retry using a current frozen input.');
      const atReturn = current();
      if (atReturn === 'unavailable') return out('current_binding_unavailable', 'Restore the trusted live review/reference reader before confirming this observation.');
      if (atReturn !== 'current') return out('stale_source', 'Effective review/reference changed during observation; retry using the actual approved source.');
      evidence.currentness = 'rechecked-at-return';
      return { ...out('verified_pr_merge', 'Produce the separately approved post-merge inventory/plan; this evidence grants no cleanup authority.'),
        outcome: injectedFetcher ? 'synthetic-would-confirm-historical' : 'confirmed-historical' };
    } catch { return out('source_unavailable', 'Restore provider read access and complete registered history, then retry without changing shared state.'); }
  };
}

export async function observeRequiredPrUnits(units: readonly ReviewedPrUnit[], observer: (unit: ReviewedPrUnit) => Promise<Observation>,
  currentBindingFor?: (unit: ReviewedPrUnit) => string) {
  const frozen = structuredClone(units), binding = createHash('sha256').update(JSON.stringify(canonical(frozen))).digest('hex');
  const reports: Observation[] = [];
  const keys = new Set<string>();
  for (const unit of frozen) {
    const key = JSON.stringify([unit.company, unit.ticket, unit.request.unitId]);
    if (keys.has(key)) throw new Error('Duplicate required review unit.');
    keys.add(key);
  }
  const expected = frozen.map(reviewedUnitBinding);
  const live = () => {
    if (!currentBindingFor) return 'unavailable';
    try { return frozen.every((unit, i) => currentBindingFor(structuredClone(unit)) === expected[i]) ? 'current' : 'changed'; }
    catch { return 'unavailable'; }
  };
  const before = live();
  if (before === 'current') for (const unit of frozen) reports.push(await observer(structuredClone(unit)));
  // Earlier units can become stale while later units await provider responses.
  const atReturn = live();
  const unchanged = binding === createHash('sha256').update(JSON.stringify(canonical(units))).digest('hex');
  const current = before === 'current' && atReturn === 'current' && unchanged;
  return { mode: 'read-only-post-merge-plan', binding, units: frozen, reports, coverage: 'supplied-required-units-only',
    currentness: atReturn, reasonCode: before === 'unavailable' || atReturn === 'unavailable' ? 'current_binding_unavailable'
      : !current ? 'review_drift' : 'observations_complete',
    readyForInventory: current && reports.length === frozen.length && reports.length > 0 && reports.every((r, i) => r.outcome === 'confirmed-historical'
      && r.adapter === 'github-pr-v1' && r.evidenceClass === 'github-api-read-only' && r.evidence.productionProviderProof === true
      && r.evidence.currentness === 'rechecked-at-return'
      && r.unitId === frozen[i]!.request.unitId && r.requestId === frozen[i]!.request.requestId
      && r.reviewRoundId === frozen[i]!.request.reviewRoundId && r.reviewAttestationId === frozen[i]!.request.reviewAttestationId
      && r.reviewedRevision === frozen[i]!.request.reviewedRevision && r.evidence.binding === reviewedUnitBinding(frozen[i]!)),
    finalised: false, actions: [],
    nextAction: !current ? 'Supply a trusted live review/reference reader and rebuild the plan against current effective units.'
      : 'Inventory explicitly owned artifacts, verify retention/protection and obtain a concrete execution grant; whole-ticket completeness is not established.' };
}
