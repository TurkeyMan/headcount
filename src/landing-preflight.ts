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

type Deployment = { id: number; state: 'publishing' | 'restart_pending' | 'blocked'; base_id: string; candidate_id: string };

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

function recoverGithubDeployment(db: DatabaseSync, target: string, follower: boolean) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='github_deployments'").get()) return;
  const row = db.prepare(`SELECT id,state,base_id,candidate_id FROM github_deployments
    WHERE state IN ('publishing','restart_pending','blocked')`).get() as Deployment | undefined;
  if (!row) return;
  if (!follower || row.state === 'blocked') throw new Error('An unfinished GitHub deployment requires follower recovery.');
  if (publicationLocked(target)) throw new Error('Git publication is still locked. Serve did not start.');
  if (row.state === 'restart_pending') {
    cleanTarget(target, row.candidate_id);
    return row.id;
  }
  const record = (state: string, detail: string) => {
    if (db.prepare('UPDATE github_deployments SET state=?,detail=? WHERE id=? AND state=?')
      .run(state, detail, row.id, row.state).changes !== 1) throw new Error('GitHub deployment journal changed during startup.');
  };
  let published;
  try { published = recoverPublication(target, row) === 'published'; }
  catch (error) {
    record('blocked', (error as Error).message);
    throw error;
  }
  if (published) {
    record('restart_pending', `Recovered GitHub deployment ${row.id}. Awaiting listener readiness.`);
    return row.id;
  }
  record('rolled_back', `Recovered interrupted GitHub deployment at ${row.base_id}.`);
}

function recoverLocalLanding(target: string, dbPath: string, follower: boolean) {
  if (!existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='landings'").get()) return;
    const rows = db.prepare(`SELECT id,requester_id,state,base_id,candidate_id,commit_id,tree_id FROM landings
      WHERE state IN ('blocked','publishing') ORDER BY id`).all() as Journal[];
    if (rows.length === 0) return;
    const row = rows[0];
    if (follower || rows.length !== 1 || row.state === 'blocked')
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

function withJournal<T>(path: string, readOnly: boolean, use: (db: DatabaseSync) => T) {
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
    return use(db);
  } finally { db.close(); }
}

function table(db: DatabaseSync, name: string) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function recoverJournals(target: string, serveDir: string, legacyDir: string, follower: boolean) {
  const serveDb = join(serveDir, 'serve.db'), legacyDb = join(legacyDir, 'harness.db');
  const migrated = withJournal(serveDb, true, db => table(db, 'deployment_import') &&
    db.prepare('SELECT 1 FROM deployment_import WHERE singleton=1').get());
  if (!relative(serveDir, legacyDir)) recoverLocalLanding(target, legacyDb, follower);
  if (migrated) return { serveDbRecovered: true, bootDeployment: withJournal(serveDb, false, db => recoverGithubDeployment(db, target, follower)) };

  // A v3 preload can start binaries that still use the old journal. Finish a verified
  // legacy handoff there before the new Serve enables its own journal on a later start.
  if (relative(serveDir, legacyDir)) {
    const pending = withJournal(legacyDb, true, db => table(db, 'github_deployments') && db.prepare(
      "SELECT 1 FROM github_deployments WHERE state IN ('publishing','restart_pending','blocked')").get());
    if (pending) throw new Error('Finish the legacy GitHub deployment before switching the Serve home.');
    return { serveDbRecovered: true };
  }
  const bootDeployment = withJournal(legacyDb, false, db => recoverGithubDeployment(db, target, follower));
  return { serveDbRecovered: bootDeployment === undefined, bootDeployment };
}

function preflight(entry: string, homeFlag?: string) {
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
  const explicit = homeFlag ?? process.env.HARNESS_SERVE_HOME;
  const serveDir = resolve(explicit ?? process.env.HARNESS_HOME ?? join(target, 'data'));
  const legacyDir = resolve(process.env.HARNESS_HOME ?? (explicit === undefined ? join(target, 'data') : serveDir));
  mkdirSync(serveDir, { recursive: true });
  const repoLease = lease(join(gitDir, 'harness-serve-v1.sqlite'));
  const dataLeases: DatabaseSync[] = [];
  try {
    const serveRoot = realpathSync(serveDir);
    dataLeases.push(lease(join(serveRoot, 'harness-serve-v1.sqlite')));
    if (existsSync(legacyDir) && relative(serveRoot, realpathSync(legacyDir)))
      dataLeases.push(lease(join(legacyDir, 'harness-serve-v1.sqlite')));
    const worktreeLease = lease(join(gitDir, 'harness-landing.sqlite'));
    try {
      const journal = recoverJournals(target, serveDir, legacyDir, process.env.HARNESS_FOLLOW_GITHUB === '1');
      const head = targetHead(target);
      cleanTarget(target, head);
      Object.defineProperty(globalThis, Symbol.for('harness.landing.preflight.v1'), {
        value: { target, head, githubFollower: true, serveHome: serveDir, ...journal },
      });
    } finally { worktreeLease.close(); }
  } catch (error) {
    for (const lease of dataLeases) lease.close();
    repoLease.close();
    throw error;
  }
  // Hold both leases until process exit so another configured serve cannot
  // recover or load this checkout (or reuse this DB) while this process runs.
  process.once('exit', () => { for (const lease of dataLeases) lease.close(); repoLease.close(); });
}

const args = process.argv.slice(2);
const as = args.indexOf('--as');
if (as >= 0) args.splice(as, 2);
const serveHome = args.indexOf('--serve-home');
const homeFlag = serveHome < 0 ? undefined : args.splice(serveHome, 2)[1];
if (process.env.HARNESS_LAND_SOURCE && process.argv[1] && basename(process.argv[1]) === 'cli.ts' && args[0] === 'serve')
  preflight(process.argv[1], homeFlag);
