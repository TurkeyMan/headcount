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
import { processPeerRequests } from './peer-chat-requests.ts';
import { DB } from './db.ts';
import { Harness, type Account } from './harness.ts';
import type { Host, HostOptions } from './host.ts';
import { longestQuotaHold, reconcileQuotaHold, type QuotaHold } from './quota-hold.ts';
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
  serveHold?: () => boolean;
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
    const primary = this.members.find(m => !m.owned);
    if (entry.primary || this.members.some(m => entry.id === m.id ||
        companyRootKey(entry.h.context.home) === companyRootKey(m.h.context.home)))
      throw new Error(`${entry.id} is already scheduled`);
    const db = new DB(entry.h.context);
    let h: Harness;
    try { h = new Harness(db); } catch (error) { db.raw.close(); throw error; }
    // The same folder protections as the registry's handle: the web's actions and the Host's launches go through this one.
    h.setPeerCompanyHomes(entry.h.peerHomes);
    const m: Member = { id: entry.id, h, owned: true };
    this.members.push(m);
    h.keepSuccessfulUsage = true;
    try {
      m.host = build(h, { ...this.shared(m), maxConcurrent: this.opts.maxConcurrent, sharedWorkdirs: [], serveCompany: primary?.id ?? 'Serve',
        serveHold: () => this.opts.stopping() || (this.opts.serveHold?.() ?? !!primary?.h.hostHold()) });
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
    const members = this.members.filter(m => m.owned);
    const results = await Promise.allSettled(members.map(m => m.host!.stop(graceMs, timeoutMs)));
    const errors = results.flatMap((result, i) => {
      if (result.status === 'fulfilled') return [];
      const message = `${members[i].id}: ${(result.reason as Error).message}`;
      this.log('[host] ' + message);
      return [new Error(message, { cause: result.reason })];
    });
    if (errors.length) throw new AggregateError(errors, 'Company drain failed');
  }

  close() {
    const errors: unknown[] = [];
    for (const m of this.members) m.h.peerChats.route = undefined;
    for (const m of this.members) if (m.owned) { try { m.h.db.raw.close(); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, 'Company DB cleanup failed');
  }

  private shared(m: Member): HostOptions {
    m.h.peerChats.route = id => this.members.find(other => other !== m && other.host && other.id === id)?.h;
    return {
      serveHold: this.opts.serveHold,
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
      onAccountLimited: a => this.sync(quotaKey(a), a.disabled_at ? m.h.accountHolds(m.h.account(a.id)) : []),
      syncShared: () => {
        try {
          processPeerRequests(m.h);
          m.h.peerChats.drain();
        } catch { this.log(`[host] ${m.id} could not process peer chat delivery`); }
        this.sync();
      },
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

  /**
   * Share the newest usage reading and every surviving hold in each bucket. Copy the reading first so existing holds can
   * use their prior local usage to identify the blocked windows. Keep each hold's own deadline and observation boundary.
   */
  sync(onlyQuota?: string, reportedHolds: QuotaHold[] = []) {
    const byQuota = new Map<string, { m: Member; a: Account }[]>();
    for (const m of this.members) for (const a of m.h.accounts()) if (!a.disabled_at) {
      const key = quotaKey(a);
      if (onlyQuota !== undefined && onlyQuota !== key) continue;
      const list = byQuota.get(key);
      if (list) list.push({ m, a }); else byQuota.set(key, [{ m, a }]);
    }
    for (const list of byQuota.values()) {
      if (list.length < 2 && !reportedHolds.length) continue;
      let newest: { at: number; usage: AccountUsage } | undefined;
      for (const { a } of list) {
        const at = checkedAt(a);
        if (at > (newest?.at ?? 0)) newest = { at, usage: JSON.parse(a.usage_json!) };
      }
      if (newest) for (const { m, a } of list) if (checkedAt(a) < newest.at) this.store(m, a, newest.usage);

      const holds = list.map(({ m, a }) => m.h.accountHolds(m.h.account(a.id)));
      const surviving = new Map<string, QuotaHold>();
      // A disabled registration can still have a pinned turn. Its new holds also apply to enabled peers.
      for (const hold of [...reportedHolds, ...holds.flat()]) {
        // A newly discovered hold may reach an account that already has this reading.
        const reconciled = newest ? reconcileQuotaHold(hold, undefined, newest.usage) : hold;
        if (reconciled) surviving.set(JSON.stringify(reconciled), reconciled);
      }
      const shared = [...surviving.values()];
      const longest = longestQuotaHold(shared);
      for (const [i, { m, a }] of list.entries()) {
        if (JSON.stringify(holds[i]) !== JSON.stringify(shared)) {
          try {
            m.h.setAccountHolds(a.id, shared);
            const previous = longestQuotaHold(holds[i]);
            if (longest && (!previous || Date.parse(longest.until) > Date.parse(previous.until))) {
              this.log(`[host] ${m.id}/${a.name}: shared quota held until ${longest.until}`);
            }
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
        if (current?.usage_at && Date.now() - Date.parse(current.usage_at) <= FRESH_MS && Date.now() - checkedAt(current) <= FRESH_MS) {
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
    const { model_first_seen, failed_probe, ...reading } = usage as Record<string, unknown>;
    try { m.h.setAccountUsage(a.id, reading, { shared: true }); }
    catch (error) { this.log(`[host] ${m.id}/${a.name}: shared usage reading not stored: ${(error as Error).message}`); }
  }
}
