import type { Harness } from './harness.ts';
import type { PinnedHead } from './reviews.ts';

export interface ForgeLandingSnapshot {
  company: string;
  ticket: number;
  eventId: number;
  heads: PinnedHead[];
  refs: [number, number][];
  project: number | null;
  result: string | null;
}

export interface PullKey {
  company: string;
  connection: string;
  generation: number;
  forge: string;
  authority: string;
  repository: string;
  change: string;
}

export interface VerifiedMerge {
  key: PullKey;
  pr: string;
  head: string;
  base: string;
  mergedAt: string;
  mergeCommit: string;
}

export interface ForgeConnection {
  company: string;
  id: string;
  generation: number;
  credentialRef: string;
  repositories: ReadonlyMap<string, { id: string; base: string }>;
}

export interface ForgeTarget {
  key: PullKey;
  pr: string;
  base: string;
  path: string;
  head: string;
}

export interface PullResponse {
  status: number;
  etag?: string;
  retryAt?: number;
  body?: {
    number?: number;
    merged?: boolean;
    merged_at?: string;
    merge_commit_sha?: string;
    head?: { sha?: string };
    base?: { ref?: string; repo?: { id?: number } };
  };
}

export type ReadPull = (request: {
  key: Readonly<PullKey>; path: string; credentialRef: string; etag?: string;
}) => Promise<PullResponse>;

interface Observation {
  etag?: string;
  merge?: VerifiedMerge;
  dueAt: number;
}

const PULL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/;
const OID = /^[a-f0-9]{40}$/;
const INTERVAL = 5_000;
const MAX_READS = 16;

export function forgeTargets(heads: readonly PinnedHead[], connection: ForgeConnection): ForgeTarget[] | undefined {
  const result: ForgeTarget[] = [];
  const seen = new Set<string>();
  for (const head of heads) {
    const match = PULL.exec(head.pr);
    if (!match || !OID.test(head.head)) return;
    const [, name, change] = match;
    if (name.endsWith('/.') || name.endsWith('/..')) return;
    const repo = connection.repositories.get(name.toLowerCase());
    if (!repo || !repo.base || !/^[1-9]\d*$/.test(repo.id) || !Number.isSafeInteger(Number(change))) return;
    const locator = `${repo.id}/${change}`;
    if (seen.has(locator)) return;
    seen.add(locator);
    result.push({
      key: { company: connection.company, connection: connection.id, generation: connection.generation,
        forge: 'github', authority: 'https://api.github.com', repository: repo.id, change },
      pr: head.pr, head: head.head, base: repo.base, path: `/repos/${name}/pulls/${change}`,
    });
  }
  return result;
}

function normalizeMerge(target: ForgeTarget, body: PullResponse['body'], now: number): VerifiedMerge | undefined {
  if (body?.merged !== true || String(body.number) !== target.key.change
    || String(body.base?.repo?.id) !== target.key.repository || body.base?.ref !== target.base
    || !body.head?.sha || !OID.test(body.head.sha) || !body.merge_commit_sha || !OID.test(body.merge_commit_sha)
    || !body.merged_at || !Number.isFinite(Date.parse(body.merged_at)) || Date.parse(body.merged_at) > now) return;
  return { key: target.key, pr: target.pr, head: body.head.sha, base: target.base,
    mergedAt: body.merged_at, mergeCommit: body.merge_commit_sha };
}

/** A bounded poll step with injected connection, transport and clock. No Serve entry point. */
export class ForgeMergePoller {
  private readonly observations = new Map<string, Observation>();
  private generation?: string;
  private pausedUntil = 0;
  private polling = false;
  private readonly h: Harness;
  private readonly connection: () => ForgeConnection | undefined;
  private readonly read: ReadPull;
  private readonly clock: () => number;

  constructor(h: Harness, connection: () => ForgeConnection | undefined, read: ReadPull, clock: () => number) {
    this.h = h;
    this.connection = connection;
    this.read = read;
    this.clock = clock;
  }

  private key(target: ForgeTarget) {
    return JSON.stringify([target.key, target.path, target.base]);
  }

  async poll(ticketIds: readonly number[]): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.pollOnce(ticketIds);
    } finally {
      this.polling = false;
    }
  }

  private async pollOnce(ticketIds: readonly number[]) {
    const connection = this.connection();
    const generation = connection && JSON.stringify([connection.company, connection.id, connection.generation]);
    if (this.generation !== generation) {
      this.observations.clear();
      this.pausedUntil = 0;
      this.generation = generation;
    }
    if (!connection || connection.company !== this.h.context.id || this.clock() < this.pausedUntil) return;

    const candidates: { snapshot: ForgeLandingSnapshot; targets: ForgeTarget[] }[] = [];
    const distinct = new Map<string, ForgeTarget>();
    for (const id of new Set(ticketIds)) {
      const snapshot = this.h.forgeLandingSnapshot(id);
      const pullTargets = snapshot && forgeTargets(snapshot.heads, connection);
      if (!snapshot || !pullTargets) continue;
      candidates.push({ snapshot, targets: pullTargets });
      for (const target of pullTargets) distinct.set(this.key(target), target);
    }
    for (const key of this.observations.keys()) {
      if (!distinct.has(key)) this.observations.delete(key);
    }
    const dueAt = (key: string) => this.observations.get(key)?.dueAt ?? 0;
    const due = [...distinct].filter(([key]) => dueAt(key) <= this.clock())
      .sort(([a], [b]) => dueAt(a) - dueAt(b)).slice(0, MAX_READS);
    for (const [key, target] of due) {
      const current = this.connection();
      if (!current || current.company !== connection.company || current.id !== connection.id
        || current.generation !== connection.generation) return;
      const previous = this.observations.get(key);
      let response: PullResponse;
      try {
        const request = { key: { ...target.key }, path: target.path, credentialRef: current.credentialRef };
        response = await this.read({ ...request, etag: previous?.etag });
        if (response.status === 304 && !previous?.etag) response = await this.read(request);
      } catch {
        this.observations.set(key, { dueAt: this.clock() + INTERVAL });
        continue;
      }
      const now = this.clock();
      const next = now + INTERVAL;
      if (response.status === 200) {
        const merge = normalizeMerge(target, response.body, now);
        this.observations.set(key, { dueAt: next, merge, etag: response.etag });
      } else if (response.status === 304 && previous?.etag) {
        this.observations.set(key, { ...previous, dueAt: next });
      } else {
        this.observations.set(key, { dueAt: next });
        if (response.status === 429 || response.status === 401 || response.status === 403) {
          const retryAt = response.retryAt;
          this.pausedUntil = retryAt !== undefined && Number.isFinite(retryAt) && retryAt > now ? retryAt : now + 60_000;
          this.observations.clear();
          return;
        }
      }
    }
    for (const candidate of candidates) {
      const merges: VerifiedMerge[] = [];
      for (const target of candidate.targets) {
        const merge = this.observations.get(this.key(target))?.merge;
        if (merge?.head === target.head) merges.push({ ...merge, pr: target.pr });
      }
      if (merges.length !== candidate.targets.length) continue;
      this.h.completeFromForge(candidate.snapshot, merges, () => {
        const current = this.connection();
        return !!current && current.company === connection.company
          && JSON.stringify(forgeTargets(candidate.snapshot.heads, current)) === JSON.stringify(candidate.targets);
      });
    }
  }
}
