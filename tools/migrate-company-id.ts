// Rename a registered company's ID in every store that routes or authorizes by it, with Serve stopped.
// Historical text that quotes the old ID (messages, notices, events, audit) is reported and left as written.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { CompanyContext } from '../src/company.ts';
import { checkCompany } from '../src/company-registration.ts';
import { validateMetadataHash } from '../src/finalisation-metadata-format.ts';
import { companyMigrationJournal, serveStartGate } from '../src/serve-state.ts';

const usage = 'Usage: node tools/migrate-company-id.ts --serve-home <dir> --from <id> --to <id> [--launcher <file>]... [--dry-run]\n'
  + '       node tools/migrate-company-id.ts --rollback <backup dir>';
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

type Registry = { version: 2; revision: string; companies: { id: string; home: string; operator: string }[] };
type Saved = { original: string; copy: string; mode: number };
type Manifest = { serve: string; from: string; to: string; created_at: string; databases: Saved[]; registry: Saved; launchers: Saved[] };
// Present from the first commit until the rename or its rollback completes; Serve will not start while it exists.
// It names every store the operation has touched, so a resumed run covers them as well as any found since.
type Journal = { from: string; to: string; backup: string; state: 'applying' | 'rolling-back'; databases: string[]; credentials: string[] };

function options() {
  const values = new Map<string, string>(), launchers: string[] = [];
  let dry = false;
  const args = process.argv.slice(2);
  while (args.length) {
    const arg = args.shift()!;
    if (arg === '--dry-run') { dry = true; continue; }
    if (!['--serve-home', '--from', '--to', '--launcher', '--rollback'].includes(arg)) throw Error('Unknown option ' + arg + '\n' + usage);
    const value = args.shift();
    if (!value || value.startsWith('--')) throw Error('Supply a value for ' + arg);
    if (arg === '--launcher') launchers.push(resolve(value));
    else if (values.has(arg)) throw Error('Repeated option ' + arg);
    else values.set(arg, value);
  }
  const rollback = values.get('--rollback');
  if (rollback) return { rollback: resolve(rollback) } as const;
  const serve = values.get('--serve-home'), from = values.get('--from'), to = values.get('--to');
  if (!serve || !from || !to) throw Error(usage);
  if (!identifier.test(from) || !identifier.test(to) || from.toLowerCase() === to.toLowerCase()) throw Error('Supply two different company IDs');
  return { serve: resolve(serve), from, to, launchers, dry } as const;
}

function stat(path: string) {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
function noLivePid(pid: unknown, where: string) {
  if (!Number.isSafeInteger(pid) || Number(pid) <= 0) return;
  try { process.kill(Number(pid), 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; }
  throw Error('Process ' + pid + ' is still active (' + where + '). Stop Serve before migrating.');
}
const has = (db: DatabaseSync, table: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const replaceAll = (text: string, from: string, to: string) => text.split(from).join(to);
const modeOf = (path: string) => lstatSync(path).mode & 0o777;

/** A write reservation with no wait. It fails while Serve, a Serve start or another migration holds the database. */
function reserve(path: string) {
  const db = new DatabaseSync(path);
  // Finalisation tables check their hashes with this function, including in quick_check.
  db.function('finalisation_hash_v1', { deterministic: true }, (kind, text) => {
    if (typeof kind !== 'string' || typeof text !== 'string') throw Error('Invalid metadata hash input');
    return validateMetadataHash(kind, text);
  });
  try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); return db; }
  catch (error) { db.close(); throw Error('Cannot lock ' + path + '. Stop Serve and other writers, and let any other migration finish.', { cause: error }); }
}
function release(open: Map<string, DatabaseSync>) {
  for (const db of open.values()) { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  open.clear();
}
/** Write through a sibling and rename, keeping the file's permissions. */
function writeAtomic(path: string, text: string | Buffer, mode = stat(path) ? modeOf(path) : 0o600) {
  const temporary = join(dirname(path), '.' + basename(path) + '.' + process.pid + '.tmp');
  try {
    writeFileSync(temporary, text, { mode, flag: 'wx', flush: true });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function readRegistry(path: string): Registry {
  const registry = json(path) as Registry;
  if (registry?.version !== 2 || !Array.isArray(registry.companies) || registry.companies.some(c => !identifier.test(c?.id) || !isAbsolute(c.home)))
    throw Error('Expected a version 2 company registry: ' + path);
  return registry;
}

// Each place a company ID routes, authorizes or identifies a chat's remote side, as SQL matching one ID.
const operational: [table: string, column: string, match: string][] = [
  ['company', 'id', 'id=?1'], ['user_company_grants', 'company_id', 'company_id=?1'],
  ['personal_access_tokens', 'company_ids', `EXISTS (SELECT 1 FROM json_each(company_ids) WHERE value=?1)`],
  ['worktree_requests', 'company_id', 'company_id=?1'], ['peer_chats', 'peer_company', 'peer_company=?1'],
  ['messages', 'remote_author', `substr(remote_author,1,length(?1)+2)='@'||?1||':'`],
  ['finalisation_artifacts', 'company_id', 'company_id=?1'], ['finalisation_plans', 'company_id', 'company_id=?1'],
  ['finalisation_steps', 'company_id', 'company_id=?1'],
];
function references(db: DatabaseSync, id: string) {
  return operational.filter(([table]) => has(db, table))
    .map(([table, column, match]) => [`${table}.${column}`, Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${match}`).get(id)!.n)] as const)
    .filter(([, n]) => n);
}
function historical(db: DatabaseSync, id: string) {
  const out: string[] = [];
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '*_fts_*'").all();
  for (const { name } of tables) for (const { name: column } of db.prepare('SELECT name FROM pragma_table_info(?)').all(String(name))) {
    const n = Number(db.prepare(`SELECT COUNT(*) n FROM "${name}" WHERE instr(CAST("${column}" AS TEXT), ?)>0`).get(id)!.n);
    if (n) out.push(`${name}.${column}: ${n}`);
  }
  return out;
}

/** Rename inside an open reservation. Repeating it is harmless, so an interrupted run can resume. */
function rewrite(db: DatabaseSync, from: string, to: string) {
  for (const [table, column] of [['company', 'id'], ['user_company_grants', 'company_id'], ['worktree_requests', 'company_id'], ['peer_chats', 'peer_company']])
    if (has(db, table)) db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`).run(to, from);
  if (has(db, 'messages'))
    db.prepare(`UPDATE messages SET remote_author='@'||?1||substr(remote_author,length(?2)+2)
      WHERE substr(remote_author,1,length(?2)+2)='@'||?2||':'`).run(to, from);
  if (has(db, 'personal_access_tokens')) {
    const update = db.prepare('UPDATE personal_access_tokens SET company_ids=? WHERE id=?');
    for (const row of db.prepare('SELECT id, company_ids FROM personal_access_tokens WHERE EXISTS (SELECT 1 FROM json_each(company_ids) WHERE value=?)').all(from)) {
      const ids = (JSON.parse(String(row.company_ids)) as string[]).map(id => id === from ? to : id);
      update.run(JSON.stringify([...new Set(ids)].sort()), row.id as number);
    }
  }
  const left = references(db, from);
  if (left.length) throw Error(`${left.map(([column]) => column).join(', ')} still hold ${from}`);
  if (db.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok')) throw Error('SQLite quick_check failed');
}

// Serve and web hold shared locks from before registry loading until exit, including during startup.
function gate(serve: string) {
  const db = new DatabaseSync(serveStartGate(serve));
  try { db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); return db; }
  catch (error) { db.close(); throw Error('Stop Serve and standalone web and wait for any other migration to finish. Cannot lock ' + serveStartGate(serve) + '.', { cause: error }); }
}
const readJournal = (serve: string): Journal | undefined => stat(companyMigrationJournal(serve)) ? json(companyMigrationJournal(serve)) : undefined;
const writeJournal = (serve: string, journal: Journal) => writeAtomic(companyMigrationJournal(serve), JSON.stringify(journal, null, 2), 0o600);

/** The stores to cover now: every registered company and Serve database, and the credential files owned by `owner`. */
function inventory(serve: string, registry: Registry, owner: string, journal?: Journal) {
  const databases = [...registry.companies.map(c => join(c.home, 'harness.db')), join(serve, 'auth.db'), join(serve, 'serve.db'), ...journal?.databases ?? []];
  const directory = join(serve, 'github-credentials');
  const owned = (stat(directory)?.isDirectory() ? readdirSync(directory) : []).filter(name => name.endsWith('.json'))
    .map(name => join(directory, name)).filter(file => json(file).company === owner);
  return { databases: [...new Set(databases)].filter(path => stat(path)?.isFile()), credentials: [...new Set([...journal?.credentials ?? [], ...owned])] };
}
/** Reserve every database after the gate, and refuse while any company's Host is alive. */
function reserveAll(open: Map<string, DatabaseSync>, registry: Registry, databases: string[]) {
  for (const company of registry.companies) {
    const marker = join(company.home, 'host.alive');
    if (stat(marker)) noLivePid(json(marker).pid, marker);
  }
  for (const path of databases) if (!open.has(path)) open.set(path, reserve(path));
  for (const [path, db] of open) {
    if (has(db, 'peer_chat_requests') && db.prepare('SELECT 1 FROM peer_chat_requests').get())
      throw Error('Peer chat requests are still in flight in ' + path + '. Let them finish before renaming or rolling back.');
    if (has(db, 'serve_runtime'))
      for (const row of db.prepare('SELECT pid FROM serve_runtime WHERE clean=0').all()) noLivePid(row.pid, path);
  }
}
/**
 * Where a launcher should end up, checked against its saved original so a repeated run never rewrites it twice. Refuse when
 * it is neither the original nor the rewritten form: someone changed it since.
 */
function launcherTarget(saved: Saved, current: string, target: 'renamed' | 'original', from: string, to: string) {
  const original = readFileSync(saved.copy, 'utf8'), renamed = replaceAll(original, from, to);
  if (current !== original && current !== renamed) throw Error(`${saved.original} changed since the rename. Restore it from ${saved.copy} by hand.`);
  return target === 'renamed' ? renamed : original;
}

async function migrate(opts: Extract<ReturnType<typeof options>, { serve: string }>) {
  const { serve, from, to } = opts;
  const held = gate(serve), open = new Map<string, DatabaseSync>();
  try {
    let journal = readJournal(serve);
    if (journal && (journal.from !== from || journal.to !== to || journal.state !== 'applying'))
      throw Error(`An unfinished ${journal.state === 'applying' ? 'rename' : 'rollback'} of ${journal.from} to ${journal.to} needs completing first`
        + (journal.state === 'rolling-back' ? `: node tools/migrate-company-id.ts --rollback "${journal.backup}"` : '.'));
    const resuming = !!journal;
    const manifest = resuming ? json(join(journal!.backup, 'manifest.json')) as Manifest : undefined;
    const registryPath = join(serve, 'companies.json'), registry = readRegistry(registryPath);
    const entry = registry.companies.find(c => c.id === from) ?? (resuming ? registry.companies.find(c => c.id === to) : undefined);
    if (!entry) throw Error(`${from} is not in ${registryPath}`);
    if (!resuming && registry.companies.some(c => c.id.toLowerCase() === to.toLowerCase())) throw Error(`${to} is already a registered company ID`);
    const directory = join(serve, 'github-credentials');
    if (stat(directory)?.isDirectory() && readdirSync(directory).some(name => name.startsWith(createHash('sha256').update(from).digest('hex') + '-')))
      throw Error('A GitHub credential write for ' + from + ' is unfinished. Remove its temporary file first.');
    const stores = inventory(serve, registry, from, journal);
    const launchers = manifest?.launchers.map(l => l.original) ?? opts.launchers;
    for (const launcher of launchers) if (!stat(launcher)?.isFile()) throw Error('Expected a launcher file: ' + launcher);
    if (!resuming && !checkCompany(new CompanyContext(entry.home, from))) throw Error(`${entry.home} has no company record for ${from}`);

    reserveAll(open, registry, stores.databases);
    for (const [path, db] of open) {
      if (references(db, from).some(([column]) => column.startsWith('finalisation_')))
        throw Error(`${path} has finalisation metadata sealed to ${from}; it cannot be renamed`);
      const taken = resuming ? [] : references(db, to);
      if (taken.length) throw Error(`${path} already uses ${to} in ${taken.map(([column]) => column).join(', ')}`);
    }
    const launcherText = new Map(manifest?.launchers.map(saved => [saved, launcherTarget(saved, readFileSync(saved.original, 'utf8'), 'renamed', from, to)]));

    // Rehearse every rewrite, then undo it, so the plan and the backups both see the committed state.
    const plan: string[] = [], left: string[] = [];
    for (const [path, db] of open) {
      for (const [column, n] of references(db, from)) plan.push(`${path}: ${column} ${n}`);
      db.exec('SAVEPOINT plan');
      try {
        rewrite(db, from, to);
        for (const line of historical(db, from)) left.push(`${path}: ${line}`);
      } finally { db.exec('ROLLBACK TO plan'); db.exec('RELEASE plan'); }
    }
    if (entry.id === from) plan.push(`${registryPath}: company entry`);
    for (const file of stores.credentials) if (json(file).company === from) plan.push(`${file}: GitHub credential owner`);
    for (const file of launchers) {
      const n = readFileSync(file, 'utf8').split(from).length - 1;
      if (n && !resuming) plan.push(`${file}: ${n} mention${n === 1 ? '' : 's'}`);
    }
    for (const [saved, text] of launcherText) if (readFileSync(saved.original, 'utf8') !== text) plan.push(`${saved.original}: launcher`);
    console.log(`${opts.dry ? 'Would rewrite' : resuming ? 'Resuming the rewrite of' : 'Rewriting'} ${from} to ${to}:\n  ${plan.join('\n  ') || '(nothing left)'}`);
    console.log(left.length ? `Historical mentions left as written:\n  ${left.join('\n  ')}` : 'No historical mentions.');
    if (opts.dry) return;

    if (!resuming) {
      const dir = join(serve, 'backups', 'company-id-' + new Date().toISOString().replace(/[:.]/g, '-'));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const save = (original: string, i: number): Saved => {
        const copy = join(dir, `${i}-${basename(original)}`);
        copyFileSync(original, copy);
        return { original, copy, mode: modeOf(original) };
      };
      const saved: Manifest = { serve, from, to, created_at: new Date().toISOString(), databases: [], registry: save(registryPath, 0),
        launchers: launchers.map((file, i) => save(file, 200 + i)) };
      for (const credential of stores.credentials) save(credential, 100 + stores.credentials.indexOf(credential));
      for (const [i, path] of stores.databases.entries()) {
        const copy = join(dir, `${300 + i}-${basename(path)}`);
        writeFileSync(copy, '', { mode: 0o600, flag: 'wx' });
        const reader = new DatabaseSync(path, { readOnly: true });
        try { await backup(reader, copy); } finally { reader.close(); }
        saved.databases.push({ original: path, copy, mode: modeOf(path) });
      }
      writeAtomic(join(dir, 'manifest.json'), JSON.stringify(saved, null, 2), 0o600);
      for (const launcher of saved.launchers) launcherText.set(launcher, replaceAll(readFileSync(launcher.copy, 'utf8'), from, to));
      journal = { from, to, backup: dir, state: 'applying', ...stores };
    } else journal = { ...journal!, ...stores };
    writeJournal(serve, journal);

    try {
      for (const db of open.values()) rewrite(db, from, to);
      for (const db of open.values()) db.exec('COMMIT');
      for (const file of stores.credentials) {
        const row = json(file);
        if (row.company === from) writeAtomic(file, JSON.stringify({ ...row, company: to }));
      }
      for (const [saved, text] of launcherText) if (readFileSync(saved.original, 'utf8') !== text) writeAtomic(saved.original, text, saved.mode);
      if (entry.id === from) {
        entry.id = to;
        registry.revision = 'company-id-' + to;
        writeAtomic(registryPath, JSON.stringify(registry, null, 2) + '\n');
      }
      if (!checkCompany(new CompanyContext(entry.home, to))) throw Error('The renamed company record does not open');
      rmSync(companyMigrationJournal(serve));
    } catch (error) {
      const reason = (error as Error).message;
      // Keep the gate; the rollback takes fresh reservations once this run's are released.
      release(open);
      try { await rollback(journal.backup, held); }
      catch (failed) { throw Error(`Rename failed (${reason}) and its rollback did not finish (${(failed as Error).message}). Serve stays blocked; once the cause is fixed run: node tools/migrate-company-id.ts --rollback "${journal.backup}"`, { cause: error }); }
      throw Error(`Rename failed (${reason}) and was rolled back`, { cause: error });
    }
    console.log(`Done. Backup: ${journal.backup}\nRoll back with Serve stopped: node tools/migrate-company-id.ts --rollback "${journal.backup}"`);
    console.log(`Old /c/${from}/ links, browser drafts and recovery links for ${from} no longer resolve.`);
  } finally { release(open); held.close(); }
}

/**
 * Rename back across every store that now holds the new ID, under the same locks, so writes made since the rename are kept.
 * Launchers return to their saved copies, since their text may legitimately contain the new ID. Repeating it is harmless.
 */
async function rollback(dir: string, held?: DatabaseSync) {
  const manifest = json(join(dir, 'manifest.json')) as Manifest, { serve, from, to } = manifest;
  // A failed rename hands over the gate it still holds.
  const owned = held ? undefined : gate(serve), open = new Map<string, DatabaseSync>();
  try {
    const journal = readJournal(serve);
    if (journal && (journal.from !== from || journal.to !== to)) throw Error(`An unfinished operation on ${journal.from} to ${journal.to} needs completing first`);
    const registryPath = manifest.registry.original, registry = readRegistry(registryPath);
    const entry = registry.companies.find(c => c.id === to) ?? registry.companies.find(c => c.id === from);
    if (!entry) throw Error(`Neither ${to} nor ${from} is in ${registryPath}`);
    if (registry.companies.some(c => c !== entry && c.id.toLowerCase() === from.toLowerCase())) throw Error(`${from} now names another company`);
    const stores = inventory(serve, registry, to, journal);
    reserveAll(open, registry, stores.databases);
    // Check every launcher before the first commit, so a changed one stops the rollback while nothing has moved.
    const launcherText = new Map(manifest.launchers.map(saved => [saved, launcherTarget(saved, readFileSync(saved.original, 'utf8'), 'original', from, to)]));
    writeJournal(serve, { from, to, backup: dir, state: 'rolling-back', ...stores });
    for (const db of open.values()) rewrite(db, to, from);
    for (const db of open.values()) db.exec('COMMIT');
    for (const file of stores.credentials) {
      const row = json(file);
      if (row.company === to) writeAtomic(file, JSON.stringify({ ...row, company: from }));
    }
    for (const [saved, text] of launcherText)
      if (readFileSync(saved.original, 'utf8') !== text || modeOf(saved.original) !== saved.mode) writeAtomic(saved.original, text, saved.mode);
    if (entry.id !== from) {
      entry.id = from;
      registry.revision = json(manifest.registry.copy).revision;
      writeAtomic(registryPath, JSON.stringify(registry, null, 2) + '\n');
    }
    if (!checkCompany(new CompanyContext(entry.home, from))) throw Error('The restored company record does not open');
    const remaining = inventory(serve, readRegistry(registryPath), to).credentials;
    if (remaining.length) throw Error(`${remaining.join(', ')} still belong to ${to}`);
    rmSync(companyMigrationJournal(serve));
    if (!held) console.log(`Restored ${from} from ${dir}`);
  } finally { release(open); owned?.close(); }
}

const opts = options();
await ('rollback' in opts ? rollback(opts.rollback!) : migrate(opts));
