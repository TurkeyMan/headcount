// Pull request states for the web client's links, read through each company's own forge account. Display only: nothing
// here decides a merge, a landing or a ticket's state. A pull request is read only when the company links its repository.
import type { Harness } from './harness.ts';
import type { GithubForge } from './github-forge.ts';
import { canReadForgeAccount, forgeCiRules } from './forge-config.ts';
import { ForgeTransportError } from './forge-host.ts';
import type { PrLink, PrProjection, PrState, PrStatusCache } from './pr-status.ts';

type Forge = Pick<GithubForge, 'readable' | 'pull' | 'headChecks'>;
export type PrStatusSource = (companyId: string) => { h: Harness; forge: Forge } | undefined;
interface Repo { account_id: number; repo_id: string; generation: number }
interface Entry { company: string; number: number; repo: Repo; state?: Exclude<PrState, 'unknown'>; at?: number; due: number; pending: boolean }

/** An open pull request is read again after this; each read is three GitHub requests. */
const OPEN = 90_000;
/** A merged or closed one rarely changes. */
const SETTLED = 10 * 60_000;
const RETRY = 2 * 60_000;
/** A state this many intervals old is no longer shown: reads have been failing. */
const STALE = 3;
const CONCURRENCY = 2, MAX_ENTRIES = 512, MAX_QUEUE = 64;

export function createForgePrStatuses(source: PrStatusSource, clock: () => number = Date.now): PrStatusCache {
  const entries = new Map<string, Entry>(), queue: Entry[] = [], held = new Map<string, number>(), stop = new AbortController();
  let active = 0;

  /** The account the company reads this repository through. Project links are the only grant. */
  const linked = (h: Harness, link: PrLink) => h.db.get<Repo>(`SELECT p.account_id,p.repo_id,a.generation FROM forge_project_repositories p
    JOIN forge_account_repositories r USING (account_id,repo_id) JOIN forge_accounts a ON a.id=p.account_id
    WHERE lower(r.name)=? AND a.credential_ref IS NOT NULL AND a.state<>'disconnected' ORDER BY p.project_id LIMIT 1`,
  `${link.owner}/${link.repository}`.toLowerCase());
  const keyOf = (company: string, repo: Repo, number: number) => JSON.stringify([company, repo.account_id, repo.generation, repo.repo_id, number]);
  const pullKey = (entry: Entry) => ({ forge: 'github', authority: 'https://api.github.com', company: entry.company,
    connection: String(entry.repo.account_id), generation: entry.repo.generation, repository: entry.repo.repo_id, change: String(entry.number) }) as const;
  const accountOf = (entry: Entry) => JSON.stringify([entry.company, entry.repo.account_id]);
  const interval = (state: Entry['state']) => state === 'merged' || state === 'closed' ? SETTLED : OPEN;

  async function read(entry: Entry): Promise<Exclude<PrState, 'unknown'> | undefined> {
    const from = source(entry.company);
    if (!from || (held.get(accountOf(entry)) ?? 0) > clock() || !canReadForgeAccount(from.h, pullKey(entry), clock())) return;
    const repo = await from.forge.readable(from.h, entry.repo.account_id, entry.repo.repo_id, stop.signal);
    const pull = await from.forge.pull(repo, entry.number);
    if (pull.merged) return 'merged';
    if (pull.state === 'closed') return 'closed';
    if (pull.draft) return 'draft';
    try {
      const { checks } = await from.forge.headChecks(repo, pull.head, pull.base), rules = forgeCiRules(from.h, pullKey(entry));
      const counted = rules.length ? checks.filter(check => rules.some(rule => rule.name === check.name && rule.publisher === check.publisher)) : checks;
      if (counted.some(check => check.state === 'failure')) return 'failed';
    } catch (error) {
      if (error instanceof ForgeTransportError && error.retryAt !== undefined) throw error;
      // The account may read pull requests but not checks. Open is still true.
    }
    return 'open';
  }

  function pump() {
    while (!stop.signal.aborted && active < CONCURRENCY && queue.length) {
      const entry = queue.shift()!;
      active++;
      void read(entry).then(state => {
        if (state) Object.assign(entry, { state, at: clock() });
        entry.due = clock() + (state ? interval(state) : RETRY);
      }, error => {
        const until = error instanceof ForgeTransportError ? error.retryAt : undefined;
        if (until !== undefined) held.set(accountOf(entry), until);
        entry.due = Math.max(clock() + RETRY, until ?? 0);
      }).finally(() => { active--; entry.pending = false; pump(); });
    }
  }

  return {
    refresh(company, links) {
      const h = stop.signal.aborted ? undefined : source(company)?.h;
      if (!h) return;
      for (const link of links) {
        const repo = linked(h, link);
        if (!repo) continue;
        const key = keyOf(company, repo, link.number);
        let entry = entries.get(key);
        if (entry?.pending || (entry && clock() < entry.due) || queue.length >= MAX_QUEUE) continue;
        if (!entry) {
          if (entries.size >= MAX_ENTRIES) {
            const idle = [...entries].find(([, value]) => !value.pending);
            if (!idle) continue;
            entries.delete(idle[0]);
          }
          entries.set(key, entry = { company, number: link.number, repo, due: 0, pending: false });
        }
        entry.pending = true;
        queue.push(entry);
      }
      pump();
    },
    project(company, link): PrProjection {
      const h = stop.signal.aborted ? undefined : source(company)?.h, repo = h && linked(h, link);
      const entry = repo && entries.get(keyOf(company, repo, link.number));
      const age = entry?.at === undefined ? null : Math.max(0, clock() - entry.at);
      const stale = age === null || age >= STALE * interval(entry!.state);
      return { url: link.url, number: link.number, state: stale ? 'unknown' : entry!.state!,
        age_seconds: age === null ? null : Math.floor(age / 1000), stale };
    },
    dispose() { stop.abort(); queue.length = 0; entries.clear(); },
  };
}
