import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { observeLocalLanding, observePullRequest, validateSyntheticPullRequestEvidence,
  type ObservationRequest, type LocalSourceRegistration, type RepositoryIdentity, type SyntheticPullRequestFixture } from '../src/landing-observation.ts';

const root = mkdtempSync(resolve('..', 'test-observation-'));
// Automatic maintenance runs in the background and would write its lock file between two byte-for-byte snapshots.
function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function identity(repo: string): RepositoryIdentity {
  return { root: realpathSync.native(repo), gitDir: realpathSync.native(git(repo, 'rev-parse', '--absolute-git-dir')),
    commonDir: realpathSync.native(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')) };
}
function hashes(dir: string): Record<string, string> {
  const output: Record<string, string> = {};
  function visit(path: string, prefix: string) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const p = join(path, entry.name), name = `${prefix}${entry.name}`;
      if (entry.isDirectory()) visit(p, `${name}/`);
      else output[name] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  }
  visit(dir, ''); return Object.fromEntries(Object.entries(output).sort());
}
const landing = join(root, 'landing'), review = join(root, 'review'); mkdirSync(landing);
git(landing, 'init', '-b', 'master');
git(landing, 'config', 'user.name', 'Fixture'); git(landing, 'config', 'user.email', 'fixture@example.invalid');
writeFileSync(join(landing, 'file'), 'base'); git(landing, 'add', '.'); git(landing, 'commit', '-m', 'base');
const base = git(landing, 'rev-parse', 'HEAD'), baseTree = git(landing, 'rev-parse', 'HEAD^{tree}');
const bundle = join(root, 'base.bundle'); git(landing, 'bundle', 'create', bundle, 'master');
git(root, 'clone', bundle, review);
git(review, 'config', 'user.name', 'Fixture'); git(review, 'config', 'user.email', 'fixture@example.invalid');
git(review, 'checkout', '-b', 'ticket/T-76'); writeFileSync(join(review, 'file'), 'reviewed'); git(review, 'commit', '-am', 'reviewed');
const R = git(review, 'rev-parse', 'HEAD');
const ref = { id: 1, version: 1, ticketId: 'T-76', localPath: review, branch: 'refs/heads/ticket/T-76', baseRef: 'refs/heads/master' };
const request: ObservationRequest = { requestId: 'test-request', unitId: 'unit-1', reviewRoundId: 'round-1', reviewAttestationId: 'test-attestation',
  reviewedRevision: R, reviewedReference: { ...ref }, currentReference: { ...ref } };
const registration: LocalSourceRegistration = { id: 'test-only-explicit-registration', reference: { ...ref }, review: identity(review), landing: identity(landing) };
const integrity: Array<Record<string, unknown>> = [];
function check(name: string, expected: string, r = request, registrations = [registration]) {
  const before = { review: hashes(review), landing: hashes(landing) };
  const report = observeLocalLanding(r, registrations);
  const after = { review: hashes(review), landing: hashes(landing) };
  assert.equal(report.reasonCode, expected, JSON.stringify(report));
  assert.deepEqual(after, before, 'all repository files including refs/index must stay byte-identical');
  assert.equal(report.gateAuthority, false); assert.deepEqual(report.actions, []);
  integrity.push({ name, report, before, after }); console.log(`PASS ${name}: ${report.reasonCode}; all repo bytes unchanged`);
  return report;
}
check('separate clone unpublished R invisible', 'commit_unavailable');
check('unregistered source', 'source_unregistered', request, []);
check('duplicate registration ambiguous', 'source_unregistered', request, [registration, registration]);
check('changed snapshot version', 'review_drift', { ...request, currentReference: { ...ref, version: 2 } });
check('changed snapshot base', 'review_drift', { ...request, currentReference: { ...ref, baseRef: 'refs/heads/other' } });
check('attestation required', 'review_binding_missing', { ...request, reviewAttestationId: '' });
check('full commit binding required', 'review_binding_missing', { ...request, reviewedRevision: 'HEAD' });
check('wrong git-dir mapping', 'source_unavailable', request, [{ ...registration, landing: { ...registration.landing, gitDir: review } }]);
const noBase = { ...ref, baseRef: undefined };
check('base cannot be inferred', 'reference_missing', { ...request, reviewedReference: noBase, currentReference: noBase }, [{ ...registration, reference: noBase }]);
const reviewBundle = join(root, 'review.bundle'); git(review, 'bundle', 'create', reviewBundle, 'ticket/T-76');
git(landing, 'fetch', reviewBundle, 'refs/heads/ticket/T-76:refs/heads/exposed-reviewed');
check('published object without merge', 'landing_unconfirmed');
git(landing, 'update-ref', 'refs/heads/master', R);
assert.equal(check('normal human merge ancestry', 'historical_ancestry').outcome, 'confirmed-historical');
const reverted = git(landing, 'commit-tree', baseTree, '-p', R, '-m', 'revert reviewed behavior');
git(landing, 'update-ref', 'refs/heads/master', reverted);
assert.equal(check('revert retains historical landing', 'historical_ancestry').outcome, 'confirmed-historical');
// Test-only concurrent writer: move the throwaway landing ref immediately after
// ancestry inspection. The observer must report drift and perform no mutation.
const realExec = childProcess.execFileSync;
const driftBefore = { review: hashes(review), landing: hashes(landing) };
let injected = false;
childProcess.execFileSync = ((file: string, args: string[], options: object) => {
  const output = realExec(file, args, options);
  if (!injected && args.includes('merge-base') && args.includes(landing)) {
    injected = true;
    realExec('git', ['-C', landing, 'update-ref', 'refs/heads/master', base], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
  return output;
}) as typeof childProcess.execFileSync;
syncBuiltinESMExports();
let driftReport;
try { driftReport = observeLocalLanding(request, [registration]); }
finally { childProcess.execFileSync = realExec; syncBuiltinESMExports(); }
assert.equal(injected, true); assert.equal(driftReport.reasonCode, 'source_drift');
assert.equal(driftReport.outcome, 'unconfirmed'); assert.deepEqual(driftReport.actions, []);
const driftAfter = { review: hashes(review), landing: hashes(landing) };
assert.deepEqual(driftAfter.review, driftBefore.review);
const changedByInjectedWriter = Object.keys(driftBefore.landing).filter(k => driftBefore.landing[k] !== driftAfter.landing[k]);
assert.ok(changedByInjectedWriter.length > 0);
assert.ok(changedByInjectedWriter.every(k => ['.git/refs/heads/master', '.git/logs/refs/heads/master', '.git/logs/HEAD'].includes(k)));
integrity.push({ name: 'controlled concurrent writer; observer stopped', driftReport, driftBefore, driftAfter, changedByInjectedWriter });
console.log('PASS controlled concurrent source movement: source_drift; only injected writer ref/reflog bytes changed');
writeFileSync(join(review, 'file'), 'new revision'); git(review, 'commit', '-am', 'moved after review');
check('moved reviewed branch', 'review_drift');

const prRef = { ...ref, prUrl: 'https://github.com/example/test-only/pull/1' };
const prRequest = { ...request, reviewedReference: prRef, currentReference: { ...prRef } };
const unavailable = observePullRequest(prRequest);
assert.equal(unavailable.reasonCode, 'provider_unavailable'); assert.equal(unavailable.outcome, 'unconfirmed');
assert.equal(unavailable.gateAuthority, false); assert.deepEqual(unavailable.actions, []);
assert.match(unavailable.nextAction, /approve scoped read access/);
const fixture: SyntheticPullRequestFixture = {
  label: 'synthetic-test-only', observedAt: '2026-12-12T00:00:00Z', now: '2026-12-12T00:00:01Z', maxAgeMs: 120_000,
  access: 'allowed', repositoryId: 'test-repo-id', expectedRepositoryId: 'test-repo-id', prUrl: prRef.prUrl,
  baseRef: ref.baseRef, merged: true, mergedAt: '2026-12-11T23:59:00Z', mergeResult: R, baseTip: reverted,
  assumedMergedHead: R, assumedReviewedHeadEventBinding: true, assumedResultReachable: true,
};
const cases: Array<[string, Partial<SyntheticPullRequestFixture>, string]> = [
  ['denied', { access: 'denied' }, 'provider_unavailable'], ['offline', { access: 'offline' }, 'provider_unavailable'],
  ['rate-limited', { access: 'rate-limited' }, 'provider_unavailable'],
  ['wrong immutable repo', { repositoryId: 'other' }, 'source_identity_mismatch'],
  ['wrong PR', { prUrl: 'https://github.com/example/test-only/pull/2' }, 'source_identity_mismatch'],
  ['wrong base', { baseRef: 'refs/heads/wrong' }, 'source_identity_mismatch'],
  ['head changed', { assumedMergedHead: base }, 'reviewed_head_binding_unproven'],
  ['stale', { now: '2026-12-12T01:00:00Z' }, 'stale_source'],
  ['future evidence', { observedAt: '2026-12-13T00:00:00Z' }, 'stale_source'],
  ['closed unmerged', { merged: false }, 'not_merged'],
  ['test merge SHA only', { merged: false, mergedAt: undefined }, 'not_merged'],
  ['queue-only', { merged: false, mergedAt: undefined }, 'not_merged'],
  ['missing merge result', { mergeResult: undefined }, 'merge_result_unconfirmed'],
  ['unreachable result', { assumedResultReachable: false }, 'merge_result_unconfirmed'],
  ['squash binding absent', { assumedReviewedHeadEventBinding: undefined }, 'reviewed_head_binding_unproven'],
  ['rebase binding untrusted', { assumedReviewedHeadEventBinding: false }, 'reviewed_head_binding_unproven'],
];
const syntheticReports = [];
for (const [name, patch, code] of cases) {
  const report = validateSyntheticPullRequestEvidence(prRequest, { ...fixture, ...patch });
  assert.equal(report.reasonCode, code); assert.equal(report.outcome, 'unconfirmed');
  assert.equal(report.evidenceClass, 'synthetic-test-only'); assert.equal(report.gateAuthority, false); assert.deepEqual(report.actions, []);
  syntheticReports.push({ name, report }); console.log(`PASS SYNTHETIC ONLY ${name}: ${code}`);
}
const syntheticPositive = validateSyntheticPullRequestEvidence(prRequest, fixture);
assert.equal(syntheticPositive.outcome, 'synthetic-would-confirm-historical');
assert.notEqual(syntheticPositive.outcome, 'confirmed-historical'); assert.equal(syntheticPositive.evidence.productionProviderProof, false);
assert.equal(observePullRequest(prRequest).outcome, 'unconfirmed', 'synthetic validation never configures a production adapter');
writeFileSync(join(root, 'integrity-and-reports.json'), JSON.stringify({ integrity, unavailable, syntheticReports, syntheticPositive }, null, 2));
console.log(`Observation scenarios passed; retained fixtures and full before/after hashes: ${root}`);
