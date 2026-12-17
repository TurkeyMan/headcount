// One Serve schedules every registered company: a Host per company database, all on one worker cap and one set of sign-ins.
// Each Host stays bound to its own company (database, homes, markers, recovery). This module shares only what is process-wide:
// the cap and its order, the Serve-wide hold, usage limits and readings per quota bucket, and Antigravity read slots.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { refreshSignIn, type AccountUsage } from './accounts.ts';
import { agyBucket, agyBucketReading } from './agy-accounts.ts';
import { isAgySignIn } from './model-options.ts';
import { ReadSlots } from './agy-quota.ts';
import { companyRootKey } from './company.ts';
import { DB } from './db.ts';
import { Harness, type Account } from './harness.ts';
import type { Host, HostOptions } from './host.ts';
import type { WebCompany } from './web-companies.ts';

/** The sign-in an account uses on this machine, the same key in every company. */
export function signInOf(a: Account): string {
  if (a.kind === 'config_dir') return `${a.provider}:${companyRootKey(a.value)}`;
  if (a.kind === 'api_key_env') return `${a.provider}:env:${a.value}`;
  if (a.provider === 'codex') return `codex:${companyRootKey(process.env.CODEX_HOME || join(homedir(), '.codex'))}`;
  if (a.provider === 'claude') return `claude:${companyRootKey(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))}`;
  return `${a.provider}:machine`;
}

// Both Antigravity accounts share CLI access, but each has its own limits, catalogue and holds.
function quotaKey(a: Account): string {
  return isAgySignIn(a) ? agyBucket(a) + ':' + signInOf(a) : signInOf(a);
}

function readingFor(a: Account, usage: AccountUsage): AccountUsage {
  return isAgySignIn(a) ? agyBucketReading(usage, agyBucket(a)) : usage;
}

/** When a successful usage reading was taken; 0 for none, a failed one or one that cannot be read. */
function checkedAt(a: Account): number {
  try {
    const u = JSON.parse(a.usage_json ?? 'null');
    const at = u?.ok === true ? Date.parse(u.checked_at) : NaN;
    return Number.isFinite(at) ? at : 0;
  } catch { return 0; }
}

type Member = { id: string; h: Harness; host?: Host; owned: boolean };
export type ServeCompaniesOptions = {
  maxConcurrent: number;
  /** Turns held outside these hosts against the same cap (the one-turn pilot's custody). */
  extraLoad?: () => number;
  /** The Serve is stopping or restarting. Every company stops taking new work at once. */
  stopping: () => boolean;
  log?: (line: string) => void;
  /** Store local readings and return the full sign-in result (default: refreshSignIn). */
  probe?: (h: Harness, a: Account) => Promise<AccountUsage>;
};

/** Readings younger than this are shared as they are; older ones are probed again by the company that owns the sign-in. */
const FRESH_MS = 5 * 60_000;

export class ServeCompanies {
  private members: Member[] = [];
  private waits = new Map<Member, number>();
  private order = 0;
  private probes = new Map<string, Promise<AccountUsage>>();
  private slots = new Map<string, ReadSlots>();
  private log: (line: string) => void;
  private opts: ServeCompaniesOptions;

  constructor(opts: ServeCompaniesOptions) { this.opts = opts; this.log = opts.log ?? (line => console.error(line)); }

  get hosts(): Host[] { return this.members.flatMap(m => m.host ? [m.host] : []); }
  /**
   * The scheduling handle of a registered company this Serve schedules, for the web's runtime actions there. None for the
   * Serve company (the web already has it), an unscheduled mount, or a company whose Host could not start.
   */
  harnessOf(id: string): Harness | undefined { return this.members.find(m => m.owned && m.id === id && m.host)?.h; }
  /** Turns running in every company, plus any held outside them. */
  load(): number { return this.members.reduce((n, m) => n + (m.host?.busy ?? 0), 0) + (this.opts.extraLoad?.() ?? 0); }

  /**
   * Add the Serve's own company. Its pause (host_pause) holds every company; restarts, landings and other process duties stay
   * on its Host, which the caller builds from these options.
   */
  primary(h: Harness, build: (shared: HostOptions) => Host): Host {
    if (this.members.length) throw new Error('The Serve company is added first');
    const m: Member = { id: h.context.id, h, owned: false };
    this.members.push(m);
    h.keepSuccessfulUsage = true;
    return m.host = build(this.shared(m));
  }

  /**
   * Add a registered company with its own unfenced database handle (the web keeps its fenced one) and a Host that schedules
   * it. Workers get only the directories their own company grants; nothing of the Serve's environment is shared.
   */
  company(entry: WebCompany, build: (h: Harness, shared: HostOptions) => Host): Host {
    const primary = this.members[0];
    if (!primary) throw new Error('The Serve company is added first');
    if (entry.primary || entry.id === primary.id || companyRootKey(entry.h.context.home) === companyRootKey(primary.h.context.home))
      throw new Error(`${entry.id} is the Serve company`);
    const db = new DB(entry.h.context);
    let h: Harness;
    try { h = new Harness(db); } catch (error) { db.raw.close(); throw error; }
    // The same folder protections as the registry's handle: the web's actions and the Host's launches go through this one.
    h.setPeerCompanyHomes(entry.h.peerHomes);
    const m: Member = { id: entry.id, h, owned: true };
    this.members.push(m);
    h.keepSuccessfulUsage = true;
    try {
      m.host = build(h, { ...this.shared(m), maxConcurrent: this.opts.maxConcurrent, sharedWorkdirs: [], serveCompany: primary.id,
        serveHold: () => this.opts.stopping() || !!primary.h.hostHold() });
    } catch (error) { this.members.pop(); db.raw.close(); throw error; }
    return m.host;
  }

  /**
   * Start every registered company's Host (the Serve's own is started by its caller). A company whose Host refuses to start
   * (for example, recovery it cannot do) is left unscheduled and logged; the Serve and the other companies carry on.
   */
  start() {
    for (const m of [...this.members]) if (m.owned) {
      try { m.host!.start(); }
      catch (error) {
        this.log(`[host] ${m.id} is not scheduled: ${(error as Error).message}`);
        this.members.splice(this.members.indexOf(m), 1);
        this.waits.delete(m);
        try { m.h.db.raw.close(); } catch { /* reported by nothing else; the handle was never used for work */ }
      }
    }
  }

  /** Drain every registered company's Host together. Each writes its own marker; unfinished work is recovered at its next start. */
  async stop(graceMs: number, timeoutMs: number): Promise<void> {
    const results = await Promise.allSettled(this.members.filter(m => m.owned).map(m => m.host!.stop(graceMs, timeoutMs)));
    results.forEach((r, i) => { if (r.status === 'rejected') this.log(`[host] ${this.members.filter(m => m.owned)[i].id}: ${(r.reason as Error).message}`); });
  }

  close() {
    const errors: unknown[] = [];
    for (const m of this.members) if (m.owned) { try { m.h.db.raw.close(); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, 'Company DB cleanup failed');
  }

  private shared(m: Member): HostOptions {
    return {
      otherLoad: () => this.load() - (m.host?.busy ?? 0),
      othersInFlight: () => this.members.some(o => o !== m && o.host?.inFlight),
      slotQueue: {
        behind: () => {
          const mine = this.waits.get(m) ?? Infinity;
          for (const [o, at] of this.waits) if (o !== m && at < mine) return true;
          return false;
        },
        // A company keeps its place while it waits; one that was just served goes to the back.
        wait: waiting => {
          if (!waiting) this.waits.delete(m);
          else if (!this.waits.has(m)) this.waits.set(m, ++this.order);
        },
      },
      onAccountLimited: (a, until, reason) => this.holdSignIn(m, a, until, reason),
      syncShared: () => this.sync(),
      refreshUsage: a => this.refresh(m, a),
      readSlots: a => { const key = signInOf(a); let s = this.slots.get(key); if (!s) this.slots.set(key, s = new ReadSlots(3)); return s; },
    };
  }

  /** Every enabled account on this sign-in in every company, the given one excluded. */
  private sameSignIn(m: Member, a: Account): { m: Member; a: Account }[] {
    const key = signInOf(a), out: { m: Member; a: Account }[] = [];
    for (const o of this.members) for (const x of o.h.accounts())
      if (!x.disabled_at && signInOf(x) === key && !(o === m && x.id === a.id)) out.push({ m: o, a: x });
    return out;
  }

  /** A usage limit holds the same quota bucket in every company until the reset. A longer hold already there is kept. */
  private holdSignIn(m: Member, a: Account, until: string, reason: string) {
    for (const { m: o, a: x } of this.sameSignIn(m, a)) {
      if (quotaKey(x) !== quotaKey(a)) continue;
      try {
        const current = o.h.accountPause(o.h.account(x.id));
        if (current && current.until >= until) continue;
        o.h.pauseAccount(x.id, until, reason);
        this.log(`[host] ${o.id}/${x.name}: held until ${until}; the same sign-in reached its limit in ${m.id}`);
      } catch (error) { this.log(`[host] ${o.id}/${x.name}: could not apply the shared hold: ${(error as Error).message}`); }
    }
  }

  /**
   * Bring every quota bucket into line across companies before any of them decides what to start: the longest hold still running
   * and the newest successful reading on any of its accounts apply to all of them. This covers holds and readings that were
   * there before the Serve started or were written into one company since, not only limits this Serve's hosts hit. A hold
   * ends only when it runs out, which happens at the same time everywhere.
   */
  sync() {
    const byQuota = new Map<string, { m: Member; a: Account }[]>();
    for (const m of this.members) for (const a of m.h.accounts()) if (!a.disabled_at) {
      const key = quotaKey(a), list = byQuota.get(key);
      if (list) list.push({ m, a }); else byQuota.set(key, [{ m, a }]);
    }
    for (const list of byQuota.values()) {
      if (list.length < 2) continue;
      let hold: { until: string; reason: string; from: Member } | undefined, newest: { at: number; usage: object; from: Member } | undefined;
      for (const { m, a } of list) {
        const pause = m.h.accountPause(a);
        if (pause && (!hold || Date.parse(pause.until) > Date.parse(hold.until))) hold = { ...pause, from: m };
        const at = checkedAt(a);
        if (at > (newest?.at ?? 0)) newest = { at, usage: JSON.parse(a.usage_json!), from: m };
      }
      for (const { m, a } of list) {
        if (newest && checkedAt(a) < newest.at) this.store(m, a, newest.usage);
        const pause = m.h.accountPause(m.h.account(a.id));
        if (hold && (!pause || Date.parse(pause.until) < Date.parse(hold.until))) {
          try {
            m.h.pauseAccount(a.id, hold.until, hold.reason);
            this.log(`[host] ${m.id}/${a.name}: held until ${hold.until}; the same sign-in is held in ${hold.from.id}`);
          } catch (error) { this.log(`[host] ${m.id}/${a.name}: could not apply the shared hold: ${(error as Error).message}`); }
        }
      }
    }
  }

  /** The first enabled account probes for the whole sign-in. Other callers can reuse a fresh reading of their bucket. */
  private async refresh(m: Member, a: Account): Promise<unknown> {
    const key = signInOf(a);
    let probe = this.probes.get(key);
    if (!probe) {
      const owner = this.owner(key) ?? { m, a };
      if (owner.m !== m || owner.a.id !== a.id) {
        const source = this.owner(key, quotaKey(a));
        const current = source?.a;
        if (current?.usage_at && Date.now() - Date.parse(current.usage_at) <= FRESH_MS && (!isAgySignIn(a) || checkedAt(current))) {
          const reading = JSON.parse(current.usage_json ?? 'null');
          if (reading?.ok === true && (source?.m !== m || current.id !== a.id)) this.store(m, a, reading);
          return reading;
        }
      }
      probe = this.probeAndShare(owner.m, owner.a).finally(() => this.probes.delete(key));
      this.probes.set(key, probe);
    }
    return readingFor(a, await probe);
  }

  private owner(key: string, quota?: string): { m: Member; a: Account } | undefined {
    for (const o of this.members) for (const x of o.h.accounts())
      if (!x.disabled_at && signInOf(x) === key && (!quota || quotaKey(x) === quota)) return { m: o, a: x };
  }

  private async probeAndShare(m: Member, a: Account): Promise<AccountUsage> {
    const usage = await (this.opts.probe ?? refreshSignIn)(m.h, a);
    // Failed probes stay local so a known exhausted window survives. The owner's agy transaction already stored both buckets.
    if (usage?.ok === true) for (const { m: o, a: x } of this.sameSignIn(m, a)) {
      if (o === m && isAgySignIn(a)) continue;
      this.store(o, x, readingFor(x, usage));
    }
    return usage;
  }

  private store(m: Member, a: Account, usage: object) {
    // Local state stays local: this company's own pause, model history and a failed probe noted where it ran.
    const { paused_until: _, paused_reason: __, model_first_seen: ___, failed_probe: ____, ...reading } = usage as Record<string, unknown>;
    try { m.h.setAccountUsage(a.id, reading, { shared: true }); }
    catch (error) { this.log(`[host] ${m.id}/${a.name}: shared usage reading not stored: ${(error as Error).message}`); }
  }
}
