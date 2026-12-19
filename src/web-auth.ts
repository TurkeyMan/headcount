import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { browserCookie, browserToken, grantInput, loginInput, patInput, refreshInput, ServeAuth, ServeAuthError, userRegistration, type Principal, type ServePrincipal } from './serve-auth.ts';
import type { WebCompany } from './web-companies.ts';

type Reply = (res: ServerResponse, code: number, body: unknown, type?: string) => void;
const userId = z.number().int().positive();
const disableInput = z.strictObject({ user_id: userId, disabled: z.boolean() });
const removeGrantInput = grantInput.omit({ staff_handle: true });
const revokeInput = z.strictObject({ session_id: userId });
const patRevocation = z.strictObject({ token_id: userId.optional() });
const adminPatRevocation = patRevocation.extend({ user_id: userId });

function credentialKey(principal: ServePrincipal) {
  return 'pat_id' in principal ? 'pat:' + principal.pat_id : 'session:' + principal.session_id;
}

function exactOrigin(value: string, setting: string) {
  const url = URL.parse(value);
  if (!url || value.includes('*') || url.origin !== value || !['https:', 'http:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)))
    throw new Error(`${setting} requires an exact HTTPS origin or an HTTP loopback origin.`);
  return url;
}

export function publicOrigin(value?: string) {
  return value ? exactOrigin(value, 'HARNESS_PUBLIC_ORIGIN') : undefined;
}

export function allowedOrigins(value = '') {
  return new Set(value.trim() ? value.split(',').map(entry => exactOrigin(entry.trim(), 'HARNESS_ALLOWED_ORIGINS').origin) : []);
}

const corsHeaders = ['authorization', 'content-type', 'x-headcount-user'];

export function apiOrigin(req: IncomingMessage, res: ServerResponse, origin: string, allowed: ReadonlySet<string>) {
  res.setHeader('Vary', 'Origin');
  const source = req.headers.origin;
  if (source === undefined) return true;
  if (req.headersDistinct.origin?.length !== 1 || (source !== origin && !allowed.has(source))) return false;
  if (allowed.has(source)) {
    res.setHeader('Access-Control-Allow-Origin', source);
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
  }
  return true;
}

export function apiPreflight(req: IncomingMessage, res: ServerResponse, allowed: ReadonlySet<string>) {
  res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  const method = req.headers['access-control-request-method'];
  const headers = req.headers['access-control-request-headers']?.split(',').map(header => header.trim().toLowerCase()) ?? [];
  if (!req.headers.origin || !allowed.has(req.headers.origin) || typeof method !== 'string' ||
      !['GET', 'HEAD', 'POST'].includes(method) || headers.some(header => !corsHeaders.includes(header))) return false;
  res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, HEAD, POST',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Headcount-User', 'Cache-Control': 'no-store' });
  res.end();
  return true;
}

export function activeHuman(company: WebCompany, ref: string | number) {
  try {
    const staff = company.h.staff(ref);
    return staff.kind === 'human' && staff.status === 'active' ? staff : null;
  } catch { return null; }
}

export class WebAuth {
  private readonly streams = new Map<ServerResponse, { valid(): boolean; credential: string; timer: ReturnType<typeof setInterval> }>();
  readonly store: ServeAuth;
  private readonly companies: readonly WebCompany[];
  private readonly configuredOrigin?: URL;
  private readonly rememberMs: number;

  constructor(store: ServeAuth, companies: readonly WebCompany[], configuredOrigin: URL | undefined, rememberMs: number) {
    this.store = store;
    this.companies = companies;
    this.configuredOrigin = configuredOrigin;
    this.rememberMs = rememberMs;
  }

  origin(req: IncomingMessage, port: number) {
    if (this.configuredOrigin && req.headers.host === this.configuredOrigin.host) return this.configuredOrigin.origin;
    for (const hostname of ['127.0.0.1', 'localhost']) {
      const url = new URL(`http://${hostname}:${port}`);
      if (req.headers.host === url.host) return url.origin;
    }
    return null;
  }

  principal(req: IncomingMessage, touch = false) { return this.store.principal(browserToken(req.headers.cookie), touch); }

  apiPrincipal(req: IncomingMessage, touch = false): ServePrincipal | null {
    if (req.headers.authorization === undefined) return this.principal(req, touch);
    if (req.headersDistinct.authorization?.length !== 1) return null;
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization)?.[1];
    if (token?.startsWith('hc_sess_')) return this.store.clientPrincipal(token, touch);
    return this.store.patPrincipal(token, touch);
  }

  interactivePrincipal(req: IncomingMessage) {
    const principal = this.apiPrincipal(req);
    return principal && !('pat_id' in principal) ? principal : null;
  }

  status() { return { bootstrapped: this.store.hasUsers(), remember_allowed: this.rememberMs > 0 }; }

  staff(principal: ServePrincipal, company: WebCompany) {
    if ('pat_id' in principal && principal.company_ids && !principal.company_ids.includes(company.id)) return null;
    const id = this.store.staffGrant(principal.id, company.id);
    return id === undefined ? null : activeHuman(company, id);
  }

  visible(principal: ServePrincipal) {
    return this.companies.filter(company => this.staff(principal, company));
  }

  async accountRoute(req: IncomingMessage, res: ServerResponse, path: string, origin: string, actor: Principal | null,
    send: Reply, body: () => Promise<unknown>) {
    const method = req.method;
    const hasAuthorization = req.headers.authorization !== undefined;
    if (path === '/api/auth/login' && method === 'POST') {
      const input = loginInput.parse(await body());
      if (hasAuthorization || (input.mode === 'token' && req.headers.cookie !== undefined))
        throw new ServeAuthError('Sign-in modes must be used separately', 403);
      if (input.mode === 'cookie' && req.headers.origin !== origin)
        throw new ServeAuthError('Cross-origin request refused', 403);
      const issued = await this.store.signIn(input, req.headers['user-agent'] ?? '', req.socket.remoteAddress ?? '', this.rememberMs);
      if (!issued) throw new ServeAuthError('Invalid sign-in', 401);
      if (input.mode === 'token') return send(res, 200, issued);
      if (actor) {
        this.store.revoke(actor.id, actor.session_id);
        this.sweepStreams();
      }
      res.setHeader('Set-Cookie', browserCookie(issued.token, origin.startsWith('https:'), input.remember ? this.rememberMs : 0));
      return send(res, 200, { ok: true });
    }
    if (path === '/api/auth/refresh' && method === 'POST') {
      if (!this.rememberMs) throw new ServeAuthError('Remember me is disabled', 403);
      if (hasAuthorization || req.headers.cookie !== undefined)
        throw new ServeAuthError('Refresh requires only a refresh credential', 403);
      const { refresh_token } = refreshInput.parse(await body());
      const issued = this.store.refresh(refresh_token);
      this.sweepStreams();
      if (!issued) throw new ServeAuthError('Invalid refresh credential', 401);
      return send(res, 200, issued);
    }
    if (!actor) throw new ServeAuthError('Sign in required', 401);
    if (path === '/api/auth/me' && method === 'GET') return send(res, 200, actor);
    if (path === '/api/auth/sessions' && method === 'GET') return send(res, 200, { sessions: this.store.sessions(actor.id), current: actor.session_id });
    if (path === '/api/auth/logout' && method === 'POST') {
      this.store.revoke(actor.id, actor.session_id);
      this.sweepStreams();
      if (!hasAuthorization) res.setHeader('Set-Cookie', browserCookie('', origin.startsWith('https:')));
      return send(res, 200, { ok: true });
    }
    if (path === '/api/auth/sessions/revoke' && method === 'POST') {
      const { session_id } = revokeInput.parse(await body());
      const current = this.interactivePrincipal(req);
      if (!current) throw new ServeAuthError('Sign in required', 401);
      this.store.revoke(current.id, session_id);
      this.sweepStreams();
      if (!hasAuthorization && session_id === current.session_id) res.setHeader('Set-Cookie', browserCookie('', origin.startsWith('https:')));
      return send(res, 200, { ok: true });
    }
    if (path === '/api/auth/tokens' && method === 'GET') return send(res, 200, {
      tokens: this.store.pats(actor.id), companies: this.visible(actor).map(({ id, name }) => ({ id, name })),
    });
    if (path === '/api/auth/tokens' && method === 'POST') {
      const input = patInput.parse(await body());
      const current = this.interactivePrincipal(req);
      if (!current) throw new ServeAuthError('Sign in required', 401);
      const active = new Set(this.visible(current).map(company => company.id));
      if (input.company_ids?.some(company => !active.has(company)))
        throw new ServeAuthError('Choose only companies you can access.', 403);
      return send(res, 201, this.store.createPat(current.id, input));
    }
    if (path === '/api/auth/tokens/revoke' && method === 'POST') {
      const { token_id } = patRevocation.parse(await body());
      const current = this.interactivePrincipal(req);
      if (!current) throw new ServeAuthError('Sign in required', 401);
      const revoked = this.store.revokePats(current.id, current.id, token_id);
      this.sweepStreams();
      return send(res, 200, { revoked });
    }
    return send(res, 404, { ok: false, error: 'Not found' });
  }

  requireAdmin(req: IncomingMessage) {
    const current = this.interactivePrincipal(req);
    if (!current) throw new ServeAuthError('Sign in required', 401);
    if (!current.is_server_admin) throw new ServeAuthError('Serve administrator required', 403);
    return current;
  }

  async adminRoute(req: IncomingMessage, res: ServerResponse, path: string, send: Reply, body: () => Promise<unknown>) {
    const method = req.method;
    const admin = () => this.requireAdmin(req);
    admin();
    if (path === '/api/serve/admin' && (method === 'GET' || method === 'POST')) return send(res, 200, {
      users: this.store.users(), grants: this.store.grants(), companies: this.companies.map(({ id, name }) => ({ id, name })),
    });
    if (path === '/api/serve/admin/users' && method === 'POST') {
      const input = userRegistration.parse(await body());
      const id = await this.store.createUser(input, undefined, admin);
      return send(res, 201, { id });
    }
    if (path === '/api/serve/admin/users/disabled' && method === 'POST') {
      const input = disableInput.parse(await body());
      const current = admin();
      this.store.setDisabled(input.user_id, input.disabled, current.id);
      this.sweepStreams();
      return send(res, 200, { ok: true });
    }
    if (/^\/api\/serve\/admin\/users\/[1-9]\d*\/tokens$/.test(path) && (method === 'GET' || method === 'POST')) {
      const id = userId.parse(Number(path.split('/').at(-2)));
      return send(res, 200, { tokens: this.store.pats(id) });
    }
    if (path === '/api/serve/admin/tokens/revoke' && method === 'POST') {
      const { user_id, token_id } = adminPatRevocation.parse(await body());
      const current = admin();
      const revoked = this.store.revokePats(current.id, user_id, token_id);
      this.sweepStreams();
      return send(res, 200, { revoked });
    }
    if (path === '/api/serve/admin/grants' && method === 'POST') {
      const input = grantInput.parse(await body());
      admin();
      const company = this.companies.find(c => c.id === input.company_id), staff = company && activeHuman(company, input.staff_handle);
      if (!staff) throw new ServeAuthError('Choose an active human staff member in a mounted company.');
      this.store.setGrant(input.user_id, input.company_id, staff.id);
      this.sweepStreams();
      return send(res, 200, { ok: true });
    }
    if (path === '/api/serve/admin/grants/revoke' && method === 'POST') {
      const input = removeGrantInput.parse(await body());
      admin();
      this.store.setGrant(input.user_id, input.company_id, null);
      this.sweepStreams();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { ok: false, error: 'Not found' });
  }

  stream(req: IncomingMessage, res: ServerResponse, principal: ServePrincipal, company: WebCompany, staffId: number) {
    const credential = credentialKey(principal);
    if (this.streams.size >= 64 || [...this.streams.values()].filter(s => s.credential === credential).length >= 4)
      throw new ServeAuthError('Too many event connections', 429);
    const valid = () => {
      const current = this.apiPrincipal(req);
      return !!current && credentialKey(current) === credential && this.staff(current, company)?.id === staffId;
    };
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    res.write('event: ready\ndata: {}\n\n');
    const timer = setInterval(() => {
      try { if (valid() && res.write(': heartbeat\n\n')) return; } catch { /* refuse to stream if the store cannot be checked */ }
      res.end();
    }, 3000);
    this.streams.set(res, { valid, credential, timer });
    res.once('close', () => { clearInterval(timer); this.streams.delete(res); });
  }

  sweepStreams() {
    for (const [res, stream] of this.streams) {
      try { if (stream.valid()) continue; } catch { /* close if authentication cannot be checked */ }
      res.end();
    }
  }
  closeStreams() { for (const [res, stream] of this.streams) { clearInterval(stream.timer); res.end(); } }
}
