import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Harness } from './harness.ts';
import type { DeploymentJournal } from './serve-state.ts';
import { GithubDeployment, type GithubDeploymentOptions } from './github-deployment.ts';
import { checkCandidate, importCandidate, LandingConflict, prepareCandidate, publishCandidate, pushLandedMaster } from './landing-git.ts';
import { cleanTarget, commonGitDir, publicationLocked, recoverPublication, targetHead } from './landing-worktree.ts';
import { recordLanding, recordLandingSync, verifyLanding, type Landing } from './landing-queue.ts';

type Options = {
  target: string;
  expectedBootHead?: string;
  source: string;
  syncDestination?: string;
  restart: () => Promise<void>;
  log: (line: string) => void;
  stopping?: () => boolean;
  check?: typeof checkCandidate;
  journal?: DeploymentJournal;
  githubFollower?: Pick<GithubDeploymentOptions, 'verifyMasterCi' | 'bootDeployment'>;
};

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export class Landings {
  private pending?: Promise<void>;
  private ready = false;
  private attemptedSync?: number;
  private readonly h?: Harness;
  private readonly options: Options;
  private readonly bootHead: string;
  private readonly lockPath: string;
  private readonly githubDeployment?: GithubDeployment;

  constructor(h: Harness | undefined, options: Options) {
    this.h = h;
    this.options = options;
    this.bootHead = targetHead(options.target);
    if (options.expectedBootHead && options.expectedBootHead !== this.bootHead) throw new Error('Master changed after serve preflight.');
    this.lockPath = join(commonGitDir(options.target), 'harness-landing.sqlite');
    const journal = options.journal;
    if (options.githubFollower) {
      if (!journal) throw new Error('A Serve deployment journal is required.');
      if (options.syncDestination) throw new Error('GitHub follow and outbound sync cannot run together.');
      if (this.next()) throw new Error('Resolve pending local landings before enabling the GitHub follower.');
      journal.run('INSERT OR IGNORE INTO github_follower (singleton) VALUES (1)');
      this.githubDeployment = new GithubDeployment(journal, {
        ...options, ...options.githubFollower, bootHead: this.bootHead, stopping: options.stopping ?? (() => false),
      });
    } else if (journal?.get('SELECT 1 FROM github_follower')) {
      if (journal.get(`SELECT 1 FROM github_deployments WHERE state IN ('publishing','restart_pending','blocked')`))
        throw new Error('Resolve the unfinished GitHub deployment before restoring local landings.');
      journal.run('DELETE FROM github_follower');
    }
  }

  markServeReady() { this.ready = true; }

  tick(): Promise<void> {
    if (!this.ready) return Promise.resolve();
    this.pending ??= this.run().catch(error => this.options.log(`[landing] ${errorText(error)}`)).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private next() {
    return this.h?.db.get<Landing>(`SELECT * FROM landings
      WHERE state IN ('queued','checking','publishing','restart_pending','restart_failed','blocked')
      ORDER BY CASE WHEN state='queued' THEN 1 ELSE 0 END,id LIMIT 1`);
  }

  private pendingSync() {
    if (!this.options.syncDestination) return;
    return this.h?.db.get<Landing>(`SELECT * FROM landings WHERE state='succeeded'
      AND sync_state IN ('pending','blocked') ORDER BY id LIMIT 1`);
  }

  private async run() {
    if (this.githubDeployment && !this.githubDeployment.due()) return;
    if (!this.githubDeployment && !this.pendingSync() && !this.next()) return;
    // A second serve process or HARNESS_HOME pointing at the same Git common directory
    // shares the SQLite write lock. OS-held locks are released even on abrupt exit.
    const lock = new DatabaseSync(this.lockPath);
    try {
      try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
      catch (error) {
        if ((error as { errcode?: number }).errcode === 5) return;
        throw error;
      }
      if (this.githubDeployment) {
        await this.githubDeployment.tick();
        return;
      }
      const sync = this.pendingSync();
      if (sync) {
        await this.syncMaster(sync);
        return;
      }
      const row = this.next();
      if (row && row.state !== 'blocked') await this.process(row);
    } finally { lock.close(); }
  }

  private async syncMaster(row: Landing) {
    // Leave a blocked entry in place until an operator reconciles refs and restarts.
    if (this.attemptedSync === row.id || this.options.stopping?.()) return;
    this.attemptedSync = row.id;
    let scratch: string | undefined;
    try {
      const { target, syncDestination } = this.options;
      const candidate = row.candidate_id!;
      if (syncDestination !== row.sync_destination) throw new Error('The configured GitHub destination changed.');
      cleanTarget(target, this.bootHead);
      scratch = mkdtempSync(join(tmpdir(), 'harness-landing-sync-'));
      const observed = await pushLandedMaster(target, scratch, syncDestination, row.base_id, candidate, this.bootHead);
      recordLandingSync(this.h!, row, 'succeeded', `GitHub master confirmed at ${observed}.`);
    } catch (error) {
      recordLandingSync(this.h!, row, 'blocked', `GitHub master sync paused. ${errorText(error)} Restart serve after reconciliation to retry.`);
    } finally {
      if (scratch) {
        try { rmSync(scratch, { recursive: true, force: true }); }
        catch (error) { this.options.log(`[landing ${row.id}] Could not remove the sync checkout: ${errorText(error)}`); }
      }
    }
  }

  private async process(row: Landing) {
    const { target, restart } = this.options;
    if (row.state === 'checking') {
      recordLanding(this.h!, row, 'failed', 'The host stopped during isolated checks. Master was not published. Request again to rerun the checks.');
      return;
    }
    if (row.state === 'publishing') {
      this.settlePublication(row);
      return;
    }
    if (row.state === 'restart_pending' || row.state === 'restart_failed') {
      try { cleanTarget(target, row.candidate_id!); }
      catch (error) {
        recordLanding(this.h!, row, 'blocked', `Published checkout drifted before restart confirmation. ${errorText(error)}`);
        return;
      }
      if (this.bootHead === row.candidate_id) {
        recordLanding(this.h!, row, 'succeeded', `Serve is listening on published commit ${row.candidate_id}.`, {
          syncDestination: this.options.syncDestination,
        });
      } else if (row.state === 'restart_pending') {
        try { await restart(); }
        catch (error) {
          this.options.log(`[landing] Restart handoff failed: ${errorText(error)}`);
          recordLanding(this.h!, row, 'restart_failed', `Commit ${row.candidate_id} published. Restart handoff failed.\n${errorText(error)}`);
        }
      }
      return;
    }
    await this.checkAndPublish(row);
  }

  private async checkAndPublish(row: Landing) {
    const { target, source, log, check = checkCandidate } = this.options;
    const master = this.bootHead;
    let original: ReturnType<typeof verifyLanding>;
    try {
      original = verifyLanding(this.h!, row);
      cleanTarget(target, master);
      if (original && master !== row.base_id) throw new Error('Target master moved from the expected HEAD of the asserted rebase.');
    } catch (error) {
      recordLanding(this.h!, row, 'failed', errorText(error));
      return;
    }
    recordLanding(this.h!, row, 'checking', 'Preparing and checking the landing in a disposable checkout.');
    row = { ...row, state: 'checking' };
    let scratch: string | undefined;
    try {
      scratch = mkdtempSync(join(tmpdir(), 'harness-landing-'));
      const { candidate, candidateDir, rebaseMethod, merge } = await prepareCandidate(source, target, scratch, row, master, original);
      await check(candidateDir, scratch, line => log(`[landing ${row.id}] ${line}`));
      verifyLanding(this.h!, row);
      cleanTarget(target, master);
      await importCandidate(target, candidateDir, candidate);
      // Commit the journal before touching the shared index or worktree. Keep the
      // reviewer-round recheck and ref publication under one host DB write lock.
      this.h!.db.tx(() => {
        if (this.options.stopping?.()) throw new Error('Serve is already stopping. Request the landing again after restart.');
        verifyLanding(this.h!, row);
        cleanTarget(target, master);
        if (original && rebaseMethod) this.h!.emit({
          type: 'landing.rebase_verified', entity: ['landing', row.id], explicitOnly: true,
          summary: `Landing ${row.id} carries the original approval across a verified conflict-free rebase`,
          payload: { assertion: row.rebase_assertion_id, approval: row.approval_event_id,
            review_event_id: row.review_event_id, reviewer_id: row.reviewer_id, original, method: rebaseMethod,
            ref: 'refs/heads/master', commit: row.commit_id, base: row.base_id, tree: row.tree_id },
        });
        if (merge) this.h!.emit({
          type: 'landing.merge_verified', entity: ['landing', row.id], explicitOnly: true,
          summary: `Landing ${row.id} passed checks on clean merge ${merge.commit}`,
          payload: { approval: row.approval_event_id, review_event_id: row.review_event_id, reviewer_id: row.reviewer_id,
            reviewed: { commit: row.commit_id, base: row.review_base_id ?? row.base_id, tree: row.tree_id },
            merge: { ...merge, base: master } },
        });
        recordLanding(this.h!, row, 'publishing', 'Checks passed. Publishing the checked commit.', { candidate, publicationBase: master });
      });
      row = { ...row, state: 'publishing', candidate_id: candidate, review_base_id: row.review_base_id ?? row.base_id, base_id: master };
      this.h!.db.tx(() => {
        verifyLanding(this.h!, row);
        publishCandidate(target, row, candidate);
      });
      this.settlePublication(row);
    } catch (error) {
      if (row.state === 'publishing') this.settlePublication(row, errorText(error));
      else recordLanding(this.h!, row, 'failed', errorText(error), { notifyAssignee: error instanceof LandingConflict });
    } finally {
      if (scratch) {
        try { rmSync(scratch, { recursive: true, force: true }); }
        catch (error) { log(`[landing ${row.id}] Could not remove disposable checkout ${scratch}: ${errorText(error)}`); }
      }
    }
  }

  private settlePublication(row: Landing, problem = 'Publication interrupted.') {
    let outcome;
    try {
      // A child holding Git's prepared lock can briefly outlive its host.
      if (publicationLocked(this.options.target)) return;
      outcome = recoverPublication(this.options.target, row);
    }
    catch (error) {
      recordLanding(this.h!, row, 'blocked', `${problem}\n${errorText(error)}`);
      return;
    }
    if (outcome === 'published') {
      recordLanding(this.h!, row, 'restart_pending', `Published commit ${row.candidate_id}. Awaiting serve restart.`);
    } else {
      recordLanding(this.h!, row, 'failed', `${problem}\nMaster and tracked files are at ${row.base_id}.`);
    }
  }
}
