import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Harness } from './harness.ts';
import type { GithubMasterCiResult } from './github-master-ci.ts';
import { githubMasterTip, importGithubMaster, publishMaster } from './landing-git.ts';
import { cleanTarget, localGit, publicationLocked, recoverPublication } from './landing-worktree.ts';
import { packageChanges, stageUpdate, type ServeUpdate } from './serve-update.ts';

type PackageUpdate = { lock_id: string; candidate_id: string; changes: string; requested_by: number | null; failure: string | null; announced: number };
type Deployment = { id: number; base_id: string; candidate_id: string; state: 'publishing' | 'restart_pending' | 'blocked' };

export type GithubDeploymentOptions = {
  target: string;
  source: string;
  bootHead: string;
  bootDeployment?: number;
  verifyMasterCi: (sha: string) => Promise<GithubMasterCiResult>;
  stopping: () => boolean;
  restart: (update?: ServeUpdate) => Promise<void>;
  alert?: (type: string, summary: string, urgent: boolean) => void;
  log: (line: string) => void;
};

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

export class GithubDeployment {
  private nextPoll = 0;
  private lastMessage?: string;
  private readonly h: Harness;
  private readonly options: GithubDeploymentOptions;

  constructor(h: Harness, options: GithubDeploymentOptions) {
    this.h = h;
    this.options = options;
  }

  due() { return Date.now() >= this.nextPoll; }

  async tick() {
    if (this.options.stopping()) return;
    try {
      const row = this.h.db.get<Deployment>(`SELECT * FROM github_deployments
        WHERE state IN ('publishing','restart_pending','blocked')`);
      if (row) await this.finish(row);
      else await this.poll();
    } finally {
      this.nextPoll = Date.now() + 30_000;
    }
  }

  private report(message: string) {
    if (message !== this.lastMessage) this.options.log(`[github deployment] ${message}`);
    this.lastMessage = message;
  }

  private transition(row: Deployment, state: 'restart_pending' | 'succeeded' | 'rolled_back' | 'blocked', detail: string) {
    if (this.h.db.run('UPDATE github_deployments SET state=?,detail=? WHERE id=? AND state=?',
      state, detail, row.id, row.state).changes !== 1) throw new Error('Deployment journal changed unexpectedly.');
    this.report(detail);
  }

  private async finish(row: Deployment) {
    const { target, bootHead, bootDeployment, restart } = this.options;
    if (row.state === 'blocked') {
      this.report(`Deployment ${row.id} requires operator recovery.`);
      return;
    }
    if (row.state === 'publishing') {
      if (publicationLocked(target)) return;
      let published;
      try { published = recoverPublication(target, row) === 'published'; }
      catch (error) { this.transition(row, 'blocked', describe(error)); return; }
      if (!published) {
        this.transition(row, 'rolled_back', `Deployment ${row.id} recovered at ${row.base_id}.`);
        return;
      }
      this.transition(row, 'restart_pending', `Deployment ${row.id} applied ${row.candidate_id}. Awaiting Serve restart.`);
      row = { ...row, state: 'restart_pending' };
    }
    try { cleanTarget(target, row.candidate_id); }
    catch (error) { this.transition(row, 'blocked', describe(error)); return; }
    if (bootHead === row.candidate_id) {
      if (bootDeployment !== row.id) throw new Error('Serve boot was not bound to the pending GitHub deployment.');
      this.h.db.run('DELETE FROM github_package_updates');   // a newer lock is announced by the next poll
      this.transition(row, 'succeeded', `Serve is listening on deployment ${row.id} at ${row.candidate_id}.`);
      return;
    }
    await restart();
  }

  /** Package updates wait for a manager: whether this lock is approved. Announces each new wait or failure once. */
  private packagesApproved(base: string, candidate: string, lock: string) {
    const { target, alert } = this.options, { db } = this.h;
    const lockAt = (commit: string) => JSON.parse(localGit(target, 'show', `${commit}:package-lock.json`));
    db.tx(() => {
      db.run('DELETE FROM github_package_updates WHERE lock_id<>?', lock);
      db.run(`INSERT INTO github_package_updates (lock_id,candidate_id,changes) VALUES (?,?,?)
        ON CONFLICT (lock_id) DO UPDATE SET candidate_id=excluded.candidate_id,changes=excluded.changes`,
      lock, candidate, JSON.stringify(packageChanges(lockAt(base), lockAt(candidate))));
    });
    const row = db.get<PackageUpdate>('SELECT * FROM github_package_updates WHERE lock_id=?', lock)!;
    if (row.requested_by) return true;
    const changes = JSON.parse(row.changes) as string[];
    const summary = (row.failure ? `Package update failed; Serve is running the previous version. ${row.failure}` : 'Master needs a package update.')
      + ` ${changes.slice(0, 5).join(', ')}${changes.length > 5 ? ` and ${changes.length - 5} more` : ''}. Deploy it with host_deploy (commit ${candidate}).`;
    this.report(summary);
    if (!row.announced) {
      alert?.(row.failure ? 'host.deploy_failed' : 'host.deploy_waiting', summary, !!row.failure);
      db.run('UPDATE github_package_updates SET announced=1 WHERE lock_id=?', lock);
    }
    return false;
  }

  private packagesFailed(lock: string, error: unknown) {
    this.h.db.run('UPDATE github_package_updates SET requested_by=NULL,failure=?,announced=0 WHERE lock_id=?', describe(error), lock);
    this.report(`Package update failed: ${describe(error)}`);
  }

  private async poll() {
    const { bootHead: base, target, source, verifyMasterCi, stopping } = this.options;
    cleanTarget(target, base);
    const scratch = mkdtempSync(join(tmpdir(), 'harness-github-master-'));
    try {
      const candidate = await githubMasterTip(scratch, source);
      if (candidate === base || stopping()) return;
      const lock = await importGithubMaster(target, scratch, source, base, candidate);
      if (!lock) this.h.db.run('DELETE FROM github_package_updates');
      if (stopping()) return;
      const ci = await verifyMasterCi(candidate);
      if (stopping()) return;
      if (ci.status !== 'passed') {
        this.report(`${candidate} held by CI (${ci.status}): ${ci.reason}`);
        return;
      }
      if (ci.sha !== candidate || !Number.isSafeInteger(ci.runId) || ci.runId < 1 ||
        !Number.isSafeInteger(ci.attempt) || ci.attempt < 1) throw new Error('CI evidence does not match the deployment.');
      let stage: string | undefined;
      if (lock) {
        if (!this.packagesApproved(base, candidate, lock)) return;
        this.report(`Installing and verifying the packages of ${candidate}. Serve keeps running.`);
        try { stage = await stageUpdate(target, candidate); }
        catch (error) { this.packagesFailed(lock, error); return; }
      }
      if (await githubMasterTip(scratch, source) !== candidate || stopping()) return;
      cleanTarget(target, base);
      const id = this.h.db.insert(`INSERT INTO github_deployments (base_id,candidate_id,run_id,run_attempt,state,detail)
        VALUES (?,?,?,?,'publishing','Exact GitHub CI passed. Applying ${stage ? 'source and packages' : 'fast-forward'}.')`, base, candidate, ci.runId, ci.attempt);
      const row = { id, base_id: base, candidate_id: candidate, state: 'publishing' } as const;
      if (stage && lock) {
        // The waiter applies this once Serve has exited. Until then the checkout is untouched.
        try { await this.options.restart({ id, base, candidate, checkout: target, home: this.h.context.home, stage }); }
        catch (error) {
          if (stopping()) return;   // startup recovery settles the journal row
          this.transition(row, 'rolled_back', `Deployment ${id} did not start: ${describe(error)}`);
          this.packagesFailed(lock, error);
        }
        return;
      }
      try { publishMaster(target, `Harness GitHub deployment ${id}`, base, candidate); }
      catch (error) { this.report(describe(error)); }
      await this.finish(row);
    } finally {
      try { rmSync(scratch, { recursive: true, force: true }); }
      catch (error) { this.report(`Could not remove the disposable checkout: ${describe(error)}`); }
    }
  }
}
