// Read-only observation only. No Harness, DB, credential, provider client or executor.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export interface CodeReferenceSnapshot {
  id: number; version: number; ticketId: string;
  repoUrl?: string; localPath?: string; branch?: string; baseRef?: string; prUrl?: string;
}
export interface ObservationRequest {
  requestId: string; unitId: string; reviewRoundId: string; reviewAttestationId: string; reviewedRevision: string;
  reviewedReference: CodeReferenceSnapshot; currentReference: CodeReferenceSnapshot;
}
export interface RepositoryIdentity { root: string; gitDir: string; commonDir: string }
// The caller must load this from separately approved registration, never ticket input.
// This module verifies identity, not the caller's authority to register a source.
export interface LocalSourceRegistration {
  id: string; reference: CodeReferenceSnapshot; review: RepositoryIdentity; landing: RepositoryIdentity;
}
export interface Observation {
  requestId: string; unitId: string; reviewRoundId: string; reviewAttestationId: string; referenceId: number; referenceVersion: number;
  reviewedRevision: string; observedAt: string;
  adapter: 'local-git-v1' | 'provider-unavailable-v1' | 'synthetic-pr-validator-v1';
  evidenceClass: 'local-read-only' | 'unavailable' | 'synthetic-test-only';
  outcome: 'confirmed-historical' | 'unconfirmed' | 'synthetic-would-confirm-historical';
  reasonCode: string; nextAction: string; gateAuthority: false; actions: never[];
  evidence: Record<string, unknown>;
  meaning: string;
}
const fullSha = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const fullBranch = (s: string | undefined): s is string => !!s && /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(s)
  && !s.includes('..') && !s.endsWith('/') && !s.endsWith('.lock');
function snapshotKey(r: CodeReferenceSnapshot): string {
  return JSON.stringify([r.id, r.version, r.ticketId, r.repoUrl ?? null, r.localPath ?? null,
    r.branch ?? null, r.baseRef ?? null, r.prUrl ?? null]);
}
function result(r: ObservationRequest, adapter: Observation['adapter'], evidenceClass: Observation['evidenceClass'],
  reasonCode: string, nextAction: string, evidence: Record<string, unknown> = {}): Observation {
  return { requestId: r.requestId, unitId: r.unitId, reviewRoundId: r.reviewRoundId, reviewAttestationId: r.reviewAttestationId, referenceId: r.reviewedReference.id,
    referenceVersion: r.reviewedReference.version, reviewedRevision: r.reviewedRevision,
    observedAt: new Date().toISOString(), adapter, evidenceClass, outcome: 'unconfirmed',
    reasonCode, nextAction, gateAuthority: false, actions: [], evidence,
    meaning: 'Historical landing only. Current behavior, artifact cleanliness and registration authority are not established; no gate or cleanup authority.' };
}
function requestProblem(r: ObservationRequest): string | undefined {
  if (!r.requestId || !r.unitId || !r.reviewRoundId || !r.reviewAttestationId || !fullSha(r.reviewedRevision) || !Number.isSafeInteger(r.reviewedReference.id)
    || r.reviewedReference.id < 1 || !Number.isSafeInteger(r.reviewedReference.version) || r.reviewedReference.version < 1
    || !/^T-[1-9]\d*$/.test(r.reviewedReference.ticketId)) return 'review_binding_missing';
  if (snapshotKey(r.reviewedReference) !== snapshotKey(r.currentReference)) return 'review_drift';
}
function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', repo, ...args], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function canonical(p: string): string {
  if (!isAbsolute(p)) throw new Error('absolute path required');
  return realpathSync.native(p);
}
function inspectIdentity(expected: RepositoryIdentity): RepositoryIdentity {
  const root = canonical(expected.root);
  const actual = { root: canonical(git(root, 'rev-parse', '--show-toplevel')),
    gitDir: canonical(git(root, 'rev-parse', '--absolute-git-dir')),
    commonDir: canonical(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')) };
  if (actual.root !== root || actual.gitDir !== canonical(expected.gitDir) || actual.commonDir !== canonical(expected.commonDir)) {
    throw new Error('registered root/git-dir/common-dir identity changed');
  }
  if (git(root, 'rev-parse', '--is-shallow-repository') !== 'false'
    || git(root, 'for-each-ref', '--format=%(refname)', 'refs/replace')
    || existsSync(git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/grafts'))) {
    throw new Error('incomplete or altered history');
  }
  return actual;
}
export function observeLocalLanding(request: ObservationRequest, registrations: readonly LocalSourceRegistration[]): Observation {
  const out = (code: string, action: string, evidence: Record<string, unknown> = {}) =>
    result(request, 'local-git-v1', 'local-read-only', code, action, evidence);
  const problem = requestProblem(request);
  if (problem) return out(problem, 'Capture and independently review the exact revision and reference snapshot again.');
  const matches = registrations.filter(s => snapshotKey(s.reference) === snapshotKey(request.reviewedReference));
  if (matches.length !== 1 || !matches[0]!.id) return out('source_unregistered', 'Register exactly one approved review/landing source mapping for this reference snapshot.');
  const source = matches[0]!, ref = request.reviewedReference;
  if (!fullBranch(ref.branch) || !fullBranch(ref.baseRef) || !ref.localPath) {
    return out('reference_missing', 'Supply explicit local review path, full branch ref and intended landing base ref; do not infer defaults.');
  }
  const evidence: Record<string, unknown> = { sourceId: source.id, registrationAuthority: 'caller-supplied; not authenticated by this module' };
  try {
    const review = inspectIdentity(source.review), landing = inspectIdentity(source.landing);
    evidence.review = review; evidence.landing = landing;
    if (canonical(ref.localPath) !== review.root) return out('source_identity_mismatch', 'Resolve the declared review path against the approved registration.', evidence);
    const tip = git(review.root, 'rev-parse', '--verify', `${ref.branch}^{commit}`);
    const base = git(landing.root, 'rev-parse', '--verify', `${ref.baseRef}^{commit}`);
    evidence.branchTip = tip; evidence.baseTip = base;
    if (tip !== request.reviewedRevision) return out('review_drift', 'Get the moved branch revision independently reviewed.', evidence);
    let resolved: string;
    try { resolved = git(landing.root, 'rev-parse', '--verify', `${request.reviewedRevision}^{commit}`); }
    catch { return out('commit_unavailable', 'Expose the reviewed commit to the registered landing source; no fetch or shared ref update was performed.', evidence); }
    if (resolved !== request.reviewedRevision) return out('review_binding_missing', 'Bind the review to a full commit object ID.', evidence);
    let ancestor = false;
    try { git(landing.root, 'merge-base', '--is-ancestor', resolved, base); ancestor = true; }
    catch (e) { if ((e as { status?: number }).status !== 1) throw e; }
    // Observe again after the proof; no stale snapshot is treated as stable evidence.
    const reviewAgain = inspectIdentity(source.review), landingAgain = inspectIdentity(source.landing);
    if (JSON.stringify(reviewAgain) !== JSON.stringify(review) || JSON.stringify(landingAgain) !== JSON.stringify(landing)
      || git(review.root, 'rev-parse', '--verify', ref.branch) !== tip || git(landing.root, 'rev-parse', '--verify', ref.baseRef) !== base) {
      return out('source_drift', 'Retry against a stable registered source; retain the drift reason.', evidence);
    }
    if (!ancestor) return out('landing_unconfirmed', 'Wait for the reviewed commit to land or supply explicit verified squash/rebase evidence.', evidence);
    return { ...out('historical_ancestry', 'Run the separately approved artifact audit; this observation cannot tick checks or schedule cleanup.', evidence), outcome: 'confirmed-historical' };
  } catch (e) {
    return out('source_unavailable', 'Restore/verify the registered source identity and readable complete refs; retry without changing shared state.',
      { ...evidence, diagnostic: (e as Error).message });
  }
}

// No production provider injection exists yet: installing app tools is not daemon access.
export function observePullRequest(request: ObservationRequest): Observation {
  const problem = requestProblem(request);
  return result(request, 'provider-unavailable-v1', 'unavailable', problem ?? 'provider_unavailable',
    problem ? 'Review the changed revision/reference binding again.'
      : 'Register an actual repository/PR and approve scoped read access and a provider adapter; no merge is confirmed.');
}

export interface SyntheticPullRequestFixture {
  label: 'synthetic-test-only'; observedAt: string; now: string; maxAgeMs: number;
  access: 'allowed' | 'denied' | 'offline' | 'rate-limited';
  repositoryId: string; expectedRepositoryId: string; prUrl: string; baseRef: string;
  merged: boolean; mergedAt?: string; mergeResult?: string; baseTip?: string;
  // Explicit hypothetical assumptions, never real provider attestations.
  assumedMergedHead?: string; assumedReviewedHeadEventBinding?: boolean; assumedResultReachable?: boolean;
}
export function validateSyntheticPullRequestEvidence(request: ObservationRequest, fixture: SyntheticPullRequestFixture): Observation {
  const out = (code: string, action: string) => result(request, 'synthetic-pr-validator-v1', 'synthetic-test-only', code, action,
    { testOnly: true, fixture, productionProviderProof: false });
  const problem = requestProblem(request);
  if (problem) return out(problem, 'Review the exact reference/revision again.');
  if (fixture.label !== 'synthetic-test-only') return out('synthetic_label_missing', 'Label the fixture explicitly; do not submit provider evidence here.');
  if (fixture.access !== 'allowed') return out('provider_unavailable', 'Restore explicitly scoped provider read access; no credential fallback.');
  const observed = Date.parse(fixture.observedAt), now = Date.parse(fixture.now);
  if (!Number.isFinite(observed) || !Number.isFinite(now) || !Number.isFinite(fixture.maxAgeMs) || fixture.maxAgeMs <= 0
    || observed > now || now - observed > fixture.maxAgeMs) return out('stale_source', 'Refresh the source observation before validation.');
  if (!fixture.repositoryId || fixture.repositoryId !== fixture.expectedRepositoryId
    || fixture.prUrl !== request.reviewedReference.prUrl || !fixture.prUrl
    || fixture.baseRef !== request.reviewedReference.baseRef || !fullBranch(fixture.baseRef)) {
    return out('source_identity_mismatch', 'Verify immutable repository/PR identity and intended base against the registered source.');
  }
  if (!fixture.merged || !fixture.mergedAt || !Number.isFinite(Date.parse(fixture.mergedAt))
    || Date.parse(fixture.mergedAt) > observed) return out('not_merged', 'Wait for a completed merge; closed, queued and test-merge states are insufficient.');
  if (!fixture.mergeResult || !fullSha(fixture.mergeResult) || !fixture.baseTip || !fullSha(fixture.baseTip)
    || fixture.assumedResultReachable !== true) return out('merge_result_unconfirmed', 'Verify the actual merged result reaches the approved base.');
  if (fixture.assumedMergedHead !== request.reviewedRevision || fixture.assumedReviewedHeadEventBinding !== true) {
    return out('reviewed_head_binding_unproven', 'Obtain durable exact reviewed-head/event evidence or explicit verified owner/human confirmation.');
  }
  return { ...out('synthetic_assumptions_satisfied', 'Test-only result. A real provider capability, evidence, authority and artifact audit remain required.'),
    outcome: 'synthetic-would-confirm-historical' };
}
