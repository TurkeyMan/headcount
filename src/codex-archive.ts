import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { accountProcessEnv, CodexServer } from './accounts.ts';
import type { Account, Harness } from './harness.ts';
import { workerEnv } from './home-bootstrap.ts';
import { REVIVAL_HOLD_MS } from './home-cleanup.ts';
import { nativeProfileDir, nativeSessionProfile } from './native-session-profile.ts';
import { now } from './db.ts';

/**
 * Archiving the Codex threads a retired worker leaves behind.
 *
 * Headcount records each thread it creates, with the account and native profile it was written to. Retirement marks the
 * worker's recorded threads pending, and the Host archives them one at a time in that same profile. Nothing else is ever
 * archived: not the external thread an import forked from, not historical copies of its ancestors, not a thread recorded
 * under a profile that has since changed.
 */

export type CodexThreadRow = {
  id: number; thread_id: string; session_id: number; staff_id: number; account_id: number; profile: string;
  archive: 'pending' | 'archived' | 'missing' | 'failed' | null; generation: number; attempts: number; next_at: string | null; error: string | null;
};

/**
 * How long a retired worker's threads wait before they are archived: the same hold that keeps its last session's home, so a
 * revival meanwhile continues that session. Reviving it cancels the wait.
 */
export const ARCHIVE_DELAY_MS = REVIVAL_HOLD_MS;
/** Attempts before a pending archive is reported as failed. Retiring the worker again queues it once more. */
export const ARCHIVE_ATTEMPTS = 5;
const BACKOFF_MS = 60_000, BACKOFF_MAX_MS = 6 * 3_600_000;

/** Remember a thread Headcount created in this account's current profile. Idempotent. */
export function recordCodexThread(h: Harness, p: { thread: string; session: number; staff: number; account: Account; profile?: string }) {
  h.db.run(`INSERT INTO codex_threads (thread_id,session_id,staff_id,account_id,profile,created_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(profile, thread_id) DO NOTHING`, p.thread, p.session, p.staff, p.account.id, p.profile ?? nativeSessionProfile(p.account), now());
}

/**
 * Queue a retiring worker's threads. Eager imports from before threads were recorded carry their own bound profile, so they
 * are recorded here first. New threads wait ARCHIVE_DELAY_MS. Failed archives are queued again at once, so retiring a worker a
 * second time retries them.
 */
export function queueCodexArchive(h: Harness, staffId: number, delayMs = ARCHIVE_DELAY_MS) {
  h.db.run(`INSERT INTO codex_threads (thread_id,session_id,staff_id,account_id,profile,created_at)
    SELECT import_fork, id, staff_id, import_account_id, import_profile, ? FROM sessions
    WHERE staff_id=? AND runtime='codex' AND import_fork IS NOT NULL AND import_account_id IS NOT NULL AND import_profile IS NOT NULL
      AND COALESCE(import_ancestor,0)=0
    ON CONFLICT(profile, thread_id) DO NOTHING`, now(), staffId);
  // Each queuing is a new generation: a job still holding an earlier one never acts on this one.
  h.db.run(`UPDATE codex_threads SET archive='pending', generation=generation+1, attempts=0,
    next_at=CASE WHEN archive='failed' THEN ? ELSE ? END, error=NULL
    WHERE staff_id=? AND (archive IS NULL OR archive='failed')`, now(), new Date(Date.now() + delayMs).toISOString(), staffId);
}

/** A session a revival continues keeps its threads until the worker retires again; other sessions' due archives go ahead. */
export function cancelCodexArchive(h: Harness, sessionId: number) {
  h.db.run(`UPDATE codex_threads SET archive=NULL, generation=generation+1, next_at=NULL, error=NULL WHERE session_id=? AND archive='pending'`, sessionId);
}

/** The thread id a rollout's opening session_meta line names, read from at most its first 64 KiB. */
function rolloutThread(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(65_536), n = readSync(fd, buf, 0, buf.length, 0);
    const first = JSON.parse(buf.subarray(0, n).toString('utf8').split('\n')[0]);
    return first?.type === 'session_meta' && typeof first.payload?.id === 'string' ? first.payload.id : null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Whether Codex's archive folder in this profile holds a regular rollout file whose metadata names the thread. */
function archivedIn(profileDir: string, thread: string): boolean {
  const dir = join(profileDir, 'archived_sessions');
  if (!existsSync(dir)) return false;
  return (readdirSync(dir, { recursive: true }) as string[]).some(f => {
    if (!f.endsWith(`-${thread}.jsonl`) && f !== `${thread}.jsonl`) return false;
    const file = join(dir, f);
    return lstatSync(file).isFile() && rolloutThread(file) === thread;
  });
}

type Server = Pick<CodexServer, 'init' | 'request' | 'kill'>;

/** One pending archive at a time, from the Host's tick. Interrupted work stays pending and runs again after restart. */
export class CodexArchiver {
  private inflight?: Promise<void>;
  private h: Harness;
  private opts: { log: (line: string) => void; server?: (options: ConstructorParameters<typeof CodexServer>[0]) => Server };
  constructor(h: Harness, opts: CodexArchiver['opts']) { this.h = h; this.opts = opts; }

  tick(): Promise<void> | undefined {
    if (this.inflight) return undefined;
    const row = this.h.db.get<CodexThreadRow>(`SELECT * FROM codex_threads WHERE archive='pending' AND next_at<=? ORDER BY next_at, id LIMIT 1`, now());
    if (!row) return undefined;
    this.inflight = this.work(row).catch(e => this.opts.log(`[codex-archive] ${(e as Error).message}`)).finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  /** Rows of this job's generation only: a newer queuing, a cancellation or a revival makes every later write a no-op. */
  private mine = `id=? AND generation=? AND archive='pending'`;

  /**
   * Checked before starting and again just before the request, from the database rather than what this job read earlier, so a
   * job that went stale while Codex started cannot archive. It is still this generation and due, the session that created it
   * has not been continued, no live session uses the thread, and its account still exists and points to the profile the thread
   * was created in. A worker revived into a fresh session does not stop its old sessions' archives.
   */
  private due(row: CodexThreadRow): { go: Account } | { stop: 'gone' } | { retry: string } | { fail: string } {
    const h = this.h;
    if (!h.db.get(`SELECT 1 FROM codex_threads WHERE ${this.mine} AND next_at<=?`, row.id, row.generation, now())) return { stop: 'gone' };
    if (h.db.get(`SELECT 1 FROM sessions WHERE id=? AND status IN ('queued','running','idle')`, row.session_id)) {
      h.db.run(`UPDATE codex_threads SET archive=NULL, generation=generation+1, next_at=NULL, error=NULL WHERE ${this.mine}`, row.id, row.generation);
      return { stop: 'gone' };
    }
    if (h.db.get(`SELECT 1 FROM sessions WHERE runtime='codex' AND sdk_session_id=? AND status IN ('queued','running','idle')`, row.thread_id))
      return { retry: 'The thread belongs to a live session.' };
    const account = h.db.get<Account>('SELECT * FROM accounts WHERE id=?', row.account_id);
    if (!account) return { fail: 'Its account no longer exists.' };
    if (nativeSessionProfile(account) !== row.profile)
      return { retry: `Account ${account.name} now points to a different Codex profile than the one the thread was created in.` };
    return { go: account };
  }

  private async work(row: CodexThreadRow) {
    const h = this.h;
    const before = this.due(row);
    if ('stop' in before) return;
    if ('retry' in before) return this.retry(row, before.retry);
    if ('fail' in before) return this.fail(row, before.fail);
    const { env, error } = accountProcessEnv(h, before.go);
    if (error) return this.retry(row, error);
    const srv = (this.opts.server ?? (o => new CodexServer(o)))({ env: workerEnv(env, h.context.homesDir) });
    let outcome: 'archived' | 'missing';
    try {
      await srv.init();
      // The app-server was started for the account as it was; anything that changed meanwhile stops the request.
      const ready = this.due(row);
      if ('stop' in ready) return;
      if ('retry' in ready) return this.retry(row, ready.retry);
      if ('fail' in ready) return this.fail(row, ready.fail);
      if (ready.go.kind !== before.go.kind || ready.go.value !== before.go.value)
        return this.retry(row, `Account ${ready.go.name} changed while archiving.`);
      const account = ready.go;
      try {
        await srv.request('thread/archive', { threadId: row.thread_id }, 15_000);
        outcome = 'archived';
      } catch (e) {
        // Codex answers the same for a thread already archived and one it never had; the archive folder tells them apart.
        if (!/no rollout found/i.test((e as Error).message)) throw e;
        outcome = archivedIn(nativeProfileDir(account), row.thread_id) ? 'archived' : 'missing';
      }
    } catch (e) {
      return this.retry(row, (e as Error).message);
    } finally { srv.kill(); }
    h.db.run(`UPDATE codex_threads SET archive=?, archived_at=?, error=NULL, next_at=NULL WHERE ${this.mine}`,
      outcome, now(), row.id, row.generation);
    this.opts.log(`[codex-archive] ${outcome === 'archived' ? 'archived' : 'found nothing to archive for'} Codex thread ${row.thread_id} of S-${row.session_id}`);
  }

  private retry(row: CodexThreadRow, why: string) {
    const attempts = row.attempts + 1;
    if (attempts >= ARCHIVE_ATTEMPTS) return this.fail(row, why, attempts);
    const next = new Date(Date.now() + Math.min(BACKOFF_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS)).toISOString();
    this.h.db.run(`UPDATE codex_threads SET attempts=?, error=?, next_at=? WHERE ${this.mine}`, attempts, why.slice(0, 2000), next, row.id, row.generation);
    this.opts.log(`[codex-archive] Codex thread ${row.thread_id} of S-${row.session_id} not archived (attempt ${attempts}): ${why}`);
  }

  private fail(row: CodexThreadRow, why: string, attempts = row.attempts + 1) {
    const h = this.h;
    h.db.tx(() => {
      if (!h.db.run(`UPDATE codex_threads SET archive='failed', attempts=?, error=?, next_at=NULL WHERE ${this.mine}`,
        attempts, why.slice(0, 2000), row.id, row.generation).changes) return;
      const worker = h.db.get<{ handle: string; manager_id: number | null }>('SELECT handle, manager_id FROM staff WHERE id=?', row.staff_id);
      if (!worker) return;
      h.emit({ type: 'codex.archive_failed', entity: ['session', row.session_id],
        notify: h.managersOf(h.staff(row.staff_id)).map(m => m.id),
        payload: { thread: row.thread_id, attempts },
        summary: `Could not archive Codex thread ${row.thread_id} of retired worker @${worker.handle} (S-${row.session_id}): ${why.slice(0, 300)} `
          + `Retire @${worker.handle} again to retry.` });
    });
    this.opts.log(`[codex-archive] gave up archiving Codex thread ${row.thread_id} of S-${row.session_id}: ${why}`);
  }
}
