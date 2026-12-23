// GitHub Actions workflow runs and artifacts, and release assets, read through a company's own forge account. Metadata
// comes back as bounded, normalized pages. A download is resolved here, inside Serve: GitHub answers with the file itself
// or redirects to signed storage, and each redirect must lead to an approved HTTPS storage host. The token goes only to
// api.github.com, and signed storage URLs never appear in a result, an error or a log.
import { GITHUB_API } from './forge-config.ts';
import type { GithubForge, WriteRepo } from './github-forge.ts';
import { HarnessError, type Harness } from './harness.ts';

/** One linked repository, read through the account that links it, for as long as signal allows. */
export interface ArtifactTarget { h: Harness; accountId: number; repoId: string; signal: AbortSignal }
export type DownloadKind = 'artifact' | 'asset';

export interface RunQuery { pr?: number; branch?: string; sha?: string; workflow?: string; status?: string; page: number; per_page: number }
export interface ArtifactQuery { run?: number; name?: string; page: number; per_page: number }
export interface ReleaseQuery { tag?: string; release?: number; page: number; per_page: number }

/** A download GitHub has agreed to serve: what it is, and its bytes as they stream. */
export interface Download { name: string; size: number | null; body: ReadableStream<Uint8Array>; length: number | null }

export interface ArtifactSource {
  runs(target: ArtifactTarget, query: RunQuery): Promise<Record<string, unknown>>;
  artifacts(target: ArtifactTarget, query: ArtifactQuery): Promise<Record<string, unknown>>;
  releases(target: ArtifactTarget, query: ReleaseQuery): Promise<Record<string, unknown>>;
  download(target: ArtifactTarget, kind: DownloadKind, id: string): Promise<Download>;
  head(target: ArtifactTarget, pr: number, name: string): Promise<PullHead>;
}

/** A pull request's current head commit and whether it is open, closed or merged. */
export interface PullHead { number: number; head: string; state: 'OPEN' | 'CLOSED' | 'MERGED' }

/**
 * Hosts GitHub redirects downloads to: release asset storage and Actions artifact storage. A redirect anywhere else is
 * refused before any request is made to it.
 */
export const STORAGE_HOSTS: readonly (string | RegExp)[] = [
  'objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com',
  /^[a-z0-9-]+\.actions\.githubusercontent\.com$/, /^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/,
  /^github-production-[a-z0-9-]+\.s3\.amazonaws\.com$/, /^github-production-[a-z0-9-]+\.s3\.[a-z0-9-]+\.amazonaws\.com$/,
];

const ID = /^[1-9]\d{0,18}$/;
const SHA = /^[a-f0-9]{40}$/;
const WEB = 'https://github.com';
const HOPS = 4;
const JSON_LIMIT = 4 * 1024 * 1024;
const TEXT = 200;
/** Assets listed with each release; a release with more says how to read the rest. */
export const RELEASE_ASSETS = 100;

const PERMISSION = { artifact: 'Actions: Read', asset: 'Contents: Read' } as const;
const SCOPES = {
  actions: { actions: 'read', metadata: 'read' },
  pulls: { actions: 'read', metadata: 'read', pull_requests: 'read' },
  pull: { metadata: 'read', pull_requests: 'read' },
  contents: { contents: 'read', metadata: 'read' },
} as const satisfies Record<string, Record<string, 'read'>>;

const idOf = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : '';
const text = (value: unknown, limit = TEXT) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, limit).replace(/[\ud800-\udbff]$/, '') : null;
const time = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const unreadable = (): never => { throw new HarnessError('GitHub returned an unreadable answer.'); };
const required = (value: unknown) => idOf(value) || unreadable();
const web = (value: unknown) => {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.origin === WEB && !url.username && !url.password ? url.href : null;
  } catch { return null; }
};

/** Whether a URL is somewhere Serve may fetch a download from, with no credential. */
export function approvedStorage(url: URL, hosts: readonly (string | RegExp)[] = STORAGE_HOSTS) {
  if (url.protocol !== 'https:' || url.username || url.password || (url.port !== '' && url.port !== '443')) return false;
  const host = url.hostname.toLowerCase();
  return hosts.some(entry => typeof entry === 'string' ? entry === host : entry.test(host));
}

/** A refusal that names the permission an operator should check, since a 403 or 404 alone does not prove which is missing. */
function refused(status: number, kind: DownloadKind | 'pull', retryLater: boolean) {
  if (retryLater) return new HarnessError('GitHub rate limited this read. Try again later.');
  const scope = kind === 'pull' ? 'Pull requests: Read' : PERMISSION[kind];
  if (status === 401 || status === 403) return new HarnessError(`GitHub denied access (${status}). Check that the company's forge account has ${scope} on this repository.`);
  if (status === 404) return new HarnessError(`GitHub reported the resource unavailable (404): it does not exist, or the company's forge account lacks ${scope} on this repository.`);
  if (status === 410) return new HarnessError('The artifact has expired; GitHub no longer keeps it.');
  return new HarnessError(`GitHub refused the read (${status}).`);
}

const limited = (response: Response) => response.status === 429
  || (response.status === 403 && (response.headers.get('retry-after') !== null || response.headers.get('x-ratelimit-remaining') === '0'));

async function json(response: Response) {
  const reader = response.body?.getReader() ?? unreadable();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > JSON_LIMIT) unreadable();
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { return unreadable(); }
  finally { await reader.cancel().catch(() => {}); }
}

const nextPage = (response: Response) => /(?:^|,)\s*<[^>]+>;\s*rel="next"/.test(response.headers.get('link') ?? '');

export class GithubArtifacts implements ArtifactSource {
  private readonly forge: Pick<GithubForge, 'readable'>;
  private readonly fetch: typeof fetch;
  private readonly hosts: readonly (string | RegExp)[];

  constructor(forge: Pick<GithubForge, 'readable'>, request: typeof fetch = fetch, hosts: readonly (string | RegExp)[] = STORAGE_HOSTS) {
    this.forge = forge;
    this.fetch = request;
    this.hosts = hosts;
  }

  private repo(target: ArtifactTarget, scope: keyof typeof SCOPES) {
    return this.forge.readable(target.h, target.accountId, target.repoId, target.signal, { ...SCOPES[scope] });
  }

  private request(repo: WriteRepo, path: string, signal: AbortSignal, accept = 'application/vnd.github+json') {
    return this.fetch(GITHUB_API + repo.path + path, { redirect: 'manual', signal,
      headers: { accept, authorization: 'Bearer ' + repo.token, 'x-github-api-version': '2022-11-28' } });
  }

  private async get(repo: WriteRepo, path: string, signal: AbortSignal, kind: DownloadKind | 'pull') {
    const response = await this.request(repo, path, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw refused(response.status, kind, limited(response));
    }
    return { body: await json(response), next: nextPage(response) };
  }

  async runs(target: ArtifactTarget, query: RunQuery) {
    const repo = await this.repo(target, query.pr === undefined ? 'actions' : 'pulls');
    let sha = query.sha, pr: Record<string, unknown> | undefined;
    if (query.pr !== undefined) {
      const { body } = await this.get(repo, '/pulls/' + query.pr, target.signal, 'pull');
      if (idOf(body?.number) !== String(query.pr) || idOf(body?.base?.repo?.id) !== target.repoId || !SHA.test(body?.head?.sha ?? ''))
        unreadable();
      sha = body.head.sha;
      pr = { number: query.pr, head_sha: sha, head_branch: text(body.head?.ref), state: body.state === 'open' ? 'open' : 'closed' };
    }
    const params = new URLSearchParams({ per_page: String(query.per_page), page: String(query.page) });
    if (sha) params.set('head_sha', sha);
    if (query.branch) params.set('branch', query.branch);
    if (query.status) params.set('status', query.status);
    const base = query.workflow ? '/actions/workflows/' + encodeURIComponent(query.workflow) + '/runs' : '/actions/runs';
    const { body, next } = await this.get(repo, base + '?' + params, target.signal, 'artifact');
    if (!Array.isArray(body?.workflow_runs) || body.workflow_runs.length > query.per_page) unreadable();
    const runs = body.workflow_runs.map((run: any) => {
      const head = typeof run?.head_sha === 'string' && SHA.test(run.head_sha) ? run.head_sha : unreadable();
      if (sha && head !== sha) unreadable();
      if (run.repository?.id !== undefined && idOf(run.repository.id) !== target.repoId) unreadable();
      return { run_id: Number(required(run.id)), workflow: text(run.name), workflow_path: text(run.path), workflow_id: count(run.workflow_id),
        event: text(run.event, 60), status: text(run.status, 40), conclusion: text(run.conclusion, 40), head_sha: head, head_branch: text(run.head_branch),
        run_number: count(run.run_number), run_attempt: count(run.run_attempt), created_at: time(run.created_at), updated_at: time(run.updated_at),
        url: web(run.html_url) };
    });
    return { ...(pr ? { pull_request: pr } : {}), ...(sha ? { resolved_sha: sha } : {}), total_count: count(body.total_count),
      page: query.page, next_page: next ? query.page + 1 : null, runs };
  }

  async head(target: ArtifactTarget, pr: number, name: string): Promise<PullHead> {
    const repo = await this.repo(target, 'pull');
    if (repo.name.toLowerCase() !== name) unreadable();
    const { body } = await this.get(repo, '/pulls/' + pr, target.signal, 'pull');
    if (idOf(body?.number) !== String(pr) || idOf(body?.base?.repo?.id) !== target.repoId || !SHA.test(body?.head?.sha ?? '')
      || typeof body.head.sha !== 'string' || !['open', 'closed'].includes(body.state)) unreadable();
    return { number: pr, head: body.head.sha, state: body.merged_at || body.merged ? 'MERGED' : body.state === 'open' ? 'OPEN' : 'CLOSED' };
  }

  async artifacts(target: ArtifactTarget, query: ArtifactQuery) {
    const repo = await this.repo(target, 'actions');
    const params = new URLSearchParams({ per_page: String(query.per_page), page: String(query.page) });
    if (query.name) params.set('name', query.name);
    const base = query.run === undefined ? '/actions/artifacts' : '/actions/runs/' + query.run + '/artifacts';
    const { body, next } = await this.get(repo, base + '?' + params, target.signal, 'artifact');
    if (!Array.isArray(body?.artifacts) || body.artifacts.length > query.per_page) unreadable();
    const artifacts = body.artifacts.map((raw: any) => {
      const run = raw?.workflow_run;
      if (run?.repository_id !== undefined && idOf(run.repository_id) !== target.repoId) unreadable();
      if (query.run !== undefined && run?.id !== undefined && idOf(run.id) !== String(query.run)) unreadable();
      return { artifact_id: Number(required(raw?.id)), name: text(raw.name), size_bytes: count(raw.size_in_bytes), expired: raw.expired === true,
        created_at: time(raw.created_at), expires_at: time(raw.expires_at), digest: text(raw.digest, 100),
        run_id: idOf(run?.id) ? Number(run.id) : null, head_sha: typeof run?.head_sha === 'string' && SHA.test(run.head_sha) ? run.head_sha : null,
        head_branch: text(run?.head_branch) };
    });
    return { total_count: count(body.total_count), page: query.page, next_page: next ? query.page + 1 : null, artifacts };
  }

  async releases(target: ArtifactTarget, query: ReleaseQuery) {
    const repo = await this.repo(target, 'contents');
    const asset = (raw: any) => ({ asset_id: Number(required(raw?.id)), name: text(raw.name), size_bytes: count(raw.size),
      content_type: text(raw.content_type, 100), state: text(raw.state, 40), updated_at: time(raw.updated_at) });
    if (query.release !== undefined) {
      const { body, next } = await this.get(repo, `/releases/${query.release}/assets?per_page=${query.per_page}&page=${query.page}`, target.signal, 'asset');
      if (!Array.isArray(body) || body.length > query.per_page) unreadable();
      return { release_id: query.release, page: query.page, next_page: next ? query.page + 1 : null, assets: body.map(asset) };
    }
    const read = query.tag !== undefined
      ? await this.get(repo, '/releases/tags/' + encodeURIComponent(query.tag), target.signal, 'asset')
      : await this.get(repo, `/releases?per_page=${query.per_page}&page=${query.page}`, target.signal, 'asset');
    const list = query.tag !== undefined ? [read.body] : read.body;
    if (!Array.isArray(list) || list.length > query.per_page) unreadable();
    const releases = list.map((raw: any) => {
      const id = Number(required(raw?.id)), assets = Array.isArray(raw.assets) ? raw.assets : [];
      return { release_id: id, tag: text(raw.tag_name), name: text(raw.name), draft: raw.draft === true,
        prerelease: raw.prerelease === true, target: text(raw.target_commitish), published_at: time(raw.published_at), url: web(raw.html_url),
        assets: assets.slice(0, RELEASE_ASSETS).map(asset),
        // The first RELEASE_ASSETS are two pages of 50, so the rest start on page 3.
        ...(assets.length > RELEASE_ASSETS ? { more_assets: { release: id, per_page: 50, page: RELEASE_ASSETS / 50 + 1 } } : {}) };
    });
    return query.tag !== undefined ? { release: releases[0] }
      : { page: query.page, next_page: read.next ? query.page + 1 : null, releases };
  }

  /**
   * Describe the artifact or asset, then ask GitHub for its bytes. GitHub serves an asset itself (200) or redirects (302);
   * an artifact always redirects, and an expired one is gone (410). Each redirect is followed here with no credential, and
   * only to an approved HTTPS storage host. Signed locations stay inside this function.
   */
  async download(target: ArtifactTarget, kind: DownloadKind, id: string): Promise<Download> {
    if (!ID.test(id)) throw new HarnessError('Give a numeric ' + kind + ' ID.');
    const repo = await this.repo(target, kind === 'artifact' ? 'actions' : 'contents');
    const meta = (await this.get(repo, kind === 'artifact' ? '/actions/artifacts/' + id : '/releases/assets/' + id, target.signal, kind)).body;
    if (idOf(meta?.id) !== id) unreadable();
    if (kind === 'artifact' && meta.workflow_run?.repository_id !== undefined && idOf(meta.workflow_run.repository_id) !== target.repoId) unreadable();
    if (kind === 'artifact' && meta.expired === true) throw new HarnessError('The artifact has expired; GitHub no longer keeps it.');
    const name = text(meta.name) ?? kind, size = count(kind === 'artifact' ? meta.size_in_bytes : meta.size);
    let response = await this.request(repo, kind === 'artifact' ? `/actions/artifacts/${id}/zip` : '/releases/assets/' + id, target.signal,
      kind === 'artifact' ? 'application/vnd.github+json' : 'application/octet-stream');
    for (let hop = 0; ; hop++) {
      if (response.status === 200 && response.body) {
        const header = response.headers.get('content-length'), length = header !== null && /^\d{1,15}$/.test(header) ? Number(header) : null;
        return { name, size, body: response.body, length };
      }
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
        if (hop === 0) throw refused(response.status, kind, limited(response));
        throw new HarnessError(`The storage host refused the download (${response.status}). The signed link may have expired; request the download again.`);
      }
      if (hop >= HOPS) throw new HarnessError('GitHub redirected the download too many times.');
      let next: URL;
      try { next = new URL(location, response.url || GITHUB_API); } catch { throw new HarnessError('GitHub redirected the download to an unreadable location.'); }
      if (!approvedStorage(next, this.hosts))
        throw new HarnessError(`GitHub redirected the download to ${next.protocol === 'https:' ? 'an unapproved storage host' : 'a non-HTTPS location'}, so Serve did not follow it.`);
      response = await this.fetch(next.href, { redirect: 'manual', signal: target.signal, headers: { accept: '*/*' } });
    }
  }
}
