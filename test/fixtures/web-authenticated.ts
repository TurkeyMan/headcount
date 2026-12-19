// Adapter for existing feature fixtures. It signs in via the real HTTP login and forwards the fixture's requests with the
// resulting cookie. Auth tests use startWeb directly so no automatic credentials can mask an authentication failure.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWeb } from '../../src/web.ts';
import { WebFiles } from '../../src/web-files.ts';
import { fixtureSession, seedFixtureLogin } from './auth-client.ts';

export * from '../../src/web.ts';

// Serve has no web client of its own; page routes answer with this placeholder unless a fixture supplies another.
export const fixtureWebFiles = () => new WebFiles(join(import.meta.dirname, 'web-client'));

function authenticatedWeb(h: Parameters<typeof startWeb>[0], opts: Parameters<typeof startWeb>[1] & { fixtureServerAdmin?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'headcount-web-fixture-'));
  const path = join(root, 'auth.db');
  const port = opts.port ?? 4780;
  let begin!: () => void;
  const listening = new Promise<void>(resolve => { begin = resolve; });
  let web: ReturnType<typeof startWeb>;
  try { web = startWeb(h, { webFiles: fixtureWebFiles(), ...opts, port: 0, authDb: path, publicOrigin: '', onListening: begin }); }
  catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
  const session = listening.then(async () => {
    const grants = (opts.companies?.list ?? []).map(c => ({ company_id: c.id, staff_id: c.h.staff(c.operator).id }));
    if (!grants.some(g => g.company_id === h.context.id)) grants.push({ company_id: h.context.id, staff_id: h.staff(opts.me).id });
    return fixtureSession(web.url, await seedFixtureLogin(path, grants, opts.fixtureServerAdmin));
  });
  const proxy = createServer(async (req, res) => {
    let cookie: string;
    try { cookie = await session; } catch (error) { res.destroy(error as Error); return; }
    if (res.destroyed) return;
    const headers = { ...req.headers, host: new URL(web.url).host };
    if (headers.origin === apiUrl() || headers.origin === `http://localhost:${boundPort()}` || (headers.origin === undefined && req.method === 'POST'))
      headers.origin = web.url;
    headers.cookie = cookie;
    const upstream = request(web.url + req.url, { method: req.method, headers }, response => {
      res.writeHead(response.statusCode ?? 500, response.headers);
      response.on('error', error => res.destroy(error));
      response.pipe(res);
    });
    upstream.once('error', error => res.destroy(error));
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  let closed = false;
  const bound = new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(port, '127.0.0.1', resolve);
  });
  const ready = Promise.all([session, bound]);
  void ready.then(() => { if (!closed) opts.onListening?.(); }, error => {
    if (!closed) queueMicrotask(() => { throw error; });
  });
  function boundPort() {
    const address = proxy.address();
    return address && typeof address !== 'string' ? address.port : port;
  }
  function apiUrl() { return `http://127.0.0.1:${boundPort()}`; }
  let closing: Promise<void> | undefined;
  return { get port() { return boundPort(); }, get url() { return apiUrl(); }, close: () => closing ??= (async () => {
    closed = true;
    try {
      await ready.catch(() => {});
      await Promise.all([new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeIdleConnections(); }), web.close()]);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  })() };
}

export { authenticatedWeb as startWeb };
