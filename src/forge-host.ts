import type { Harness } from './harness.ts';
import { ForgeMergePoller, type ForgeTarget, type PullResponse, type ReadPull } from './forge-merge.ts';
import { pollForgeCi, type CheckObservation, type CiTransport, type PullState } from './forge-ci.ts';
import { forgeCiPolicy, forgeConnection, forgePausedUntil, recordForgeHealth } from './forge-config.ts';

/**
 * What the operator's broker provides. The broker holds the App key and installation tokens under its own identity; this
 * process passes only the opaque credential reference. No implementation ships here: without one the scheduler never runs.
 */
export interface ForgeTransport {
  /** One authenticated GET of a pull request, conditional when etag is given. */
  pull: ReadPull;
  /** Normalized check results for the target's head. Throw ForgeTransportError for provider refusals. */
  checks(target: ForgeTarget, credentialRef: string): Promise<CheckObservation | undefined>;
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
  private inflight?: Promise<void>;
  private stopped = false;
  /** When each CI-pending ticket may next be read. In memory: a restart reads each one again. */
  private readonly ciDue = new Map<number, number>();
  /** The generation the current cycle started under; health from its reads is recorded against it. */
  private generation = 0;

  constructor(h: Harness, transport: ForgeTransport, clock: () => number = Date.now, batch = BATCH) {
    this.h = h;
    this.transport = transport;
    this.clock = clock;
    this.batch = batch;
    this.merge = new ForgeMergePoller(h, () => this.stopped ? undefined : forgeConnection(h), request => this.readPull(request), clock);
  }

  tick(): Promise<void> | undefined {
    if (this.stopped || this.inflight) return;
    const connection = forgeConnection(this.h);
    if (!connection || this.clock() < forgePausedUntil(this.h)) return;
    this.generation = connection.generation;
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
    // Every eligible ticket goes to the merge poller, which keeps each PR's observation, reads at most one bounded batch of
    // due PRs per cycle and spaces each PR's reads by the poll interval, so a multi-PR ticket completes across cycles.
    await this.merge.poll(this.h.forgeLandingTickets());
    const policy = () => this.stopped ? undefined : forgeCiPolicy(this.h);
    const ci: CiTransport = {
      checks: async (target, credentialRef) => {
        try {
          if (this.stopped) throw new Error('Forge observation stopped');
          const observation = await this.transport.checks(target, credentialRef);
          this.health(200);
          return observation;
        } catch (error) {
          if (error instanceof ForgeTransportError) this.health(error.status, error.retryAt);
          throw error;
        }
      },
      pull: (target, credentialRef) => this.currentPull(target, credentialRef),
    };
    for (const ticket of this.dueCi()) {
      if (this.stopped || this.clock() < forgePausedUntil(this.h)) return;
      this.ciDue.set(ticket, this.clock() + INTERVAL);
      await pollForgeCi(this.h, ticket, policy, ci);
    }
  }

  private async readPull(request: Parameters<ReadPull>[0]): Promise<PullResponse> {
    if (this.stopped) throw new Error('Forge observation stopped');
    const response = await this.transport.pull(request);
    this.health(response.status, response.retryAt);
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

  private health(status: number, retryAt?: number) {
    const now = this.clock();
    const until = retryAt !== undefined && Number.isFinite(retryAt) && retryAt > now ? retryAt : now + BACKOFF;
    if (status === 200 || status === 304) recordForgeHealth(this.h, this.generation, 'ok', null);
    else if (status === 429 || (status === 403 && retryAt !== undefined))
      recordForgeHealth(this.h, this.generation, 'rate_limited', 'GitHub rate limit; waiting before the next read.', until);
    else if (status === 401 || status === 403)
      recordForgeHealth(this.h, this.generation, 'denied', 'GitHub refused access for this connection.', now + BACKOFF);
  }
}
