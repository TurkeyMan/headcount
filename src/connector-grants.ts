import type { DatabaseSync } from 'node:sqlite';
import type { ConnectorAction } from './connector-approvals.ts';

export type ConnectorScope = 'session' | 'role' | 'project' | 'company';
export type ConnectorContext = { company: string; session: number; role: number | null; project: number | null };

type Grant = { id: number; scope: ConnectorScope; target: number; action: string; created_at: string; expires_at: number | null; revoked_at: string | null };

const scopes = ['session', 'role', 'project', 'company'] as const;
function scopeTarget(context: ConnectorContext, scope: ConnectorScope): number | null {
  if (scope === 'company') return 0;
  if (scope === 'session' || scope === 'role' || scope === 'project') return context[scope];
  return null;
}

/** Supply an isolated database handle. Management callers must pass the separate operator-authority check.
 * The ordinary company database and its MCP tools must never expose this authority.
 */
export class ConnectorGrants {
  #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS connector_grants (
        id INTEGER PRIMARY KEY,
        company TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('session','role','project','company')),
        target INTEGER NOT NULL,
        action TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at INTEGER,
        revoked_at TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS connector_grants_active
        ON connector_grants(company,scope,target,action) WHERE revoked_at IS NULL;
      CREATE TABLE IF NOT EXISTS connector_grant_audit (
        id INTEGER PRIMARY KEY,
        grant_id INTEGER NOT NULL REFERENCES connector_grants(id),
        operation TEXT NOT NULL CHECK(operation IN ('create','revoke','use','expiry')),
        approval_id TEXT NOT NULL,
        expires_at INTEGER,
        at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) STRICT;
    `);
  }

  list(company: string): Grant[] {
    return this.#db.prepare('SELECT id, scope, target, action, created_at, expires_at, revoked_at FROM connector_grants WHERE company=? ORDER BY id')
      .all(company) as Grant[];
  }

  scopes(context: ConnectorContext): ConnectorScope[] {
    return scopes.filter(scope => scopeTarget(context, scope) !== null);
  }

  create(context: ConnectorContext, scope: ConnectorScope, action: ConnectorAction, approvalId: string, record: (id: number) => void): number {
    const target = scopeTarget(context, scope);
    if (target === null) throw new Error('Connector approval scope has no matching context');
    return this.#transaction(() => {
      const key = [context.company, scope, target, JSON.stringify(action)] as const;
      const expired = this.#db.prepare(`
        UPDATE connector_grants SET revoked_at=CURRENT_TIMESTAMP
        WHERE company=? AND scope=? AND target=? AND action=? AND revoked_at IS NULL AND expires_at<=? RETURNING id
      `).get(...key, Date.now()) as { id: number } | undefined;
      if (expired) this.#audit(expired.id, 'revoke', approvalId);
      const created = this.#db.prepare(`
        INSERT INTO connector_grants (company,scope,target,action) VALUES (?,?,?,?)
        ON CONFLICT(company,scope,target,action) WHERE revoked_at IS NULL DO NOTHING RETURNING id
      `).get(...key) as { id: number } | undefined;
      const grant = created ?? this.#db.prepare(`
        SELECT id FROM connector_grants WHERE company=? AND scope=? AND target=? AND action=? AND revoked_at IS NULL
      `).get(...key) as { id: number };
      if (created) this.#audit(grant.id, 'create', approvalId);
      record(grant.id);
      return grant.id;
    });
  }

  /** Adjust when a grant expires. Its original authorization and exact matcher stay intact. */
  setExpiry(company: string, id: number, expiresAt: number): boolean {
    const now = Date.now();
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;
    return this.#transaction(() => {
      const result = this.#db.prepare(`
        UPDATE connector_grants SET expires_at=?
        WHERE company=? AND id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)
      `).run(expiresAt, company, id, now);
      if (!result.changes) return false;
      this.#audit(id, 'expiry', '', expiresAt);
      return true;
    });
  }

  revoke(company: string, id: number): boolean {
    return this.#transaction(() => {
      const result = this.#db.prepare('UPDATE connector_grants SET revoked_at=CURRENT_TIMESTAMP WHERE company=? AND id=? AND revoked_at IS NULL')
        .run(company, id);
      if (!result.changes) return false;
      this.#audit(id, 'revoke', '');
      return true;
    });
  }

  /** Check in the same transaction as admission. No other process can revoke between matching and recording use. */
  admit(context: ConnectorContext, action: ConnectorAction, approvalId: string): number | undefined {
    return this.#transaction(() => {
      const row = this.#db.prepare(`
        SELECT id FROM connector_grants
        WHERE company=? AND action=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?) AND (
          scope='session' AND target=? OR scope='role' AND target=? OR scope='project' AND target=? OR scope='company'
        )
        ORDER BY CASE scope WHEN 'session' THEN 1 WHEN 'role' THEN 2 WHEN 'project' THEN 3 ELSE 4 END, id
        LIMIT 1
      `).get(context.company, JSON.stringify(action), Date.now(), context.session, context.role, context.project) as { id: number } | undefined;
      if (row) this.#audit(row.id, 'use', approvalId);
      return row?.id;
    });
  }

  #audit(id: number, operation: 'create' | 'revoke' | 'use' | 'expiry', approvalId: string, expiresAt: number | null = null) {
    this.#db.prepare('INSERT INTO connector_grant_audit (grant_id,operation,approval_id,expires_at) VALUES (?,?,?,?)').run(id, operation, approvalId, expiresAt);
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}
