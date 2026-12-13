import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { auditFinalisation, type FinalisationManifest } from '../src/finalisation.ts';

// Retain fixtures for inspection; no deletion even in the test runner.
const root = mkdtempSync(resolve('..', 'test-finalisation-'));
function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
let count = 0;
function fixture() {
  const repo = join(root, `repo-${++count}`), protectedPath = join(root, `protected-${count}`);
  mkdirSync(repo); mkdirSync(protectedPath);
  git(repo, 'init', '-b', 'master');
  git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'file'), 'base'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
  git(repo, 'checkout', '-b', 'ticket/T-76');
  writeFileSync(join(repo, 'file'), 'reviewed'); git(repo, 'commit', '-am', 'reviewed');
  const reviewed = git(repo, 'rev-parse', 'HEAD');
  // Equivalent to a human fast-forward merge, using refs in a throwaway repository.
  git(repo, 'update-ref', 'refs/heads/master', reviewed);
  const manifest: FinalisationManifest = { ticket: 'T-76', owner: '@owner', repository: repo, reviewedRevision: reviewed,
    protectedPaths: [protectedPath], artifacts: [{ path: repo, kind: 'repository', owner: 'T-76' }], processes: [] };
  return { repo, manifest, reviewed };
}
function isolatedFixture() {
  const f = fixture();
  const artifact = join(root, `isolated-${count}`), bundle = join(root, `isolated-${count}.bundle`);
  git(f.repo, 'bundle', 'create', bundle, 'ticket/T-76'); mkdirSync(artifact);
  git(artifact, 'init', '-b', 'ticket/T-76');
  git(artifact, 'fetch', '--update-head-ok', bundle, 'refs/heads/ticket/T-76:refs/heads/ticket/T-76');
  git(artifact, 'reset', '--hard', 'ticket/T-76');
  f.manifest.artifacts[0]!.path = artifact;
  return { ...f, artifact };
}
const row = (m: FinalisationManifest) => auditFinalisation(m).artifacts[0]!;
const stops = (m: FinalisationManifest, pattern: RegExp) => assert.match(row(m).reasons.join('\n'), pattern);

{
  const { repo, manifest } = fixture();
  // Only a ticket branch is an isolated candidate; master also living here needs a decision.
  stops(manifest, /additional local branches/);
  const index = readFileSync(join(repo, '.git/index'));
  const refs = git(repo, 'show-ref');
  const report = auditFinalisation(manifest);
  assert.equal(report.observation.historicalLanding, true);
  assert.equal(report.observation.actor, 'audit-command');
  assert.equal(report.finalised, false); assert.deepEqual(report.actions, []);
  assert.deepEqual(readFileSync(join(repo, '.git/index')), index); assert.equal(git(repo, 'show-ref'), refs);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.match(report.blockers.join(), /execution not approved/);
  const bundle = join(root, 'candidate.bundle'), isolated = join(root, 'isolated');
  git(repo, 'bundle', 'create', bundle, 'ticket/T-76'); mkdirSync(isolated);
  git(isolated, 'init', '-b', 'ticket/T-76');
  git(isolated, 'fetch', '--update-head-ok', bundle, 'refs/heads/ticket/T-76:refs/heads/ticket/T-76');
  git(isolated, 'reset', '--hard', 'ticket/T-76');
  manifest.artifacts[0]!.path = isolated;
  assert.equal(row(manifest).disposition, 'candidate-for-reviewed-plan');
  assert.deepEqual(auditFinalisation(manifest).actions, []);
}
{
  const { repo, manifest } = fixture();
  writeFileSync(join(repo, 'file'), 'dirty'); stops(manifest, /dirty/);
  git(repo, 'stash', 'push'); stops(manifest, /stashed/);
}
{
  const { repo, manifest } = fixture();
  writeFileSync(join(repo, 'untracked'), 'keep'); stops(manifest, /untracked/);
}
{
  const { repo, manifest } = fixture();
  writeFileSync(join(repo, '.git/info/exclude'), 'ignored\n'); writeFileSync(join(repo, 'ignored'), 'keep');
  stops(manifest, /ignored/);
}
{
  const { repo, manifest } = fixture();
  git(repo, 'update-ref', 'refs/heads/master', 'HEAD^');
  assert.equal(auditFinalisation(manifest).observation.historicalLanding, false);
  assert.match(auditFinalisation(manifest).blockers.join(), /not an ancestor/);
  // A new commit with identical bytes is still ambiguous (squash/rebase).
  git(repo, 'checkout', 'master'); writeFileSync(join(repo, 'file'), 'reviewed'); git(repo, 'commit', '-am', 'squash');
  assert.equal(auditFinalisation(manifest).observation.historicalLanding, false);
}
{
  const { repo, manifest, reviewed } = fixture();
  git(repo, 'checkout', 'master'); git(repo, 'revert', '--no-edit', reviewed); git(repo, 'checkout', 'ticket/T-76');
  const report = auditFinalisation(manifest);
  assert.equal(report.observation.historicalLanding, true, 'reverts do not undo historical landing');
  assert.match(report.observation.meaning, /current content, reverts.*not established/);
  writeFileSync(join(repo, 'file'), 'new'); git(repo, 'commit', '-am', 'after review');
  stops(manifest, /tip differs/);
}
{
  const { manifest, repo } = fixture();
  delete manifest.reviewedRevision;
  assert.match(auditFinalisation(manifest).blockers.join(), /no full reviewed/);
  manifest.protectedPaths.push(repo); stops(manifest, /protected path overlap/);
  manifest.artifacts[0]!.owner = 'T-73'; stops(manifest, /ownership/);
  manifest.artifacts[0]!.path = join(repo, 'missing'); stops(manifest, /unavailable/);
}
{
  const { manifest, repo } = fixture();
  git(repo, 'worktree', 'add', '--detach', join(root, 'other-worktree'));
  stops(manifest, /additional worktrees/);
  writeFileSync(join(repo, '.git/info/grafts'), '');
  assert.match(auditFinalisation(manifest).blockers.join(), /grafts present/);
}
{
  const { manifest } = fixture();
  manifest.artifacts[0]!.kind = 'evidence'; stops(manifest, /retained evidence/);
  manifest.processes.push({ pid: 1234, createdAt: 'fixture', owner: 'T-76' });
  assert.match(auditFinalisation(manifest).blockers.join(), /creation-time verification/);
  assert.throws(() => auditFinalisation({ ...manifest, protectedPaths: [] }), /Invalid manifest/);
  assert.throws(() => auditFinalisation({ ...manifest, ticket: 'T-76; anything' }), /Invalid manifest/);
}
{
  const { manifest, repo, reviewed } = fixture();
  writeFileSync(join(repo, '.git/shallow'), `${reviewed}\n`);
  assert.match(auditFinalisation(manifest).blockers.join(), /shallow history/);
}
{
  const { manifest, repo } = fixture();
  git(repo, 'replace', 'HEAD', 'HEAD^');
  assert.match(auditFinalisation(manifest).blockers.join(), /replace refs/);
}
for (const flag of ['--assume-unchanged', '--skip-worktree']) {
  const { manifest, artifact } = isolatedFixture();
  assert.equal(row(manifest).disposition, 'candidate-for-reviewed-plan');
  git(artifact, 'update-index', flag, 'file');
  writeFileSync(join(artifact, 'file'), 'UNCOMMITTED LOCAL WORK');
  assert.equal(git(artifact, '--no-optional-locks', 'status', '--porcelain'), '', 'status hides dirty bytes');
  const index = readFileSync(join(artifact, '.git/index')), refs = git(artifact, 'show-ref');
  const report = row(manifest);
  assert.equal(report.evidence.status, '');
  assert.equal(report.disposition, 'stop'); assert.match(report.reasons.join(), /index flags may hide work/);
  assert.deepEqual(readFileSync(join(artifact, '.git/index')), index, 'audit must not clear/refresh flags');
  assert.equal(git(artifact, 'show-ref'), refs);
  assert.equal(readFileSync(join(artifact, 'file'), 'utf8'), 'UNCOMMITTED LOCAL WORK');
  console.log(`PASS ${flag}: hidden dirty bytes stopped; refs/index/bytes unchanged (${artifact})`);
}
for (const state of ['sparse-checkout', 'index.sparse', 'special-index']) {
  const { manifest, artifact } = isolatedFixture();
  assert.equal(row(manifest).disposition, 'candidate-for-reviewed-plan');
  if (state === 'sparse-checkout') git(artifact, 'sparse-checkout', 'set', '--no-cone', 'file');
  else if (state === 'index.sparse') git(artifact, 'config', 'index.sparse', 'true');
  else git(artifact, 'update-index', '--add', '--cacheinfo', `160000,${manifest.reviewedRevision},nested-repository`);
  const index = readFileSync(join(artifact, '.git/index')), refs = git(artifact, 'show-ref');
  const report = row(manifest);
  assert.equal(report.disposition, 'stop');
  assert.match(report.reasons.join(), /sparse|special index/);
  assert.deepEqual(readFileSync(join(artifact, '.git/index')), index);
  assert.equal(git(artifact, 'show-ref'), refs);
  console.log(`PASS ${state}: stopped; refs/index unchanged (${artifact})`);
}
console.log(`Finalisation audit scenarios passed; retained fixtures: ${root}`);
