// D-30: disposable session-home use ONLY. No production host wiring or OS fencing.
import { closeSync, copyFileSync, constants, openSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AdmissionStore, State } from './admission.ts';

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const finite = z.number().finite();
const request = { company: z.string().min(1), request: z.string().min(1), account: z.string().min(1) };
const stateSchema = z.object({
  epoch: integer, owner: z.string().min(1).optional(), sequence: integer, lastCompany: z.string().optional(),
  policy: z.object({ globalCap: integer, companyCaps: z.record(z.string(), integer), identities: z.record(z.string(), z.string().min(1)),
    signIns: z.record(z.string(), z.object({ observedAt: finite, validUntil: finite, holdUntil: finite,
      windows: z.array(z.number().min(0).max(100).nullable()), maxConcurrent: integer }).strict()) }).strict(),
  queues: z.array(z.object(request).strict()),
  reservations: z.array(z.object({ ...request, id: z.string().min(1), signIn: z.string().min(1),
    phase: z.enum(['reserved', 'starting', 'running', 'released']), incarnation: z.string().min(1).optional() }).strict()),
}).strict();
function checked(value: unknown): State {
  const state = stateSchema.parse(value);
  const ids = new Set<string>(), requests = new Set<string>();
  for (const r of [...state.queues, ...state.reservations]) {
    const key = JSON.stringify([r.company, r.request]);
    if (requests.has(key)) throw Error('duplicate authority request');
    requests.add(key);
  }
  for (const r of state.reservations) {
    if (ids.has(r.id) || ((r.phase === 'starting' || r.phase === 'running') && !r.incarnation)) throw Error('invalid reservation');
    ids.add(r.id);
  }
  if ((state.epoch > 0) !== !!state.owner) throw Error('invalid owner epoch');
  return state;
}
type Metadata = { format: number; generation: string; registry_revision: string; state_json: string };

export class DisposableAuthorityStore implements AdmissionStore {
  #db: DatabaseSync;
  #busy = false;
  readonly generation: string;
  readonly registryRevision: string;
  private constructor(db: DatabaseSync, generation: string, registryRevision: string) {
    this.#db = db; this.generation = generation; this.registryRevision = registryRevision;
  }
  static createNew(path: string, registryRevision: string, initial: State): DisposableAuthorityStore {
    if (!registryRevision) throw Error('missing registry revision');
    checked(initial);
    // Exclusive creation is explicit. A partial file after crash is never silently recreated.
    closeSync(openSync(path, 'wx', 0o600));
    const generation = randomUUID(), db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
      db.exec(`CREATE TABLE authority (id INTEGER PRIMARY KEY CHECK(id=1), format INTEGER NOT NULL,
        generation TEXT NOT NULL, registry_revision TEXT NOT NULL, state_json TEXT NOT NULL);
        CREATE TABLE supervisor_evidence (reservation TEXT NOT NULL, incarnation TEXT NOT NULL,
          evidence_json TEXT NOT NULL, PRIMARY KEY(reservation,incarnation));`);
      db.prepare('INSERT INTO authority VALUES (1,1,?,?,?)').run(generation, registryRevision, JSON.stringify(initial));
      db.exec('COMMIT');
      return new DisposableAuthorityStore(db, generation, registryRevision);
    } catch (error) { db.close(); throw error; }
  }
  static reopen(path: string, generation: string, registryRevision: string): DisposableAuthorityStore {
    // rw open refuses absent files; do not rely on SQLite's default create behavior.
    closeSync(openSync(path, 'r+'));
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
      const store = new DisposableAuthorityStore(db, generation, registryRevision);
      store.transaction(() => {}); // schema, metadata and complete retained state must already exist
      return store;
    } catch (error) { db.close(); throw error; }
  }
  transaction<T>(change: (state: State) => T): T {
    if (this.#busy) throw Error('nested authority transaction');
    this.#busy = true;
    let begun = false;
    try {
      this.#db.exec('BEGIN IMMEDIATE'); begun = true;
      const row = this.#db.prepare('SELECT * FROM authority WHERE id=1').get() as Metadata | undefined;
      if (!row || row.format !== 1 || row.generation !== this.generation || row.registry_revision !== this.registryRevision) throw Error('authority metadata mismatch');
      const state = checked(JSON.parse(row.state_json));
      const result = change(state);
      if (result && typeof (result as { then?: unknown }).then === 'function') throw Error('authority callback must be synchronous');
      checked(state);
      this.#db.prepare('UPDATE authority SET state_json=? WHERE id=1').run(JSON.stringify(state));
      this.#db.exec('COMMIT'); begun = false;
      return result;
    } catch (error) {
      if (begun) this.#db.exec('ROLLBACK');
      throw error;
    } finally { this.#busy = false; }
  }
  // Caller must bar admissions/starts and retain uncertain capacity before snapshot.
  // DELETE/FULL journal is intentional: no WAL sidecar can be omitted from this copy.
  backupQuiescent(destination: string): void {
    if (this.#busy) throw Error('authority transaction active');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const mode = this.#db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      if (mode.journal_mode !== 'delete') throw Error('unexpected authority journal mode');
      copyFileSync(this.#db.location()!, destination, constants.COPYFILE_EXCL);
    } finally { this.#db.exec('ROLLBACK'); }
  }
  close(): void { this.#db.close(); }
}
