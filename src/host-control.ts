// Cross-process restart control: CLI/web/MCP request it, the sole host consumes it.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { CompanyContext, DEFAULT_COMPANY } from './company.ts';
import { HarnessError } from './harness.ts';
import type { Harness } from './harness.ts';

export const restartFile = DEFAULT_COMPANY.hostRestartPath;
export function hostState(context: CompanyContext = DEFAULT_COMPANY): {
  pid: number; at: string; clean?: boolean; restartable?: boolean; worktreeProjects?: string[]; serveCompany?: string;
} | null {
  try {
    const s = JSON.parse(readFileSync(context.hostAlivePath, 'utf8'));
    return !s.clean && Date.now() - Date.parse(s.at) < 15_000 ? s : null;
  } catch { return null; }
}

export function restartPlan(h: Harness) {
  const sessions = h.db.all<{ id: number; handle: string; runtime: string | null; status: string }>(
    `SELECT x.id,s.handle,x.runtime,x.status FROM sessions x JOIN staff s ON s.id=x.staff_id WHERE x.status IN ('running','queued') ORDER BY x.id`);
  return { interrupted: sessions.filter(s => s.status === 'running'), queued: sessions.filter(s => s.status === 'queued') };
}

export function requestRestart(h: Harness, by: number, dryRun = true) {
  const state = hostState(h.context);
  const restartFile = h.context.hostRestartPath;
  if (!dryRun) {
    // A company scheduled inside another company's Serve cannot restart that Serve; its operators request it there.
    if (state?.serveCompany === 'Serve') throw new HarnessError('Restart Serve from Account settings.');
    if (state?.serveCompany) throw new HarnessError(`This company runs inside the ${state.serveCompany} Serve, which controls restarts. Request the restart from ${state.serveCompany}.`);
    if (!state?.restartable) throw new HarnessError('No restart-capable host is running. Start harness serve or daemon first.');
    const temporary = `${restartFile}.${randomUUID()}`;
    writeFileSync(temporary, JSON.stringify({ pid: state.pid, by, at: new Date().toISOString() }));
    renameSync(temporary, restartFile);
  }
  return { dry_run: dryRun, host: state, ...restartPlan(h), requested: !dryRun };
}
