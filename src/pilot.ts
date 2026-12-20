// One explicitly requested worker turn for a registered secondary company, run beside the Serve company's host.
// Once constructed it starts disarmed: only a request written after construction can start anything, and only by
// consuming the operator's one-attempt enrollment before the runtime is exposed. Nothing retries, recovers or rearms by
// itself; every record that decides this lives in the operator directory.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { DB, now } from './db.ts';
import { Harness } from './harness.ts';
import type { Account, Session } from './harness.ts';
import { Host, RESTART_RESUME } from './host.ts';
import type { HostOptions } from './host.ts';
import { companyRootKey } from './company.ts';
import { knownExhaustion } from './worker-selection.ts';
import type { WebCompanies } from './web-companies.ts';

const hex = z.string().regex(/^[0-9a-f]{32}$/);
const handle = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const companyId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const binding = {
  version: z.literal(1), company: companyId, operator: handle, worker: handle,
  ticket: z.number().int().positive(), project: z.string().min(1), workdir: z.string().min(1),
  account: z.string().min(1), model: z.string().min(1),
  provider: z.enum(['claude', 'codex']).optional(),
  home: z.string().min(1).optional(),
  /** One attempt: spent before the runtime is exposed, never reusable. A further turn needs a new enrollment. */
  enrollment: hex,
};
const bindingSchema = z.strictObject(binding);
const requestSchema = z.strictObject({ ...binding, request: hex, requested_at: z.string() });
export type PilotBinding = z.infer<typeof bindingSchema>;
const REQUEST_FILE = /^([0-9a-f]{32})\.json$/;
const FIELDS = Object.keys(binding) as (keyof PilotBinding)[];
const SESSION_REF = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\/S-([1-9]\d*)$/;

const key = (path: string) => companyRootKey(realpathSync.native(path));
const within = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
const occupancyName = (company: string, session: number) => `${company}-S-${session}.json`;
const appendLog = (dir: string, entry: Record<string, unknown>) => {
  const line = { at: new Date().toISOString(), ...entry };
  appendFileSync(join(dir, 'pilot-log.jsonl'), JSON.stringify(line) + '\n');
  return line;
};

/** A missing or unreadable custody directory is ambiguous once Serve is configured. */
export function pilotOccupancy(dir: string, company: Harness): number {
  if (readdirSync(join(dir, 'occupied')).length) return 1;
  readdirSync(join(dir, 'enrollments'));
  return company.db.get("SELECT 1 FROM sessions WHERE status='running' OR active_prompt IS NOT NULL LIMIT 1") ? 1 : 0;
}

// ── Operator-side records: none of these opens a database ──

export function readPilotBinding(dir: string): PilotBinding {
  return bindingSchema.parse(JSON.parse(readFileSync(join(dir, 'pilot.json'), 'utf8')));
}

/** Give the binding a fresh one-attempt enrollment. Any earlier enrollment stays spent. */
export function writePilotEnrollment(dir: string): { enrollment: string } {
  const raw = JSON.parse(readFileSync(join(dir, 'pilot.json'), 'utf8'));
  const enrollment = randomBytes(16).toString('hex');
  const next = bindingSchema.parse({ ...raw, enrollment });
  writeFileSync(join(dir, 'pilot.json'), JSON.stringify(next, null, 2));
  return { enrollment };
}

/** Ask a running Serve for one turn under the current binding and enrollment. */
export function writePilotRequest(dir: string): { request: string; enrollment: string; path: string } {
  const pinned = readPilotBinding(dir), request = randomBytes(16).toString('hex');
  if (existsSync(join(dir, 'disabled'))) throw new Error('Pilot is disabled');
  if (existsSync(join(dir, 'enrollments', `${pinned.enrollment}.json`))) throw new Error('This enrollment is already used');
  mkdirSync(join(dir, 'requests'), { recursive: true });
  const path = join(dir, 'requests', `${request}.json`);
  const tmp = join(dir, 'requests', `.${request}.tmp`);
  writeFileSync(tmp, JSON.stringify({ ...pinned, request, requested_at: new Date().toISOString() }, null, 2), { flag: 'wx', flush: true });
  renameSync(tmp, path);
  return { request, enrollment: pinned.enrollment, path };
}

/**
 * The operator's statement that an unresolved pilot session no longer occupies a slot (its runtime is known to be gone).
 * Frees the shared slot only; the session's own record is unchanged. A later explicit request may then resume it.
 */
export function releasePilotSession(dir: string, ref: string): { released: string } {
  const m = SESSION_REF.exec(ref);
  if (!m) throw new Error('Session must be given as <company>/S-<n>');
  const name = occupancyName(m[1], Number(m[2]));
  mkdirSync(join(dir, 'released'), { recursive: true });
  const occupied = join(dir, 'occupied', name);
  const record = { released_at: new Date().toISOString(), company: m[1], session: ref,
    occupancy: existsSync(occupied) ? JSON.parse(readFileSync(occupied, 'utf8')) : null };
  writeFileSync(join(dir, 'released', name), JSON.stringify(record, null, 2));
  rmSync(occupied, { force: true });
  appendLog(dir, { company: m[1], event: 'released', session: ref });
  return { released: ref };
}

// ── The pilot inside Serve ──

type Outcome = 'denied' | 'held' | 'capacity' | 'occupied';
class Refused extends Error {
  readonly outcome: Outcome;
  constructor(outcome: Outcome, reason: string) { super(reason); this.outcome = outcome; }
}
const deny = (why: string): never => { throw new Refused('denied', why); };

export type PilotOptions = {
  dir: string; companies: WebCompanies;
  /** Turns the Serve's own host has running, the cap both share, and whether the Serve's operator pause is set. */
  primaryLoad: () => number; maxConcurrent: number; primaryHold: () => boolean;
  log?: (line: string) => void; pollMs?: number; host?: Partial<HostOptions>;
  /** Serve pins one binding at startup and recognizes no release or new enrollment in this directory. */
  serveBinding?: PilotBinding;
};

export class SecondaryPilot {
  readonly company: string;
  readonly dir: string;
  private h: Harness;
  private host: Host;
  private opts: PilotOptions;
  private boundAccount?: Account;
  private boundWorkdir?: string;
  private log: (line: string) => void;
  private timer?: ReturnType<typeof setInterval>;
  private turn?: Promise<void>;
  private readonly openedAt = Date.now();
  /** Disabled or stopped: no further turn in this process. */
  private closed = false;
  private dbClosed = false;

  /** Validate the directory and the company, open the company's own runtime handle, and disarm any request already waiting. */
  constructor(opts: PilotOptions) {
    this.opts = opts;
    this.log = opts.log ?? (line => console.error(line));
    if (!statSync(opts.dir).isDirectory()) throw new Error('Pilot directory must be an existing directory');
    this.dir = realpathSync.native(opts.dir);
    const dirKey = companyRootKey(this.dir);
    for (const c of opts.companies.list) {
      const home = companyRootKey(c.h.context.home);
      if (within(home, dirKey) || within(dirKey, home)) throw new Error(`Pilot directory must be outside every company home (${c.id})`);
    }
    const pinned = opts.serveBinding ?? readPilotBinding(this.dir);
    const entry = opts.companies.get(pinned.company);
    if (!entry || entry.primary) throw new Error(`Pilot company ${pinned.company} must be a registered secondary company`);
    if (entry.operator !== pinned.operator) throw new Error(`Pilot operator must be the registered operator of ${pinned.company}`);
    this.company = entry.id;
    // Its own handle on the validated context: the web keeps its fenced one.
    const db = new DB(entry.h.context);
    try {
      this.h = new Harness(db);
      if (opts.serveBinding) {
        this.boundWorkdir = this.workdirKey(pinned.workdir);
        this.boundAccount = this.h.accounts().find(a => a.name === pinned.account && a.provider === pinned.provider);
        if (!this.boundAccount || this.boundAccount.disabled_at || this.boundAccount.kind === 'api_key_env')
          throw Error(`pilot account ${pinned.account} must be an enabled ${pinned.provider} sign-in`);
      }
      // The Host constructor refuses provider-enrolled homes. No start(): no tick, recovery, wake, nudge, sweep or probe.
      this.host = new Host(this.h, { log: line => this.log(`[${this.company}] ${line}`), ...opts.host,
        sharedWorkdirs: [], accountProbes: false, maxConcurrent: 1 });
      for (const name of this.pending()) this.consume(name, true);
      this.record({ event: 'enabled', binding: this.qualified(pinned) });
      for (const name of this.files('occupied')) this.record({ event: 'unresolved', occupancy: name, reason: 'left by an earlier Serve; holds one slot pending reconciliation' });
    } catch (error) { db.raw.close(); throw error; }
  }

  start() {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => { try { this.poll(); } catch (e) { this.log(`[pilot] poll failed: ${(e as Error).message}`); } }, this.opts.pollMs ?? 2000);
  }

  /** Turns this pilot holds against the shared cap (0 or 1). Never throws: an unreadable state counts as occupied. */
  load(): number {
    try {
      if (this.turn || this.host.busy) return 1;
      if (this.opts.serveBinding) return this.dbClosed ? 1 : pilotOccupancy(this.dir, this.h);
      if (this.files('occupied').length) return 1;
      if (this.dbClosed) return 0;
      return this.unresolved().length ? 1 : 0;
    } catch { return 1; }
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // Stopping a host that ran nothing would only write its marker into the company home.
    if (this.turn) await this.host.stop().catch(e => this.log(`[pilot] ${this.company} host stop: ${(e as Error).message}`));
    await this.turn;
  }

  close() { this.dbClosed = true; this.h.db.raw.close(); }

  // ── internals ──

  private files(sub: string): string[] {
    const dir = join(this.dir, sub);
    return existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.json') && !n.startsWith('.')).sort() : [];
  }
  private pending(): string[] { return this.files('requests').filter(n => REQUEST_FILE.test(n)); }

  /** The operator released this session after it last changed. */
  private released(s: Pick<Session, 'id' | 'updated_at'>): boolean {
    const path = join(this.dir, 'released', occupancyName(this.company, s.id));
    if (!existsSync(path)) return false;
    try { return Date.parse(JSON.parse(readFileSync(path, 'utf8')).released_at) >= Date.parse(s.updated_at); } catch { return false; }
  }

  /** Sessions of this company left mid-turn (an earlier crash, or a restored database) and not released by the operator. */
  private unresolved(): Session[] {
    return this.h.db.all<Session>(`SELECT * FROM sessions WHERE status='running' OR active_prompt IS NOT NULL`).filter(s => !this.released(s));
  }

  private poll() {
    if (existsSync(join(this.dir, 'disabled')) && !this.closed) { this.record({ event: 'disabled' }); void this.stop(); }
    for (const name of this.pending()) {
      const taken = this.consume(name);
      if (taken) this.decide(taken.request, taken.raw);
    }
  }

  /** Exclusive consumption of the request file before reading or acting. A consumed request is never acted on again. */
  private consume(name: string, stale = false): { request: string; raw: string | undefined } | undefined {
    const request = REQUEST_FILE.exec(name)![1], path = join(this.dir, 'requests', name);
    let raw: string | undefined;
    try { raw = readFileSync(path, 'utf8'); } catch { /* removed meanwhile: still consumed below */ }
    mkdirSync(join(this.dir, 'consumed'), { recursive: true });
    try { writeFileSync(join(this.dir, 'consumed', name), JSON.stringify({ request, consumed_at: new Date().toISOString(), pid: process.pid }), { flag: 'wx' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      rmSync(path, { force: true });
      this.record({ event: 'replayed', request, reason: 'request already consumed' });
      return;
    }
    rmSync(path, { force: true });
    if (stale) { this.record({ event: 'stale', request, reason: 'present before this Serve started; never launched' }); return; }
    this.record({ event: 'consumed', request });
    return { request, raw };
  }

  private decide(request: string, raw: string | undefined) {
    let spent = false;
    try {
      if (this.closed) deny('pilot is disabled or stopped in this Serve');
      if (raw === undefined) deny('request file was unreadable');
      let r: z.infer<typeof requestSchema>;
      try { r = requestSchema.parse(JSON.parse(raw!)); } catch { return deny('request is malformed'); }
      if (r.request !== request) deny('request id does not match its file');
      let pinned: PilotBinding;
      try { pinned = readPilotBinding(this.dir); } catch { return deny('pilot.json is missing or invalid'); }
      for (const f of FIELDS) if (r[f] !== pinned[f]) deny(`request ${f} differs from pilot.json`);
      const startup = this.opts.serveBinding;
      const requestedAt = Date.parse(r.requested_at);
      if (startup && (!Number.isFinite(requestedAt) || requestedAt < this.openedAt || requestedAt > Date.now()))
        deny('request did not originate in this Serve window');
      if (startup && FIELDS.some(f => pinned[f] !== startup[f])) deny('pilot.json differs from the Serve startup binding');
      if (pinned.company !== this.company) deny('pilot.json names another company than this Serve enabled');
      if (startup && readdirSync(join(this.dir, 'enrollments')).length) deny('this pilot has already spent its one enrollment');
      if (existsSync(join(this.dir, 'enrollments', `${pinned.enrollment}.json`))) deny('enrollment already used');
      const claim = () => {
        if (this.opts.primaryHold()) throw new Refused('held', 'the Serve operator pause is set');
        if (this.load()) throw new Refused('occupied', `the pilot slot is held: ${this.occupancy().join(', ') || 'unavailable or in progress'}`);
        if (this.opts.primaryLoad() + 1 > this.opts.maxConcurrent) throw new Refused('capacity', 'the shared Serve cap is full');
        return this.prepare(pinned, request, () => { spent = true; });
      };
      // Serialize admission with the primary's operator pause and claim synchronously against its running count.
      const primary = startup && this.opts.companies.list.find(c => c.primary);
      const sid = primary ? primary.h.db.tx(claim) : claim();
      this.record({ event: 'started', request, enrollment: pinned.enrollment, session: this.ref('S', sid), worker: `${this.company}/@${pinned.worker}`, ticket: this.ref('T', pinned.ticket) });
      this.emit(sid, pinned, 'pilot.started', `Operator pilot start for ${this.ref('S', sid)}`);
      let completed = false;
      this.turn = this.host.runTurn(sid, () => { completed = true; }).then(() => this.settle(sid, pinned, request, completed)).catch((error: Error) => {
        this.record({ event: 'unresolved', request, session: this.ref('S', sid), reason: `turn outcome unknown: ${error.message}` });
      }).finally(() => { this.turn = undefined; });
    } catch (error) {
      if (error instanceof Refused) { this.record({ event: error.outcome, request, reason: error.message }); return; }
      // Unexpected after the enrollment was spent: its occupancy record stays until the operator releases it.
      this.record({ event: spent ? 'unresolved' : 'denied', request, reason: (error as Error).message });
    }
  }

  /**
   * Only a turn the runtime finished normally (idle, or ended on request) frees the slot. An abort, a host stop, a limit,
   * an error or a requeue proves nothing about the runtime's process tree, so the occupancy stays for the operator.
   */
  private settle(sid: number, p: PilotBinding, request: string, completed: boolean) {
    const s = this.h.session(sid);
    if (!completed || s.status === 'running' || s.active_prompt) {
      this.record({ event: 'unresolved', request, session: this.ref('S', sid), status: s.status, error: s.error,
        reason: 'the turn did not finish normally; its occupancy stays until released' });
      return;
    }
    rmSync(join(this.dir, 'occupied', occupancyName(this.company, sid)), { force: true });
    this.record({ event: 'finished', request, session: this.ref('S', sid), status: s.status, error: s.error, turns: s.turns });
    this.emit(sid, p, 'pilot.finished', `Pilot turn for ${this.ref('S', sid)} ended: ${s.status}${s.error ? ` (${s.error})` : ''}`);
  }

  private occupancy(): string[] {
    return [...this.files('occupied').map(n => `${n.replace(/\.json$/, '').replace(/-S-(\d+)$/, '/S-$1')} (occupancy record)`),
      ...(this.dbClosed ? [] : this.unresolved().map(s => `${this.ref('S', s.id)} (mid-turn in the company database)`))];
  }

  /**
   * Validate every binding against this company's own records, then, in one transaction, queue exactly one pinned turn,
   * spend the enrollment and record the occupancy. A refusal rolls the queueing back and spends nothing.
   */
  private prepare(p: PilotBinding, request: string, onSpend: () => void): number {
    const h = this.h;
    const workdir = this.workdirKey(p.workdir);
    if (this.boundWorkdir && workdir !== this.boundWorkdir) deny('workdir differs from the Serve startup binding');
    return h.db.tx(() => {
      const account = h.accounts().find(a => a.name === p.account) ?? deny(`account ${p.account} not found`);
      const bound = this.boundAccount;
      if (bound && (account.id !== bound.id || account.kind !== bound.kind || account.value !== bound.value))
        deny(`account ${p.account} differs from the Serve startup binding`);
      if (account.disabled_at) deny(`account ${p.account} is disabled`);
      if (p.provider && account.provider !== p.provider) deny(`account ${p.account} does not use ${p.provider}`);
      if (account.kind === 'default' && this.opts.serveBinding) {
        const signIn = this.profileKey(account);
        for (const c of this.opts.companies.list) {
          for (const other of c.h.accounts()) {
            if (other.provider === account.provider && this.profileKey(other) === signIn)
              this.checkUsage(c.h, other, p.model);
          }
        }
      } else {
        if (account.kind !== 'config_dir') deny(`account ${p.account} must be its own config directory`);
        if (this.sharedSignIns().has(this.signInKey(account.value))) deny(`account ${p.account} uses a sign-in another launcher in this Serve also uses`);
      }
      this.checkUsage(h, account, p.model);
      let worker;
      try { worker = h.staff(p.worker); } catch { return deny(`worker @${p.worker} not found`); }
      if (worker.kind !== 'agent' || worker.status !== 'active') deny(`@${p.worker} must be an active agent`);
      const ticket = h.db.get<{ status: string; assignee_id: number | null; project_id: number | null }>(
        'SELECT status, assignee_id, project_id FROM tickets WHERE id=?', p.ticket) ?? deny(`ticket T-${p.ticket} not found`);
      if (['done', 'cancelled'].includes(ticket.status)) deny(`ticket T-${p.ticket} is ${ticket.status}`);
      if (ticket.assignee_id !== worker.id) deny(`ticket T-${p.ticket} is not assigned to @${p.worker}`);
      let project;
      try { project = h.project(p.project); } catch { return deny(`project ${p.project} not found`); }
      if (ticket.project_id !== project.id) deny(`ticket T-${p.ticket} is not in project ${p.project}`);
      const granted = [...new Set(h.grantedDirs(worker.id).map(d => this.workdirKey(d)))];
      if (granted.length !== 1 || granted[0] !== workdir) deny(`@${p.worker}'s open tickets must grant exactly ${p.workdir}`);
      const others = h.db.all<Session>(`SELECT * FROM sessions WHERE (status='running' OR active_prompt IS NOT NULL) AND staff_id<>?`, worker.id);
      if (others.length) throw new Refused('occupied', 'another session of this company is mid-turn');
      const live = h.activeSession(worker.id);
      if (live && this.opts.serveBinding) deny(`@${p.worker} already has a live session; use a fresh pilot worker`);
      if (live && live.ticket_id !== null && live.ticket_id !== p.ticket) deny(`@${p.worker}'s live session is on another ticket`);
      if (live && (live.status === 'running' || live.active_prompt)) {
        // Only a session the operator released: back in the queue as Host startup would put it, with what it was given.
        if (!this.released(live)) throw new Refused('occupied', `${this.ref('S', live.id)} is mid-turn`);
        const active: { text?: string } | null = live.active_prompt ? JSON.parse(live.active_prompt) : null;
        h.db.run(`UPDATE sessions SET status='queued', prompt=?, active_prompt=NULL, pause_now=0, interrupt_by=NULL, updated_at=? WHERE id=?`,
          [RESTART_RESUME, active?.text, live.prompt].filter(Boolean).join('\n\n'), now(), live.id);
        h.db.run('UPDATE notices SET claimed_session=NULL WHERE claimed_session=?', live.id);
      }
      const text = `Operator pilot start: work on your assigned ticket T-${p.ticket}. Read it with ticket_get first.` +
        (this.opts.serveBinding ? ` Include the smoke marker ${request} in your reply.` : '');
      let id: number;
      if (live) id = h.queuePrompt(worker.id, text, { ticket_id: p.ticket, wake: ['other'] });
      else {
        // Pinned here rather than chosen: role selection would refuse or substitute an unprobed account.
        const pos = h.seatsOf(worker.id)[0];
        if (pos && h.positionWorkdirs(pos.id).length) deny(`@${p.worker}'s role grants extra work directories`);
        id = h.db.insertSession(`INSERT INTO sessions (staff_id,position_id,status,prompt,prompt_convs,prompt_wake,ticket_id,role_workdir_ids,account_id,runtime,model,created_at,updated_at)
          VALUES (?,?,'queued',?,'[]',?,?,'[]',?,?,?,?,?)`, worker.id, pos?.id ?? null, text, JSON.stringify(['start', 'other']), p.ticket,
          account.id, account.provider, p.model, now(), now());
        h.setSwitchState(id, { explicit: true });
      }
      const s = h.session(id);
      const state = h.switchState(s);
      if (state.pending || state.handover || state.live_handover || state.to_session) deny('the session has a pending switch or handover');
      if (h.sessionRoleWorkdirs(s).length) deny(`@${p.worker}'s role grants extra work directories`);
      if (h.sessionAdditionalWorkdirs(s).length) deny(`@${p.worker} has additional project, worker or session folders`);
      if (s.account_id !== account.id || s.runtime !== account.provider) deny('the session runs on another account');
      // The enrolled model is what runs and what exhaustion was checked against: an existing session on another model is refused.
      if (s.model !== p.model) deny(`the session runs ${s.model ?? 'the provider default'}, not the enrolled ${p.model}`);
      try { h.validateSessionExecution(s); } catch (e) { deny(`execution tuple invalid: ${(e as Error).message}`); }
      // Spend the enrollment, then record the occupancy, both before any runtime exists. A second spend fails here.
      const at = new Date().toISOString(), session = this.ref('S', id);
      mkdirSync(join(this.dir, 'enrollments'), { recursive: true });
      mkdirSync(join(this.dir, 'occupied'), { recursive: true });
      try { writeFileSync(join(this.dir, 'enrollments', `${p.enrollment}.json`), JSON.stringify({ enrollment: p.enrollment, request, session, at }), { flag: 'wx', flush: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') deny('enrollment already used'); throw error; }
      onSpend();
      const tmp = join(this.dir, 'occupied', `.${occupancyName(this.company, id)}.tmp`);
      writeFileSync(tmp, JSON.stringify({ company: this.company, session, enrollment: p.enrollment, request, at }), { flush: true });
      renameSync(tmp, join(this.dir, 'occupied', occupancyName(this.company, id)));
      return id;
    });
  }

  private workdirKey(path: string): string {
    let k: string;
    try { if (!statSync(path).isDirectory()) deny(`${path} is not a directory`); k = key(path); } catch (e) { if (e instanceof Refused) throw e; return deny(`workdir ${path} is unavailable`); }
    for (const c of this.opts.companies.list) if (within(companyRootKey(c.h.context.home), k)) deny(`workdir ${path} is inside a company home`);
    return k;
  }

  private signInKey(path: string): string { try { return key(path); } catch { return companyRootKey(resolve(path)); } }

  private profileKey(account: Account): string | undefined {
    if (account.kind === 'config_dir') return this.signInKey(account.value);
    if (account.kind !== 'default') return undefined;
    const path = account.provider === 'codex' ? process.env.CODEX_HOME || join(homedir(), '.codex')
      : process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    return this.signInKey(path);
  }

  private checkUsage(h: Harness, account: Account, model: string) {
    const ref = `${h.context.id}/${account.name}`;
    const pause = h.accountPause(account, model);
    if (pause) deny(`account ${ref} is held until ${pause.until} (${pause.reason})`);
    const exhausted = knownExhaustion(account, model);
    if (exhausted) deny(`account ${ref} has used all of ${exhausted.key} for ${model}${exhausted.resets_at ? ` until ${exhausted.resets_at}` : ''}`);
  }

  /** Every sign-in another launcher in this Serve can reach: the machine defaults and each other company's configured directories. */
  private sharedSignIns(): Set<string> {
    const out = new Set<string>();
    for (const p of [process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, join(homedir(), '.claude'), join(homedir(), '.codex')])
      if (p) out.add(this.signInKey(p));
    for (const c of this.opts.companies.list) if (c.id !== this.company)
      for (const a of c.h.accounts()) if (a.kind === 'config_dir') out.add(this.signInKey(a.value));
    return out;
  }

  private ref(kind: 'S' | 'T', id: number) { return `${this.company}/${kind}-${id}`; }
  private qualified(p: PilotBinding) {
    return { ...p, worker: `${p.company}/@${p.worker}`, operator: `${p.company}/@${p.operator}`, ticket: `${p.company}/T-${p.ticket}`, project: `${p.company}/P:${p.project}` };
  }

  /** Company-local record of the pilot, attributed to the operator. No notices. */
  private emit(session: number, p: PilotBinding, type: string, summary: string) {
    try {
      this.h.emit({ type, entity: ['session', session], actor: this.h.staff(p.operator).id, summary, explicitOnly: true,
        payload: { company: this.company, session: this.ref('S', session), ticket: this.ref('T', p.ticket), enrollment: p.enrollment } });
    } catch (e) { this.log(`[pilot] ${this.company} event not recorded: ${(e as Error).message}`); }
  }

  /** Append-only operator log outside every company home; every reference carries the company. */
  private record(entry: Record<string, unknown>) {
    let line: Record<string, unknown> = { at: new Date().toISOString(), company: this.company, ...entry };
    try { line = appendLog(this.dir, { company: this.company, ...entry }); }
    catch (e) { this.log(`[pilot] operator log write failed: ${(e as Error).message}`); }
    this.log(`[pilot] ${JSON.stringify(line)}`);
  }
}
