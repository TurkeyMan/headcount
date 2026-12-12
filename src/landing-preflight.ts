// Installed with landing-worktree.ts outside the mutable checkout. Keep this
// entrypoint and its dependency free of imports from the application.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cleanTarget, commonGitDir, publicationLocked, recoverPublication, targetHead } from './landing-worktree.ts';

type Journal = {
  id: number; requester_id: number; state: 'publishing' | 'blocked';
  base_id: string; candidate_id: string | null; commit_id: string; tree_id: string;
};

function lease(path: string) {
  const db = new DatabaseSync(path);
  try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
  catch (error) { db.close(); throw new Error(`Unable to acquire serve/recovery lock ${path}`, { cause: error }); }
  return db;
}

function record(db: DatabaseSync, row: Journal, state: 'failed' | 'blocked' | 'restart_pending', detail: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const time = new Date().toISOString();
    if (db.prepare('UPDATE landings SET state=?,detail=?,updated_at=? WHERE id=? AND state=?')
      .run(state, detail, time, row.id, row.state).changes !== 1) throw new Error('Publication journal changed during startup.');
    const event = db.prepare(`INSERT INTO events(type,entity_type,entity_id,summary,payload,created_at)
      VALUES (?,'landing',?,?,?,?)`).run(`landing.${state}`, row.id, `Landing ${row.id} — ${detail}`,
      JSON.stringify({ base: row.base_id, candidate: row.candidate_id, commit: row.commit_id, tree: row.tree_id, detail }), time);
    db.prepare(`INSERT INTO notices(staff_id,event_id,urgent,body,created_at)
      SELECT id,?,1,?,? FROM staff WHERE id=? AND status<>'retired'`)
      .run(event.lastInsertRowid, `Landing ${row.id} — ${detail}`, time, row.requester_id);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function recover(target: string, dbPath: string) {
  if (!existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='landings'").get()) return;
    const rows = db.prepare(`SELECT id,requester_id,state,base_id,candidate_id,commit_id,tree_id FROM landings
      WHERE state IN ('blocked','publishing') ORDER BY id`).all() as Journal[];
    if (rows.length === 0) return;
    const row = rows[0];
    if (rows.length !== 1 || row.state === 'blocked')
      throw new Error('An unresolved landing journal requires operator recovery before serve can start.');
    if (publicationLocked(target)) throw new Error('Git publication is still locked. Serve did not start.');
    let outcome;
    try { outcome = recoverPublication(target, row); }
    catch (error) {
      const detail = `Startup recovery stopped: ${(error as Error).message}`;
      record(db, row, 'blocked', detail);
      throw new Error(detail, { cause: error });
    }
    if (outcome === 'published')
      record(db, row, 'restart_pending', `Recovered published merge ${row.candidate_id}. Awaiting listener readiness.`);
    else
      record(db, row, 'failed', `Recovered interrupted publication and restored master ${row.base_id}.`);
  } finally { db.close(); }
}

function preflight(entry: string) {
  const target = realpathSync(resolve(dirname(entry), '..'));
  const gitDir = commonGitDir(target);
  const helper = realpathSync(join(import.meta.dirname, 'landing-worktree.ts'));
  const files = [realpathSync(import.meta.filename), helper];
  for (const file of files) {
    const inside = relative(target, file);
    const insideGit = relative(gitDir, file);
    const outside = (path: string) => isAbsolute(path) || path === '..' || path.startsWith('../') || path.startsWith('..\\');
    if (!outside(inside) || !outside(insideGit)) throw new Error('Provision the landing preflight outside the serve checkout and Git directory.');
  }
  const digests = files.map(file => createHash('sha256').update(readFileSync(file)).digest('hex')).join(',');
  if (process.env.HARNESS_LAND_PREFLIGHT_SHA256 !== digests)
    throw new Error('Landing preflight does not match the operator-pinned SHA-256 pair.');
  const dataDir = resolve(process.env.HARNESS_HOME ?? join(target, 'data'));
  mkdirSync(dataDir, { recursive: true });
  const repoLease = lease(join(gitDir, 'harness-serve-v1.sqlite'));
  let dataLease: DatabaseSync | undefined;
  try {
    dataLease = lease(join(dataDir, 'harness-serve-v1.sqlite'));
    const worktreeLease = lease(join(gitDir, 'harness-landing.sqlite'));
    try {
      recover(target, join(dataDir, 'harness.db'));
      const head = targetHead(target);
      cleanTarget(target, head);
      Object.defineProperty(globalThis, Symbol.for('harness.landing.preflight.v1'), { value: { target, head } });
    } finally { worktreeLease.close(); }
  } catch (error) {
    dataLease?.close();
    repoLease.close();
    throw error;
  }
  // Hold both leases until process exit so another configured serve cannot
  // recover or load this checkout (or reuse this DB) while this process runs.
  process.once('exit', () => { dataLease?.close(); repoLease.close(); });
}

const args = process.argv.slice(2);
const as = args.indexOf('--as');
if (as >= 0) args.splice(as, 2);
if (process.env.HARNESS_LAND_SOURCE && process.argv[1] && basename(process.argv[1]) === 'cli.ts' && args[0] === 'serve')
  preflight(process.argv[1]);
