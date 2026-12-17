import { createHash, createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { GITHUB_API, type RepositoryInput } from './forge-config.ts';
import { ForgeTransportError } from './forge-host.ts';
import type { ForgeBrowser, ForgeConnectStatus, ForgeService } from './forge-service.ts';
import type { CheckObservation } from './forge-ci.ts';
import type { PullResponse } from './forge-merge.ts';
import type { Harness } from './harness.ts';
import type { StartupConfig } from './startup-config.ts';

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

const configSchema = z.strictObject({
  appId: z.string().regex(ID), clientId: z.string().regex(/^[A-Za-z0-9]{1,100}$/),
  clientSecret: z.string().min(1).max(2048), privateKey: z.string().min(1).max(16_384),
  githubAdminIds: z.array(z.string().regex(ID)).min(1).max(100),
  githubOwnerIds: z.array(z.string().regex(ID)).min(1).max(100),
});
type Config = z.infer<typeof configSchema>;
type Attempt = { state: string; browser: ForgeBrowser; verifier: string; installationId?: string; expires: number;
  result: ForgeConnectStatus; repositories?: RepositoryInput[] };
type Binding = { installationId: string; repositories: RepositoryInput[] };

async function responseJson(response: Response): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('GitHub returned an empty response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2 * 1024 * 1024) throw new Error('GitHub returned an oversized response');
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
  private readonly config: Config;
  private readonly key: KeyObject;
  private readonly fetch: typeof fetch;
  private readonly clock: () => number;
  private readonly attempts = new Map<string, Attempt>();
  private readonly states = new Map<string, Attempt>();
  private readonly tokens = new Map<string, { token: string; expires: number }>();

  constructor(h: Harness, config: Config, request = fetch, clock = Date.now) {
    this.h = h;
    this.config = configSchema.parse(config);
    this.key = createPrivateKey(this.config.privateKey);
    if (this.key.asymmetricKeyType !== 'rsa') throw new Error('GitHub App signing requires an RSA key');
    this.fetch = request;
    this.clock = clock;
  }

  private own(company: string) {
    if (company !== this.h.context.id) throw new Error('GitHub company mismatch');
  }

  private appJwt() {
    const iat = Math.floor(this.clock() / 1000) - 30;
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const payload = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat, exp: iat + 540, iss: this.config.appId });
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), this.key).toString('base64url');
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

  async beginConnect({ company, installationId, browser }: Parameters<ForgeService['beginConnect']>[0]) {
    this.own(company);
    if (!browser || (installationId !== undefined && !ID.test(installationId))) throw new Error('Invalid GitHub connection request');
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
    url.search = new URLSearchParams({ client_id: this.config.clientId, redirect_uri: browser.callback, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
    return { attempt, url: url.href };
  }

  async callback(url: URL, browser: ForgeBrowser, stillAuthorized: () => boolean) {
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
        body: new URLSearchParams({ client_id: this.config.clientId, client_secret: this.config.clientSecret,
          code: code[0], redirect_uri: browser.callback, code_verifier: row.verifier }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('OAuth authorization refused'); }
      const authorization = checked((await responseJson(response)).access_token, TOKEN);
      const actor = await this.body('/user', authorization, { signal });
      if (!this.config.githubAdminIds.includes(idOf(actor.id))) throw new Error('GitHub administrator not allowed');
      const installations = await this.body('/user/installations?per_page=100', authorization, { signal });
      if (!Array.isArray(installations.installations) || installations.total_count > 100 ||
          installations.installations.length !== installations.total_count) throw new Error('Invalid installation inventory');
      const choices = installations.installations.filter((item: any) => this.config.githubOwnerIds.includes(idOf(item.account?.id)) &&
        idOf(item.app_id) === this.config.appId && !item.suspended_at &&
        (row.installationId === undefined || idOf(item.id) === row.installationId));
      if (choices.length !== 1) throw new Error('One allowed GitHub installation is required');
      const installationId = checked(idOf(choices[0].id), ID);
      const installation = await this.body('/app/installations/' + installationId, this.appJwt(), { signal });
      const ownerId = idOf(installation.account?.id);
      if (idOf(installation.id) !== installationId || idOf(installation.app_id) !== this.config.appId ||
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
      const installationRef = `github-app:${this.config.appId}:${random()}`;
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

  private binding(installationRef: string, generation?: number): Binding {
    if (!installationRef.startsWith(`github-app:${this.config.appId}:`)) throw new ForgeTransportError(403);
    const row = this.h.db.get<{ id: number; owner_id: string; installation_id: string; generation: number }>(
      "SELECT id,owner_id,installation_id,generation FROM forge_accounts WHERE credential_ref=? AND state<>'disconnected'", installationRef);
    if (!row || !this.config.githubOwnerIds.includes(row.owner_id) || (generation !== undefined && row.generation !== generation))
      throw new ForgeTransportError(403);
    return { installationId: row.installation_id, repositories: this.h.db.all(
      'SELECT repo_id AS id,name,base FROM forge_account_repositories WHERE account_id=?', row.id) };
  }

  private async installationToken(installationId: string, repoId: string, signal: AbortSignal) {
    const key = installationId + ':' + repoId;
    const current = this.tokens.get(key);
    if (current && current.expires > this.clock() + 60_000) return current.token;
    for (const [id, cached] of this.tokens) if (cached.expires <= this.clock() + 60_000) this.tokens.delete(id);
    const body = await this.body('/app/installations/' + checked(installationId, ID) + '/access_tokens', this.appJwt(), {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repository_ids: [Number(repoId)], permissions: { pull_requests: 'read', checks: 'read' } }),
    });
    const expires = Date.parse(body.expires_at);
    if (!Array.isArray(body.repositories) || body.repositories.length !== 1 || idOf(body.repositories[0].id) !== repoId ||
        !this.readOnly(body.permissions) || !Number.isFinite(expires) || expires <= this.clock()) throw new ForgeTransportError(403);
    const token = checked(body.token, TOKEN);
    if (this.tokens.size >= 128) for (const oldest of this.tokens.keys()) { this.tokens.delete(oldest); break; }
    this.tokens.set(key, { token, expires });
    return token;
  }

  private async repository(p: Pick<Parameters<ForgeService['readPull']>[0], 'company' | 'installationRef' | 'generation' | 'repositoryId'>) {
    this.own(p.company);
    const id = checked(p.repositoryId, ID), binding = this.binding(p.installationRef, p.generation);
    if (!binding.repositories.some(repo => repo.id === id)) throw new ForgeTransportError(403);
    const signal = AbortSignal.timeout(7500);
    const token = await this.installationToken(binding.installationId, id, signal);
    const repo = await this.body('/repositories/' + id, token, { signal });
    if (idOf(repo.id) !== id || /\/\.{1,2}$/.test(repo.full_name)) throw new ForgeTransportError(403);
    const name = checked(repo.full_name, REPO);
    return { path: '/repos/' + name, token, signal };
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

  async readChecks(p: Parameters<ForgeService['readChecks']>[0]): Promise<Omit<CheckObservation, 'key'>> {
    const head = checked(p.head, SHA), base = checked(p.base, REF), repo = await this.repository(p);
    const body = await this.body(repo.path + '/commits/' + head + '/check-runs?filter=latest&per_page=100', repo.token, { signal: repo.signal });
    if (!Array.isArray(body.check_runs) || body.total_count > 100 || body.check_runs.length !== body.total_count)
      throw new Error('Invalid GitHub check inventory');
    const checks = body.check_runs.map((run: any) => {
      if (run.head_sha !== head) throw new Error('GitHub returned a check for a different commit');
      const link = new URL(run.html_url);
      if (link.origin !== WEB || link.username || link.password) throw new Error('Invalid GitHub check link');
      return { name: checked(run.name, /^[^\x00-\x1f]{1,200}$/), publisher: checked(run.app?.slug, /^[\w-]{1,100}$/),
        attempt: Number(checked(idOf(run.id), ID)), url: link.href, state: run.status === 'completed'
          ? run.conclusion === 'success' ? 'success' : ['failure', 'timed_out', 'cancelled', 'action_required'].includes(run.conclusion) ? 'failure' : 'other'
          : run.status === 'in_progress' ? 'running' : 'queued' };
    });
    return { testedSha: head, base, checks };
  }
}

export function openGithubForge(h: Harness, startup: StartupConfig, env = process.env, log = console.error): GithubForge | undefined {
  const path = env.HARNESS_FORGE_CONFIG ?? startup.value.forgeConfigPath;
  if (path === undefined) return;
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Expected an absolute path');
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 32_768 || process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('Invalid forge configuration file');
    return new GithubForge(h, JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    log('[forge] GitHub App configuration is unavailable. Check the operator configuration file and its permissions.');
  }
}
