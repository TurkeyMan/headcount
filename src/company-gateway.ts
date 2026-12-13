// Disposable routing adapter. No listener, production authentication or provider entry.
import { randomUUID } from 'node:crypto';
import { CompanyRegistry } from './company-registry.ts';
import type { RegisteredCompany } from './company-registry.ts';
import type { Harness } from './harness.ts';
import { paneStaffSummary, paneSessionLog, webConversation } from './web-message-resources.ts';
import { parseManagementRead, managementValue } from './management-resources.ts';
import type { AuthorizeManagement } from './management-resources.ts';
import { parseManagedCommand, describeMutation, executeManagedTool, ManagementDenied } from './management-writes.ts';
import type { AuthorizeManagementWrite, MutationScope } from './management-writes.ts';

export type VerifiedPrincipal = { id: string; staff: Readonly<Record<string, string>> };
export type Authenticate = (credential: unknown) => VerifiedPrincipal | null;
export type Origin = { company: string; companyLabel: string; registryRevision: string; principal: string; request: string };
export type CompanyOutcome = Origin & ({ ok: true; value: unknown } | { ok: false; error: string }
  | { ok: null; state: 'unknown' });
type Binding = { registration: RegisteredCompany; harness: Harness; principal: VerifiedPrincipal; staffId: number };
type Write = (binding: Readonly<{ harness: Harness; staffId: number; origin: Origin }>, command: unknown) => Promise<unknown>;
export type PaneGrant = Readonly<{ company: string; principal: string; staffId: number;
  resource: 'staff-summary' | 'session-log'; target: string }>;
export type AuthorizePane = (request: PaneGrant) => boolean;

export class CompanyGateway {
  #registry: CompanyRegistry;
  #homes: ReadonlyMap<string, Harness>;
  #authenticate: Authenticate;
  #write: Write;
  #authorizePane?: AuthorizePane;
  #authorizeManagement?: AuthorizeManagement;
  #authorizeWrites?: AuthorizeManagementWrite;
  #writeScopes = new Map<string, { scope: MutationScope; staffId: number }>();
  #writesFrozen = false;
  #outcomes = new Map<string, CompanyOutcome>();
  constructor(registry: CompanyRegistry, homes: ReadonlyMap<string, Harness>, authenticate: Authenticate, write: Write,
    options: { authorizePane?: AuthorizePane; authorizeManagement?: AuthorizeManagement;
      managementWrites?: { authorize: AuthorizeManagementWrite } } = {}) {
    this.#registry = registry; this.#homes = new Map(homes); this.#authenticate = authenticate; this.#write = write;
    this.#authorizePane = options.authorizePane;
    this.#authorizeManagement = options.authorizeManagement;
    if (options.managementWrites !== undefined && typeof options.managementWrites?.authorize !== 'function')
      throw Error('explicit management write policy required');
    this.#authorizeWrites = options.managementWrites?.authorize;
    // Validate every supplied runtime context before requests can reach local IDs.
    for (const [id, h] of this.#homes) {
      if (id !== h.context.id) throw Error('runtime company mismatch');
    }
  }
  #bind(credential: unknown, company: string): Binding {
    const principal = this.#authenticate(credential);
    if (!principal) throw Error('authentication required');
    const registration = this.#registry.authorize(company, principal.id);
    const harness = this.#homes.get(company), handle = principal.staff[company];
    if (!harness || harness.context.home !== registration.context.home || !handle) throw Error('company binding unavailable');
    const staff = harness.staff(handle);
    if (staff.status !== 'active' || staff.kind !== 'human') throw Error('principal mapping unavailable');
    return { registration, harness, principal: structuredClone(principal), staffId: staff.id };
  }
  companies(credential: unknown) {
    const principal = this.#authenticate(credential);
    if (!principal) throw Error('authentication required');
    return this.#registry.visible(principal.id).filter(c => { try { this.#bind(credential, c.id); return true; } catch { return false; } });
  }
  read(credential: unknown, company: string, resource: 'tickets' | 'events') {
    if (this.#authorizeWrites) throw new ManagementDenied();
    const { harness } = this.#bind(credential, company);
    if (resource !== 'tickets' && resource !== 'events') throw Error('unknown company resource');
    return { company, value: resource === 'tickets' ? harness.findTickets({ open_only: false }) : harness.recentEvents(100) };
  }
  // D54: company membership alone grants neither staff metadata nor raw session logs.
  readPane(credential: unknown, company: string, path: string) {
    if (this.#authorizeWrites) throw new ManagementDenied();
    const bound = this.#bind(credential, company), { harness, staffId, principal } = bound;
    let value: unknown;
    const staff = /^staff\/([\w-]+)$/.exec(path);
    const conversation = /^conversation\/C-([1-9]\d*)$/.exec(path);
    const log = /^session\/S-([1-9]\d*)\/log\?tail=400$/.exec(path);
    const grant = (resource: PaneGrant['resource'], target: string) => {
      if (this.#authorizePane?.(Object.freeze({ company, principal: principal.id, staffId, resource, target })) !== true)
        throw Error('Pane resource denied');
    };
    if (staff) { grant('staff-summary', staff[1]); value = paneStaffSummary(harness, staffId, staff[1]); }
    else if (conversation && Number.isSafeInteger(Number(conversation[1])))
      value = webConversation(harness, staffId, Number(conversation[1]));
    else if (log && Number.isSafeInteger(Number(log[1]))) {
      const id = Number(log[1]);
      grant('session-log', `S-${id}`);
      if (!harness.canViewBroadcastRecord(staffId, harness.session(id))) throw Error('Pane resource denied');
      value = paneSessionLog(harness, id, 400);
      if (!harness.canViewBroadcastRecord(staffId, harness.session(id))) throw Error('Pane resource denied');
    } else throw Error('Unknown pane resource');
    return { company, value };
  }
  // D65 grants name each complete projection, independently of ordinary company membership.
  readManagement(credential: unknown, company: string, path: string) {
    const { harness, staffId, principal } = this.#bind(credential, company);
    const read = parseManagementRead(path);
    if (this.#authorizeManagement?.(Object.freeze({ company, principal: principal.id, staffId,
      resource: read.resource, target: read.target })) !== true) throw Error('Management resource denied');
    return { company, value: managementValue(harness, staffId, read) };
  }
  // Polling subscriptions reauthenticate on each delivery, including after revocation.
  subscribe(credential: unknown, company: string) {
    if (this.#authorizeWrites) throw new ManagementDenied();
    const pinned = this.#bind(credential, company);
    let closed = false, after = 0;
    return {
      poll: () => {
        if (closed) throw Error('subscription closed');
        const current = this.#bind(credential, company);
        if (current.principal.id !== pinned.principal.id || current.staffId !== pinned.staffId) throw Error('subscription identity changed');
        const events = current.harness.recentEvents(100).filter(e => e.id > after);
        if (events.length) after = Math.max(...events.map(e => e.id));
        return { company, events };
      },
      close: () => { closed = true; },
    };
  }
  action(credential: unknown, company: string, command: unknown) {
    if (this.#authorizeWrites) return this.#managementAction(credential, company, command);
    // A newer client must never silently downgrade an assertion to legacy tool args.
    if (command && typeof command === 'object' && Object.hasOwn(command,'expect')) throw new ManagementDenied();
    const pinned = this.#bind(credential, company), payload = structuredClone(command);
    const origin: Origin = Object.freeze({ company, companyLabel: pinned.registration.label,
      registryRevision: this.#registry.revision, principal: pinned.principal.id, request: randomUUID() });
    let operation: Promise<void> | undefined;
    const execute = () => operation ??= (async () => {
      const current = this.#bind(credential, company);
      if (current.principal.id !== origin.principal || current.staffId !== pinned.staffId) throw Error('command identity changed');
      let outcome: CompanyOutcome;
      try {
        const value = await this.#write({ harness: pinned.harness, staffId: pinned.staffId, origin }, structuredClone(payload));
        outcome = { ...origin, ok: true, value: structuredClone(value) };
      } catch (error) { outcome = { ...origin, ok: false, error: error instanceof Error ? error.message : 'Command failed' }; }
      // Retain at the origin even when navigation/authentication changes during the accepted write.
      this.#outcomes.set(origin.request, outcome);
    })();
    return { origin, execute };
  }
  outcomes(credential: unknown): CompanyOutcome[] {
    const principal = this.#authenticate(credential);
    if (!principal) throw Error('authentication required');
    return [...this.#outcomes.values()].filter(outcome => {
      if (outcome.principal !== principal.id) return false;
      try {
        const bound = this.#bind(credential, outcome.company);
        if (bound.principal.id !== principal.id) return false;
        if (this.#authorizeWrites) {
          const meta = this.#writeScopes.get(outcome.request);
          if (!meta || meta.staffId !== bound.staffId) return false;
          this.#grantWrite(bound, meta.scope, 'outcome');
        }
        return true;
      } catch { return false; }
    }).map(outcome => structuredClone(outcome));
  }
  #grantWrite(bound: Binding, scope: MutationScope, phase: 'write'|'outcome') {
    if (this.#authorizeWrites?.(Object.freeze({ ...scope, phase, company: bound.registration.context.id,
      principal: bound.principal.id, staffId: bound.staffId })) !== true) throw new ManagementDenied();
  }
  #managementAction(credential: unknown, company: string, input: unknown) {
    if (this.#writesFrozen) throw new ManagementDenied();
    const command = parseManagedCommand(input), pinned = this.#bind(credential, company);
    if (pinned.harness.db.raw.isTransaction !== false) throw new ManagementDenied();
    const scope = pinned.harness.db.tx(() => {
      const current = this.#bind(credential, company);
      if (current.staffId !== pinned.staffId || current.principal.id !== pinned.principal.id) throw new ManagementDenied();
      const value = describeMutation(current.harness, command);
      this.#grantWrite(current, value, 'write'); return value;
    });
    const origin: Origin = Object.freeze({ company, companyLabel: pinned.registration.label,
      registryRevision: this.#registry.revision, principal: pinned.principal.id, request: randomUUID() });
    // Only normalized metadata is retained; tool arguments and raw results never enter the ledger.
    this.#writeScopes.set(origin.request, { scope, staffId: pinned.staffId });
    let operation: Promise<void> | undefined;
    return { origin, execute: () => operation ??= Promise.resolve().then(() => {
      if (this.#writesFrozen) throw new ManagementDenied();
      const result = executeManagedTool(pinned.harness, pinned.staffId, command, scope, currentScope => {
        try {
          const current = this.#bind(credential, company);
          if (current.staffId !== pinned.staffId || current.principal.id !== origin.principal) throw new ManagementDenied();
          this.#grantWrite(current, currentScope, 'write');
        } catch { throw new ManagementDenied(); }
      });
      if (result.kind === 'denied') throw new ManagementDenied();
      if (result.kind === 'unknown') this.#writesFrozen = true;
      const outcome: CompanyOutcome = result.kind === 'completed' ? { ...origin, ok: true, value: { status: 'completed' } }
        : result.kind === 'failed' ? { ...origin, ok: false, error: 'Action failed' }
        : { ...origin, ok: null, state: 'unknown' };
      try { this.#outcomes.set(origin.request, outcome); }
      catch { this.#writesFrozen = true; throw Error('Management outcome unknown'); }
    }) };
  }
}
