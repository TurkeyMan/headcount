// Cross-process restart control: CLI/web/MCP request it, the sole host consumes it.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { CompanyContext, DEFAULT_COMPANY } from './company.ts';
import { HarnessError } from './harness.ts';
import type { Harness } from './harness.ts';

export const restartFile = DEFAULT_COMPANY.hostRestartPath;
export function hostState(context: CompanyContext = DEFAULT_COMPANY): {
  pid: number; at: string; clean?: boolean; restartable?: boolean; worktreeProjects?: string[];
} | null {
  try {
    const s = JSON.parse(readFileSync(context.hostAlivePath, 'utf8'));
    return !s.clean && Date.now() - Date.parse(s.at) < 15_000 ? s : null;
  } catch { return null; }
}

/** Approve the package update the GitHub follower is holding. Serve stages it and restarts itself into it. */
export function requestDeploy(h: Harness, by: number, commit?: string, dryRun = true) {
  if (!h.db.get('SELECT 1 FROM github_follower')) throw new HarnessError('This Serve does not deploy from GitHub.');
  const row = h.db.get<{ lock_id: string; candidate_id: string; changes: string; requested_by: number | null; failure: string | null }>('SELECT * FROM github_package_updates');
  if (!row) return { dry_run: dryRun, waiting: null, note: 'No package update is waiting. Source-only merges deploy by themselves once CI passes.' };
  if (!dryRun) {
    const state = hostState(h.context);
    if (!state?.restartable) throw new HarnessError('No restart-capable host is running. Start harness serve first.');
    if (commit !== row.candidate_id) throw new HarnessError(`The waiting update is commit ${row.candidate_id}. Review it with dry_run, then pass that full commit.`);
    if (h.db.run('UPDATE github_package_updates SET requested_by=?,failure=NULL,announced=0 WHERE lock_id=? AND candidate_id=?',
      by, row.lock_id, row.candidate_id).changes !== 1) throw new HarnessError('The waiting update changed. Review it again.');
  }
  return { dry_run: dryRun, waiting: { commit: row.candidate_id, packages: JSON.parse(row.changes) }, last_failure: row.failure,
    already_approved: !!row.requested_by, restart: requestRestart(h, by, true), requested: !dryRun };
}

export function requestRestart(h: Harness, by: number, dryRun = true) {
  const state = hostState(h.context);
  const restartFile = h.context.hostRestartPath;
  const sessions = h.db.all<{ id: number; handle: string; runtime: string | null; status: string }>(
    `SELECT x.id,s.handle,x.runtime,x.status FROM sessions x JOIN staff s ON s.id=x.staff_id WHERE x.status IN ('running','queued') ORDER BY x.id`);
  if (!dryRun) {
    if (!state?.restartable) throw new HarnessError('No restart-capable host is running. Start harness serve or daemon first.');
    const temporary = `${restartFile}.${randomUUID()}`;
    writeFileSync(temporary, JSON.stringify({ pid: state.pid, by, at: new Date().toISOString() }));
    renameSync(temporary, restartFile);
  }
  return { dry_run: dryRun, host: state, interrupted: sessions.filter(s => s.status === 'running'), queued: sessions.filter(s => s.status === 'queued'), requested: !dryRun };
}
