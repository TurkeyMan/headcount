// Cross-process restart control: CLI/web/MCP request it, the sole host consumes it.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { CompanyContext, DEFAULT_COMPANY } from './company.ts';
import { HarnessError } from './harness.ts';
import type { Harness } from './harness.ts';

export const restartFile = DEFAULT_COMPANY.hostRestartPath;
/** The UI heartbeat: advisory liveness only. `nonce` names the owning incarnation (T-283); a heartbeat without one is from an older binary. */
export function hostState(context: CompanyContext = DEFAULT_COMPANY): { pid: number; at: string; clean?: boolean; restartable?: boolean; nonce?: string } | null {
  try {
    const s = JSON.parse(readFileSync(context.hostAlivePath, 'utf8'));
    return !s.clean && Date.now() - Date.parse(s.at) < 15_000 ? s : null;
  } catch { return null; }
}

export function requestRestart(h: Harness, by: number, dryRun = true) {
  const state = hostState(h.context);
  const restartFile = h.context.hostRestartPath;
  const sessions = h.db.all<{ id: number; handle: string; runtime: string | null; status: string }>(
    `SELECT x.id,s.handle,x.runtime,x.status FROM sessions x JOIN staff s ON s.id=x.staff_id WHERE x.status IN ('running','queued') ORDER BY x.id`);
  if (!dryRun) {
    if (!state?.restartable) throw new HarnessError('No restart-capable host is running. Start harness serve or daemon first.');
    const temporary = `${restartFile}.${randomUUID()}`;
    // T-283: addressed to the owner's nonce; an owning Host consumes only its own. pid is kept for older Hosts and diagnostics.
    writeFileSync(temporary, JSON.stringify({ pid: state.pid, nonce: state.nonce, by, at: new Date().toISOString() }));
    renameSync(temporary, restartFile);
  }
  return { dry_run: dryRun, host: state, interrupted: sessions.filter(s => s.status === 'running'), queued: sessions.filter(s => s.status === 'queued'), requested: !dryRun };
}
