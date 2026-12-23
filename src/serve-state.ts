import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export type DeploymentJournal = {
  get<T = any>(sql: string, ...args: SQLInputValue[]): T | undefined;
  run(sql: string, ...args: SQLInputValue[]): { changes: number | bigint };
  insert(sql: string, ...args: SQLInputValue[]): number;
};

export function serveFollower(home: string): boolean | undefined {
  const path = join(home, 'serve.db');
  if (!existsSync(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deployment_import'").get();
    if (!table || !db.prepare('SELECT 1 FROM deployment_import WHERE singleton=1').get()) return undefined;
    return !!db.prepare('SELECT 1 FROM github_follower WHERE singleton=1').get();
  } finally { db.close(); }
}

type Hold = { paused_at: string; paused_by: string; confirmed_at: string | null };
const JOURNAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS github_follower (singleton INTEGER PRIMARY KEY CHECK (singleton=1));
CREATE TABLE IF NOT EXISTS github_deployments (
  id INTEGER PRIMARY KEY,
  base_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
  run_id INTEGER NOT NULL, run_attempt INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('publishing','restart_pending','succeeded','rolled_back','blocked')),
  detail TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS github_deployment_inflight ON github_deployments ((1))
  WHERE state IN ('publishing','restart_pending','blocked');
`;
const DEPLOYMENT_COLUMNS = 'id,base_id,candidate_id,run_id,run_attempt,state,detail';

// An older operator-pinned preload still owns this schema until it can recover serve.db.
export function ensureDeploymentJournal(db: DatabaseSync) { db.exec(JOURNAL_SCHEMA); }

export function legacyFollower(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='github_follower'").get() &&
    !!db.prepare('SELECT 1 FROM github_follower WHERE singleton=1').get();
}

/** Present while a company ID rename or its rollback is unfinished. Its stores may disagree until it completes. */
export const companyMigrationJournal = (home: string) => join(home, 'company-id-migration.json');
export const serveStartGate = (home: string) => join(home, 'serve-start.lock');

/** Serve and standalone web share a read lock until exit. A migration needs exclusive access to this
 * separate rollback-mode SQLite file, so it cannot overlap either server or block their data writes. */
export function claimServeStart(home: string) {
  mkdirSync(home, { recursive: true });
  const gate = new DatabaseSync(serveStartGate(home));
  try {
    // BEGIN alone is deferred. Read the schema to acquire the shared lock before checking the journal.
    gate.exec('PRAGMA busy_timeout=5000; BEGIN; SELECT count(*) FROM sqlite_schema');
  } catch (error) {
    gate.close();
    throw new Error('A company ID migration is running in ' + home + '. Start Serve once it finishes.', { cause: error });
  }
  if (existsSync(companyMigrationJournal(home))) {
    gate.close();
    throw new Error(`A company ID migration in ${home} is unfinished. Complete it or roll it back with tools/migrate-company-id.ts before starting Serve.`);
  }
  return gate;
}

export class ServeState implements DeploymentJournal {
  readonly raw: DatabaseSync;

  constructor(home: string, legacyDb?: string, legacyPreflight = false) {
    mkdirSync(home, { recursive: true });
    this.raw = new DatabaseSync(join(home, 'serve.db'));
    try {
      this.raw.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS serve_runtime (
          singleton INTEGER PRIMARY KEY CHECK (singleton=1),
          pid INTEGER NOT NULL,
          heartbeat TEXT NOT NULL,
          clean INTEGER NOT NULL,
          restart_by TEXT
        );
        CREATE TABLE IF NOT EXISTS serve_hold (
          singleton INTEGER PRIMARY KEY CHECK (singleton=1),
          paused_at TEXT NOT NULL,
          paused_by TEXT NOT NULL,
          confirmed_at TEXT
        );
        CREATE TABLE IF NOT EXISTS deployment_import (singleton INTEGER PRIMARY KEY CHECK (singleton=1));
        CREATE TABLE IF NOT EXISTS hold_import (singleton INTEGER PRIMARY KEY CHECK (singleton=1));`);
      if (!legacyPreflight) ensureDeploymentJournal(this.raw);
      if (legacyPreflight && this.get('SELECT 1 FROM deployment_import'))
        throw new Error('The installed landing preflight cannot recover this Serve database. Use the updated operator-pinned preload.');
      this.importLegacy(legacyDb, legacyPreflight);
    } catch (error) { this.raw.close(); throw error; }
  }

  get<T = any>(sql: string, ...args: SQLInputValue[]) { return this.raw.prepare(sql).get(...args) as T | undefined; }
  run(sql: string, ...args: SQLInputValue[]) { return this.raw.prepare(sql).run(...args); }
  insert(sql: string, ...args: SQLInputValue[]) { return Number(this.run(sql, ...args).lastInsertRowid); }

  private importLegacy(legacyDb: string | undefined, legacyPreflight: boolean) {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const importHold = !this.get('SELECT 1 FROM hold_import');
      const importJournal = !legacyPreflight && !this.get('SELECT 1 FROM deployment_import');
      if ((importHold || importJournal) && legacyDb && existsSync(legacyDb)) {
        const source = new DatabaseSync(legacyDb, { readOnly: true });
        try {
          source.exec('PRAGMA busy_timeout=5000; BEGIN');
          const table = (name: string) => source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
          if (importHold && table('host_hold') && table('staff')) {
            const hold = source.prepare(`SELECT h.paused_at, s.handle FROM host_hold h JOIN staff s ON s.id=h.paused_by WHERE h.singleton=1`).get();
            if (hold) this.run('INSERT OR IGNORE INTO serve_hold VALUES (1,?,?,NULL)', hold.paused_at, hold.handle);
          }
          if (importJournal) {
            if (legacyFollower(source)) this.run('INSERT INTO github_follower VALUES (1)');
            if (table('github_deployments')) this.copyDeployments(source);
          }
        } finally { source.close(); }
      }
      if (importHold) this.run('INSERT INTO hold_import VALUES (1)');
      if (importJournal) this.run('INSERT INTO deployment_import VALUES (1)');
      this.raw.exec('COMMIT');
    } catch (error) { this.raw.exec('ROLLBACK'); throw error; }
  }

  private copyDeployments(source: DatabaseSync) {
    const rows = source.prepare(`SELECT ${DEPLOYMENT_COLUMNS} FROM github_deployments ORDER BY id`);
    for (const row of rows.iterate()) {
      if (['publishing', 'restart_pending', 'blocked'].includes(String(row.state)))
        throw new Error('Finish the legacy GitHub deployment before moving the Serve journal.');
      this.run(`INSERT INTO github_deployments (${DEPLOYMENT_COLUMNS}) VALUES (?,?,?,?,?,?,?)`,
        row.id, row.base_id, row.candidate_id, row.run_id, row.run_attempt, row.state, row.detail);
    }
  }

  hold() { return this.get<Hold>('SELECT paused_at,paused_by,confirmed_at FROM serve_hold WHERE singleton=1') ?? null; }

  pause(paused: boolean, username: string) {
    if (paused) this.run('INSERT OR IGNORE INTO serve_hold VALUES (1,?,?,NULL)', new Date().toISOString(), username);
    else this.run('DELETE FROM serve_hold WHERE singleton=1');
    return this.hold();
  }

  confirmHold() {
    this.run('UPDATE serve_hold SET confirmed_at=? WHERE singleton=1 AND confirmed_at IS NULL', new Date().toISOString());
  }

  heartbeat(pid: number, clean = false) {
    this.run(`INSERT INTO serve_runtime VALUES (1,?,?,?,NULL) ON CONFLICT(singleton) DO UPDATE SET
      pid=excluded.pid, heartbeat=excluded.heartbeat, clean=excluded.clean,
      restart_by=CASE WHEN serve_runtime.pid=excluded.pid AND excluded.clean=0 THEN serve_runtime.restart_by ELSE NULL END`,
      pid, new Date().toISOString(), Number(clean));
  }

  runtime() {
    const row = this.get<{ pid: number; heartbeat: string; clean: number; restart_by: string | null }>('SELECT * FROM serve_runtime');
    return row && !row.clean && Date.now() - Date.parse(row.heartbeat) < 15_000 ? row : undefined;
  }

  requestRestart(pid: number, username: string) {
    return this.run('UPDATE serve_runtime SET restart_by=? WHERE pid=? AND clean=0', username, pid).changes === 1;
  }

  takeRestart(pid: number) {
    return this.run('UPDATE serve_runtime SET restart_by=NULL WHERE pid=? AND clean=0 AND restart_by IS NOT NULL', pid).changes === 1;
  }

  close() { this.raw.close(); }
}
