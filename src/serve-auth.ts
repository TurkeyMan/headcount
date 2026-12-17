import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const SESSION_COOKIE = 'headcount_session';
export const SESSION_TTL_MS = 12 * 60 * 60_000;
const AUTH_DB_ID = 0x48434155;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PAT = /^hc_pat_[A-Za-z0-9_-]{43}$/;
const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
const now = () => new Date().toISOString();
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const passwordHash = (password: string, salt: Buffer) => new Promise<Buffer>((ok, fail) =>
  scrypt(password, salt, 32, SCRYPT, (error, key) => error ? fail(error) : ok(key)));

export const userRegistration = z.strictObject({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  email: z.string().trim().toLowerCase().max(254).email().optional(),
  display_name: z.string().trim().min(1).max(100),
  password: z.string().min(12).max(256),
  is_server_admin: z.boolean().optional(),
});
export const loginInput = z.strictObject({ login: z.string().trim().toLowerCase().min(1).max(254), password: z.string().min(1).max(256) });
export const grantInput = z.strictObject({ user_id: z.number().int().positive(), company_id: z.string().min(1).max(128),
  staff_handle: z.string().min(1).max(100) });
export const patInput = z.strictObject({
  label: z.string().trim().min(1).max(100),
  scope: z.enum(['read', 'read_write']),
  company_ids: z.array(grantInput.shape.company_id).min(1).max(100).optional(),
  expires_at: z.iso.datetime({ offset: true }).optional(),
});
type PatInput = z.infer<typeof patInput>;
export type PatPrincipal = Omit<Principal, 'session_id' | 'is_server_admin'> & {
  pat_id: number; is_server_admin: 0; scope: PatInput['scope']; company_ids: string[] | null;
};
export type ServePrincipal = Principal | PatPrincipal;
type PatMetadata = { id: number; label: string; prefix: string; scope: PatInput['scope']; company_ids: string | null;
  created_at: string; last_used_at: string | null; expires_at: string | null; revoked_at: string | null };
function patMetadata(row: PatMetadata) {
  return { ...row, company_ids: row.company_ids === null ? null : JSON.parse(row.company_ids) as string[] };
}
type Registration = z.infer<typeof userRegistration>;
export type Principal = { id: number; username: string; display_name: string; is_server_admin: number; session_id: number };
export type CompanyGrant = { company_id: string; staff_id: number };

export function serveAuthPath(home: string, explicit?: string) {
  return resolve(explicit ?? process.env.HARNESS_AUTH_DB ?? join(home, 'auth.db'));
}

export class ServeAuthError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

/** Serve owns this credential store. Company database copies cannot create a login or a grant. */
export class ServeAuth {
  private db: DatabaseSync;
  private checking = 0;
  private attempts: number[] = [];

  constructor(path: string) {
    try { closeSync(openSync(path, 'wx', 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = lstatSync(path);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077)))
      throw new ServeAuthError('Serve auth database must be a regular private file (0600 on POSIX).');
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      this.transaction(() => {
        const id = Number(this.db.prepare('PRAGMA application_id').get()?.application_id);
        if (id !== AUTH_DB_ID && (id !== 0 || this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()))
          throw new ServeAuthError('The auth database path points to a different SQLite application.');
        if (id === 0) this.db.exec(`
          PRAGMA application_id=${AUTH_DB_ID};
          CREATE TABLE users (
            id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT UNIQUE, display_name TEXT NOT NULL,
            salt BLOB NOT NULL, password_hash BLOB NOT NULL, is_server_admin INTEGER NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, disabled_at TEXT
          );
          CREATE TABLE user_company_grants (
            user_id INTEGER NOT NULL REFERENCES users(id), company_id TEXT NOT NULL, staff_id INTEGER NOT NULL,
            PRIMARY KEY (user_id, company_id)
          );
          CREATE TABLE browser_sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, device TEXT NOT NULL
          );
          CREATE INDEX browser_sessions_expiry ON browser_sessions(expires_at);
        `);
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS personal_access_tokens (
            id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE,
            user_id INTEGER NOT NULL REFERENCES users(id), prefix TEXT NOT NULL, label TEXT NOT NULL,
            scope TEXT NOT NULL CHECK(scope IN ('read','read_write')), company_ids TEXT,
            created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT, revoked_at TEXT
          );
          CREATE INDEX IF NOT EXISTS personal_access_tokens_user ON personal_access_tokens(user_id);
          CREATE TABLE IF NOT EXISTS pat_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT, pat_id INTEGER NOT NULL REFERENCES personal_access_tokens(id),
            actor_user_id INTEGER NOT NULL REFERENCES users(id), action TEXT NOT NULL, at TEXT NOT NULL, detail TEXT NOT NULL
          );
        `);
      });
    } catch (error) { this.db.close(); throw error; }
  }

  close() { this.db.close(); }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); this.db.exec('COMMIT'); return out; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  hasUsers() { return !!this.db.prepare('SELECT 1 FROM users LIMIT 1').get(); }

  async createUser(input: Registration, bootstrapGrants?: CompanyGrant[], authorize = () => {}) {
    const user = userRegistration.parse(input);
    const salt = randomBytes(16), hash = await passwordHash(user.password, salt);
    return this.transaction(() => {
      authorize();
      if (bootstrapGrants && this.hasUsers()) throw new ServeAuthError('The first Serve user already exists.');
      if (this.db.prepare('SELECT 1 FROM users WHERE username=? OR email=?').get(user.username, user.email ?? null))
        throw new ServeAuthError('This username or email is already registered.', 409);
      const id = Number(this.db.prepare(`INSERT INTO users (username,email,display_name,salt,password_hash,is_server_admin,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(user.username, user.email ?? null, user.display_name, salt, hash,
        bootstrapGrants || user.is_server_admin ? 1 : 0, now(), now()).lastInsertRowid);
      for (const grant of bootstrapGrants ?? []) this.setGrant(id, grant.company_id, grant.staff_id);
      return id;
    });
  }

  users() {
    return this.db.prepare('SELECT id, username, email, display_name, is_server_admin, disabled_at FROM users ORDER BY username').all();
  }

  setDisabled(id: number, disabled: boolean, actor = id) {
    this.transaction(() => {
      const user = this.db.prepare('SELECT is_server_admin, disabled_at FROM users WHERE id=?').get(id);
      if (!user) throw new ServeAuthError('Unknown Serve user', 404);
      if (disabled && user.is_server_admin && !user.disabled_at &&
        !this.db.prepare('SELECT 1 FROM users WHERE id<>? AND is_server_admin=1 AND disabled_at IS NULL').get(id))
        throw new ServeAuthError('Keep at least one active Serve administrator.');
      this.db.prepare('UPDATE users SET disabled_at=?, updated_at=? WHERE id=?').run(disabled ? now() : null, now(), id);
      if (disabled) {
        this.db.prepare('UPDATE browser_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now(), id);
        this.revokePatRows(actor, id);
      }
    });
  }

  setGrant(user: number, company: string, staff: number | null) {
    if (!this.db.prepare('SELECT 1 FROM users WHERE id=?').get(user)) throw new ServeAuthError('Unknown Serve user', 404);
    if (staff === null) this.db.prepare('DELETE FROM user_company_grants WHERE user_id=? AND company_id=?').run(user, company);
    else this.db.prepare(`INSERT INTO user_company_grants (user_id,company_id,staff_id) VALUES (?,?,?)
      ON CONFLICT (user_id,company_id) DO UPDATE SET staff_id=excluded.staff_id`).run(user, company, staff);
  }

  grants(user?: number) {
    return user === undefined ? this.db.prepare('SELECT user_id,company_id,staff_id FROM user_company_grants').all()
      : this.db.prepare('SELECT user_id,company_id,staff_id FROM user_company_grants WHERE user_id=?').all(user);
  }

  staffGrant(user: number, company: string): number | undefined {
    return this.db.prepare('SELECT staff_id FROM user_company_grants WHERE user_id=? AND company_id=?').get(user, company)?.staff_id as number | undefined;
  }

  async signIn(input: z.infer<typeof loginInput>, device: string) {
    const at = Date.now();
    this.attempts = this.attempts.filter(t => at - t < 60_000);
    if (this.checking >= 2 || this.attempts.length >= 12) throw new ServeAuthError('Too many sign-in attempts. Try again shortly.', 429);
    this.attempts.push(at);
    this.checking++;
    try {
      const user = this.db.prepare('SELECT id,salt,password_hash FROM users WHERE (username=? OR email=?) AND disabled_at IS NULL')
        .get(input.login, input.login) as { id: number; salt: Uint8Array; password_hash: Uint8Array } | undefined;
      const hash = await passwordHash(input.password, user ? Buffer.from(user.salt) : Buffer.alloc(16));
      if (!timingSafeEqual(hash, user?.password_hash ?? Buffer.alloc(32)) || !user) return null;
      const token = randomBytes(32).toString('base64url'), created = now();
      return this.transaction(() => {
        if (!this.db.prepare('SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL AND password_hash=?').get(user.id, user.password_hash)) return null;
        this.db.prepare('DELETE FROM browser_sessions WHERE expires_at<=?').run(created);
        this.db.prepare(`INSERT INTO browser_sessions (token_hash,user_id,created_at,last_seen_at,expires_at,device) VALUES (?,?,?,?,?,?)`)
          .run(digest(token), user.id, created, created, new Date(Date.now() + SESSION_TTL_MS).toISOString(), device.slice(0, 200));
        return token;
      });
    } finally { this.checking--; }
  }

  principal(token: string | undefined, touch = false): Principal | null {
    if (!token || !TOKEN.test(token)) return null;
    const at = now();
    const row = this.db.prepare(`SELECT u.id,u.username,u.display_name,u.is_server_admin,s.id session_id,s.last_seen_at
      FROM browser_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.disabled_at IS NULL`)
      .get(digest(token), at) as (Principal & { last_seen_at: string }) | undefined;
    if (!row) return null;
    const { last_seen_at, ...principal } = row;
    if (touch && Date.now() - Date.parse(last_seen_at) >= 60_000)
      this.db.prepare('UPDATE browser_sessions SET last_seen_at=? WHERE id=?').run(at, row.session_id);
    return principal;
  }

  createPat(user: number, input: PatInput) {
    const created = now(), expires = input.expires_at ? new Date(input.expires_at).toISOString() : null;
    if (expires && expires <= created) throw new ServeAuthError('Choose an expiry in the future.');
    const companies = input.company_ids ? [...new Set(input.company_ids)].sort() : null;
    const token = 'hc_pat_' + randomBytes(32).toString('base64url');
    return this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL').get(user))
        throw new ServeAuthError('Sign in required', 401);
      if (companies?.some(company => this.staffGrant(user, company) === undefined))
        throw new ServeAuthError('Choose only companies you can access.', 403);
      const prefix = token.slice(0, 15);
      const id = Number(this.db.prepare(`INSERT INTO personal_access_tokens
        (token_hash,user_id,prefix,label,scope,company_ids,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)`)
        .run(digest(token), user, prefix, input.label, input.scope, companies && JSON.stringify(companies), created, expires).lastInsertRowid);
      this.auditPat(id, user, 'created', { prefix, scope: input.scope, company_ids: companies, expires_at: expires });
      return { id, token };
    });
  }

  pats(user: number) {
    return (this.db.prepare(`SELECT id,label,prefix,scope,company_ids,created_at,last_used_at,expires_at,revoked_at
      FROM personal_access_tokens WHERE user_id=? ORDER BY id DESC`).all(user) as PatMetadata[]).map(patMetadata);
  }

  patPrincipal(token: string | undefined, touch = false): PatPrincipal | null {
    if (!token || !PAT.test(token)) return null;
    const at = now();
    const row = this.db.prepare(`SELECT u.id,u.username,u.display_name,0 is_server_admin,p.id pat_id,p.scope,p.company_ids,p.last_used_at
      FROM personal_access_tokens p JOIN users u ON u.id=p.user_id WHERE p.token_hash=? AND p.revoked_at IS NULL
      AND (p.expires_at IS NULL OR p.expires_at>?) AND u.disabled_at IS NULL`).get(digest(token), at) as
      (Omit<PatPrincipal, 'company_ids'> & { company_ids: string | null; last_used_at: string | null }) | undefined;
    if (!row) return null;
    const { last_used_at, company_ids, ...principal } = row;
    if (touch && (!last_used_at || Date.now() - Date.parse(last_used_at) >= 60_000))
      this.db.prepare('UPDATE personal_access_tokens SET last_used_at=? WHERE id=?').run(at, row.pat_id);
    return { ...principal, company_ids: company_ids === null ? null : JSON.parse(company_ids) as string[] };
  }

  revokePats(actor: number, user: number, tokenId?: number) {
    return this.transaction(() => this.revokePatRows(actor, user, tokenId));
  }

  private revokePatRows(actor: number, user: number, tokenId?: number) {
    const rows = this.pats(user).filter(row => !row.revoked_at && (tokenId === undefined || row.id === tokenId));
    const revoked = now();
    for (const { id, prefix, scope, company_ids, expires_at } of rows) {
      this.db.prepare('UPDATE personal_access_tokens SET revoked_at=? WHERE id=?').run(revoked, id);
      this.auditPat(id, actor, 'revoked', { prefix, scope, company_ids, expires_at });
    }
    return rows.length;
  }

  auditPat(patId: number, actor: number, action: 'created' | 'revoked' | 'write', detail: object) {
    this.db.prepare('INSERT INTO pat_audit (pat_id,actor_user_id,action,at,detail) VALUES (?,?,?,?,?)')
      .run(patId, actor, action, now(), JSON.stringify(detail));
  }

  sessions(user: number) {
    return this.db.prepare(`SELECT id,created_at,last_seen_at,expires_at,device FROM browser_sessions
      WHERE user_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY last_seen_at DESC`).all(user, now());
  }

  revoke(user: number, session: number) {
    this.db.prepare('UPDATE browser_sessions SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL').run(now(), session, user);
  }
}

export function browserToken(cookie: string | undefined) {
  const tokens = (cookie ?? '').split(';').map(c => c.trim()).filter(c => c.startsWith(SESSION_COOKIE + '='));
  return tokens.length === 1 ? tokens[0].slice(SESSION_COOKIE.length + 1) : undefined;
}

export function browserCookie(token: string, secure: boolean) {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${token ? SESSION_TTL_MS / 1000 : 0}${secure ? '; Secure' : ''}`;
}
