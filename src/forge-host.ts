import type { Harness } from './harness.ts';
import { ForgeMergePoller, type ForgeTarget, type PullKey, type PullResponse, type ReadPull, type VerifiedMerge } from './forge-merge.ts';
import { pollForgeCi, type CheckObservation, type CiTransport, type PullState } from './forge-ci.ts';
import { canReadForgeAccount, forgeCiRules, forgeProjectConnections, hasReadyForgeAccount, recordForgeHealth } from './forge-config.ts';
import { ForgeFeedbackPoller, type ReadFeedback } from './forge-feedback.ts';
import { ForgeIssuePoller, type ReadIssues } from './forge-issues.ts';

/**
 * The observation interface. The scheduler passes an opaque installation reference and receives normalized GitHub data.
 */
export interface ForgeTransport {
  /** One authenticated GET of a pull request, conditional when etag is given. */
  pull: ReadPull;
  /** Normalized check results for the target's head; with `rollup`, also its unfinished check suites. Throw ForgeTransportError for provider refusals. */
  checks(target: ForgeTarget, credentialRef: string, rollup: boolean): Promise<CheckObservation | undefined>;
  /** Conditional reads of a linked PR's comments, reviews and inline review comments. Without it, feedback is not observed. */
  feedback?: ReadFeedback;
  /** Conditional reads of a watched repository's issues and issue comments. Without it, issues are not observed. */
  issues?: ReadIssues;
}

export class ForgeTransportError extends Error {
  readonly status: number;
  readonly retryAt?: number;
  constructor(status: number, retryAt?: number) {
    super(`Forge read failed with ${status}`);
    this.status = status;
    this.retryAt = retryAt;
  }
}

const BACKOFF = 60_000;
const BATCH = 16;
/** Nominal interval between reads of the same target, as in the merge poller. */
const INTERVAL = 5_000;

/** One supervised forge cycle per host tick at most; each ticket's reads are spaced by INTERVAL and bounded per cycle. */
export class ForgeScheduler {
  readonly h: Harness;
  private readonly transport: ForgeTransport;
  private readonly clock: () => number;
  private readonly batch: number;
  private readonly merge: ForgeMergePoller;
  private readonly feedback?: ForgeFeedbackPoller;
  private readonly issues?: ForgeIssuePoller;
  private inflight?: Promise<void>;
  private stopped = false;
  /** When each CI-pending ticket may next be read. In memory: a restart reads each one again. */
  private readonly ciDue = new Map<number, number>();

  constructor(h: Harness, transport: ForgeTransport, clock: () => number = Date.now, batch = BATCH) {
    this.h = h;
    this.transport = transport;
    this.clock = clock;
    this.batch = batch;
    this.merge = new ForgeMergePoller(h, project => this.stopped ? undefined : forgeProjectConnections(h, project),
      request => this.readPull(request), clock, key => this.canRead(key));
    const connections = (project: number) => this.stopped ? undefined : forgeProjectConnections(h, project);
    const { feedback, issues } = transport;
    if (feedback) this.feedback = new ForgeFeedbackPoller(h, (target, credentialRef, cursors, threads) =>
      this.observe(target.key, () => feedback(target, credentialRef, cursors, threads)), connections, clock, key => this.canRead(key));
    if (issues) this.issues = new ForgeIssuePoller(h, (target, credentialRef, cursors) =>
      this.observe(target.key, () => issues(target, credentialRef, cursors)), connections, clock, key => this.canRead(key));
  }

  /** One read on an account that is still readable, recording the account's health from its outcome. */
  private async observe<T>(key: PullKey, read: () => Promise<T>): Promise<T> {
    if (!this.canRead(key)) throw new Error('Forge account is unavailable');
    try {
      const result = await read();
      this.health(key, 200);
      return result;
    } catch (error) {
      if (error instanceof ForgeTransportError) this.health(key, error.status, error.retryAt);
      throw error;
    }
  }

  /** Agents' queued PR changes and auto-ready of signed-off drafts, run first in each cycle. Never concurrent with the
   *  feedback poll, so a post is recorded as Headcount's own before the poll can see it. */
  writer?: { drain(stopped: () => boolean): Promise<void> };

  /** Observe each newly verified merge, for example to advance the merged repository's mirror. */
  set onMerge(observer: ((merge: VerifiedMerge) => void) | undefined) { this.merge.onMerge = observer; }

  tick(): Promise<void> | undefined {
    if (this.stopped || this.inflight || !hasReadyForgeAccount(this.h, this.clock())) return;
    this.inflight = this.cycle().finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  /** Resolves when the cycle in flight, if any, has finished. */
  settled(): Promise<void> {
    return this.inflight?.catch(() => {}) ?? Promise.resolve();
  }

  /** No new cycle starts; the one in flight finishes without applying anything after its next check. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.settled();
  }

  /** Pending CI tickets due for a read, least recently read first, at most one batch. */
  private dueCi() {
    const ids = this.h.pendingForgeSignoffTickets(), now = this.clock();
    for (const id of this.ciDue.keys()) if (!ids.includes(id)) this.ciDue.delete(id);
    return ids.filter(id => (this.ciDue.get(id) ?? 0) <= now)
      .sort((a, b) => (this.ciDue.get(a) ?? 0) - (this.ciDue.get(b) ?? 0)).slice(0, this.batch);
  }

  private async cycle() {
    if (this.writer) await this.writer.drain(() => this.stopped).catch(() => {});
    if (this.stopped) return;
    // Every eligible ticket goes to the merge poller, which keeps each PR's observation, reads at most one bounded batch of
    // due PRs per cycle and spaces each PR's reads by the poll interval, so a multi-PR ticket completes across cycles.
    await this.merge.poll(this.h.forgeLandingTickets());
    const ci: CiTransport = {
      checks: async (target, credentialRef, rollup) => {
        try {
          if (!this.canRead(target.key)) return;
          const observation = await this.transport.checks(target, credentialRef, rollup);
          this.health(target.key, 200);
          return observation;
        } catch (error) {
          if (error instanceof ForgeTransportError) this.health(target.key, error.status, error.retryAt);
          throw error;
        }
      },
      pull: (target, credentialRef) => this.currentPull(target, credentialRef),
    };
    for (const ticket of this.dueCi()) {
      if (this.stopped) return;
      this.ciDue.set(ticket, this.clock() + INTERVAL);
      await pollForgeCi(this.h, ticket, () => this.stopped ? undefined : {
        connection: forgeProjectConnections(this.h, this.h.ticket(ticket).project_id),
        requirements: key => forgeCiRules(this.h, key),
      }, ci);
    }
    if (!this.stopped) await this.feedback?.poll();
    if (!this.stopped) await this.issues?.poll();
  }

  private async readPull(request: Parameters<ReadPull>[0]): Promise<PullResponse> {
    if (!this.canRead(request.key)) throw new Error('Forge account is unavailable');
    const response = await this.transport.pull(request);
    this.health(request.key, response.status, response.retryAt);
    return response;
  }

  /** The PR's current head, read without a validator so CI is never judged against a cached head. */
  private async currentPull(target: ForgeTarget, credentialRef: string): Promise<PullState | undefined> {
    const response = await this.readPull({ key: { ...target.key }, path: target.path, credentialRef });
    const body = response.body;
    if (response.status !== 200 || String(body?.number) !== target.key.change || String(body?.base?.repo?.id) !== target.key.repository
      || !body?.head?.sha || !body.base?.ref) return;
    return { key: target.key, head: body.head.sha, base: body.base.ref };
  }

  private canRead(key: PullKey) {
    return !this.stopped && canReadForgeAccount(this.h, key, this.clock());
  }

  private health(key: PullKey, status: number, retryAt?: number) {
    const now = this.clock();
    const until = retryAt !== undefined && Number.isFinite(retryAt) && retryAt > now ? retryAt : now + BACKOFF;
    if (status === 200 || status === 304) recordForgeHealth(this.h, key, 'ok', null);
    else if (status === 429 || (status === 403 && retryAt !== undefined))
      recordForgeHealth(this.h, key, 'rate_limited', 'GitHub rate limit; waiting before the next read.', until);
    else if (status === 401 || status === 403)
      recordForgeHealth(this.h, key, 'denied', 'GitHub refused access for this connection.', now + BACKOFF);
  }
}
