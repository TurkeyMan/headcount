// Opt-in disposable composition. No listener, provider/Host, native code or recovery.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AdmissionAuthority } from './admission.ts';
import type { Fence, Reservation } from './admission.ts';
import { CompanyGateway } from './company-gateway.ts';
import type { Authenticate } from './company-gateway.ts';
import { CompanyRegistry } from './company-registry.ts';
import { createCompanyTransport } from './company-transport.ts';
import type { ResolveCredential } from './company-transport.ts';
import type { AuthorizeManagement } from './management-resources.ts';
import type { AuthorizeManagementWrite } from './management-writes.ts';
import { modelFits } from './harness.ts';
import type { Harness, Session } from './harness.ts';

type Pin = Readonly<{ company: string; home: string; session: number; turn: number;
  account: number; model: string; runtime: 'claude' | 'codex'; request: string }>;
export type FixtureLaunch = Readonly<Pin & { reservation: string; incarnation: string;
  fence: Readonly<Fence>; environment: Readonly<{ HARNESS_HOME: string; HARNESS_COMPANY: string }> }>;
export type CompanyApplicationOptions = {
  registry: CompanyRegistry;
  homes: ReadonlyMap<string, Harness>;
  authenticate: Authenticate;
  schedulerCredential: unknown;
  resolveCredential: ResolveCredential;
  expectedOrigin: string;
  managementReads?: { authorize: AuthorizeManagement };
  managementWrites?: { authorize: AuthorizeManagementWrite };
  write: ConstructorParameters<typeof CompanyGateway>[3];
  authority: AdmissionAuthority;
  fence: Fence;
  now: () => number;
  // Trusted in-process fixture only. There is no real launch fallback or proof input.
  dispatch: (launch: FixtureLaunch) => Promise<'running' | 'uncertain'>;
};
export type TickReport = { ingested: number; dispatches: { company: string; session: number;
  reservation: string; status: 'running' | 'uncertain' }[]; blocked: { company: string; session: number; reason: string }[] };

/** Composes already supplied, disposable services. Owns no DBs or OS resources.
 * Initial pinned worker turns only; unbound/default/resume/switch paths deny here.
 * It never advances session lifecycle or manufactures terminal/never-started proof.
 */
export class CompanyApplication {
  readonly gateway: CompanyGateway;
  readonly handle: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  #homes: ReadonlyMap<string, Harness>;
  #options: CompanyApplicationOptions;
  #fence: Readonly<Fence>;
  #pins = new Map<string, Pin>();
  #pending?: Promise<TickReport>;
  #frozen = false;
  #closed = false;
  #lastAt?: number;

  constructor(options: CompanyApplicationOptions) {
    if (!(options.registry instanceof CompanyRegistry) || !(options.authority instanceof AdmissionAuthority)
      || !options.homes?.size || typeof options.authenticate !== 'function' || typeof options.resolveCredential !== 'function'
      || typeof options.write !== 'function' || typeof options.dispatch !== 'function' || typeof options.now !== 'function'
      || (options.managementReads !== undefined && typeof options.managementReads?.authorize !== 'function')
      || (options.managementWrites !== undefined && typeof options.managementWrites?.authorize !== 'function')
      || options.schedulerCredential === null || options.schedulerCredential === undefined
      || !options.fence?.owner || !Number.isSafeInteger(options.fence.epoch) || options.fence.epoch < 1) {
      throw Error('explicit application dependencies required');
    }
    for (const [company, h] of options.homes) {
      if (company !== h.context.id) throw Error('application home identity mismatch');
    }
    this.#homes = new Map(options.homes);
    this.#options = { ...options, homes: this.#homes };
    this.#fence = Object.freeze({ ...options.fence });
    this.gateway = new CompanyGateway(options.registry, this.#homes, options.authenticate, options.write,
      { authorizeManagement: options.managementReads?.authorize, managementWrites: options.managementWrites });
    this.#authorizeAll();
    this.handle = createCompanyTransport({ gateway: this.gateway, resolveCredential: options.resolveCredential,
      expectedOrigin: options.expectedOrigin, managementReads: options.managementReads !== undefined });
  }

  #key(company: string, request: string) { return JSON.stringify([company, request]); }
  #authorizeAll(): void {
    const allowed = new Set(this.gateway.companies(this.#options.schedulerCredential).map(c => c.id));
    for (const company of this.#homes.keys()) if (!allowed.has(company)) throw Error('scheduler company authorization required');
  }
  #time(): number {
    const at = this.#options.now();
    if (!Number.isFinite(at) || (this.#lastAt !== undefined && at < this.#lastAt)) throw Error('invalid or regressed application clock');
    this.#lastAt = at; return at;
  }
  #pin(company: string, h: Harness, session: Session): Pin {
    const staff = h.staff(session.staff_id);
    if (session.status !== 'queued' || staff.kind !== 'agent' || staff.status !== 'active'
      || session.end_requested || session.pause_now) throw Error('session not eligible');
    // Existing lifecycle handles these; this narrow fixture must not bypass it.
    if (session.turns !== 0 || session.sdk_session_id || session.switch_json || session.active_prompt) {
      throw Error('resume/switch/lifecycle adaptation required');
    }
    if (!session.account_id || !session.model || !session.runtime) throw Error('pinned account/model/runtime required');
    const account = h.account(session.account_id);
    if (account.provider !== session.runtime || !modelFits(account.provider, session.model)) throw Error('pinned runtime mismatch');
    const runtime = session.runtime;
    if (runtime === 'gemini') throw Error('coordinated provider contract has no Gemini runtime');   // coordinated homes stay fenced
    return Object.freeze({ company, home: h.context.home, session: session.id, turn: session.turns,
      account: account.id, model: session.model, runtime, request: `S-${session.id}:turn-${session.turns}` });
  }

  tick(): Promise<TickReport> {
    if (this.#closed || this.#frozen) return Promise.reject(Error('application closed or frozen'));
    // Install the promise before an injected callback can reenter this method.
    return this.#pending ??= Promise.resolve().then(() => this.#tick()).catch(error => {
      this.#frozen = true; throw error;
    }).finally(() => { this.#pending = undefined; });
  }

  async #tick(): Promise<TickReport> {
    const report: TickReport = { ingested: 0, dispatches: [], blocked: [] };
    if (this.#closed) return report;
    this.#authorizeAll();
    for (const [company, h] of this.#homes) {
      for (const session of h.db.all<Session>("SELECT * FROM sessions WHERE status='queued' ORDER BY id")) {
        let pin: Pin;
        try { pin = this.#pin(company, h, session); }
        catch (error) {
          report.blocked.push({ company, session: session.id, reason: (error as Error).message }); continue;
        }
        const key = this.#key(company, pin.request), old = this.#pins.get(key);
        if (old && JSON.stringify(old) !== JSON.stringify(pin)) throw Error('queued tuple changed; retained admission requires reconciliation');
        this.#options.authority.enqueue(this.#fence, { company, request: pin.request, account: String(pin.account) });
        this.#pins.set(key, pin); report.ingested++;
      }
    }
    while (!this.#closed) {
      this.#authorizeAll();
      const at = this.#time();
      const slot = this.#options.authority.admit(this.#fence, at);
      if (!slot) break;
      const pin = this.#pins.get(this.#key(slot.company, slot.request)), h = this.#homes.get(slot.company);
      if (!pin || !h || String(pin.account) !== slot.account) throw Error('unknown admitted tuple; retained slot');
      let current: Pin;
      try { current = this.#pin(pin.company, h, h.session(pin.session)); }
      catch {
        // Reserved only: no start intent issued. Leave it occupied for diagnosis.
        throw Error('admitted session changed; retained slot');
      }
      if (JSON.stringify(current) !== JSON.stringify(pin)) throw Error('admitted tuple changed; retained slot');
      const prepared: Reservation = this.#options.authority.prepareStart(this.#fence, slot.id, this.#time());
      const environment = Object.freeze({ HARNESS_HOME: pin.home, HARNESS_COMPANY: pin.company });
      const launch: FixtureLaunch = Object.freeze({ ...pin, reservation: prepared.id,
        incarnation: prepared.incarnation!, fence: this.#fence, environment });
      let status: 'running' | 'uncertain' = 'uncertain';
      try {
        if (await this.#options.dispatch(launch) === 'running') {
          this.#options.authority.running(this.#fence, prepared.id, prepared.incarnation!); status = 'running';
        }
      } catch { /* possible dispatch: retain starting capacity; never cancel or retry */ }
      report.dispatches.push({ company: pin.company, session: pin.session, reservation: prepared.id, status });
    }
    return report;
  }

  // Bar new work. No timeout release, inferred exit, native cleanup or DB closure.
  close(): void { this.#closed = true; }
}
