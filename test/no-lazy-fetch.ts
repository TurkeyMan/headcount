import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { observeLocalLanding, type ObservationRequest, type RepositoryIdentity } from '../src/landing-observation.ts';
import { auditFinalisation } from '../src/finalisation.ts';
import { readGit } from '../src/git-inspection.ts';

const root = mkdtempSync(resolve('..', 'test-no-fetch-'));
// Automatic maintenance runs in the background and would write its lock file between two byte-for-byte snapshots.
const git = (repo: string, ...args: string[]) => execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', repo, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
function identity(repo: string): RepositoryIdentity {
  return { root: realpathSync.native(repo), gitDir: realpathSync.native(git(repo, 'rev-parse', '--absolute-git-dir')),
    commonDir: realpathSync.native(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')) };
}
function hashes(repo: string): Record<string, string> {
  const output: Record<string, string> = {};
  function visit(dir: string, prefix: string) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name), key = `${prefix}${e.name}`;
      if (e.isDirectory()) visit(p, `${key}/`);
      else output[key] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  }
  visit(repo, ''); return Object.fromEntries(Object.entries(output).sort());
}
const provider = join(root, 'provider'), protectedPath = join(root, 'protected'); mkdirSync(provider); mkdirSync(protectedPath);
git(provider, 'init', '-b', 'master'); git(provider, 'config', 'user.name', 'Fixture'); git(provider, 'config', 'user.email', 'fixture@example.invalid');
writeFileSync(join(provider, 'file'), 'base'); git(provider, 'add', '.'); git(provider, 'commit', '-m', 'base');
const bundle = join(root, 'base.bundle'); git(provider, 'bundle', 'create', bundle, 'master');
git(provider, 'checkout', '-b', 'ticket/T-76'); writeFileSync(join(provider, 'file'), 'reviewed'); git(provider, 'commit', '-am', 'R only in provider');
const R = git(provider, 'rev-parse', 'HEAD');
const reports: unknown[] = [];
for (const mode of ['promisor-config', 'partial-clone-extension', 'promisor-pack-marker', 'stale-false-promisor']) {
  const landing = join(root, mode); git(root, 'clone', bundle, landing);
  // A real local-file source contains missing R. No network URLs/credentials are used.
  git(landing, 'config', 'remote.origin.url', `file:///${provider.replaceAll('\\', '/').replace(/^\//, '')}`);
  if (mode === 'promisor-config' || mode === 'stale-false-promisor') git(landing, 'config', 'remote.origin.promisor', mode === 'promisor-config' ? 'true' : 'false');
  else if (mode === 'partial-clone-extension') {
    git(landing, 'config', 'core.repositoryFormatVersion', '1'); git(landing, 'config', 'extensions.partialClone', 'origin');
  } else { writeFileSync(join(landing, '.git/objects/pack/test.promisor'), ''); }
  const ref = { id: 1, version: 1, ticketId: 'T-76', localPath: provider, branch: 'refs/heads/ticket/T-76', baseRef: 'refs/heads/master' };
  const request: ObservationRequest = { requestId: `trace-${mode}`, unitId: 'unit', reviewRoundId: 'test-round', reviewAttestationId: 'test-only-attestation',
    reviewedRevision: R, reviewedReference: ref, currentReference: { ...ref } };
  const registration = { id: 'test-only', reference: ref, review: identity(provider), landing: identity(landing) };
  const tracePath = join(root, `${mode}.trace.jsonl`);
  const before = { landing: hashes(landing), provider: hashes(provider) };
  const oldTrace = process.env.GIT_TRACE2_EVENT, oldNoFetch = process.env.GIT_NO_LAZY_FETCH;
  process.env.GIT_TRACE2_EVENT = tracePath;
  process.env.GIT_NO_LAZY_FETCH = '0'; // inspector must override inherited permissive setting
  let observation, audit;
  try {
    observation = observeLocalLanding(request, [registration]);
    audit = auditFinalisation({ ticket: 'T-76', owner: '@fixture', repository: landing, reviewedRevision: R,
      protectedPaths: [protectedPath], artifacts: [{ path: landing, kind: 'repository', owner: 'T-76' }], processes: [] });
    // Defense in depth: directly exercise missing-object inspection even if a guard were bypassed.
    assert.throws(() => readGit(landing, 'rev-parse', '--verify', `${R}^{commit}`));
  } finally {
    if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = oldTrace;
    if (oldNoFetch === undefined) delete process.env.GIT_NO_LAZY_FETCH; else process.env.GIT_NO_LAZY_FETCH = oldNoFetch;
  }
  const after = { landing: hashes(landing), provider: hashes(provider) };
  assert.deepEqual(after, before);
  assert.equal(observation.outcome, 'unconfirmed'); assert.equal(observation.reasonCode, 'source_unavailable');
  assert.match(String(observation.evidence.diagnostic), /promisor|partial-clone/);
  assert.ok(audit.blockers.some(s => /promisor|partial-clone/.test(s)));
  assert.equal(audit.artifacts[0]!.disposition, 'stop');
  const trace = readFileSync(tracePath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(trace.some(e => e.event === 'start'), 'trace must contain actual Git executions');
  assert.ok(trace.filter(e => e.event === 'start').every(e => e.argv.includes('--no-lazy-fetch')), 'every inspection is guarded');
  assert.deepEqual(trace.filter(e => e.event === 'child_start'), [], 'no fetch or transport child may start');
  assert.ok(!trace.some(e => e.event === 'cmd_name' && /fetch|remote|upload-pack|receive-pack/.test(e.name)), 'no fetch/transport command');
  reports.push({ mode, observation, audit, tracePath, before, after });
  console.log(`PASS ${mode}: rejected, missing-object lookup guarded; trace has no fetch/transport child; all repo bytes unchanged`);
}
writeFileSync(join(root, 'integrity-and-reports.json'), JSON.stringify(reports, null, 2));
console.log(`No-fetch trace regressions passed; retained fixtures: ${root}`);
