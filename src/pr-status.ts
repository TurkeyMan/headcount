// Display observations only. This service carries no merge, deployment or company-read authority.
export type PrLink = { url: string; owner: string; repository: string; number: number };
export type PrState = 'unknown' | 'draft' | 'open' | 'failed' | 'merged' | 'closed';
export type PrProjection = { url: string; number: number; state: PrState; age_seconds: number | null; stale: boolean };
export type PrRepository = {
  companyId: string; owner: string; repository: string; repositoryId: number;
  workflowId: number; workflowPath: string; workflowBlob: string; jobName: string; appId: number;
};
export type PrIdentity = { head: string; base: string; preview: string | null };
export type PrObservation = { repositoryId: number; number: number; identity: PrIdentity; state: Exclude<PrState, 'unknown'>; ciVerified?: boolean };
export type PrObserver = (repository: Readonly<PrRepository>, link: Readonly<PrLink>, signal: AbortSignal,
  onIdentity: (value: PrObservation) => void) => Promise<PrObservation>;
const oid = /^[0-9a-f]{40}$/;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

/** A pointer is never a repository registration or proof of PR state. */
export function githubPrLink(value: unknown): PrLink | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,99})\/pull\/([1-9][0-9]*)\/?$/.exec(value);
  if (!m || ['.', '..'].includes(m[2]) || !positive(Number(m[3]))) return null;
  return { url: `https://github.com/${m[1]}/${m[2]}/pull/${Number(m[3])}`, owner: m[1], repository: m[2], number: Number(m[3]) };
}

export function ticketPrLinks(refs: ReadonlyArray<{ pr_url?: string | null }>): PrLink[] {
  const links = new Map<string, PrLink>();
  for (const ref of refs) {
    const link = githubPrLink(ref.pr_url);
    if (link) links.set(link.url.toLowerCase(), link);
  }
  return [...links.values()];
}

type Entry = { repository: Readonly<PrRepository>; link: PrLink; value?: PrObservation; observedAt?: number;
  retryAt: number; generation: number; pending: boolean; controller?: AbortController };

/** One instance is owned by the server/host and shared across rows. No ambient registration or network. */
export function createPrStatusCache(options: { repositories: readonly PrRepository[]; observe: PrObserver;
  now?: () => number; ttlMs?: number; backoffMs?: number; maxEntries?: number; maxQueue?: number; concurrency?: number }) {
  const now = options.now ?? Date.now, ttl = options.ttlMs ?? 60000, backoff = options.backoffMs ?? 60000;
  const max = options.maxEntries ?? 256, maxQueue = options.maxQueue ?? 64, concurrency = options.concurrency ?? 2;
  if (![ttl, backoff, max, maxQueue, concurrency].every(n => Number.isSafeInteger(n) && n > 0) || concurrency > 4 || max > 1024)
    throw Error('Invalid bounded PR cache policy');
  const repositories = new Map<string, Readonly<PrRepository>>(), entries = new Map<string, Entry>(), queue: Entry[] = [];
  const repoKey = (company: string, link: Pick<PrLink, 'owner' | 'repository'>) => JSON.stringify([company, link.owner.toLowerCase(), link.repository.toLowerCase()]);
  const key = (repository: Readonly<PrRepository>, link: PrLink) => JSON.stringify([repository.companyId, repository.repositoryId, link.number]);
  for (const input of options.repositories) {
    if (!input.companyId || !githubPrLink(`https://github.com/${input.owner}/${input.repository}/pull/1`) ||
        !positive(input.repositoryId) || !positive(input.workflowId) || !positive(input.appId) ||
        !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(input.workflowPath) || !oid.test(input.workflowBlob) || !input.jobName.trim())
      throw Error('Invalid trusted PR repository registration');
    const k = repoKey(input.companyId, input);
    if (repositories.has(k) || [...repositories.values()].some(r => r.companyId === input.companyId && r.repositoryId === input.repositoryId))
      throw Error('Duplicate PR repository registration');
    repositories.set(k, Object.freeze({ ...input }));
  }
  let active = 0, disposed = false;
  function valid(entry: Entry, observation: PrObservation) {
    return observation.repositoryId === entry.repository.repositoryId && observation.number === entry.link.number &&
      oid.test(observation.identity?.head) && oid.test(observation.identity?.base) &&
      (observation.identity.preview === null || oid.test(observation.identity.preview)) &&
      ['open', 'draft', 'failed', 'merged', 'closed'].includes(observation.state) &&
      (observation.state !== 'failed' || observation.ciVerified === true);
  }
  function pump() {
    while (!disposed && active < concurrency && queue.length) {
      const entry = queue.shift()!, generation = entry.generation, controller = new AbortController();
      let observedIdentity: string | undefined;
      entry.controller = controller; active++;
      const current = () => !disposed && entries.get(key(entry.repository, entry.link)) === entry && entry.generation === generation;
      const update = (value: PrObservation) => {
        if (!current()) return;
        if (!valid(entry, value) || value.state === 'failed') throw Error('Invalid initial PR identity');
        observedIdentity = JSON.stringify(value.identity);
        // A newly observed head/base/preview immediately drops any old CI result while remaining reads finish.
        entry.value = { ...value, identity: { ...value.identity }, ciVerified: false }; entry.observedAt = now();
      };
      Promise.resolve().then(() => options.observe(entry.repository, entry.link, controller.signal, update)).then(value => {
        if (!current()) return;
        if (!valid(entry, value)) throw Error('Invalid PR observation');
        if (observedIdentity !== undefined && observedIdentity !== JSON.stringify(value.identity)) return;
        entry.value = { ...value, identity: { ...value.identity } }; entry.observedAt = now(); entry.retryAt = now() + ttl;
      }).catch(() => {
        if (!current()) return;
        entry.value = undefined; entry.retryAt = now() + backoff;
      }).finally(() => {
        active--; if (current()) { entry.pending = false; entry.controller = undefined; } pump();
      });
    }
  }
  function project(companyId: string, link: PrLink): PrProjection {
    const repository = repositories.get(repoKey(companyId, link)), entry = repository && entries.get(key(repository, link));
    const age = entry?.observedAt === undefined ? null : Math.max(0, now() - entry.observedAt);
    const stale = age === null || age >= ttl || !entry?.value;
    return { url: link.url, number: link.number, state: stale ? 'unknown' : entry!.value!.state,
      age_seconds: age === null ? null : Math.floor(age / 1000), stale };
  }
  return {
    project,
    /** Call once for a deduplicated state batch, never from a browser row renderer. */
    refresh(companyId: string, links: readonly PrLink[]) {
      if (disposed) return;
      for (const link of links) {
        const repository = repositories.get(repoKey(companyId, link));
        if (!repository) continue;
        const k = key(repository, link); let entry = entries.get(k);
        if (entry?.pending || (entry && now() < entry.retryAt) || queue.length >= maxQueue) continue;
        if (!entry) {
          if (entries.size >= max) {
            const evict = [...entries].find(([, value]) => !value.pending);
            if (!evict) continue;
            entries.delete(evict[0]);
          }
          entry = { repository, link: { ...link }, retryAt: 0, generation: 0, pending: false }; entries.set(k, entry);
        }
        entry.generation++; entry.pending = true; queue.push(entry);
      }
      pump();
    },
    dispose() { if (disposed) return; disposed = true; queue.length = 0; for (const entry of entries.values()) entry.controller?.abort(); entries.clear(); },
  };
}
export type PrStatusCache = ReturnType<typeof createPrStatusCache>;
