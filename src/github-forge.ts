import { createHash, createPrivateKey, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { clearForgeConnection, GITHUB_API, GITHUB_PAT, setVerifiedGithubToken, type RepositoryInput } from './forge-config.ts';
import { ForgeTransportError } from './forge-host.ts';
import type { ForgeBrowser, ForgeConnectStatus, ForgeService } from './forge-service.ts';
import type { CheckObservation, CheckSuite } from './forge-ci.ts';
import type { PullResponse } from './forge-merge.ts';
import { BODY_LIMIT, FEEDBACK_KINDS, type FeedbackCursors, type FeedbackItem, type FeedbackKind, type FeedbackRead, type ReviewThread, type ThreadResume } from './forge-feedback.ts';
import { verifiedMerge } from './forge-pr-merged.ts';
import { TITLE_LIMIT, type IssueComment, type IssueCursors, type IssueItem, type IssueListCursor, type IssuesRead } from './forge-issues.ts';
import { HarnessError, type Harness } from './harness.ts';
import type { StartupConfig } from './startup-config.ts';
import { GITHUB_TOKEN, GithubTokenStore } from './github-token-store.ts';
import { serveAuthPath } from './serve-auth.ts';

export const GITHUB_CALLBACK = '/api/forge/github/callback';
const WEB = 'https://github.com';
const ID = /^[1-9]\d{0,18}$/;
const REPO = /^[A-Za-z0-9-]+\/[\w.-]+$/;
const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[\w./-]{1,200}$/;
const SHA = /^[a-f0-9]{40}$/;
const STATE = /^[A-Za-z0-9_-]{32}$/;
const TOKEN = /^[A-Za-z0-9_-]{1,512}$/;
const TTL = 10 * 60_000;
const random = (size = 24) => randomBytes(size).toString('base64url');
const idOf = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : '';
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);
const checked = (value: unknown, pattern: RegExp): string => {
  if (!matches(value, pattern)) throw new Error('Invalid GitHub response or request');
  return value;
};

const ETAG = /^(?:W\/)?"[ -!#-~]{1,160}"$/;
const NODE = /^[A-Za-z0-9_=-]{1,200}$/;
const CURSOR = /^[A-Za-z0-9+\/=_:-]{1,400}$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/;
const PATH = /^[^\x00-\x1f\x7f]{1,1024}$/;
const ASSOCIATION = /^[A-Z_]{1,40}$/;
const REVIEW_STATES = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'];
const PER_PAGE = 50;
/** Page reads per feedback read across the three lists; a longer backlog continues on the next read. */
const PAGES = 12;
const SWEEP = 10 * 60_000;
/** 50 bodies of GitHub's maximum length, with JSON escaping. */
const LIST_BYTES = 24 * 1024 * 1024;
const PAGE_INFO = 'pageInfo{hasNextPage endCursor}';
const THREADS_QUERY = 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){' +
  `reviewThreads(first:100,after:$after){${PAGE_INFO} nodes{id isResolved isOutdated path line comments(first:100){${PAGE_INFO} nodes{databaseId}}}}}}}`;
const THREAD_COMMENTS_QUERY = 'query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{' +
  `comments(first:100,after:$after){${PAGE_INFO} nodes{databaseId}}}}}`;
/** GraphQL queries per thread inventory: thread pages plus follow-up pages of long threads. Past it the inventory is partial. */
const THREAD_QUERIES = 40;
const timestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const githubLink = (value: unknown) => {
  const url = new URL(checked(value, /^https:\/\/github\.com\/\S{1,1000}$/));
  if (url.origin !== WEB || url.username || url.password) throw new Error('Invalid GitHub link');
  return url.href;
};

/** One list entry, normalized. Identity and links must be valid; descriptive fields fall back rather than fail the read. */
function feedbackItem(kind: FeedbackKind, raw: any, number: string): FeedbackItem {
  const id = checked(idOf(raw?.id), ID);
  const parent = kind === 'issue_comment' ? raw.issue_url : raw.pull_request_url;
  if (typeof parent === 'string' && !parent.endsWith((kind === 'issue_comment' ? '/issues/' : '/pulls/') + number))
    throw new Error('GitHub returned feedback for a different pull request');
  const text = typeof raw.body === 'string' ? raw.body : '';
  const body = text.length > BODY_LIMIT ? text.slice(0, BODY_LIMIT).replace(/[\ud800-\udbff]$/, '') : text;
  const created = timestamp(kind === 'review' ? raw.submitted_at : raw.created_at) ?? timestamp(raw.created_at) ?? new Date(0).toISOString();
  const item: FeedbackItem = { kind, id, node_id: matches(raw.node_id, NODE) ? raw.node_id : null,
    author: matches(raw.user?.login, LOGIN) ? raw.user.login : 'ghost',
    association: matches(raw.author_association, ASSOCIATION) ? raw.author_association : 'NONE',
    body, truncated: body.length < text.length, url: githubLink(raw.html_url), created_at: created, updated_at: timestamp(raw.updated_at) };
  if (kind === 'review') {
    item.state = REVIEW_STATES.includes(raw.state) ? raw.state : 'COMMENTED';
    item.commit_id = matches(raw.commit_id, SHA) ? raw.commit_id : null;
  }
  if (kind === 'review_comment') {
    const line = [raw.line, raw.original_line].find(value => Number.isSafeInteger(value) && value > 0);
    Object.assign(item, { path: matches(raw.path, PATH) ? raw.path : null, line: line ?? null,
      in_reply_to: idOf(raw.in_reply_to_id) || null, review_id: idOf(raw.pull_request_review_id) || null,
      commit_id: matches(raw.commit_id, SHA) ? raw.commit_id : null });
  }
  return item;
}

/** Page reads per issue list per read; a longer backlog continues on the next read. */
const ISSUE_PAGES = 5;
const bounded = (text: unknown, limit: number) => {
  const value = typeof text === 'string' ? text : '';
  const cut = value.length > limit ? value.slice(0, limit).replace(/[\ud800-\udbff]$/, '') : value;
  return { text: cut, truncated: cut.length < value.length };
};
const sameRepo = (url: string, name: string, kind: string) => url.toLowerCase().startsWith(`${WEB}/${name}/${kind}/`.toLowerCase());

/** One /issues entry, normalized; pull requests, which GitHub lists among issues, are left out. */
function issueItem(raw: any, name: string): IssueItem | undefined {
  if (raw?.pull_request) return;
  const id = checked(idOf(raw?.id), ID), number = checked(idOf(raw.number), ID), url = githubLink(raw.html_url);
  if (!sameRepo(url, name, 'issues') || !url.endsWith('/issues/' + number)) throw new Error('GitHub returned an issue from a different repository');
  const body = bounded(raw.body, BODY_LIMIT);
  const labels = (Array.isArray(raw.labels) ? raw.labels : []).map((label: any) => typeof label === 'string' ? label : label?.name)
    .filter((label: unknown): label is string => typeof label === 'string' && /^[^\x00-\x1f\x7f]{1,100}$/.test(label)).slice(0, 30);
  return { id, number: Number(number), title: bounded(raw.title, TITLE_LIMIT).text, body: body.text, truncated: body.truncated,
    state: raw.state === 'closed' ? 'closed' : 'open', state_reason: matches(raw.state_reason, /^[a-z_]{1,40}$/) ? raw.state_reason : null, labels,
    author: matches(raw.user?.login, LOGIN) ? raw.user.login : 'ghost',
    association: matches(raw.author_association, ASSOCIATION) ? raw.author_association : 'NONE',
    comments: Number.isSafeInteger(raw.comments) && raw.comments >= 0 ? raw.comments : 0, url,
    created_at: timestamp(raw.created_at) ?? new Date(0).toISOString(), updated_at: checked(timestamp(raw.updated_at), /./) };
}

/** One /issues/comments entry, normalized; comments on pull requests are left out. */
function issueComment(raw: any, name: string): IssueComment | undefined {
  const id = checked(idOf(raw?.id), ID), url = githubLink(raw.html_url);
  if (sameRepo(url, name, 'pull')) return;
  const number = /\/issues\/([1-9]\d{0,18})$/.exec(typeof raw.issue_url === 'string' ? raw.issue_url : '')?.[1];
  if (!number || !sameRepo(url, name, 'issues') || !url.includes(`/issues/${number}#`)) throw new Error('GitHub returned a comment from a different repository');
  const body = bounded(raw.body, BODY_LIMIT);
  return { id, issue_number: Number(number), author: matches(raw.user?.login, LOGIN) ? raw.user.login : 'ghost',
    association: matches(raw.author_association, ASSOCIATION) ? raw.author_association : 'NONE', body: body.text, truncated: body.truncated, url,
    created_at: timestamp(raw.created_at) ?? new Date(0).toISOString(), updated_at: checked(timestamp(raw.updated_at), /./) };
}

const configSchema = z.strictObject({
  appId: z.string().regex(ID), clientId: z.string().regex(/^[A-Za-z0-9]{1,100}$/),
  clientSecret: z.string().min(1).max(2048), privateKey: z.string().min(1).max(16_384),
  githubAdminIds: z.array(z.string().regex(ID)).min(1).max(100),
  githubOwnerIds: z.array(z.string().regex(ID)).min(1).max(100),
});
type Config = z.infer<typeof configSchema>;
/** One repository resolved for a write: its current API path and the write-enabled account's token. */
export type WriteRepo = { path: string; name: string; token: string; signal: AbortSignal; repoId: string };
export type PullView = { number: number; node_id: string; url: string; state: 'open' | 'closed'; merged: boolean; draft: boolean;
  head: string; head_ref: string; head_repo: string; base: string; title: string; default_branch?: string };
type Attempt = { state: string; browser: ForgeBrowser; verifier: string; installationId?: string; expires: number;
  result: ForgeConnectStatus; repositories?: RepositoryInput[] };
type Binding = { installationId: string; repositories: RepositoryInput[] };
type TokenAccount = { id: number; installation_id: string; credential_ref: string | null; owner_id: string; label: string | null };
const accountInput = z.strictObject({ account_id: z.number().int().positive(), expected_generation: z.number().int().positive() });
const tokenInput = accountInput.partial().extend({
  token: z.string().trim().max(512).regex(GITHUB_TOKEN),
  label: z.string().trim().max(80).regex(/^[^\x00-\x1f\x7f]*$/).optional(),
}).refine(input => (input.account_id === undefined) === (input.expected_generation === undefined));

async function responseJson(response: Response, limit = 2 * 1024 * 1024): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('GitHub returned an empty response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('GitHub returned an oversized response');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { throw new Error('GitHub returned unreadable response data'); }
  finally { await reader.cancel().catch(() => {}); }
}

function resultStatus(response: Response, now: number) {
  const delay = response.headers.get('retry-after'), reset = response.headers.get('x-ratelimit-reset');
  const limited = response.status === 429 || response.status === 403 && (delay !== null || response.headers.get('x-ratelimit-remaining') === '0');
  const retry = Math.max(now + (Number(delay) || 0) * 1000, (Number(reset) || 0) * 1000);
  return { status: response.status, ...(limited ? { retryAt: Number.isFinite(retry) && retry > now ? retry : now + 60_000 } : {}) };
}

export class GithubForge implements ForgeService {
  private readonly h: Harness;
  private readonly app?: { config: Config; key: KeyObject };
  private readonly fetch: typeof fetch;
  private readonly clock: () => number;
  private readonly tokenStore?: GithubTokenStore;
  private readonly attempts = new Map<string, Attempt>();
  private readonly states = new Map<string, Attempt>();
  private readonly tokens = new Map<string, { token: string; expires: number }>();

  constructor(h: Harness, config?: Config, request = fetch, clock = Date.now, tokenStore?: GithubTokenStore) {
    this.h = h;
    this.tokenStore = tokenStore;
    if (config) {
      const parsed = configSchema.parse(config);
      const key = createPrivateKey(parsed.privateKey);
      if (key.asymmetricKeyType !== 'rsa') throw new Error('GitHub App signing requires an RSA key');
      this.app = { config: parsed, key };
    }
    this.fetch = request;
    this.clock = clock;
  }

  get oauthAvailable() { return !!this.app; }
  get tokenAvailable() { return !!this.tokenStore; }

  private own(company: string) {
    if (company !== this.h.context.id) throw new Error('GitHub company mismatch');
  }

  private appJwt() {
    if (!this.app) throw new ForgeTransportError(403);
    const iat = Math.floor(this.clock() / 1000) - 30;
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const payload = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat, exp: iat + 540, iss: this.app.config.appId });
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), this.app.key).toString('base64url');
  }

  private api(path: string, token: string, options: RequestInit = {}) {
    return this.fetch(GITHUB_API + path, { ...options, redirect: 'error', signal: options.signal ?? AbortSignal.timeout(8000),
      headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token,
        'x-github-api-version': '2022-11-28', ...options.headers } });
  }

  private async body(path: string, token: string, options?: RequestInit) {
    const response = await this.api(path, token, options);
    if (!response.ok) {
      await response.body?.cancel();
      const { status, retryAt } = resultStatus(response, this.clock());
      throw new ForgeTransportError(status, retryAt);
    }
    return responseJson(response);
  }

  private tokenAccount(input: z.infer<typeof accountInput>): TokenAccount {
    const account = this.h.db.get<TokenAccount>(
      'SELECT id,installation_id,credential_ref,owner_id,label FROM forge_accounts WHERE provider=? AND id=? AND generation=?',
      GITHUB_PAT, input.account_id, input.expected_generation);
    if (!account) throw new HarnessError('The GitHub token account changed. Reload and try again.');
    return account;
  }

  private async tokenInventory(token: string) {
    try {
      const signal = AbortSignal.timeout(20_000);
      const user = await this.body('/user', token, { signal });
      const id = checked(idOf(user.id), ID), login = checked(user.login, /^[A-Za-z0-9-]{1,39}$/);
      const repositories = new Map<string, RepositoryInput>();
      for (let page = 1; page <= 100; page++) {
        const response = await this.api('/user/repos?visibility=all&sort=full_name&per_page=100&page=' + page, token, { signal });
        if (!response.ok) {
          await response.body?.cancel();
          const { status, retryAt } = resultStatus(response, this.clock());
          throw new ForgeTransportError(status, retryAt);
        }
        const data = await responseJson(response);
        if (!Array.isArray(data) || data.length > 100) throw new Error('Invalid GitHub repository inventory');
        for (const repo of data) {
          const repoId = checked(idOf(repo.id), ID), name = checked(repo.full_name, REPO), base = checked(repo.default_branch, REF);
          if (name.includes(token) || base.includes(token)) throw new Error('Invalid GitHub repository inventory');
          repositories.set(repoId, { id: repoId, name, base });
        }
        if (!/(?:^|,)\s*<[^>]+>;\s*rel="next"/.test(response.headers.get('link') ?? ''))
          return { id, login, repositories: [...repositories.values()] };
      }
      throw new Error('Too many GitHub repository pages');
    } catch (error) {
      if (error instanceof ForgeTransportError) {
        if (error.retryAt !== undefined) throw new HarnessError('GitHub rate limited this request. Try again later.');
        if (error.status === 401 || error.status === 403 || error.status === 404)
          throw new HarnessError('GitHub rejected the token or its repository access. Check its expiration and permissions.');
      }
      throw new HarnessError('Serve could not verify the GitHub user and repositories. Try again.');
    }
  }

  async connectToken(company: string, by: number, body: unknown, authorized: () => boolean) {
    this.own(company);
    const store = this.tokenStore;
    if (!store) throw new HarnessError('GitHub token sign-in is unavailable.');
    const parsed = tokenInput.safeParse(body);
    if (!parsed.success) throw new HarnessError('Enter a GitHub personal access token and an optional account label.');
    const { token, label, account_id, expected_generation } = parsed.data;
    if (label && (label.includes(token) || /github_pat_|ghp_/i.test(label)))
      throw new HarnessError('The account label must not contain a token.');
    const account = account_id === undefined ? undefined : this.tokenAccount({ account_id, expected_generation: expected_generation! });
    const identity = await this.tokenInventory(token);
    if (!authorized()) throw new HarnessError('The browser authorization changed. Reload and try again.');
    const ref = 'github-pat:' + randomUUID();
    let saved: ReturnType<typeof setVerifiedGithubToken>;
    try {
      saved = this.h.db.tx(() => {
        const connection = setVerifiedGithubToken(this.h, by, {
          account_id, expected_generation, installation_id: account?.installation_id ?? randomUUID(),
          credential_ref: ref, repositories: identity.repositories,
        }, { ...identity, label: label || null });
        // Publish the new credential before commit, under the lock used by startup reconciliation.
        store.write(company, ref, token);
        return connection;
      });
    } catch (error) {
      try { store.remove(company, ref); } catch { /* startup reconciliation retries cleanup */ }
      throw error;
    }
    // A rolled-back replacement must still have its previous credential.
    if (account?.credential_ref) store.remove(company, account.credential_ref);
    return saved;
  }

  async refreshToken(company: string, by: number, body: unknown, authorized: () => boolean) {
    this.own(company);
    const parsed = accountInput.safeParse(body);
    if (!parsed.success) throw new HarnessError('Choose a current GitHub token account.');
    const account = this.tokenAccount(parsed.data), ref = account.credential_ref;
    const token = ref && this.tokenStore?.read(company, ref);
    if (!token) throw new HarnessError('Reconnect this account to refresh its repositories.');
    const identity = await this.tokenInventory(token);
    if (!authorized()) throw new HarnessError('The browser authorization changed. Reload and try again.');
    return setVerifiedGithubToken(this.h, by, {
      ...parsed.data, installation_id: account.installation_id, credential_ref: ref, repositories: identity.repositories,
    }, { ...identity, label: account.label });
  }

  disconnectToken(company: string, by: number, body: unknown) {
    this.own(company);
    const parsed = accountInput.safeParse(body), store = this.tokenStore;
    if (!parsed.success || !store) throw new HarnessError('Choose a current GitHub token account.');
    const account = this.tokenAccount(parsed.data);
    const saved = clearForgeConnection(this.h, by, account.id, parsed.data.expected_generation, true);
    if (account.credential_ref) store.remove(company, account.credential_ref);
    return saved;
  }

  async beginConnect({ company, installationId, browser }: Parameters<ForgeService['beginConnect']>[0]) {
    this.own(company);
    if (!this.app || !browser || (installationId !== undefined && !ID.test(installationId))) throw new Error('Invalid GitHub connection request');
    const now = this.clock();
    for (const [id, row] of this.attempts) if (row.expires <= now) {
      this.attempts.delete(id);
      this.states.delete(row.state);
    }
    if (this.attempts.size >= 32) throw new Error('Too many GitHub connection attempts');
    const attempt = random(), state = random(), verifier = random(32);
    const row: Attempt = { state, browser, verifier, installationId, expires: now + TTL, result: { state: 'pending' } };
    this.attempts.set(attempt, row);
    this.states.set(state, row);
    const url = new URL('/login/oauth/authorize', WEB);
    url.search = new URLSearchParams({ client_id: this.app.config.clientId, redirect_uri: browser.callback, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
    return { attempt, url: url.href };
  }

  /** Whether this company's forge started the connection this callback returns from (one unexpired state it issued). */
  awaitsCallback(url: URL) {
    const states = url.searchParams.getAll('state');
    const row = states.length === 1 && STATE.test(states[0]) ? this.states.get(states[0]) : undefined;
    return !!row && row.expires > this.clock();
  }

  async callback(url: URL, browser: ForgeBrowser, stillAuthorized: () => boolean) {
    const config = this.app?.config;
    if (!config) return false;
    const states = url.searchParams.getAll('state');
    const row = states.length === 1 && STATE.test(states[0]) ? this.states.get(states[0]) : undefined;
    if (!row || row.expires <= this.clock() || row.browser.session !== browser.session ||
        row.browser.callback !== browser.callback || !stillAuthorized()) return false;
    this.states.delete(row.state);
    try {
      const code = url.searchParams.getAll('code');
      if (code.length !== 1 || !matches(code[0], TOKEN)) throw new Error('OAuth authorization missing');
      const signal = AbortSignal.timeout(20_000);
      const response = await this.fetch(WEB + '/login/oauth/access_token', {
        method: 'POST', redirect: 'error', signal, headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
          code: code[0], redirect_uri: browser.callback, code_verifier: row.verifier }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('OAuth authorization refused'); }
      const authorization = checked((await responseJson(response)).access_token, TOKEN);
      const actor = await this.body('/user', authorization, { signal });
      if (!config.githubAdminIds.includes(idOf(actor.id))) throw new Error('GitHub administrator not allowed');
      const installations = await this.body('/user/installations?per_page=100', authorization, { signal });
      if (!Array.isArray(installations.installations) || installations.total_count > 100 ||
          installations.installations.length !== installations.total_count) throw new Error('Invalid installation inventory');
      const choices = installations.installations.filter((item: any) => config.githubOwnerIds.includes(idOf(item.account?.id)) &&
        idOf(item.app_id) === config.appId && !item.suspended_at &&
        (row.installationId === undefined || idOf(item.id) === row.installationId));
      if (choices.length !== 1) throw new Error('One allowed GitHub installation is required');
      const installationId = checked(idOf(choices[0].id), ID);
      const installation = await this.body('/app/installations/' + installationId, this.appJwt(), { signal });
      const ownerId = idOf(installation.account?.id);
      if (idOf(installation.id) !== installationId || idOf(installation.app_id) !== config.appId ||
          installation.suspended_at || ownerId !== idOf(choices[0].account?.id) ||
          installation.repository_selection !== 'selected' || !this.readOnly(installation.permissions))
        throw new Error('The GitHub installation is outside the required read-only scope');
      const inventory = await this.body('/user/installations/' + installationId + '/repositories?per_page=100', authorization, { signal });
      if (!Array.isArray(inventory.repositories) || !inventory.repositories.length ||
          inventory.total_count > 100 || inventory.repositories.length !== inventory.total_count)
        throw new Error('Invalid GitHub repository inventory');
      const repositories = inventory.repositories.map((repo: any) => ({
        id: checked(idOf(repo.id), ID), name: checked(repo.full_name, REPO), base: checked(repo.default_branch, REF),
      }));
      if (row.expires <= this.clock() || !stillAuthorized()) throw new Error('The browser connection expired');
      const installationRef = `github-app:${config.appId}:${random()}`;
      row.repositories = repositories;
      row.result = { state: 'verified', installationId, ownerId, installationRef };
      return true;
    } catch {
      row.result = { state: 'denied' };
      return false;
    } finally { row.verifier = ''; }
  }

  private readOnly(permissions: Record<string, unknown> | undefined) {
    return permissions?.checks === 'read' && permissions.pull_requests === 'read' &&
      Object.values(permissions).every(value => value === 'read');
  }

  async connectionStatus({ company, attempt }: Parameters<ForgeService['connectionStatus']>[0]): Promise<ForgeConnectStatus> {
    this.own(company);
    const row = this.attempts.get(attempt);
    return row && row.expires > this.clock() ? row.result : { state: 'expired' };
  }

  async listRepositories({ company, installationRef }: Parameters<ForgeService['listRepositories']>[0]): Promise<RepositoryInput[]> {
    this.own(company);
    for (const { result, expires, repositories } of this.attempts.values()) if (expires > this.clock() &&
      result.state === 'verified' && result.installationRef === installationRef && repositories) return repositories;
    return this.binding(installationRef).repositories;
  }

  private binding(installationRef: string, generation?: number): Binding & { provider: string } {
    const row = this.h.db.get<{ id: number; owner_id: string; installation_id: string; generation: number; provider: string }>(
      "SELECT id,owner_id,installation_id,generation,provider FROM forge_accounts WHERE credential_ref=? AND state<>'disconnected'", installationRef);
    if (!row?.owner_id || (generation !== undefined && row.generation !== generation))
      throw new ForgeTransportError(403);
    if (row.provider !== GITHUB_PAT && (!this.app || !installationRef.startsWith(`github-app:${this.app.config.appId}:`) ||
        !this.app.config.githubOwnerIds.includes(row.owner_id))) throw new ForgeTransportError(403);
    return { installationId: row.installation_id, provider: row.provider, repositories: this.h.db.all(
      'SELECT repo_id AS id,name,base FROM forge_account_repositories WHERE account_id=?', row.id) };
  }

  private async installationToken(installationId: string, repoId: string, signal: AbortSignal,
    permissions: Record<string, 'read'> = { pull_requests: 'read', checks: 'read' }) {
    const key = installationId + ':' + repoId + ':' + Object.keys(permissions).sort().join(',');
    const current = this.tokens.get(key);
    if (current && current.expires > this.clock() + 60_000) return current.token;
    for (const [id, cached] of this.tokens) if (cached.expires <= this.clock() + 60_000) this.tokens.delete(id);
    const body = await this.body('/app/installations/' + checked(installationId, ID) + '/access_tokens', this.appJwt(), {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repository_ids: [Number(repoId)], permissions }),
    });
    const expires = Date.parse(body.expires_at);
    const granted = body.permissions as Record<string, unknown> | undefined;
    if (!Array.isArray(body.repositories) || body.repositories.length !== 1 || idOf(body.repositories[0].id) !== repoId ||
        !granted || !Object.keys(permissions).every(name => granted[name] === 'read') || !Object.values(granted).every(value => value === 'read')
        || !Number.isFinite(expires) || expires <= this.clock()) throw new ForgeTransportError(403);
    const token = checked(body.token, TOKEN);
    if (this.tokens.size >= 128) for (const oldest of this.tokens.keys()) { this.tokens.delete(oldest); break; }
    this.tokens.set(key, { token, expires });
    return token;
  }

  private async repository(p: Pick<Parameters<ForgeService['readPull']>[0], 'company' | 'installationRef' | 'generation' | 'repositoryId'>,
    timeout = 7500, permissions?: Record<string, 'read'>) {
    this.own(p.company);
    const id = checked(p.repositoryId, ID), binding = this.binding(p.installationRef, p.generation);
    if (!binding.repositories.some(repo => repo.id === id)) throw new ForgeTransportError(403);
    const signal = AbortSignal.timeout(timeout);
    const token = binding.provider === GITHUB_PAT
      ? this.tokenStore?.read(p.company, p.installationRef)
      : await this.installationToken(binding.installationId, id, signal, permissions);
    if (!token) throw new ForgeTransportError(403);
    const repo = await this.body('/repositories/' + id, token, { signal });
    if (idOf(repo.id) !== id || /\/\.{1,2}$/.test(repo.full_name)) throw new ForgeTransportError(403);
    const name = checked(repo.full_name, REPO);
    return { path: '/repos/' + name, name, token, signal };
  }

  /**
   * A token for Serve's own Git reads of one linked repository in any company this Serve schedules, or for a push when
   * `write` is set. Token accounts use their stored token; App accounts mint a repository-scoped installation token with
   * Contents: Read and never write. A write needs an account a human manager opted into read_write. Never passed to workers.
   */
  gitToken(h: Harness, accountId: number, repoId: string, write = false): Promise<string> {
    return this.accountToken(h, accountId, repoId, write, { contents: 'read', metadata: 'read' });
  }

  private async accountToken(h: Harness, accountId: number, repoId: string, write: boolean, appPermissions: Record<string, 'read'>): Promise<string> {
    const row = h.db.get<{ provider: string; credential_ref: string | null; owner_id: string | null; state: string; installation_id: string; access: string }>(
      'SELECT provider,credential_ref,owner_id,state,installation_id,access FROM forge_accounts WHERE id=?', accountId);
    if (!row?.credential_ref || !row.owner_id || row.state === 'disconnected')
      throw new HarnessError('The forge account for this repository is not connected. A manager reconnects it in Company Settings.');
    if (!ID.test(repoId) || !h.db.get('SELECT 1 FROM forge_account_repositories WHERE account_id=? AND repo_id=?', accountId, repoId))
      throw new HarnessError('The forge account no longer lists this repository.');
    if (write && (row.access !== 'read_write' || row.provider !== GITHUB_PAT))
      throw new HarnessError('The forge account for this repository is read-only. A human manager allows writes in Company Settings → Forge accounts.');
    if (row.provider === GITHUB_PAT) {
      const token = this.tokenStore?.read(h.context.id, row.credential_ref);
      if (!token) throw new HarnessError('Serve has no stored GitHub token for this account. Reconnect it in Company Settings.');
      return token;
    }
    if (h !== this.h) throw new HarnessError("GitHub App repository reads go through each company's own forge.");
    this.binding(row.credential_ref);
    try { return await this.installationToken(row.installation_id, repoId, AbortSignal.timeout(7500), appPermissions); }
    catch {
      throw new HarnessError('GitHub did not issue a repository read token. The GitHub App needs ' +
        (appPermissions.actions ? 'Actions: Read' : appPermissions.pull_requests ? (appPermissions.contents ? 'Contents and Pull requests: Read' : 'Pull requests: Read') : 'Contents: Read') + ' on this repository.');
    }
  }

  // ───────────── writes through a read_write token account ─────────────

  /** The repository's current path and the account's token, for one write operation. */
  async writable(h: Harness, accountId: number, repoId: string, stop?: AbortSignal): Promise<WriteRepo> {
    return this.resolved(await this.gitToken(h, accountId, repoId, true), repoId, stop);
  }

  /**
   * The repository's current path and a token for REST reads of its pull requests and commits, through any connected
   * account: a token account's stored token, or an App installation token scoped to this repository with read access only.
   */
  async readable(h: Harness, accountId: number, repoId: string, stop?: AbortSignal,
    permissions: Record<string, 'read'> = { contents: 'read', metadata: 'read', pull_requests: 'read' }): Promise<WriteRepo> {
    const token = await this.accountToken(h, accountId, repoId, false, permissions);
    return this.resolved(token, repoId, stop);
  }

  private async resolved(token: string, repoId: string, stop?: AbortSignal): Promise<WriteRepo> {
    const signal = stop ? AbortSignal.any([stop, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    const repo = await this.body('/repositories/' + repoId, token, { signal });
    if (idOf(repo.id) !== repoId || /\/\.{1,2}$/.test(repo.full_name)) throw new HarnessError('GitHub returned a different repository.');
    const name = checked(repo.full_name, REPO);
    return { path: '/repos/' + name, name, token, signal, repoId };
  }

  /** A refused write, with GitHub's own reason (bounded, control characters removed) and what the token needs. */
  private async refusal(response: Response) {
    let reason = '';
    try {
      const body = await responseJson(response, 64 * 1024);
      const details = Array.isArray(body?.errors) ? body.errors.map((e: any) => typeof e === 'string' ? e : e?.message).filter((e: unknown) => typeof e === 'string') : [];
      reason = [typeof body?.message === 'string' ? body.message : '', ...details].filter(Boolean).join(': ');
    } catch { /* no readable reason */ }
    reason = reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
    const status = response.status, { retryAt } = resultStatus(response, this.clock());
    const hint = retryAt !== undefined ? ' GitHub rate limited the request; try again later.'
      : status === 401 || status === 403 || status === 404 ? ' The connected token needs Contents and Pull requests: Read and write on this repository.' : '';
    return new HarnessError(`GitHub refused the change (${status}${reason ? ': ' + reason : ''}).${hint}`);
  }

  private async send(repo: WriteRepo, method: string, path: string, payload: unknown) {
    const response = await this.api(path, repo.token, { method, signal: repo.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    if (!response.ok) throw await this.refusal(response);
    return responseJson(response);
  }

  private async mutate(repo: WriteRepo, query: string, variables: Record<string, unknown>) {
    const response = await this.api('/graphql', repo.token, { method: 'POST', signal: repo.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
    if (!response.ok) throw await this.refusal(response);
    const body = await responseJson(response);
    if (Array.isArray(body?.errors) && body.errors.length) {
      const reason = String(body.errors[0]?.message ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
      throw new HarnessError('GitHub refused the change' + (reason ? ': ' + reason : '.') +
        (/permission|not accessible|forbidden/i.test(reason) ? ' The connected token needs Pull requests: Read and write on this repository.' : ''));
    }
    if (!body?.data) throw new HarnessError('GitHub returned an unreadable answer.');
    return body.data;
  }

  private pullView(raw: any, repo: WriteRepo, number?: string): PullView {
    if ((number !== undefined && idOf(raw?.number) !== number) || idOf(raw?.base?.repo?.id) !== repo.repoId)
      throw new HarnessError('GitHub returned a different pull request.');
    return { number: Number(checked(idOf(raw.number), ID)), node_id: checked(raw.node_id, NODE), url: githubLink(raw.html_url),
      state: raw.state === 'open' ? 'open' : 'closed', merged: raw.merged === true, draft: raw.draft === true,
      head: checked(raw.head?.sha, SHA), head_ref: checked(raw.head?.ref, REF), head_repo: idOf(raw.head?.repo?.id),
      base: checked(raw.base?.ref, REF), title: typeof raw.title === 'string' ? raw.title : '',
      ...(typeof raw.base?.repo?.default_branch === 'string' ? { default_branch: checked(raw.base.repo.default_branch, REF) } : {}) };
  }

  async pull(repo: WriteRepo, number: number): Promise<PullView> {
    const n = checked(String(number), ID);
    return this.pullView(await this.body(repo.path + '/pulls/' + n, repo.token, { signal: repo.signal }), repo, n);
  }

  async createPull(repo: WriteRepo, input: { title: string; body: string; head: string; base: string; draft: boolean }) {
    return this.pullView(await this.send(repo, 'POST', repo.path + '/pulls', {
      title: input.title, body: input.body, head: checked(input.head, REF), base: checked(input.base, REF), draft: input.draft,
      maintainer_can_modify: false }), repo);
  }

  async editPull(repo: WriteRepo, number: number, input: { title?: string; body?: string }) {
    const n = checked(String(number), ID);
    return this.pullView(await this.send(repo, 'PATCH', repo.path + '/pulls/' + n, input), repo, n);
  }

  async closePull(repo: WriteRepo, number: number) {
    const n = checked(String(number), ID);
    const raw = await this.send(repo, 'PATCH', repo.path + '/pulls/' + n, { state: 'closed' });
    if (raw?.merged === true) throw new HarnessError('The pull request was merged before it could be closed.');
    if (raw?.state !== 'closed' || raw?.merged !== false)
      throw new HarnessError('GitHub did not confirm that the pull request closed without merging.');
    return this.pullView(raw, repo, n);
  }

  /** Draft and ready exist only in GitHub's GraphQL API. Returns the PR's draft state afterwards. */
  async setDraft(repo: WriteRepo, nodeId: string, draft: boolean): Promise<boolean> {
    const field = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
    const data = await this.mutate(repo, `mutation($id:ID!){${field}(input:{pullRequestId:$id}){pullRequest{id isDraft}}}`,
      { id: checked(nodeId, NODE) });
    const result = data?.[field]?.pullRequest;
    if (result?.id !== nodeId || typeof result.isDraft !== 'boolean') throw new HarnessError('GitHub returned an unreadable answer.');
    return result.isDraft;
  }

  /**
   * Merge a pull request only if its head is still exactly `sha`: GitHub refuses with 409 when the head moved, so a push
   * racing the merge can never land unchecked. Returns the commit the base branch now points at.
   */
  async merge(repo: WriteRepo, number: number, input: { sha: string; method: 'merge' | 'squash' | 'rebase' }): Promise<string> {
    const n = checked(String(number), ID);
    const response = await this.api(`${repo.path}/pulls/${n}/merge`, repo.token, { method: 'PUT', signal: repo.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sha: checked(input.sha, SHA), merge_method: input.method }) });
    if (response.status === 409) {
      await response.body?.cancel();
      throw new HarnessError(`GitHub did not merge: the head is no longer ${input.sha.slice(0, 12)}. Check the new head and merge again.`);
    }
    if (!response.ok) throw await this.refusal(response);
    const body = await responseJson(response, 64 * 1024);
    if (body?.merged !== true) throw new HarnessError('GitHub did not report the pull request as merged.');
    return checked(body.sha, SHA);
  }

  /** Delete a branch of this repository. A branch that is already gone counts as deleted. */
  async deleteBranch(repo: WriteRepo, branch: string) {
    const ref = checked(branch, REF).split('/').map(encodeURIComponent).join('/');
    const response = await this.api(`${repo.path}/git/refs/heads/${ref}`, repo.token, { method: 'DELETE', signal: repo.signal });
    if (response.ok) { await response.body?.cancel(); return; }
    const refusal = await this.refusal(response);
    if (response.status === 422 && /Reference does not exist/i.test(refusal.message)) return;
    throw refusal;
  }

  /** How many commits `head` lacks from `base`, by GitHub's comparison. */
  async behindBy(repo: WriteRepo, base: string, head: string): Promise<number> {
    const body = await this.body(`${repo.path}/compare/${encodeURIComponent(checked(base, REF))}...${checked(head, SHA)}?per_page=1`, repo.token,
      { signal: repo.signal });
    if (!Number.isSafeInteger(body?.behind_by) || body.behind_by < 0) throw new Error('GitHub returned no behind_by count');
    return body.behind_by as number;
  }

  /** A conversation comment, an inline comment on a file line of the given commit, or a reply to an inline comment. */
  async comment(repo: WriteRepo, number: number, input: { body: string; path?: string; line?: number; side?: 'LEFT' | 'RIGHT';
    start_line?: number; commit?: string; in_reply_to?: number }): Promise<FeedbackItem> {
    const n = checked(String(number), ID);
    if (input.in_reply_to !== undefined) return feedbackItem('review_comment', await this.send(repo, 'POST',
      `${repo.path}/pulls/${n}/comments/${checked(String(input.in_reply_to), ID)}/replies`, { body: input.body }), n);
    if (input.path !== undefined) return feedbackItem('review_comment', await this.send(repo, 'POST', `${repo.path}/pulls/${n}/comments`, {
      body: input.body, commit_id: checked(input.commit, SHA), path: checked(input.path, PATH), line: input.line, side: input.side ?? 'RIGHT',
      ...(input.start_line !== undefined ? { start_line: input.start_line, start_side: input.side ?? 'RIGHT' } : {}) }), n);
    return feedbackItem('issue_comment', await this.send(repo, 'POST', `${repo.path}/issues/${n}/comments`, { body: input.body }), n);
  }

  /** Resolve or unresolve a review thread, after confirming it belongs to this pull request. */
  async resolveThread(repo: WriteRepo, number: number, threadId: string, resolved: boolean) {
    const id = checked(threadId, NODE);
    const found = await this.mutate(repo, 'query($id:ID!){node(id:$id){... on PullRequestReviewThread{id pullRequest{number repository{databaseId}}}}}', { id });
    const owner = found?.node?.pullRequest;
    if (found?.node?.id !== id || owner?.number !== number || idOf(owner?.repository?.databaseId) !== repo.repoId)
      throw new HarnessError('That review thread is not on this pull request.');
    const field = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
    const data = await this.mutate(repo, `mutation($id:ID!){${field}(input:{threadId:$id}){thread{id isResolved}}}`, { id });
    const thread = data?.[field]?.thread;
    if (thread?.id !== id || typeof thread.isResolved !== 'boolean') throw new HarnessError('GitHub returned an unreadable answer.');
    return thread.isResolved as boolean;
  }

  /** Check runs on a head, for the CI gate on a ready flip or merge; with `rollup`, also its unfinished check suites. */
  async headChecks(repo: WriteRepo, head: string, base: string, rollup = false) {
    return this.checks(repo, head, base, rollup);
  }

  /** GitHub gives issues and pull requests one number space. Check the resource before changing it. */
  async readIssueForWrite(repo: WriteRepo, number: number) {
    const raw = await this.body(`${repo.path}/issues/${checked(String(number), ID)}`, repo.token, { signal: repo.signal });
    const issue = issueItem(raw, repo.name);
    if (!issue || issue.number !== number) throw new HarnessError('That number does not identify a GitHub issue in this repository.');
    // The observer bounds labels for display. A sync must see the entire set.
    const labels = Array.isArray(raw.labels) ? raw.labels.map((label: any) => typeof label === 'string' ? label : label?.name)
      .filter((label: unknown): label is string => typeof label === 'string') as string[] : [];
    return { ...issue, labels };
  }

  private async issueRequest(repo: WriteRepo, method: string, path: string, payload?: unknown) {
    const response = await this.api(repo.path + path, repo.token, { method, signal: repo.signal,
      ...(payload === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }) });
    if (!response.ok) {
      await response.body?.cancel();
      const { status, retryAt } = resultStatus(response, this.clock());
      throw new ForgeTransportError(status, retryAt);
    }
    return response;
  }

  async postIssueComment(repo: WriteRepo, number: number, body: string) {
    const response = await this.issueRequest(repo, 'POST', `/issues/${checked(String(number), ID)}/comments`, { body });
    const comment = issueComment(await responseJson(response), repo.name);
    if (!comment || comment.issue_number !== number) throw new HarnessError('GitHub returned a comment for a different issue.');
    return comment;
  }

  async setIssueState(repo: WriteRepo, number: number, state: 'open' | 'closed', reason?: 'completed' | 'not_planned') {
    const response = await this.issueRequest(repo, 'PATCH', `/issues/${checked(String(number), ID)}`,
      { state, state_reason: state === 'open' ? 'reopened' : reason ?? 'completed' });
    const issue = issueItem(await responseJson(response), repo.name);
    if (!issue || issue.number !== number || issue.state !== state) throw new HarnessError('GitHub did not confirm the issue state change.');
    return issue;
  }

  async removeIssueLabel(repo: WriteRepo, number: number, label: string) {
    if (!label.toLowerCase().startsWith('status:')) throw new HarnessError('Only managed status labels may be removed.');
    try {
      const response = await this.issueRequest(repo, 'DELETE', `/issues/${checked(String(number), ID)}/labels/${encodeURIComponent(label)}`);
      await response.body?.cancel();
    } catch (error) {
      if (!(error instanceof ForgeTransportError) || error.status !== 404) throw error;
      // A maintainer may already have removed this label. Confirm it is gone before accepting a 404.
      const current = await this.readIssueForWrite(repo, number);
      if (current.labels.some(name => name.toLowerCase() === label.toLowerCase())) throw error;
    }
  }

  async addIssueLabel(repo: WriteRepo, number: number, label: string, current: () => boolean) {
    if (!/^status:(in-progress|blocked|in-review)$/.test(label)) throw new HarnessError('Unknown managed status label.');
    const path = '/labels/' + encodeURIComponent(label);
    try {
      const response = await this.issueRequest(repo, 'GET', path);
      await response.body?.cancel();
    } catch (error) {
      if (!(error instanceof ForgeTransportError) || error.status !== 404) throw error;
      if (!current()) return;
      try {
        const created = await this.issueRequest(repo, 'POST', '/labels', { name: label, color: '1d76db' });
        await created.body?.cancel();
      } catch (creationError) {
        if (!(creationError instanceof ForgeTransportError) || creationError.status !== 422) throw creationError;
        // Another worker may have created the repository label after the lookup.
        const response = await this.issueRequest(repo, 'GET', path);
        await response.body?.cancel();
      }
    }
    if (!current()) return;
    const response = await this.issueRequest(repo, 'POST', `/issues/${checked(String(number), ID)}/labels`, { labels: [label] });
    await response.body?.cancel();
  }

  async readPull(p: Parameters<ForgeService['readPull']>[0]): Promise<PullResponse> {
    const number = checked(p.pullNumber, ID), repo = await this.repository(p);
    const headers: Record<string, string> = p.etag === undefined ? {} : { 'if-none-match': checked(p.etag, /^(?:W\/)?"[ -!#-~]{1,160}"$/) };
    const response = await this.api(repo.path + '/pulls/' + number, repo.token, { signal: repo.signal, headers });
    const status = resultStatus(response, this.clock());
    if (!response.ok) { await response.body?.cancel(); return status; }
    const body = await responseJson(response);
    if (idOf(body.number) !== number || idOf(body.base?.repo?.id) !== p.repositoryId || typeof body.merged !== 'boolean')
      throw new Error('GitHub returned a different pull request');
    return { ...status, etag: response.headers.get('etag') ?? undefined,
      body: { number: body.number, merged: body.merged, merged_at: body.merged_at ?? undefined,
        merge_commit_sha: body.merge_commit_sha ?? undefined, head: { sha: checked(body.head?.sha, SHA) },
        base: { ref: checked(body.base?.ref, REF), repo: { id: Number(p.repositoryId) } } } };
  }

  /** One GET, conditional on a validator. A 304 has no body; a refusal throws with any rate-limit retry time. */
  private async conditional(path: string, repo: { token: string; signal: AbortSignal }, etag: string | null | undefined, limit?: number) {
    const headers: Record<string, string> = etag ? { 'if-none-match': checked(etag, ETAG) } : {};
    const response = await this.api(path, repo.token, { signal: repo.signal, headers });
    if (response.status === 304) { await response.body?.cancel(); return { status: 304 as const }; }
    if (!response.ok) {
      await response.body?.cancel();
      const { status, retryAt } = resultStatus(response, this.clock());
      throw new ForgeTransportError(status, retryAt);
    }
    const tag = response.headers.get('etag');
    return { status: 200 as const, etag: tag && ETAG.test(tag) ? tag : null, date: response.headers.get('date'), body: await responseJson(response, limit),
      next: /(?:^|,)\s*<[^>]+>;\s*rel="next"/.test(response.headers.get('link') ?? '') };
  }

  /**
   * A linked PR's state, then each feedback list from its last known page onward, each page conditional on its own
   * validator. A full last page always leads to the next one, so items beyond it are never hidden behind an unchanged
   * page; the lists are swept from page one at SWEEP intervals to notice deletions and edits on earlier pages.
   */
  async readFeedback(p: Parameters<NonNullable<ForgeService['readFeedback']>>[0]): Promise<FeedbackRead> {
    const number = checked(p.pullNumber, ID), repo = await this.repository(p, 30_000);
    const cursors: FeedbackCursors = structuredClone(p.cursors);
    const pull = await this.conditional(repo.path + '/pulls/' + number, repo, cursors.pull);
    let merge: FeedbackRead['merge'];
    if (pull.status === 200) {
      if (idOf(pull.body.number) !== number || idOf(pull.body.base?.repo?.id) !== p.repositoryId || !['open', 'closed'].includes(pull.body.state))
        throw new Error('GitHub returned a different pull request');
      cursors.open = pull.body.state === 'open';
      cursors.pull = pull.etag ?? undefined;
      if (!cursors.open) merge = verifiedMerge(pull.body, { number: Number(number), repoId: p.repositoryId }, this.clock());
    }
    if (cursors.open === undefined) throw new Error('GitHub did not report the pull request state');
    if (!cursors.open) return { open: false, cursors, items: [], complete: true, ...(merge ? { merge } : {}) };
    const items: FeedbackItem[] = [];
    let complete = true, inlineChanged = false, reads = 0;
    const at = this.clock();
    for (const kind of FEEDBACK_KINDS) {
      const base = repo.path + (kind === 'issue_comment' ? '/issues/' : '/pulls/') + number + (kind === 'review' ? '/reviews' : '/comments');
      const cursor = cursors[kind] ?? { etags: [], counts: [] };
      const sweep = cursor.sweptAt === undefined || at - cursor.sweptAt >= SWEEP || at < cursor.sweptAt;
      let page = sweep ? 1 : Math.max(1, cursor.etags.length);
      if (sweep) cursor.sweptAt = at;
      for (;;) {
        if (reads++ >= PAGES) { complete = false; break; }
        const response = await this.conditional(`${base}?per_page=${PER_PAGE}&page=${page}`, repo, cursor.etags[page - 1], LIST_BYTES);
        let count = cursor.counts[page - 1] ?? 0, next = count >= PER_PAGE;
        if (response.status === 200) {
          if (!Array.isArray(response.body) || response.body.length > PER_PAGE) throw new Error('Invalid GitHub feedback list');
          const parsed = response.body.map((raw: unknown) => feedbackItem(kind, raw, number));
          items.push(...parsed);
          if (kind === 'review_comment' && parsed.length) inlineChanged = true;
          cursor.etags[page - 1] = response.etag;
          cursor.counts[page - 1] = count = parsed.length;
          next = response.next || count >= PER_PAGE;
        }
        if (!next || (count === 0 && page > 1)) {
          // Pages past the end of a list that shrank are forgotten.
          cursor.etags.length = cursor.counts.length = page;
          break;
        }
        page++;
      }
      cursors[kind] = cursor;
    }
    let threads: ReviewThread[] | undefined, threadsComplete = true;
    // An unfinished inventory continues from its saved position before any fresh one starts.
    if (p.threads || inlineChanged || cursors.threads) {
      try {
        const read = await this.reviewThreads(repo, number, cursors.threads);
        ({ threads, complete: threadsComplete } = read);
        if (read.resume) cursors.threads = read.resume;
        else delete cursors.threads;
      } catch (error) { if (error instanceof ForgeTransportError) throw error; }
    }
    return { open: true, cursors, items, complete, ...(threads ? { threads, threadsComplete } : {}) };
  }

  /**
   * A watched repository's issues and issue comments changed since each list's watermark, oldest change first, each page
   * conditional on its validator at that watermark. The watermark is the last change read, and the cursor keeps the IDs
   * already read at that second, so a read past the page bound resumes by timestamp rather than by position. A quiet
   * repository costs two 304s per read. Without cursors this is a baseline: the open issues updated most recently, with
   * both watermarks at GitHub's current time.
   */
  async readIssues(p: Parameters<NonNullable<ForgeService['readIssues']>>[0]): Promise<IssuesRead> {
    const repo = await this.repository(p, 30_000, { issues: 'read' });
    const cursors: IssueCursors = structuredClone(p.cursors);
    const issues: IssueItem[] = [], comments: IssueComment[] = [];
    const list = (body: unknown) => {
      if (!Array.isArray(body) || body.length > PER_PAGE) throw new Error('Invalid GitHub issue list');
      return body;
    };
    const fresh = (since: string): IssueListCursor => ({ since, seen: [], etags: [], counts: [], firsts: [] });
    if (!cursors.issues || !cursors.comments) {
      const response = await this.conditional(`${repo.path}/issues?state=open&sort=updated&direction=desc&per_page=${PER_PAGE}`, repo, null, LIST_BYTES);
      if (response.status !== 200) throw new Error('GitHub returned no issue list');
      for (const raw of list(response.body)) { const issue = issueItem(raw, repo.name); if (issue) issues.push(issue); }
      const date = Date.parse(response.date ?? '');
      const since = new Date(Number.isFinite(date) ? date : this.clock()).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const linkedSince = p.linkedSince?.replace(/\.\d{3}Z$/, 'Z');
      return { cursors: { issues: fresh(since), comments: fresh(linkedSince && linkedSince < since ? linkedSince : since) },
        issues, comments, complete: true };
    }
    let complete = true;
    for (const kind of ['issues', 'comments'] as const) {
      const cursor: IssueListCursor = { ...fresh(''), ...cursors[kind]! };
      const since = checked(timestamp(cursor.since), /./), at = Date.parse(since);
      // GitHub documents since as changes after the given time, so the query starts a second earlier to keep the
      // watermark's own second; anything earlier that comes back was read before and is recognized as seen.
      const after = new Date(at - 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const seen = new Set(cursor.seen);
      // The last change read so far and the IDs read at its second.
      let last = at, lastSeen = new Set(seen);
      // Everything before the watermark's second has been read, and of that second the IDs in seen. Remaining entries keep
      // their order as others are updated away, so a page whose first entry is earlier than the watermark, or was already
      // read at it, has only read entries before it. Reading starts at the saved page, or the page the read IDs would fill, and steps back until that
      // holds. A step-back cut short by the page bound is saved, so the next read carries on from there.
      let page = cursor.page ?? Math.max(1, Math.ceil(seen.size / PER_PAGE)), checkedStart = page === 1, ended = false, lastPage = page;
      const held = new Map<number, { raws: any[]; etag: string | null; next: boolean } | null>();
      for (let reads = 0; ;) {
        let entry = held.get(page);
        if (entry === undefined) {
          if (reads++ >= ISSUE_PAGES) break;
          const path = `${repo.path}/issues${kind === 'issues' ? '?state=all&' : '/comments?'}sort=updated&direction=asc&since=${encodeURIComponent(after)}` +
            `&per_page=${PER_PAGE}&page=${page}`;
          const response = await this.conditional(path, repo, cursor.etags[page - 1], LIST_BYTES);
          held.set(page, entry = response.status === 200 ? { raws: list(response.body), etag: response.etag, next: response.next } : null);
        }
        // A page read before is unchanged, so its saved count and first entry stand; a page read now is applied only once
        // the start is confirmed, so its validator is never saved for entries that were not taken.
        const count = entry ? entry.raws.length : cursor.counts[page - 1] ?? 0;
        const first = entry ? (entry.raws.length ? `${idOf(entry.raws[0]?.id)}@${Date.parse(timestamp(entry.raws[0]?.updated_at) ?? '')}` : null)
          : cursor.firsts[page - 1] ?? null;
        if (!checkedStart) {
          // An empty page, or an entry without a usable ID or time, proves nothing, so reading steps back past it.
          const [, id, raw] = /^([1-9]\d*)@(\d+)$/.exec(first ?? '') ?? [];
          const stamp = Number(raw);
          if (!id || !Number.isSafeInteger(stamp) || !(stamp < at || (stamp === at && seen.has(id)))) { page--; checkedStart = page === 1; continue; }
          checkedStart = true;
        }
        if (entry) {
          cursor.etags[page - 1] = entry.etag;
          cursor.counts[page - 1] = count;
          cursor.firsts[page - 1] = first;
          for (const raw of entry.raws) {
            if (kind === 'issues') { const issue = issueItem(raw, repo.name); if (issue) issues.push(issue); }
            else { const comment = issueComment(raw, repo.name); if (comment) comments.push(comment); }
            // Pull requests and their comments still move the watermark past themselves.
            const updated = Date.parse(timestamp(raw?.updated_at) ?? '');
            if (!Number.isFinite(updated) || updated < last) continue;
            if (updated > last) { last = updated; lastSeen = new Set(); }
            lastSeen.add(idOf(raw?.id));
          }
        }
        // An empty page past the end is not a place to start from.
        if (count > 0 || page === 1) lastPage = page;
        if (!((entry?.next) || count >= PER_PAGE) || (count === 0 && page > 1)) {
          cursor.etags.length = cursor.counts.length = cursor.firsts.length = page;
          ended = true;
          break;
        }
        page++;
      }
      if (!ended) complete = false;
      // Everything before the last change read has been read, so the watermark moves to it even when the list goes on.
      cursors[kind] = last === at ? { ...cursor, seen: [...lastSeen], page: checkedStart ? lastPage : page }
        : { ...fresh(new Date(last).toISOString().replace(/\.\d{3}Z$/, 'Z')), seen: [...lastSeen] };
    }
    return { cursors, issues, comments, complete };
  }

  private async graphql(repo: { token: string; signal: AbortSignal }, query: string, variables: Record<string, unknown>) {
    const response = await this.api('/graphql', repo.token, { method: 'POST', signal: repo.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }) });
    if (!response.ok) {
      await response.body?.cancel();
      const { status, retryAt } = resultStatus(response, this.clock());
      throw new ForgeTransportError(status, retryAt);
    }
    const body = await responseJson(response, LIST_BYTES);
    if (body?.errors || !body?.data) throw new Error('GitHub returned unreadable review threads');
    return body.data;
  }

  /**
   * Review thread IDs and resolution, which only GitHub's GraphQL API reports. Follows thread pages, then each long thread's
   * comment pages. At the query bound it returns the inventory so far with the position to resume from on the next read.
   */
  private async reviewThreads(repo: { name: string; token: string; signal: AbortSignal }, number: string, resume?: ThreadResume) {
    const [owner, name] = repo.name.split('/');
    const page = (connection: any) => {
      const info = connection?.pageInfo;
      if (!Array.isArray(connection?.nodes) || connection.nodes.length > 100 || typeof info?.hasNextPage !== 'boolean'
        || (info.hasNextPage && !matches(info.endCursor, CURSOR))) throw new Error('GitHub returned unreadable review threads');
      return { nodes: connection.nodes as any[], next: info.hasNextPage ? info.endCursor as string : undefined };
    };
    const ids = (nodes: any[]) => nodes.map(comment => checked(idOf(comment?.databaseId), ID));
    const state: ThreadResume = resume ? structuredClone(resume) : { threads: [], started: false, pending: [] };
    let queries = 0;
    const partial = () => ({ threads: state.threads, complete: false, resume: state });
    while (!state.started || state.after) {
      if (queries++ >= THREAD_QUERIES) return partial();
      const data = await this.graphql(repo, THREADS_QUERY, { owner, name, number: Number(number), after: state.after ?? null });
      const result = page(data.repository?.pullRequest?.reviewThreads);
      for (const node of result.nodes) {
        if (typeof node?.isResolved !== 'boolean') throw new Error('GitHub returned unreadable review threads');
        const comments = page(node.comments);
        const thread: ReviewThread = { node_id: checked(node.id, NODE), resolved: node.isResolved, outdated: node.isOutdated === true,
          path: typeof node.path === 'string' && PATH.test(node.path) ? node.path : null,
          line: Number.isSafeInteger(node.line) && node.line > 0 ? node.line : null, comment_ids: ids(comments.nodes) };
        state.threads.push(thread);
        if (comments.next) state.pending.push({ node_id: thread.node_id, after: comments.next });
      }
      state.started = true;
      state.after = result.next;
    }
    while (state.pending.length) {
      if (queries++ >= THREAD_QUERIES) return partial();
      const entry = state.pending[0];
      const comments = page((await this.graphql(repo, THREAD_COMMENTS_QUERY, { id: entry.node_id, after: entry.after })).node?.comments);
      state.threads.find(thread => thread.node_id === entry.node_id)?.comment_ids.push(...ids(comments.nodes));
      if (comments.next) entry.after = comments.next;
      else state.pending.shift();
    }
    return { threads: state.threads, complete: true, resume: undefined };
  }

  async readChecks(p: Parameters<ForgeService['readChecks']>[0]): Promise<Omit<CheckObservation, 'key'>> {
    return this.checks(await this.repository(p, 30_000), p.head, p.base, p.rollup);
  }

  /**
   * The latest check runs on a head. With `rollup`, also its check suites, read before and after the runs. A suite that
   * changed between the two reads may have added or finished runs the run list missed, so the suites are then unknown.
   */
  private async checks(repo: { path: string; token: string; signal: AbortSignal }, sha: string, ref: string, rollup = false): Promise<Omit<CheckObservation, 'key'>> {
    const head = checked(sha, SHA), base = checked(ref, REF);
    const suites = async () => {
      const body = await this.body(repo.path + '/commits/' + head + '/check-suites?per_page=100', repo.token, { signal: repo.signal });
      if (!Array.isArray(body.check_suites) || body.total_count > 100 || body.check_suites.length !== body.total_count)
        throw new Error('Invalid GitHub check suite inventory');
      return body.check_suites.map((suite: any) => {
        if (suite.head_sha !== head || !Number.isSafeInteger(suite.latest_check_runs_count) || suite.latest_check_runs_count < 0)
          throw new Error('Invalid GitHub check suite');
        return { id: Number(checked(idOf(suite.id), ID)), app: checked(suite.app?.slug, /^[\w-]{1,100}$/), completed: suite.status === 'completed',
          runs: suite.latest_check_runs_count, version: JSON.stringify([suite.status, suite.conclusion ?? null, suite.updated_at ?? null]) };
      }) as (CheckSuite & { version: string })[];
    };
    const before = rollup ? await suites() : undefined;
    const body = await this.body(repo.path + '/commits/' + head + '/check-runs?filter=latest&per_page=100', repo.token, { signal: repo.signal });
    if (!Array.isArray(body.check_runs) || body.total_count > 100 || body.check_runs.length !== body.total_count)
      throw new Error('Invalid GitHub check inventory');
    const checks = body.check_runs.map((run: any) => {
      if (run.head_sha !== head) throw new Error('GitHub returned a check for a different commit');
      const link = new URL(run.html_url);
      if (link.origin !== WEB || link.username || link.password) throw new Error('Invalid GitHub check link');
      const suite = run.check_suite?.id === undefined ? undefined : Number(checked(idOf(run.check_suite.id), ID));
      return { name: checked(run.name, /^[^\x00-\x1f]{1,200}$/), publisher: checked(run.app?.slug, /^[\w-]{1,100}$/),
        ...(suite === undefined ? {} : { suite }), attempt: Number(checked(idOf(run.id), ID)), url: link.href, state: run.status === 'completed'
          ? run.conclusion === 'success' ? 'success' : ['neutral', 'skipped'].includes(run.conclusion) ? 'neutral'
            : ['failure', 'timed_out', 'cancelled', 'action_required'].includes(run.conclusion) ? 'failure' : 'other'
          : run.status === 'in_progress' ? 'running' : 'queued' };
    });
    if (!before) return { testedSha: head, base, checks };
    const after = await suites();
    if (JSON.stringify(before) !== JSON.stringify(after)) return { testedSha: head, base, checks };
    return { testedSha: head, base, checks, suites: after.map(({ version: _, ...suite }) => suite) };
  }
}

/**
 * Serve's GitHub forges: one credential store and App configuration for the process, and one forge per scheduled company.
 * Opening a company's forge reconciles only that company's token files against its own committed account references, so
 * no company's start can retire another company's credentials.
 */
export function openGithubForges(serveHome: string, startup: StartupConfig, env = process.env, log = console.error, authDb?: string) {
  const defaultPath = join(serveHome, 'forge.json');
  const path = env.HARNESS_FORGE_CONFIG ?? startup.value.forgeConfigPath ?? (existsSync(defaultPath) ? defaultPath : undefined);
  const tokenPath = env.HARNESS_FORGE_TOKEN_STORE ?? startup.value.forgeTokenStorePath;
  const store = new GithubTokenStore(tokenPath === undefined
    ? join(authDb || env.HARNESS_AUTH_DB ? dirname(serveAuthPath(serveHome, authDb ?? env.HARNESS_AUTH_DB)) : serveHome, 'github-credentials')
    : typeof tokenPath === 'string' ? tokenPath : '');
  let config: unknown;
  if (path !== undefined) try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Expected an absolute path');
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 32_768 || process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('Invalid forge configuration file');
    config = JSON.parse(readFileSync(path, 'utf8'));
    configSchema.parse(config);
  } catch {
    config = undefined;
    log('[forge] GitHub App configuration is unavailable. Check the operator configuration file and its permissions.');
  }
  return {
    open(h: Harness): GithubForge {
      try {
        h.db.tx(() => {
          const rows = h.db.all<{ credential_ref: string }>(
            'SELECT credential_ref FROM forge_accounts WHERE provider=? AND credential_ref IS NOT NULL', GITHUB_PAT);
          store.reconcile(h.context.id, new Set(rows.map(row => row.credential_ref)));
        });
      } catch {
        log(`[forge] ${h.context.id}: could not reconcile GitHub token files. Check the credential store and its permissions.`);
      }
      if (config !== undefined) try {
        return new GithubForge(h, config as Config, fetch, Date.now, store);
      } catch {
        log(`[forge] ${h.context.id}: GitHub App configuration is unavailable. Check the operator configuration file.`);
      }
      return new GithubForge(h, undefined, fetch, Date.now, store);
    },
  };
}

export function openGithubForge(h: Harness, startup: StartupConfig, env = process.env, log = console.error, authDb?: string): GithubForge {
  return openGithubForges(h.context.home, startup, env, log, authDb).open(h);
}
