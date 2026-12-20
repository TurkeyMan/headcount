import { execFile } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { accountProcessEnv, CodexServer } from './accounts.ts';
import type { Account, Harness } from './harness.ts';
import { workerEnv } from './home-bootstrap.ts';
import { REVIVAL_HOLD_MS } from './home-cleanup.ts';
import { nativeProfileDir, nativeSessionProfile } from './native-session-profile.ts';
import { now } from './db.ts';

const claudeHelper = fileURLToPath(new URL('./claude-session-profile.ts', import.meta.url));
const claudeStates = ['archived', 'unarchived', 'missing', 'unconfirmed'] as const;

/**
 * Archive or unarchive a Claude session in the profile `env` names, and read the mark back. 'missing': the profile has no
 * local transcript for it. 'unconfirmed': the call returned but the session does not read back as marked.
 */
export async function setClaudeArchived(env: NodeJS.ProcessEnv, id: string, archived: boolean): Promise<typeof claudeStates[number]> {
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--disable-warning=ExperimentalWarning', claudeHelper, archived ? 'archive' : 'unarchive', id],
    { env, timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true });
  const state = JSON.parse(stdout)?.state;
  if (!claudeStates.includes(state)) throw new Error('Claude Code gave no archive state.');
  return state;
}

/**
 * Archiving the Codex threads and Claude sessions a retired worker leaves behind.
 *
 * Headcount records each native thread it creates, with the account and native profile it was written to. Retirement marks
 * the worker's recorded threads pending, and the Host archives them one at a time in that same profile. Nothing else is ever
 * archived: not the external session an import forked from, not historical copies of its ancestors, not a thread recorded
 * under a profile that has since changed. Archiving only hides a thread from the client's list; its transcript is untouched,
 * and Headcount's own record of the session is not involved.
 */

export type NativeRuntime = 'codex' | 'claude';
export type NativeThreadRow = {
  id: number; runtime: NativeRuntime; thread_id: string; session_id: number; staff_id: number; account_id: number; profile: string;
  archive: 'pending' | 'archived' | 'missing' | 'failed' | null; generation: number; attempts: number; next_at: string | null; error: string | null;
};
const KIND = { codex: 'Codex thread', claude: 'Claude session' } as const;

/**
 * How long a retired worker's threads wait before they are archived: the same hold that keeps its last session's home, so a
 * revival meanwhile continues that session. Reviving it cancels the wait.
 */
export const ARCHIVE_DELAY_MS = REVIVAL_HOLD_MS;
/** Attempts before a pending archive is reported as failed. Retiring the worker again queues it once more. */
export const ARCHIVE_ATTEMPTS = 5;
const BACKOFF_MS = 60_000, BACKOFF_MAX_MS = 6 * 3_600_000;

/** Remember a thread Headcount created in this account's current profile. Idempotent. */
export function recordNativeThread(h: Harness, p: { runtime: NativeRuntime; thread: string; session: number; staff: number; account: Account; profile?: string }) {
  h.db.run(`INSERT INTO native_threads (runtime,thread_id,session_id,staff_id,account_id,profile,created_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(profile, thread_id) DO NOTHING`, p.runtime, p.thread, p.session, p.staff, p.account.id, p.profile ?? nativeSessionProfile(p.account), now());
}

/**
 * Queue a retiring worker's threads. Codex eager imports from before threads were recorded carry the profile they were forked
 * in, so they are recorded here first. Older Claude sessions are not: a session's stamped profile is where it last ran, not
 * where it was created. New threads wait ARCHIVE_DELAY_MS. Failed archives are queued again at once, so retiring a worker a
 * second time retries them.
 */
export function queueThreadArchive(h: Harness, staffId: number, delayMs = ARCHIVE_DELAY_MS) {
  h.db.run(`INSERT INTO native_threads (runtime,thread_id,session_id,staff_id,account_id,profile,created_at)
    SELECT 'codex', import_fork, id, staff_id, import_account_id, import_profile, ? FROM sessions
    WHERE staff_id=? AND runtime='codex' AND import_fork IS NOT NULL AND import_account_id IS NOT NULL AND import_profile IS NOT NULL
      AND COALESCE(import_ancestor,0)=0
    ON CONFLICT(profile, thread_id) DO NOTHING`, now(), staffId);
  // Each queuing is a new generation: a job still holding an earlier one never acts on this one.
  h.db.run(`UPDATE native_threads SET archive='pending', generation=generation+1, attempts=0,
    next_at=CASE WHEN archive='failed' THEN ? ELSE ? END, error=NULL
    WHERE staff_id=? AND (archive IS NULL OR archive='failed')`, now(), new Date(Date.now() + delayMs).toISOString(), staffId);
}

/** A session a revival continues keeps its threads until the worker retires again; other sessions' due archives go ahead. */
export function cancelThreadArchive(h: Harness, sessionId: number) {
  h.db.run(`UPDATE native_threads SET archive=NULL, generation=generation+1, next_at=NULL, error=NULL WHERE session_id=? AND archive='pending'`, sessionId);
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
type Due = { go: Account } | { stop: 'gone' } | { retry: string } | { fail: string };

/** One pending archive at a time, from the Host's tick. Interrupted work stays pending and runs again after restart. */
export class ThreadArchiver {
  private inflight?: Promise<void>;
  private h: Harness;
  private opts: {
    log: (line: string) => void;
    server?: (options: ConstructorParameters<typeof CodexServer>[0]) => Server;
    claude?: typeof setClaudeArchived;
  };
  constructor(h: Harness, opts: ThreadArchiver['opts']) { this.h = h; this.opts = opts; }

  tick(): Promise<void> | undefined {
    if (this.inflight) return undefined;
    const row = this.h.db.get<NativeThreadRow>(`SELECT * FROM native_threads WHERE archive='pending' AND next_at<=? ORDER BY next_at, id LIMIT 1`, now());
    if (!row) return undefined;
    this.inflight = this.work(row).catch(e => this.opts.log(`[thread-archive] ${(e as Error).message}`)).finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  /** Rows of this job's generation only: a newer queuing, a cancellation or a revival makes every later write a no-op. */
  private mine = `id=? AND generation=? AND archive='pending'`;

  /**
   * Checked before starting and again just before the request, from the database rather than what this job read earlier, so a
   * job that went stale meanwhile cannot archive. It is still this generation and due, the session that created it has not
   * been continued, no live session uses the thread, and its account still exists and points to the profile the thread was
   * created in. A worker revived into a fresh session does not stop its old sessions' archives.
   */
  private due(row: NativeThreadRow): Due {
    const h = this.h;
    if (!h.db.get(`SELECT 1 FROM native_threads WHERE ${this.mine} AND next_at<=?`, row.id, row.generation, now())) return { stop: 'gone' };
    if (h.db.get(`SELECT 1 FROM sessions WHERE id=? AND status IN ('queued','running','idle')`, row.session_id)) {
      h.db.run(`UPDATE native_threads SET archive=NULL, generation=generation+1, next_at=NULL, error=NULL WHERE ${this.mine}`, row.id, row.generation);
      return { stop: 'gone' };
    }
    if (h.db.get(`SELECT 1 FROM sessions WHERE runtime=? AND sdk_session_id=? AND status IN ('queued','running','idle')`, row.runtime, row.thread_id))
      return { retry: `The ${KIND[row.runtime]} belongs to a live session.` };
    const account = h.db.get<Account>('SELECT * FROM accounts WHERE id=?', row.account_id);
    if (!account) return { fail: 'Its account no longer exists.' };
    if (nativeSessionProfile(account) !== row.profile)
      return { retry: `Account ${account.name} now points to a different ${KIND[row.runtime].split(' ')[0]} profile than the one the ${KIND[row.runtime]} was created in.` };
    return { go: account };
  }

  private async work(row: NativeThreadRow) {
    const before = this.due(row);
    if ('stop' in before) return;
    if ('retry' in before) return this.retry(row, before.retry);
    if ('fail' in before) return this.fail(row, before.fail);
    const { env, error } = accountProcessEnv(this.h, before.go);
    if (error) return this.retry(row, error);
    let outcome: 'archived' | 'missing' | void;
    try {
      outcome = row.runtime === 'claude' ? await this.claude(row, before.go, env) : await this.codex(row, before.go, env);
    } catch (e) {
      return this.retry(row, (e as Error).message);
    }
    if (!outcome) return;
    this.h.db.run(`UPDATE native_threads SET archive=?, archived_at=?, error=NULL, next_at=NULL WHERE ${this.mine}`,
      outcome, now(), row.id, row.generation);
    this.opts.log(`[thread-archive] ${outcome === 'archived' ? 'archived' : 'found nothing to archive for'} ${KIND[row.runtime]} ${row.thread_id} of S-${row.session_id}`);
  }

  /** Settle a stale, retried or failed check; true when the job should go on. */
  private settled(row: NativeThreadRow, check: Due): check is { go: Account } {
    if ('retry' in check) this.retry(row, check.retry);
    else if ('fail' in check) this.fail(row, check.fail);
    return 'go' in check;
  }

  /**
   * Claude keeps the archived mark beside the local transcript, in the profile the session was written to; that profile is
   * named outright so the mark cannot land in another. A session the profile no longer holds is recorded as missing.
   */
  private async claude(row: NativeThreadRow, account: Account, env: NodeJS.ProcessEnv): Promise<'archived' | 'missing' | void> {
    const state = await (this.opts.claude ?? setClaudeArchived)(
      workerEnv({ ...env, CLAUDE_CONFIG_DIR: nativeProfileDir(account) }, this.h.context.homesDir), row.thread_id, true);
    if (state === 'unconfirmed') return this.retry(row, 'Claude Code did not report the session as archived.');
    if (state === 'unarchived') throw new Error('Claude Code unarchived the session instead.');
    return state;
  }

  private async codex(row: NativeThreadRow, before: Account, env: NodeJS.ProcessEnv): Promise<'archived' | 'missing' | void> {
    const srv = (this.opts.server ?? (o => new CodexServer(o)))({ env: workerEnv(env, this.h.context.homesDir) });
    try {
      await srv.init();
      // The app-server was started for the account as it was; anything that changed meanwhile stops the request.
      const ready = this.due(row);
      if (!this.settled(row, ready)) return;
      if (ready.go.kind !== before.kind || ready.go.value !== before.value)
        return this.retry(row, `Account ${ready.go.name} changed while archiving.`);
      try {
        await srv.request('thread/archive', { threadId: row.thread_id }, 15_000);
        return 'archived';
      } catch (e) {
        // Codex answers the same for a thread already archived and one it never had; the archive folder tells them apart.
        if (!/no rollout found/i.test((e as Error).message)) throw e;
        return archivedIn(nativeProfileDir(ready.go), row.thread_id) ? 'archived' : 'missing';
      }
    } finally { srv.kill(); }
  }

  private retry(row: NativeThreadRow, why: string) {
    const attempts = row.attempts + 1;
    if (attempts >= ARCHIVE_ATTEMPTS) return this.fail(row, why, attempts);
    const next = new Date(Date.now() + Math.min(BACKOFF_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS)).toISOString();
    this.h.db.run(`UPDATE native_threads SET attempts=?, error=?, next_at=? WHERE ${this.mine}`, attempts, why.slice(0, 2000), next, row.id, row.generation);
    this.opts.log(`[thread-archive] ${KIND[row.runtime]} ${row.thread_id} of S-${row.session_id} not archived (attempt ${attempts}): ${why}`);
  }

  private fail(row: NativeThreadRow, why: string, attempts = row.attempts + 1) {
    const h = this.h;
    h.db.tx(() => {
      if (!h.db.run(`UPDATE native_threads SET archive='failed', attempts=?, error=?, next_at=NULL WHERE ${this.mine}`,
        attempts, why.slice(0, 2000), row.id, row.generation).changes) return;
      const worker = h.db.get<{ handle: string; manager_id: number | null }>('SELECT handle, manager_id FROM staff WHERE id=?', row.staff_id);
      if (!worker) return;
      h.emit({ type: `${row.runtime}.archive_failed`, entity: ['session', row.session_id],
        notify: h.managersOf(h.staff(row.staff_id)).map(m => m.id),
        payload: { thread: row.thread_id, attempts },
        summary: `Could not archive ${KIND[row.runtime]} ${row.thread_id} of retired worker @${worker.handle} (S-${row.session_id}): ${why.slice(0, 300)} `
          + `Retire @${worker.handle} again to retry.` });
    });
    this.opts.log(`[thread-archive] gave up archiving ${KIND[row.runtime]} ${row.thread_id} of S-${row.session_id}: ${why}`);
  }
}
