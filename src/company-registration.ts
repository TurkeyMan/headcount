// Owning-DB metadata only. Never changes the launch context, runtime policy or action grants.
import { realpathSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CompanyContext, companyRootKey } from './company.ts';
import type { DB } from './db.ts';

export interface CompanyRecord {
  id: string;
  name: string;
  home: string;
  owner_id: number;
  owner_handle: string;
}

function identity(context: CompanyContext) {
  const home = realpathSync.native(context.home), file = realpathSync.native(context.dbPath);
  const stat = statSync(file);
  if (companyRootKey(home) !== companyRootKey(context.home)
    || companyRootKey(file) !== companyRootKey(context.dbPath) || !stat.isFile())
    throw Error('Company registration requires its canonical existing home and DB file');
  return { home, file, key: `${stat.dev}:${stat.ino}` };
}

function openedIdentity(raw: DatabaseSync, context: CompanyContext, expected: ReturnType<typeof identity>) {
  const row = raw.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get() as { file: string };
  const current = identity(context);
  if (companyRootKey(realpathSync.native(row.file)) !== companyRootKey(expected.file)
    || current.key !== expected.key) throw Error('Company DB identity changed');
}

function read(raw: DatabaseSync, context: CompanyContext): CompanyRecord | null {
  if (!raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='company'").get()) return null;
  const row = raw.prepare('SELECT id,name,home,owner_id FROM company WHERE singleton=1').get() as Omit<CompanyRecord,'owner_handle'> | undefined;
  if (!row) return null;
  const owner = raw.prepare('SELECT handle,kind,status FROM staff WHERE id=?').get(row.owner_id) as
    {handle: string;kind:string;status:string} | undefined;
  if (row.id !== context.id || companyRootKey(row.home) !== companyRootKey(context.home)
    || !owner || owner.kind !== 'human' || owner.status !== 'active')
    throw Error('Company record does not match its runtime context or active local human owner');
  if (companyName(row.name) !== row.name) throw Error('Company record has an invalid display name');
  return { ...row, owner_handle: owner.handle };
}

/** Inspect an already-owned handle without reopening it or changing metadata. */
export function readCompany(db: DB): CompanyRecord | null {
  openedIdentity(db.raw, db.context, identity(db.context));
  return read(db.raw, db.context);
}

/** Read-only preflight: no DB initializer, WAL/schema change, directory creation or backfill. */
export function checkCompany(context: CompanyContext): CompanyRecord | null {
  const expected = identity(context);
  const raw = new DatabaseSync(expected.file, { readOnly: true });
  try {
    raw.exec('PRAGMA busy_timeout = 5000');
    raw.exec('BEGIN');
    openedIdentity(raw, context, expected);
    const record = read(raw, context);
    raw.exec('COMMIT');
    return record;
  } finally { raw.close(); }
}

export function companyName(name: string): string {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 200 || /[\x00-\x1f\x7f]/.test(name))
    throw Error('A company display name of 1–200 characters without control characters is required');
  return name.trim();
}

/** Atomic insert or identical no-op. Call only with an explicitly selected initialized owning DB. */
export function registerCompany(db: DB, input: { name: string; owner: string }): CompanyRecord {
  const name = companyName(input.name), expected = identity(db.context);
  return db.tx(() => {
    openedIdentity(db.raw, db.context, expected);
    const owner = db.get<{id:number;handle:string;kind:string;status:string}>('SELECT id,handle,kind,status FROM staff WHERE handle=?',input.owner);
    if (!owner || owner.kind !== 'human' || owner.status !== 'active') throw Error('Existing active local human owner required');
    const existing = read(db.raw, db.context);
    if (existing) {
      if (existing.name !== name || existing.owner_id !== owner.id) throw Error('Company already registered with different metadata');
      return existing;
    }
    db.run('INSERT INTO company (singleton,id,name,home,owner_id) VALUES (1,?,?,?,?)',
      db.context.id, name, expected.home, owner.id);
    return read(db.raw, db.context)!;
  });
}

/** Explicit registration of an existing DB, with preflight before any serialized initializer writes. */
export async function registerExistingCompany(context: CompanyContext, input: {name:string;owner:string}): Promise<CompanyRecord> {
  const name = companyName(input.name), expected = identity(context);
  const raw = new DatabaseSync(expected.file, {readOnly:true});
  try {
    raw.exec('PRAGMA busy_timeout = 5000; BEGIN');
    openedIdentity(raw, context, expected);
    const owner = raw.prepare('SELECT id,kind,status FROM staff WHERE handle=?').get(input.owner) as {id:number;kind:string;status:string}|undefined;
    if (!owner || owner.kind !== 'human' || owner.status !== 'active') throw Error('Existing active local human owner required');
    const existing = read(raw, context);
    if (existing && (existing.name !== name || existing.owner_id !== owner.id)) throw Error('Company already registered with different metadata');
    raw.exec('COMMIT');
  } finally {raw.close();}
  const { DB } = await import('./db.ts');
  // Detect ordinary preflight/open replacement; this does not claim hostile filesystem atomicity.
  if (identity(context).key !== expected.key) throw Error('Company DB identity changed');
  const db = new DB(context);
  try {
    openedIdentity(db.raw, context, expected);
    return registerCompany(db,{name,owner:input.owner});
  } finally {db.raw.close();}
}
