import type { Harness } from './harness.ts';
import type { PinnedHead } from './reviews.ts';
import { recordPrMerge } from './forge-pr-merged.ts';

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
  bindingRevision?: number;
  repositories: ReadonlyMap<string, { id: string; base: string }>;
}

export interface ForgeTarget {
  bindingRevision?: number;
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

export type ForgeConnections = ForgeConnection | readonly ForgeConnection[];

export function forgeConnectionForTarget(connections: ForgeConnections | undefined, key: PullKey) {
  return [connections ?? []].flat().find(connection => connection.company === key.company
    && connection.id === key.connection && connection.generation === key.generation);
}

export function forgeTargets(heads: readonly PinnedHead[], connections: ForgeConnections): ForgeTarget[] | undefined {
  const result: ForgeTarget[] = [];
  const seen = new Set<string>();
  for (const head of heads) {
    const match = PULL.exec(head.pr);
    if (!match || !OID.test(head.head)) return;
    const [, name, change] = match;
    if (name.endsWith('/.') || name.endsWith('/..')) return;
    const matches = [connections].flat().filter(connection => connection.repositories.has(name.toLowerCase()));
    if (matches.length !== 1) return;
    const connection = matches[0];
    const repo = connection.repositories.get(name.toLowerCase());
    if (!repo || !repo.base || !/^[1-9]\d*$/.test(repo.id) || !Number.isSafeInteger(Number(change))) return;
    const locator = `${repo.id}/${change}`;
    if (seen.has(locator)) return;
    seen.add(locator);
    result.push({
      bindingRevision: connection.bindingRevision,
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
  private readonly paused = new Map<string, { generation: number; until: number }>();
  private polling = false;
  private readonly h: Harness;
  private readonly connection: (project: number | null) => ForgeConnections | undefined;
  private readonly canRead: (key: PullKey) => boolean;
  private readonly read: ReadPull;
  private readonly clock: () => number;
  /** Called once per newly observed verified merge, for example to advance a repository mirror. */
  onMerge?: (merge: VerifiedMerge) => void;

  constructor(h: Harness, connection: (project: number | null) => ForgeConnections | undefined, read: ReadPull,
    clock: () => number, canRead: (key: PullKey) => boolean = () => true) {
    this.h = h;
    this.connection = connection;
    this.read = read;
    this.clock = clock;
    this.canRead = canRead;
  }

  private key(target: ForgeTarget) {
    return JSON.stringify([target.key, target.path, target.base, target.bindingRevision]);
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
    const candidates: { snapshot: ForgeLandingSnapshot; targets: ForgeTarget[] }[] = [];
    const distinct = new Map<string, { target: ForgeTarget; project: number | null }>();
    for (const id of new Set(ticketIds)) {
      const snapshot = this.h.forgeLandingSnapshot(id);
      const connections = snapshot && this.connection(snapshot.project);
      const pullTargets = snapshot && connections && forgeTargets(snapshot.heads, connections);
      if (!snapshot || !pullTargets?.every(target => target.key.company === this.h.context.id)) continue;
      candidates.push({ snapshot, targets: pullTargets });
      for (const target of pullTargets) distinct.set(this.key(target), { target, project: snapshot.project });
    }
    for (const key of this.observations.keys()) {
      if (!distinct.has(key)) this.observations.delete(key);
    }
    const dueAt = (key: string) => this.observations.get(key)?.dueAt ?? 0;
    const available = (key: PullKey) => {
      const pause = this.paused.get(key.connection);
      return this.canRead(key) && (pause?.generation !== key.generation || pause.until <= this.clock());
    };
    const due = [...distinct].filter(([key, entry]) => dueAt(key) <= this.clock() && available(entry.target.key))
      .sort(([a], [b]) => dueAt(a) - dueAt(b)).slice(0, MAX_READS);
    for (const [key, { target, project }] of due) {
      const current = forgeConnectionForTarget(this.connection(project), target.key);
      if (!current || current.bindingRevision !== target.bindingRevision || !available(target.key)) continue;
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
        if (merge && previous?.merge?.mergeCommit !== merge.mergeCommit) {
          // Announced before any completion below, while the signed-off ticket still links it.
          recordPrMerge(this.h, { repoId: target.key.repository, number: Number(target.key.change), url: target.pr, head: merge.head,
            commit: merge.mergeCommit, base: merge.base, mergedAt: merge.mergedAt },
          { confirmed: true, tickets: candidates.filter(candidate => candidate.targets.some(other => this.key(other) === key)).map(candidate => candidate.snapshot.ticket) });
          try { this.onMerge?.(merge); } catch { /* observers never hold up completion */ }
        }
      } else if (response.status === 304 && previous?.etag) {
        this.observations.set(key, { ...previous, dueAt: next });
      } else {
        this.observations.set(key, { dueAt: next });
        if (response.status === 429 || response.status === 401 || response.status === 403) {
          const retryAt = response.retryAt;
          this.paused.set(target.key.connection, { generation: target.key.generation,
            until: retryAt !== undefined && Number.isFinite(retryAt) && retryAt > now ? retryAt : now + 60_000 });
          for (const [cached, entry] of distinct) {
            if (entry.target.key.connection === target.key.connection) this.observations.delete(cached);
          }
        }
      }
    }
    for (const candidate of candidates) {
      const merges: VerifiedMerge[] = [];
      for (const target of candidate.targets) {
        const merge = this.observations.get(this.key(target))?.merge;
        if (merge?.head === target.head && available(target.key)) merges.push({ ...merge, pr: target.pr });
      }
      if (merges.length !== candidate.targets.length) continue;
      this.h.completeFromForge(candidate.snapshot, merges, () => {
        const current = this.connection(candidate.snapshot.project);
        return !!current && JSON.stringify(forgeTargets(candidate.snapshot.heads, current)) === JSON.stringify(candidate.targets);
      });
    }
  }
}
