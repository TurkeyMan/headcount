import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeploymentJournal } from './serve-state.ts';
import type { GithubMasterCiResult } from './github-master-ci.ts';
import { githubMasterTip, importGithubMaster, publishMaster } from './landing-git.ts';
import { cleanTarget, publicationLocked, recoverPublication } from './landing-worktree.ts';

type Deployment = { id: number; base_id: string; candidate_id: string; state: 'publishing' | 'restart_pending' | 'blocked' };

export type GithubDeploymentOptions = {
  target: string;
  source: string;
  bootHead: string;
  bootDeployment?: number;
  verifyMasterCi: (sha: string) => Promise<GithubMasterCiResult>;
  stopping: () => boolean;
  restart: () => Promise<void>;
  log: (line: string) => void;
};

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

export class GithubDeployment {
  private nextPoll = 0;
  private lastMessage?: string;
  private readonly journal: DeploymentJournal;
  private readonly options: GithubDeploymentOptions;

  constructor(journal: DeploymentJournal, options: GithubDeploymentOptions) {
    this.journal = journal;
    this.options = options;
  }

  due() { return Date.now() >= this.nextPoll; }

  async tick() {
    if (this.options.stopping()) return;
    try {
      const row = this.journal.get<Deployment>(`SELECT * FROM github_deployments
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
    if (this.journal.run('UPDATE github_deployments SET state=?,detail=? WHERE id=? AND state=?',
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
      this.transition(row, 'succeeded', `Serve is listening on deployment ${row.id} at ${row.candidate_id}.`);
      return;
    }
    await restart();
  }

  private async poll() {
    const { bootHead: base, target, source, verifyMasterCi, stopping } = this.options;
    cleanTarget(target, base);
    const scratch = mkdtempSync(join(tmpdir(), 'harness-github-master-'));
    try {
      const candidate = await githubMasterTip(scratch, source);
      if (candidate === base || stopping()) return;
      await importGithubMaster(target, scratch, source, base, candidate);
      if (stopping()) return;
      const ci = await verifyMasterCi(candidate);
      if (stopping()) return;
      if (ci.status !== 'passed') {
        this.report(`${candidate} held by CI (${ci.status}): ${ci.reason}`);
        return;
      }
      if (ci.sha !== candidate || !Number.isSafeInteger(ci.runId) || ci.runId < 1 ||
        !Number.isSafeInteger(ci.attempt) || ci.attempt < 1) throw new Error('CI evidence does not match the deployment.');
      if (await githubMasterTip(scratch, source) !== candidate || stopping()) return;
      cleanTarget(target, base);
      const id = this.journal.insert(`INSERT INTO github_deployments (base_id,candidate_id,run_id,run_attempt,state,detail)
        VALUES (?,?,?,?,'publishing','Exact GitHub CI passed. Applying fast-forward.')`, base, candidate, ci.runId, ci.attempt);
      const row = { id, base_id: base, candidate_id: candidate, state: 'publishing' } as const;
      try { publishMaster(target, `Harness GitHub deployment ${id}`, base, candidate); }
      catch (error) { this.report(describe(error)); }
      await this.finish(row);
    } finally {
      try { rmSync(scratch, { recursive: true, force: true }); }
      catch (error) { this.report(`Could not remove the disposable checkout: ${describe(error)}`); }
    }
  }
}
