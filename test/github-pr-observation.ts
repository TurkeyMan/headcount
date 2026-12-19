import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createGithubPrObserver, observeRequiredPrUnits, reviewedUnitBinding, type GithubPrPolicy, type ReviewedPrUnit } from '../src/github-pr-observation.ts';

const root = mkdtempSync(resolve('..', 'test-github-observation-')), repo = join(root, 'repo'); mkdirSync(repo);
// Automatic maintenance runs in the background and would write its lock file between two byte-for-byte snapshots.
const git = (...args: string[]) => execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', repo, ...args], { encoding: 'utf8' }).trim();
git('init', '-b', 'master'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
writeFileSync(join(repo, 'base'), 'base'); git('add', '.'); git('commit', '-m', 'base');
const base = git('rev-parse', 'HEAD');
git('checkout', '-b', 'ticket/T-76'); writeFileSync(join(repo, 'review'), 'R'); git('add', '.'); git('commit', '-m', 'reviewed');
const R = git('rev-parse', 'HEAD');
git('checkout', 'master'); writeFileSync(join(repo, 'master'), 'concurrent base'); git('add', '.'); git('commit', '-m', 'master advanced');
git('merge', '--no-ff', 'ticket/T-76', '-m', 'actual PR merge'); const M = git('rev-parse', 'HEAD');
const identity = { root: realpathSync.native(repo), gitDir: realpathSync.native(join(repo, '.git')), commonDir: realpathSync.native(join(repo, '.git')) };
const policy: GithubPrPolicy = { repository: 'example/test-only', repositoryId: 123, baseBranch: 'master', history: identity, masterRef: 'refs/heads/master' };
const ref = { id: 1, version: 1, ticketId: 'T-76', repoUrl: 'https://github.com/example/test-only', branch: 'refs/heads/ticket/T-76', baseRef: 'refs/heads/master', prUrl: 'https://github.com/example/test-only/pull/14' };
const unit: ReviewedPrUnit = { company: 'fixture-company', ticket: 76, sourceId: '1'.repeat(64), prNumber: 14, referenceOrigin: 'code-ref',
  request: { requestId: 'request', unitId: 'unit', reviewRoundId: 'round-1', reviewAttestationId: 'test-pass-attestation', reviewedRevision: R, reviewedReference: ref, currentReference: { ...ref } },
  codeReferenceSnapshot: { id: 1, version: 1, ticket_id: 76, repo_url: ref.repoUrl, local_path: null, branch: ref.branch, base_ref: ref.baseRef, pr_url: ref.prUrl,
    title: 'reviewed pointer', added_by: 1, updated_by: 1, added_at: 'fixture', updated_at: 'fixture' } };
const pr = { number: 14, merged: true, merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: M, head: { sha: R }, base: { ref: 'master', repo: { id: 123 } } };
function hashes() {
  const files: Record<string, string> = {};
  function visit(path: string, prefix: string) { for (const e of readdirSync(path, { withFileTypes: true })) {
    const p = join(path, e.name), k = prefix + e.name;
    if (e.isDirectory()) visit(p, k + '/'); else files[k] = createHash('sha256').update(readFileSync(p)).digest('hex');
  } }
  visit(repo, ''); return files;
}
type Fixture = { repoId?: number; master?: string; pr?: object; status?: number; mutateSecondPr?: boolean };
const reports: unknown[] = [];
async function check(name: string, expected: string, fixture: Fixture = {}, input = structuredClone(unit), currentBinding: () => string = () => reviewedUnitBinding(input)) {
  const before = hashes(); let prCalls = 0;
  const fake: typeof fetch = async (url, options) => {
    assert.equal(options?.redirect, 'error'); assert.equal(options?.method, undefined); assert.ok(options?.signal);
    assert.equal(new Headers(options?.headers).get('X-GitHub-Api-Version'), '2022-11-28');
    let data: unknown;
    const path = String(url).replace('https://api.github.com/repos/example/test-only', '');
    if (path === '') data = { id: fixture.repoId ?? 123, full_name: 'example/test-only' };
    else if (path === '/git/ref/heads/master') data = { object: { sha: fixture.master ?? M } };
    else if (path === '/pulls/14') { prCalls++; data = fixture.mutateSecondPr && prCalls === 2 ? { ...pr, head: { sha: base } } : { ...pr, ...fixture.pr }; }
    else throw new Error('Unexpected provider request');
    return new Response(JSON.stringify(data), { status: fixture.status ?? 200 });
  };
  const report = await createGithubPrObserver(policy, fake)(input, currentBinding);
  assert.equal(report.reasonCode, expected, JSON.stringify(report));
  assert.equal(report.evidenceClass, 'synthetic-test-only'); assert.equal(report.evidence.productionProviderProof, false);
  assert.notEqual(report.outcome, 'confirmed-historical'); assert.equal(report.gateAuthority, false); assert.deepEqual(report.actions, []);
  assert.deepEqual(hashes(), before);
  reports.push({ name, report, before, after: hashes() }); console.log(`PASS ${name}: ${report.reasonCode}; all Git bytes unchanged`);
  return report;
}
const positive = await check('ordinary two-parent merge bound to reviewed head', 'verified_pr_merge');
assert.equal(positive.outcome, 'synthetic-would-confirm-historical');
let omittedCalls = 0;
const omitted = await createGithubPrObserver(policy, async () => { omittedCalls++; throw Error('must not contact provider'); })(unit);
assert.equal(omitted.reasonCode, 'current_binding_unavailable'); assert.equal(omitted.outcome, 'unconfirmed'); assert.equal(omittedCalls, 0);
await check('live binding reader unavailable', 'current_binding_unavailable', {}, structuredClone(unit), () => { throw Error('review store unavailable'); });
assert.equal((await check('repeat observation dedup identity', 'verified_pr_merge')).evidence.observationKey, positive.evidence.observationKey);
await check('denied provider', 'source_unavailable', { status: 403 });
await check('missing provider', 'source_unavailable', { status: 404 });
await check('wrong immutable repo', 'source_identity_mismatch', { repoId: 456 });
await check('stale local master', 'stale_source', { master: base });
await check('wrong PR base', 'source_identity_mismatch', { pr: { base: { ref: 'other', repo: { id: 123 } } } });
await check('wrong PR number', 'source_identity_mismatch', { pr: { number: 99 } });
await check('closed but unmerged', 'not_merged', { pr: { merged: false } });
await check('queued without completed merge', 'not_merged', { pr: { merged_at: null } });
await check('reviewed head changed', 'reviewed_head_mismatch', { pr: { head: { sha: base } } });
await check('missing merge result', 'merge_result_unconfirmed', { pr: { merge_commit_sha: null } });
await check('API version omits merge result field', 'merge_result_unconfirmed', { pr: { merge_commit_sha: undefined } });
await check('missing merge object', 'commit_unavailable', { pr: { merge_commit_sha: 'f'.repeat(40) } });
await check('squash or rebase result', 'unsupported_merge_history', { pr: { merge_commit_sha: R } });
const unrelated = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', base, '-p', R, '-m', 'unpublished merge');
await check('merge not reachable on master', 'merge_result_unconfirmed', { pr: { merge_commit_sha: unrelated } });
const wrongParent = structuredClone(unit); wrongParent.request.reviewedRevision = base;
await check('actual second parent differs from reviewed head', 'reviewed_head_mismatch', { pr: { head: { sha: base } } }, wrongParent);
await check('PR moved during observation', 'stale_source', { mutateSecondPr: true });
await check('current review changed during observation', 'review_drift', {}, structuredClone(unit), () => 'different binding');
let checks = 0;
await check('review changed on return', 'stale_source', {}, structuredClone(unit), () => ++checks === 1 ? reviewedUnitBinding(unit) : 'new-round');
const changedRef = structuredClone(unit); changedRef.codeReferenceSnapshot!.version = 2;
await check('frozen code ref version mismatch', 'review_drift', {}, changedRef);
const changedCurrent = structuredClone(unit); changedCurrent.request.currentReference.version = 2;
await check('current code pointer moved', 'review_drift', {}, changedCurrent);
const wrongTicket = structuredClone(unit); wrongTicket.ticket = 99;
await check('cross ticket unit', 'review_binding_missing', {}, wrongTicket);
const missingCompany = structuredClone(unit); missingCompany.company = '';
await check('missing company identity', 'review_binding_missing', {}, missingCompany);
const missingSnapshot = structuredClone(unit); delete missingSnapshot.codeReferenceSnapshot;
await check('code-ref origin requires frozen full row', 'review_binding_missing', {}, missingSnapshot);
assert.throws(() => createGithubPrObserver({ ...policy, masterRef: 'refs/heads/master~1' }), /Invalid/);
const liveBinding = () => reviewedUnitBinding(unit); // authoritative fixture state, separate from supplied snapshot
const syntheticPlan = await observeRequiredPrUnits([unit], async () => positive, liveBinding);
assert.equal(syntheticPlan.readyForInventory, false); assert.equal(syntheticPlan.finalised, false);
assert.equal(syntheticPlan.coverage, 'supplied-required-units-only');
await assert.rejects(() => observeRequiredPrUnits([unit, unit], async () => positive), /Duplicate/);
const empty = await observeRequiredPrUnits([], async () => positive); assert.equal(empty.readyForInventory, false);
assert.equal((await observeRequiredPrUnits([unit], async () => ({ ...positive, outcome: 'confirmed-historical' }), liveBinding)).readyForInventory, false);
const boundRealShape = { ...positive, outcome: 'confirmed-historical' as const, evidenceClass: 'github-api-read-only' as const,
  evidence: { ...positive.evidence, productionProviderProof: true } }; // hypothetical trusted result shape only
assert.equal((await observeRequiredPrUnits([unit], async () => boundRealShape, liveBinding)).readyForInventory, true);
assert.equal((await observeRequiredPrUnits([unit], async () => ({ ...boundRealShape, unitId: 'other-unit' }), liveBinding)).readyForInventory, false);
assert.equal((await observeRequiredPrUnits([unit], async () => ({ ...boundRealShape, evidence: { binding: 'other-source' } }), liveBinding)).readyForInventory, false);
let observedWithoutReader = 0;
const missingLive = await observeRequiredPrUnits([unit], async () => { observedWithoutReader++; return boundRealShape; });
assert.equal(missingLive.readyForInventory, false); assert.equal(missingLive.reasonCode, 'current_binding_unavailable'); assert.equal(observedWithoutReader, 0);
const uncheckedShape = { ...boundRealShape, evidence: { ...boundRealShape.evidence, currentness: 'frozen-snapshot-only' } };
assert.equal((await observeRequiredPrUnits([unit], async () => uncheckedShape, liveBinding)).readyForInventory, false);
const second = structuredClone(unit); second.request.unitId = 'second-unit'; second.request.requestId = 'second-request';
const reportFor = (u: ReviewedPrUnit) => ({ ...boundRealShape, unitId: u.request.unitId, requestId: u.request.requestId,
  evidence: { ...boundRealShape.evidence, binding: reviewedUnitBinding(u) } });
const liveRegressionPlans = [];
for (const changed of ['code-ref-version', 'effective-review-round']) {
  const liveUnits = new Map([[unit.request.unitId, structuredClone(unit)], [second.request.unitId, structuredClone(second)]]);
  const plan = await observeRequiredPrUnits([unit, second], async u => {
    if (u.request.unitId === second.request.unitId) {
      if (changed === 'code-ref-version') liveUnits.get(unit.request.unitId)!.codeReferenceSnapshot!.version++;
      else liveUnits.get(unit.request.unitId)!.request.reviewRoundId = 'new-effective-review';
    }
    return reportFor(u);
  }, u => reviewedUnitBinding(liveUnits.get(u.request.unitId)!));
  assert.equal(plan.reports.length, 2); assert.equal(plan.readyForInventory, false); assert.equal(plan.reasonCode, 'review_drift');
  liveRegressionPlans.push({ changed, plan });
}
let liveReads = 0;
const unavailableAtEnd = await observeRequiredPrUnits([unit], async () => boundRealShape, () => {
  if (++liveReads > 1) throw Error('live review store unavailable at aggregate return');
  return reviewedUnitBinding(unit);
});
assert.equal(unavailableAtEnd.readyForInventory, false); assert.equal(unavailableAtEnd.reasonCode, 'current_binding_unavailable');
const healthyMap = new Map([[unit.request.unitId, unit], [second.request.unitId, second]]);
assert.equal((await observeRequiredPrUnits([unit, second], async u => reportFor(u), u => reviewedUnitBinding(healthyMap.get(u.request.unitId)!))).readyForInventory, true);
console.log('PASS live-currentness regressions: missing reader, unchecked evidence and earlier-unit change during later observation stop inventory');
writeFileSync(join(root, 'integrity-and-reports.json'), JSON.stringify({ reports, syntheticPlan, missingLive, unavailableAtEnd, liveRegressionPlans,
  note: 'All provider responses in this suite are synthetic; no real provider capability is established by them.' }, null, 2));
console.log(`GitHub PR observation tests passed; retained fixtures: ${root}`);
