import { createHash, createSign, randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const api = 'https://api.github.com';
const github = 'https://github.com';
const numeric = /^[1-9]\d{0,18}$/;
const reference = /^[A-Za-z0-9_-]{32}$/;
const sha = /^[0-9a-f]{40}$/;
const repoName = /^[A-Za-z0-9-]+\/[\w.-]+$/;
const baseRef = /^[\w./-]{1,200}$/;
const expiry = 10 * 60_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const token = n => randomBytes(n).toString('base64url');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const idOf = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : '';
const text = (value, pattern) => typeof value === 'string' && pattern.test(value);

class Refusal extends Error {
  constructor(code, status, retryAt) {
    super(code);
    this.reply = { code, ...(status === undefined ? {} : { status }), ...(retryAt === undefined ? {} : { retryAt }) };
  }
}

async function json(response, max = 1024 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) throw new Refusal('provider_response');
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > max) throw new Refusal('provider_response');
      chunks.push(value);
    }
    return JSON.parse(utf8.decode(Buffer.concat(chunks)));
  } finally { await reader.cancel().catch(() => {}); }
}

function statusOf(response, now) {
  const delay = response.headers.get('retry-after');
  const reset = response.headers.get('x-ratelimit-reset');
  const limited = response.status === 429 ||
    (response.status === 403 && (delay !== null || response.headers.get('x-ratelimit-remaining') === '0'));
  const advertised = Math.max(now + (Number(delay) || 0) * 1000, (Number(reset) || 0) * 1000);
  const retryAt = limited ? (advertised > now ? advertised : now + 60_000) : undefined;
  return { status: response.status, ...(retryAt === undefined ? {} : { retryAt }) };
}

function required(value, pattern) {
  if (!text(value, pattern)) throw new Refusal('invalid_request');
  return value;
}

function repoPath(name) {
  return name.split('/').map(encodeURIComponent).join('/');
}

export class ForgeProvider {
  constructor(config, store, request = fetch, now = Date.now) {
    const callback = new URL(config.callback);
    if (!text(config.company, /^[\w-]{1,160}$/) || !text(config.appId, numeric) ||
      !text(config.appSlug, /^[a-zA-Z0-9-]{1,100}$/) || !text(config.clientId, /^[a-zA-Z0-9]{1,100}$/) ||
      typeof config.clientSecret !== 'string' || !config.clientSecret || typeof config.privateKey !== 'string' ||
      !Array.isArray(config.adminIds) || !config.adminIds.length || !config.adminIds.every(id => text(id, numeric)) ||
      !Array.isArray(config.ownerIds) || !config.ownerIds.length || !config.ownerIds.every(id => text(id, numeric)) ||
      callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || callback.pathname !== '/github/callback' ||
      !callback.port || callback.username || callback.password || callback.search || callback.hash)
      throw new Error('Invalid protected forge configuration');
    this.config = config;
    this.callback = callback;
    this.store = store;
    this.request = request;
    this.now = now;
    this.attempts = new Map();
    this.states = new Map();
    this.tokens = new Map();
    this.enrolling = false;
  }

  appJwt() {
    const iat = Math.floor(this.now() / 1000) - 30;
    const payload = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat, exp: iat + 540, iss: this.config.appId });
    return payload + '.' + createSign('RSA-SHA256').update(payload).sign(this.config.privateKey, 'base64url');
  }

  api(path, authorization, options = {}) {
    return this.request(api + path, { ...options, redirect: 'error', signal: options.signal ?? AbortSignal.timeout(8000),
      headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + authorization,
        'x-github-api-version': '2022-11-28', ...options.headers } });
  }

  async body(path, authorization, signal) {
    const result = await this.api(path, authorization, { signal });
    if (!result.ok) {
      await result.body?.cancel();
      const { status, retryAt } = statusOf(result, this.now());
      throw new Refusal('provider_refused', status, retryAt);
    }
    return json(result);
  }

  begin(installationId) {
    if (installationId !== undefined) required(installationId, numeric);
    const now = this.now();
    for (const [id, attempt] of this.attempts) {
      if (attempt.expires > now) continue;
      this.attempts.delete(id);
      this.states.delete(attempt.state);
    }
    if (this.attempts.size >= 8) throw new Refusal('busy');
    const attempt = token(24), state = token(24), verifier = token(32);
    const row = { attempt, state, verifier, installationId, expires: now + expiry, status: 'pending' };
    this.attempts.set(attempt, row);
    this.states.set(state, row);
    const authorize = new URL('/login/oauth/authorize', github);
    authorize.search = new URLSearchParams({ client_id: this.config.clientId, redirect_uri: this.callback.href, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    return { attempt, url: authorize.href };
  }

  status(attempt) {
    const row = this.attempts.get(required(attempt, reference));
    if (!row || row.expires <= this.now()) return { state: 'expired' };
    return row.result ?? { state: row.status };
  }

  async callbackRequest(url) {
    const row = this.states.get(url.searchParams.get('state'));
    if (!row || row.expires <= this.now() || this.enrolling) return false;
    this.states.delete(row.state);
    this.enrolling = true;
    try {
      const code = required(url.searchParams.get('code'), /^[A-Za-z0-9_-]{1,512}$/);
      const response = await this.request(github + '/login/oauth/access_token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.config.clientId, client_secret: this.config.clientSecret,
          code, redirect_uri: this.callback.href, code_verifier: row.verifier }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Refusal('authorization_failed'); }
      const authorization = (await json(response)).access_token;
      if (!text(authorization, /^[A-Za-z0-9_-]{1,512}$/)) throw new Refusal('authorization_failed');
      const actor = await this.body('/user', authorization);
      if (!this.config.adminIds.includes(idOf(actor.id))) throw new Refusal('authorization_failed');
      const installations = await this.body('/user/installations?per_page=100', authorization);
      if (!Number.isSafeInteger(installations.total_count) || installations.total_count > 100 ||
        installations.installations.length !== installations.total_count) throw new Refusal('inventory_limit');
      const rows = installations.installations.filter(item => this.config.ownerIds.includes(idOf(item.account?.id)) &&
        idOf(item.app_id) === this.config.appId && !item.suspended_at &&
        (row.installationId === undefined || idOf(item.id) === row.installationId));
      // The protected owner allowlist disambiguates the one App installation to enroll.
      if (rows.length !== 1) throw new Refusal('installation_choice');
      const installationId = required(idOf(rows[0].id), numeric);
      const installation = await this.body('/app/installations/' + installationId, this.appJwt());
      const ownerId = idOf(installation.account?.id);
      const permissions = installation.permissions ?? {};
      if (idOf(installation.id) !== installationId || idOf(installation.app_id) !== this.config.appId ||
        installation.suspended_at || !this.config.ownerIds.includes(ownerId) || ownerId !== idOf(rows[0].account?.id) ||
        installation.repository_selection !== 'selected' || permissions.pull_requests !== 'read' || permissions.checks !== 'read' ||
        Object.values(permissions).some(permission => permission !== 'read'))
        throw new Refusal('installation_scope');
      const inventory = await this.body('/user/installations/' + installationId + '/repositories?per_page=100', authorization);
      if (!Number.isSafeInteger(inventory.total_count) || inventory.total_count > 100 ||
        inventory.repositories.length !== inventory.total_count) throw new Refusal('inventory_limit');
      const repositories = inventory.repositories.map(repo => ({
        id: required(idOf(repo.id), numeric), name: required(repo.full_name, repoName), base: required(repo.default_branch, baseRef),
      }));
      if (!repositories.length) throw new Refusal('installation_scope');
      const installationRef = token(24);
      await this.store.add(installationRef, { company: this.config.company, installationId, ownerId, repositories });
      row.result = { state: 'verified', installationId, ownerId, installationRef };
      return true;
    } catch {
      row.status = 'denied';
      return false;
    } finally {
      row.verifier = undefined;
      this.enrolling = false;
    }
  }

  async installationToken(binding, repo, signal) {
    const key = binding.installationId + ':' + repo.id;
    const cached = this.tokens.get(key);
    if (cached?.expires > this.now() + 60_000) return cached.value;
    for (const [id, record] of this.tokens) if (record.expires <= this.now() + 60_000) this.tokens.delete(id);
    if (this.tokens.size >= 128) this.tokens.delete(this.tokens.keys().next().value);
    const response = await this.api('/app/installations/' + binding.installationId + '/access_tokens', this.appJwt(), {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repository_ids: [Number(repo.id)], permissions: { pull_requests: 'read', checks: 'read' } }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const { status, retryAt } = statusOf(response, this.now());
      throw new Refusal('provider_refused', status, retryAt);
    }
    const body = await json(response);
    const expires = Date.parse(body.expires_at);
    if (!text(body.token, /^[A-Za-z0-9_-]{1,512}$/) || !Number.isFinite(expires) || expires <= this.now() ||
      body.repositories?.length !== 1 || idOf(body.repositories[0].id) !== repo.id ||
      body.permissions?.checks !== 'read' || body.permissions?.pull_requests !== 'read' ||
      Object.values(body.permissions).some(permission => permission !== 'read'))
      throw new Refusal('installation_scope');
    this.tokens.set(key, { value: body.token, expires });
    return body.token;
  }

  async target(method, p, binding) {
    const repo = binding.repositories.find(item => item.id === required(p.repositoryId, numeric));
    if (!repo) throw new Refusal('repository_scope');
    if (!Number.isSafeInteger(p.generation) || p.generation < 1) throw new Refusal('invalid_request');
    const pullNumber = method === 'readPull' ? required(p.pullNumber, numeric) : undefined;
    const etag = p.etag === undefined ? undefined : required(p.etag, /^(?:W\/)?"[ -!#-~]{1,160}"$/);
    const head = method === 'readChecks' ? required(p.head, sha) : undefined;
    const base = method === 'readChecks' ? required(p.base, baseRef) : undefined;
    const signal = AbortSignal.timeout(7500);
    const authorization = await this.installationToken(binding, repo, signal);
    // The token is narrowed to the immutable ID; the URL uses GitHub's current name.
    const current = await this.body('/repositories/' + repo.id, authorization, signal);
    if (idOf(current.id) !== repo.id) throw new Refusal('repository_scope');
    const path = '/repos/' + repoPath(required(current.full_name, repoName));
    const response = await this.api(path + (pullNumber ? '/pulls/' + pullNumber :
      '/commits/' + head + '/check-runs?filter=latest&per_page=100'), authorization,
      { signal, headers: etag ? { 'if-none-match': etag } : {} });
    const outcome = statusOf(response, this.now());
    if (!response.ok) {
      await response.body?.cancel();
      if (method === 'readPull') return outcome;
      throw new Refusal('provider_refused', outcome.status, outcome.retryAt);
    }
    const body = await json(response);
    if (method === 'readPull') {
      if (idOf(body.number) !== pullNumber || idOf(body.base?.repo?.id) !== repo.id ||
        !text(body.head?.sha, sha) || !text(body.base?.ref, baseRef) || typeof body.merged !== 'boolean')
        throw new Refusal('provider_response');
      return { ...outcome, etag: response.headers.get('etag') ?? undefined,
        body: { number: body.number, merged: body.merged, merged_at: body.merged_at ?? undefined, merge_commit_sha: body.merge_commit_sha ?? undefined,
          head: { sha: body.head.sha }, base: { ref: body.base.ref, repo: { id: Number(repo.id) } } } };
    }
    if (!Number.isSafeInteger(body.total_count) || body.total_count > 100 || body.check_runs.length !== body.total_count)
      throw new Refusal('inventory_limit');
    const checks = body.check_runs.map(run => {
      if (run.head_sha !== head || !text(run.name, /^[^\x00-\x1f]{1,200}$/)) throw new Refusal('provider_response');
      const link = new URL(run.html_url);
      if (link.origin !== github || link.username || link.password) throw new Refusal('provider_response');
      return { name: run.name, publisher: required(run.app?.slug, /^[\w-]{1,100}$/),
        attempt: Number(required(idOf(run.id), numeric)), state: run.status === 'completed'
          ? run.conclusion === 'success' ? 'success' : ['failure', 'timed_out', 'cancelled', 'action_required'].includes(run.conclusion) ? 'failure' : 'other'
          : run.status === 'in_progress' ? 'running' : 'queued', url: link.href };
    });
    return { testedSha: head, base, checks };
  }

  async handle(request) {
    const id = text(request?.id, /^[\w-]{1,80}$/) ? request.id : null;
    try {
      const { version, method, params: p } = request ?? {};
      if (!id || version !== 1 || !p || p.company !== this.config.company) throw new Refusal('invalid_request');
      let result;
      if (method === 'beginConnect') result = this.begin(p.installationId);
      else if (method === 'connectionStatus') result = this.status(p.attempt);
      else if (['listRepositories', 'readPull', 'readChecks'].includes(method)) {
        const binding = this.store.get(required(p.installationRef, reference));
        if (!binding || binding.company !== p.company || !this.config.ownerIds.includes(binding.ownerId))
          throw new Refusal('installation_scope');
        result = method === 'listRepositories' ? binding.repositories : await this.target(method, p, binding);
      } else throw new Refusal('unsupported_method');
      return { version: 1, id, ok: true, result };
    } catch (error) {
      return { version: 1, id, ok: false, error: error instanceof Refusal ? error.reply : { code: 'unavailable' } };
    }
  }
}

export async function diskStore(file) {
  let rows = {};
  try { rows = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!rows || Array.isArray(rows) || typeof rows !== 'object') throw new Error('Invalid protected installation store');
  return {
    get: ref => Object.hasOwn(rows, ref) ? rows[ref] : undefined,
    async add(ref, binding) {
      if (Object.keys(rows).length >= 128) throw new Error('Protected installation store is full');
      const next = { ...rows, [ref]: binding }, tmp = file + '.pending';
      await writeFile(tmp, JSON.stringify(next), { flush: true });
      await rename(tmp, file);
      rows = next;
    },
  };
}

export function callbackServer(provider) {
  return createServer({ requestTimeout: 15_000, headersTimeout: 8_000, maxHeaderSize: 8192 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    let url;
    try { url = new URL(req.url, provider.callback.origin); }
    catch { return res.writeHead(400).end('Invalid callback'); }
    if (req.method !== 'GET' || req.headers.host !== provider.callback.host || url.origin !== provider.callback.origin ||
      url.pathname !== provider.callback.pathname) return res.writeHead(404).end('Not found');
    const ok = await provider.callbackRequest(url);
    res.writeHead(ok ? 200 : 400).end(ok ? 'GitHub verified. Return to Headcount to finish.' : 'GitHub authorization could not be verified.');
  });
}

async function main(stateDir) {
  const config = JSON.parse(await readFile(join(stateDir, 'config.json'), 'utf8'));
  config.privateKey = await readFile(join(stateDir, 'app-key.pem'), 'utf8');
  const provider = new ForgeProvider(config, await diskStore(join(stateDir, 'state', 'installations.json')));
  const server = callbackServer(provider);
  server.once('error', () => process.exit(1));
  await new Promise(resolve => server.listen(Number(provider.callback.port), '127.0.0.1', resolve));
  console.log('READY');
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let request;
    try { request = JSON.parse(line); } catch { /* the reply validates an absent request */ }
    console.log(JSON.stringify(await provider.handle(request)));
  }
  await new Promise(resolve => server.close(resolve));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await main(process.argv[2]).catch(() => { process.exitCode = 1; });
