// Fixture contract only: no database, host, clock or process imports.
export type Fence = { owner: string; epoch: number };
export type Quota = { observedAt: number; validUntil: number; holdUntil: number; windows: (number | null)[]; maxConcurrent: number };
export type Policy = { globalCap: number; companyCaps: Record<string, number>; identities: Record<string, string>; signIns: Record<string, Quota> };
export type Request = { company: string; request: string; account: string };
export type Reservation = Request & { id: string; signIn: string; phase: 'reserved' | 'starting' | 'running' | 'released'; incarnation?: string };
export type State = { epoch: number; owner?: string; sequence: number; lastCompany?: string; policy: Policy; queues: Request[]; reservations: Reservation[] };
export type TerminalProof = { reservation: string; incarnation: string; outcome: 'exited' | 'never-started' };

/** Must serialize globally, rollback on throw, and durably commit before returning.
 * Production acquisition additionally requires exclusive host ownership and a trusted
 * supervisor's prior-owner termination proof. Never implement takeover by lease expiry.
 * Callbacks must not perform side effects or escape mutable state references.
 */
export interface AdmissionStore { transaction<T>(change: (state: State) => T): T }
export const accountKey = (company: string, account: string): string => JSON.stringify([company, account]);
const requestKey = (r: Request): string => JSON.stringify([r.company, r.request]);
const occupied = (s: State) => s.reservations.filter(r => r.phase !== 'released');
function integer(n: number): boolean { return Number.isSafeInteger(n) && n >= 0; }
function validate(p: Policy): void {
  if (!integer(p.globalCap) || Object.values(p.companyCaps).some(n => !integer(n))) throw Error('invalid caps');
  for (const q of Object.values(p.signIns)) {
    if (!integer(q.maxConcurrent) || ![q.observedAt, q.validUntil, q.holdUntil].every(Number.isFinite)
      || q.validUntil < q.observedAt || q.windows.some(n => n !== null && (!Number.isFinite(n) || n < 0 || n > 100))) throw Error('invalid quota');
  }
}
export function initialAdmissionState(policy: Policy): State {
  validate(policy);
  return { epoch: 0, sequence: 0, policy: structuredClone(policy), queues: [], reservations: [] };
}
function fenced(s: State, f: Fence): void {
  if (s.owner !== f.owner || s.epoch !== f.epoch) throw Error('stale owner fence');
}
function identity(s: State, r: Request): string | undefined { return s.policy.identities[accountKey(r.company, r.account)]; }
function quotaAllows(s: State, signIn: string, at: number): boolean {
  const q = s.policy.signIns[signIn];
  return !!q && Number.isFinite(at) && q.observedAt <= at && at < q.validUntil && at >= q.holdUntil
    && q.windows.length > 0 && q.windows.every(n => n !== null && n < 100);
}
function fits(s: State, r: Request, at: number, self?: Reservation): boolean {
  const signIn = identity(s, r);
  if (!signIn || !quotaAllows(s, signIn, at)) return false;
  const active = occupied(s).filter(x => x !== self);
  return active.length < s.policy.globalCap
    && active.filter(x => x.company === r.company).length < (s.policy.companyCaps[r.company] ?? 0)
    && active.filter(x => x.signIn === signIn).length < s.policy.signIns[signIn].maxConcurrent;
}
function reservation(s: State, id: string): Reservation {
  const r = s.reservations.find(r => r.id === id);
  if (!r) throw Error('unknown reservation');
  return r;
}

export class AdmissionAuthority {
  private store: AdmissionStore;
  constructor(store: AdmissionStore) { this.store = store; }
  // Proof is trusted adapter input, not an agent assertion. Same owner string does
  // not reacquire: owner must be a unique host incarnation, not a PID or name.
  claim(owner: string, priorOwnerExited?: { owner: string; epoch: number }): Fence {
    return this.store.transaction(s => {
      if (!owner) throw Error('missing owner incarnation');
      if (s.owner === owner) throw Error('authority already owned by this incarnation');
      if (s.owner && (!priorOwnerExited || priorOwnerExited.owner !== s.owner || priorOwnerExited.epoch !== s.epoch)) throw Error('authority already owned');
      s.owner = owner;
      return { owner, epoch: ++s.epoch };
    });
  }
  policy(f: Fence, policy: Policy): void {
    this.store.transaction(s => {
      fenced(s, f); validate(policy);
      for (const r of occupied(s)) if (policy.identities[accountKey(r.company, r.account)] !== r.signIn) throw Error('occupied identity remap');
      s.policy = structuredClone(policy);
    });
  }
  enqueue(f: Fence, r: Request): void {
    this.store.transaction(s => {
      fenced(s, f);
      if (!r.company || !r.request || !r.account) throw Error('missing request identity');
      const old = [...s.queues, ...s.reservations].find(x => requestKey(x) === requestKey(r));
      if (old) { if (old.account !== r.account) throw Error('request identity conflict'); return; }
      s.queues.push(structuredClone(r));
    });
  }
  admit(f: Fence, at: number): Reservation | undefined {
    return this.store.transaction(s => {
      fenced(s, f);
      const companies = [...new Set(s.queues.map(r => r.company))].sort();
      const pivot = s.lastCompany === undefined ? 0 : companies.findIndex(c => c > s.lastCompany!);
      const start = pivot < 0 ? 0 : pivot;
      const order = [...companies.slice(start), ...companies.slice(0, start)];
      for (const company of order) {
        const i = s.queues.findIndex(r => r.company === company);
        const r = s.queues[i];
        if (!fits(s, r, at)) continue;
        s.queues.splice(i, 1);
        const slot: Reservation = { ...r, signIn: identity(s, r)!, id: `slot-${++s.sequence}`, phase: 'reserved' };
        s.reservations.push(slot); s.lastCompany = company;
        return structuredClone(slot);
      }
    });
  }
  prepareStart(f: Fence, id: string, at: number): Reservation {
    return this.store.transaction(s => {
      fenced(s, f);
      const r = reservation(s, id);
      if (r.phase !== 'reserved' || identity(s, r) !== r.signIn || !fits(s, r, at, r)) throw Error('start not eligible');
      r.phase = 'starting'; r.incarnation = `${f.epoch}:${r.id}`;
      return structuredClone(r);
    });
  }
  running(f: Fence, id: string, incarnation: string): void {
    this.store.transaction(s => {
      fenced(s, f); const r = reservation(s, id);
      if (r.incarnation !== incarnation || (r.phase !== 'starting' && r.phase !== 'running')) throw Error('invalid child incarnation');
      r.phase = 'running';
    });
  }
  cancel(f: Fence, id: string): void {
    this.store.transaction(s => {
      fenced(s, f); const r = reservation(s, id);
      if (r.phase === 'released') return;
      if (r.phase !== 'reserved') throw Error('child outcome unknown');
      r.phase = 'released';
    });
  }
  reconcile(f: Fence, proof: TerminalProof): void {
    this.store.transaction(s => {
      fenced(s, f); const r = reservation(s, proof.reservation);
      if (!r.incarnation || r.incarnation !== proof.incarnation) throw Error('invalid child proof');
      if (proof.outcome !== 'exited' && proof.outcome !== 'never-started') throw Error('nonterminal proof');
      if (proof.outcome === 'never-started' && r.phase === 'running') throw Error('child already ran');
      r.phase = 'released';
    });
  }
}
