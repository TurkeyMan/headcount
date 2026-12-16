// Host side of the Antigravity plan allocation (agy-quota.ts): overlapping turns on one sign-in form a cluster, measured by
// one probe before its first turn and one after its last. The before-probe runs as the first turn starts; the after-probe
// runs once the cluster has been idle for the settle delay, off the turn's completion path. A turn that starts before the
// after-probe finishes extends the cluster, so windows never overlap and no later probe is charged to earlier turns.
import { resolve } from 'node:path';
import { now } from './db.ts';
import type { Account, Harness } from './harness.ts';
import { isAgySignIn } from './model-options.ts';
import { ALLOCATION_VERSION, allocate, clusterDeltas, resolvePlan, summarize, weeklyUsd, type ClusterTurn, type EstimateRow, type ProbeEvidence } from './agy-quota.ts';

/**
 * The estimate's ledger rows for Gemini turns matching `where` (over ledger `l`), grouped by status and reason. A turn with no
 * estimate row was never measured (it ran before probes existed, or its cluster could not be joined).
 */
export const PLAN_ESTIMATE_SELECT = `COUNT(*) turns, SUM(e.usd) usd, COALESCE(e.status, 'unestimated') status,
  CASE WHEN e.status IS NULL THEN 'not measured' ELSE e.reason END reason`;
export function planEstimate(h: Harness, where: string, params: (string | number)[]) {
  return summarize(h.db.all<EstimateRow>(`SELECT ${PLAN_ESTIMATE_SELECT} FROM ledger l LEFT JOIN quota_estimates e ON e.ledger_id=l.id
    WHERE l.runtime='gemini' AND ${where} GROUP BY 3, 4`, ...params));
}

/**
 * The agy sign-in an account record uses: the machine's own (every default record shares it) or a profile directory. Quota
 * belongs to the sign-in, so two records of one sign-in share its clusters and read slots.
 */
export function signInKey(a: Pick<Account, 'kind' | 'value'>): string {
  if (a.kind !== 'config_dir') return 'machine';
  const dir = resolve(a.value);
  return 'profile:' + (process.platform === 'win32' ? dir.toLowerCase() : dir);
}

type Live = { id: number; key: string; account: number; usdWeek: number | null; plansDiffer: boolean; active: number; gen: number; unrecorded: number; ready: Promise<void>; timer?: ReturnType<typeof setTimeout>; closing?: Promise<void> };

export class QuotaClusters {
  /** Live clusters by sign-in (signInKey), and the same clusters by id. */
  private live = new Map<string, Live>();
  private byId = new Map<number, Live>();
  private h: Harness;
  private probe: (a: Account) => Promise<ProbeEvidence>;
  private opts: { settleMs?: number; log?: (s: string) => void };
  constructor(h: Harness, probe: (a: Account) => Promise<ProbeEvidence>, opts: { settleMs?: number; log?: (s: string) => void } = {}) {
    this.h = h; this.probe = probe; this.opts = opts;
  }

  /** Clusters a previous host left open can never be measured: their turns stay unestimated. */
  recover() {
    for (const c of this.h.db.all<{ id: number }>(`SELECT id FROM quota_clusters WHERE status='open'`)) this.abandon(c.id);
  }

  private abandon(id: number) {
    this.h.db.tx(() => {
      this.h.db.run(`UPDATE quota_clusters SET status='abandoned', ended_at=COALESCE(ended_at, ?) WHERE id=?`, now(), id);
      this.h.db.run(`UPDATE quota_estimates SET usd=NULL, status='unestimated', reason='abandoned' WHERE cluster_id=?`, id);
    });
  }

  /**
   * A turn on `account` is starting: join its sign-in's live cluster or open one and take the before-probe. Returns the
   * cluster id. Turns through different account records of one sign-in share a cluster, so its change is counted once.
   */
  async begin(account: Account): Promise<number | null> {
    if (!isAgySignIn(account)) return null;
    const key = signInKey(account);
    const cur = this.live.get(key);
    const plan = resolvePlan(account.plan, account.plan_usd_month), usdWeek = plan ? weeklyUsd(plan.usd_month) : null;
    if (cur) {
      // Records of one sign-in that name different plans leave its price unknown.
      if (usdWeek !== cur.usdWeek && !cur.plansDiffer) {
        cur.plansDiffer = true;
        this.h.db.run('UPDATE quota_clusters SET plans_differ=1 WHERE id=?', cur.id);
      }
      cur.active++; cur.gen++;
      if (cur.timer) { clearTimeout(cur.timer); cur.timer = undefined; }
      await cur.ready;
      return cur.id;
    }
    const id = this.h.db.insert(`INSERT INTO quota_clusters (account_id, account_name, signin, started_at, status, plan, usd_week, allocation_version) VALUES (?,?,?,?,'open',?,?,?)`,
      account.id, account.name, key, now(), plan ? JSON.stringify(plan) : null, usdWeek, ALLOCATION_VERSION);
    const entry: Live = { id, key, account: account.id, usdWeek, plansDiffer: false, active: 1, gen: 0, unrecorded: 0, ready: Promise.resolve() };
    entry.ready = this.probe(account).then(
      ev => { this.h.db.run('UPDATE quota_clusters SET before_json=? WHERE id=?', JSON.stringify(ev), id); },
      e => { this.opts.log?.(`quota probe failed for ${account.name}: ${(e as Error).message}`); });
    this.live.set(key, entry); this.byId.set(id, entry);
    await entry.ready;
    return id;
  }

  /**
   * A turn in cluster `id` finished; `ledgerId` is its ledger row (null when recording it failed). A turn that leaves no
   * estimate row still used the cluster's quota, so the cluster is marked and none of its turns is allocated.
   */
  end(id: number, ledgerId: number | null) {
    const cur = this.byId.get(id);
    const unrecorded = () => {
      // Kept in memory too, so a database that refuses this write cannot let the cluster allocate without the turn.
      if (cur?.id === id) cur.unrecorded++;
      this.h.db.run('UPDATE quota_clusters SET unrecorded_turns=unrecorded_turns+1 WHERE id=?', id);
    };
    try {
      if (ledgerId == null) unrecorded();
      else try {
        this.h.db.run(`INSERT OR REPLACE INTO quota_estimates (ledger_id, cluster_id, usd, status, reason) VALUES (?,?,NULL,'pending',NULL)`, ledgerId, id);
      } catch (e) { unrecorded(); throw e; }
    } finally { if (cur?.id === id) this.leave(cur); }
  }

  private leave(cur: Live) {
    cur.active = Math.max(0, cur.active - 1);
    if (cur.active) return;
    cur.timer = setTimeout(() => this.settle(cur), this.opts.settleMs ?? 0);
    cur.timer.unref?.();
  }

  /** Take the after-probe. Probes of one sign-in run one at a time: a newer close waits for an older one. */
  private settle(cur: Live) {
    if (cur.timer) { clearTimeout(cur.timer); cur.timer = undefined; }
    const gen = cur.gen;
    cur.closing = (cur.closing ?? Promise.resolve()).then(() => this.close(cur, gen))
      .catch(e => { this.opts.log?.(`quota cluster ${cur.id} could not be settled: ${(e as Error).message}`); });
  }

  /** Settles every idle cluster now and waits for all probes (tests). */
  async drain() {
    for (const c of this.live.values()) if (c.timer) this.settle(c);
    await Promise.all([...this.live.values()].map(c => c.closing));
  }

  private async close(cur: Live, gen: number) {
    if (cur.gen !== gen || cur.active) return;
    let account: Account;
    try { account = this.h.account(cur.account); } catch { this.forget(cur); this.abandon(cur.id); return; }
    let after: ProbeEvidence | null = null;
    try { after = await this.probe(account); } catch (e) { this.opts.log?.(`quota probe failed for ${account.name}: ${(e as Error).message}`); }
    // A turn started while the probe ran: the cluster goes on, and this reading belongs to nobody.
    if (cur.gen !== gen || cur.active) return;
    this.forget(cur);
    try { this.finish(cur.id, after, cur.unrecorded, cur.plansDiffer); } catch (e) { this.opts.log?.(`quota cluster ${cur.id} could not be settled: ${(e as Error).message}`); }
  }

  private forget(cur: Live) {
    if (this.live.get(cur.key) === cur) this.live.delete(cur.key);
    this.byId.delete(cur.id);
  }

  private finish(id: number, after: ProbeEvidence | null, unrecorded: number, plansDiffer: boolean) {
    this.h.db.tx(() => {
      const c = this.h.db.get<{ signin: string | null; usd_week: number | null; before_json: string | null; unrecorded_turns: number; plans_differ: number }>('SELECT signin, usd_week, before_json, unrecorded_turns, plans_differ FROM quota_clusters WHERE id=?', id)!;
      const prev = this.h.db.get<{ after_json: string | null }>(`SELECT after_json FROM quota_clusters WHERE signin=? AND status='closed' AND id<? ORDER BY id DESC LIMIT 1`, c.signin, id);
      const before = c.before_json ? JSON.parse(c.before_json) as ProbeEvidence : null;
      const deltas = clusterDeltas(before, after, prev?.after_json ? JSON.parse(prev.after_json) : null);
      const turns = this.h.db.all<ClusterTurn>(`SELECT l.id ledger_id, l.tokens_in, l.tokens_out, l.cache_read FROM quota_estimates e JOIN ledger l ON l.id=e.ledger_id WHERE e.cluster_id=? ORDER BY l.id`, id);
      const estimates = allocate(turns, deltas, c.usd_week, Math.max(unrecorded, c.unrecorded_turns))
        .map(t => (plansDiffer || c.plans_differ) && t.status !== 'unestimated' ? { ...t, usd: null, status: 'unestimated' as const, reason: 'plans differ for one sign-in' } : t);
      for (const t of estimates) this.h.db.run('UPDATE quota_estimates SET usd=?, status=?, reason=? WHERE ledger_id=?', t.usd, t.status, t.reason, t.ledger_id);
      this.h.db.run(`UPDATE quota_clusters SET status='closed', ended_at=?, after_json=?, deltas_json=? WHERE id=?`, now(), after ? JSON.stringify(after) : null, JSON.stringify(deltas), id);
    });
  }
}
