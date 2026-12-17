import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { browserCookie, browserToken, grantInput, loginInput, ServeAuth, ServeAuthError, userRegistration, type Principal } from './serve-auth.ts';
import type { WebCompany } from './web-companies.ts';

type Reply = (res: ServerResponse, code: number, body: unknown, type?: string) => void;
const userId = z.number().int().positive();
const disableInput = z.strictObject({ user_id: userId, disabled: z.boolean() });
const removeGrantInput = grantInput.omit({ staff_handle: true });
const revokeInput = z.strictObject({ session_id: userId });

export function publicOrigin(value?: string) {
  if (!value) return undefined;
  const url = new URL(value);
  if (url.origin !== value || !['https:', 'http:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)))
    throw new Error('HARNESS_PUBLIC_ORIGIN must be an exact HTTPS origin or an HTTP loopback origin.');
  return url;
}

export function activeHuman(company: WebCompany, ref: string | number) {
  try {
    const staff = company.h.staff(ref);
    return staff.kind === 'human' && staff.status === 'active' ? staff : null;
  } catch { return null; }
}

export class WebAuth {
  private readonly streams = new Map<ServerResponse, { valid(): boolean; principal: Principal; timer: ReturnType<typeof setInterval> }>();
  readonly store: ServeAuth;
  private readonly companies: readonly WebCompany[];
  private readonly configuredOrigin?: URL;

  constructor(store: ServeAuth, companies: readonly WebCompany[], configuredOrigin?: URL) {
    this.store = store;
    this.companies = companies;
    this.configuredOrigin = configuredOrigin;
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

  staff(principal: Principal, company: WebCompany) {
    const id = this.store.staffGrant(principal.id, company.id);
    return id === undefined ? null : activeHuman(company, id);
  }

  visible(principal: Principal) {
    return this.companies.filter(company => this.staff(principal, company));
  }

  loginPage() {
    // The only substitution is a server-authored setup notice. Login credentials never appear in HTML or URLs.
    return readFileSync(join(import.meta.dirname, 'web', 'login.html'), 'utf8').replace('<!--bootstrap-->', this.store.hasUsers() ? ''
      : '<p>Set up the first administrator from the Serve host with <code>harness auth-bootstrap</code>.</p>');
  }

  async accountRoute(req: IncomingMessage, res: ServerResponse, path: string, origin: string, actor: Principal | null,
    send: Reply, body: () => Promise<unknown>) {
    const method = req.method;
    const admin = () => {
      const current = this.principal(req);
      if (!current) throw new ServeAuthError('Sign in required', 401);
      if (!current.is_server_admin) throw new ServeAuthError('Serve administrator required', 403);
    };
    if (path === '/api/auth/login' && method === 'POST') {
      const input = loginInput.parse(await body());
      const token = await this.store.signIn(input, req.headers['user-agent'] ?? '');
      if (!token) throw new ServeAuthError('Invalid sign-in', 401);
      if (actor) this.store.revoke(actor.id, actor.session_id);
      this.sweepStreams();
      res.setHeader('Set-Cookie', browserCookie(token, origin.startsWith('https:')));
      return send(res, 200, { ok: true });
    }
    if (!actor) throw new ServeAuthError('Sign in required', 401);
    if (path === '/api/auth/me' && method === 'GET') return send(res, 200, actor);
    if (path === '/api/auth/sessions' && method === 'GET') return send(res, 200, { sessions: this.store.sessions(actor.id), current: actor.session_id });
    if (path === '/api/auth/logout' && method === 'POST') {
      this.store.revoke(actor.id, actor.session_id);
      this.sweepStreams();
      res.setHeader('Set-Cookie', browserCookie('', origin.startsWith('https:')));
      return send(res, 200, { ok: true });
    }
    if (path === '/api/auth/sessions/revoke' && method === 'POST') {
      const { session_id } = revokeInput.parse(await body());
      const current = this.principal(req);
      if (!current) throw new ServeAuthError('Sign in required', 401);
      this.store.revoke(current.id, session_id);
      this.sweepStreams();
      if (session_id === current.session_id) res.setHeader('Set-Cookie', browserCookie('', origin.startsWith('https:')));
      return send(res, 200, { ok: true });
    }
    if (path.startsWith('/api/auth/admin')) {
      admin();
      if (path === '/api/auth/admin' && method === 'GET') return send(res, 200, {
        users: this.store.users(), grants: this.store.grants(), companies: this.companies.map(({ id, name }) => ({ id, name })),
      });
      if (path === '/api/auth/admin/users' && method === 'POST') {
        const input = userRegistration.parse(await body());
        const id = await this.store.createUser(input, undefined, admin);
        return send(res, 201, { id });
      }
      if (path === '/api/auth/admin/users/disabled' && method === 'POST') {
        const input = disableInput.parse(await body());
        admin();
        this.store.setDisabled(input.user_id, input.disabled);
        this.sweepStreams();
        return send(res, 200, { ok: true });
      }
      if (path === '/api/auth/admin/grants' && method === 'POST') {
        const input = grantInput.parse(await body());
        admin();
        const company = this.companies.find(c => c.id === input.company_id), staff = company && activeHuman(company, input.staff_handle);
        if (!staff) throw new ServeAuthError('Choose an active human staff member in a mounted company.');
        this.store.setGrant(input.user_id, input.company_id, staff.id);
        this.sweepStreams();
        return send(res, 200, { ok: true });
      }
      if (path === '/api/auth/admin/grants/revoke' && method === 'POST') {
        const input = removeGrantInput.parse(await body());
        admin();
        this.store.setGrant(input.user_id, input.company_id, null);
        this.sweepStreams();
        return send(res, 200, { ok: true });
      }
    }
    return send(res, 404, { ok: false, error: 'Not found' });
  }

  stream(req: IncomingMessage, res: ServerResponse, principal: Principal, company: WebCompany, staffId: number) {
    if (this.streams.size >= 64 || [...this.streams.values()].filter(s => s.principal.session_id === principal.session_id).length >= 4)
      throw new ServeAuthError('Too many event connections', 429);
    const valid = () => {
      const current = this.principal(req);
      return !!current && current.session_id === principal.session_id && this.staff(current, company)?.id === staffId;
    };
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    res.write('event: ready\ndata: {}\n\n');
    const timer = setInterval(() => {
      try { if (valid() && res.write(': heartbeat\n\n')) return; } catch { /* refuse to stream if the store cannot be checked */ }
      res.end();
    }, 3000);
    this.streams.set(res, { valid, principal, timer });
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
