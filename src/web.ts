// Local web UI server. The browser acts as one human staff member; every change goes through the same
// tools agents use (POST /api/tool/<name>), so the UI cannot do anything the harness rules do not allow.
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './db.ts';
import { Harness, HarnessError } from './harness.ts';
import type { Session, Staff } from './harness.ts';
import { buildSystemPrompt } from './host.ts';
import { callTool } from './tools.ts';
import { refreshAccounts } from './accounts.ts';

const DEEP_SLEEP_MS = 30 * 60_000;

export function startWeb(h: Harness, opts: { me: string; port?: number }) {
  const port = opts.port ?? 4780, meId = h.staff(opts.me).id;

  const activity = (s: Staff) => {
    if (s.kind === 'human') return { state: 'human', session: null as string | null, ticket: null as string | null, now: '' };
    const live = h.activeSession(s.id);
    const last = live ?? h.db.get<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', s.id);
    const ticket = live?.ticket_id ? h.ticket(live.ticket_id) : undefined;
    // working: mid-turn. queued: about to start. needs_input: has asked someone for a decision and is waiting on it.
    // stopped: finished a turn recently and will wake on the next notice. sleeping: nothing for a long while, or no session at all.
    const asking = h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM requests WHERE asker_id=? AND status='open'`, s.id)!.n;
    const state = live?.status === 'running' ? 'working' : live?.status === 'queued' ? 'queued' : asking ? 'needs_input'
      : !live && last?.status === 'failed' ? 'failed' : live && Date.now() - Date.parse(live.updated_at) < DEEP_SLEEP_MS ? 'stopped' : 'sleeping';
    return { state, since: (live ?? last)?.updated_at ?? null, session: last ? `S-${last.id}` : null, ticket: ticket ? `T-${ticket.id}` : null, now: ticket?.now ?? '' };
  };
  const staffRow = (s: Staff) => ({ handle: s.handle, name: s.name, kind: s.kind, status: s.status, positions: h.seatsOf(s.id).map(p => ({ slug: p.slug, title: p.title, kind: p.kind })), ...activity(s) });
  const dmWith = (other: number) => h.db.get<{ id: number }>(
    `SELECT c.id FROM conversations c WHERE c.kind='chat'
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       AND (SELECT COUNT(*) FROM conversation_members WHERE conversation_id=c.id)=2 ORDER BY c.updated_at DESC LIMIT 1`, meId, other)?.id;

  /** Whether a host process is running the agents right now: it leaves a heartbeat every few seconds. */
  const hostAlive = () => { try { return Date.now() - Date.parse(JSON.parse(readFileSync(join(DATA_DIR, 'host.alive'), 'utf8')).at) < 15_000; } catch { return false; } };

  /** Parse a session's audit log into entries. */
  function sessionLog(id: number, tail: number) {
    const file = join(DATA_DIR, 'logs', `S-${id}.log`);
    if (!existsSync(file)) return [];
    const entries: { at: string; kind: string; text: string }[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] (PROMPT|STEER|TOOL|USES|THINKS) ?(.*)$/.exec(line);
      if (m) entries.push({ at: m[1], kind: m[2], text: m[3] });
      else if (entries.length && line) entries[entries.length - 1].text += '\n' + line;
    }
    return entries.slice(-tail);
  }

  const routes: [method: string, pattern: RegExp, handler: (m: RegExpExecArray, body: any, url: URL) => unknown][] = [
    ['GET', /^\/api\/state$/, () => ({
      host: hostAlive(), waiting_on_host: h.db.get<{ n: number }>(`SELECT (SELECT COUNT(*) FROM notices n JOIN staff s ON s.id=n.staff_id WHERE n.delivered_at IS NULL AND s.kind='agent' AND s.status='active') + (SELECT COUNT(*) FROM sessions WHERE status='queued') AS n`)!.n,
      me: h.staff(meId).handle, unread: h.inbox(meId).length, decisions: h.requests({ to: meId }),
      accounts: h.accounts().map(a => { const v = h.accountView(a); return { name: v.name, provider: v.provider, ok: v.usage?.ok ?? null, windows: v.usage?.windows ?? [], error: v.usage?.error ?? null }; }),
      staff: h.staffList().map(staffRow),
      retired: h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM staff WHERE status='retired'`)!.n,
    })],
    ['GET', /^\/api\/staff\/([\w-]+)$/, m => {
      const s = h.staff(m[1]), seats = h.seatsOf(s.id);
      const sessions = h.db.all<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 12', s.id);
      const current = h.activeSession(s.id) ?? sessions[0];
      const dm = dmWith(s.id);
      return {
        ...staffRow(s), persona: s.persona, dm: dm ? `C-${dm}` : null,
        model: s.model ?? '', account: s.account_id ? h.account(s.account_id).name : '', expertise: h.tagsOf('staff', s.id),
        runtime: (r => ({ model: r.model ?? '', account: (r.account ?? h.defaultAccount())?.name ?? '', provider: r.provider }))(h.runtimeFor(s)),
        asking: h.requests({ asker: s.id }),
        resolved: h.explainRuntime(s), fallback: h.explainRuntime({ ...s, account_id: null, model: null }),   // what clearing this person's own choices would give
        active: (a => a ? { session: `S-${a.id}`, status: a.status, started: !!a.sdk_session_id, provider: a.runtime ?? 'claude', account: a.account_id ? h.account(a.account_id).name : null, model: a.model } : null)(h.activeSession(s.id)),
        reports_to: h.managersOf(s).map(x => x.handle), reports: h.reportsOf(s).map(x => x.handle),
        context: { personal: h.ctxList('staff', s.id), positions: seats.map(p => ({ slug: p.slug, title: p.title, notes: h.ctxList('position', p.id) })) },
        system_prompt: s.kind === 'agent' ? buildSystemPrompt(h, current ?? ({ staff_id: s.id, position_id: null, ticket_id: null } as Session)) : null,
        sessions: sessions.map(x => ({ id: `S-${x.id}`, status: x.status, turns: x.turns, cost_usd: Math.round(x.cost_usd * 1000) / 1000,
          ticket: x.ticket_id ? `T-${x.ticket_id}` : null, model: x.model, runtime: x.runtime, account: x.account_id ? h.account(x.account_id).name : null, summary: x.summary, error: x.error, home: x.status === 'done' && !x.keep_home ? null : x.home_dir })),
        tickets: h.listTickets({ assignee: s.handle, open_only: true }), owned: h.listTickets({ owner: s.handle, open_only: true }),
      };
    }],
    ['GET', /^\/api\/session\/S?-?(\d+)\/log$/, (m, _b, url) => sessionLog(Number(m[1]), Number(url.searchParams.get('tail') ?? 300))],
    ['GET', /^\/api\/conversations$/, (_m, _b, url) => h.listConversations({ member: url.searchParams.get('mine') === '1' ? meId : undefined, limit: 100 })],
    ['GET', /^\/api\/conversation\/C?-?(\d+)$/, m => h.readConversation(Number(m[1]), meId, { limit: 200 })],
    ['GET', /^\/api\/positions$/, () => h.positions().map(p => ({
      slug: p.slug, title: p.title, description: p.description, role_prompt: p.role_prompt, kind: p.kind, model: p.model ?? '', can_manage: !!p.can_manage,
      reports_to: p.reports_to ? h.position(p.reports_to).slug : '', account: p.account_id ? h.account(p.account_id).name : '', occupants: h.occupants(p.id).map(s => s.handle),
      past: h.db.get<{ n: number }>(`SELECT COUNT(DISTINCT staff_id) n FROM seats WHERE position_id=?`, p.id)!.n,
      context: h.ctxList('position', p.id), expertise: h.tagsOf('position', p.id), resolved: h.explainRuntime(undefined, p),
    }))],
    ['GET', /^\/api\/ticket\/T?-?(\d+)$/, m => ({ text: h.renderTicket(Number(m[1]), { log: 30 }) })],
    ['GET', /^\/api\/accounts$/, () => ({ default: h.defaultAccount()?.name ?? null, accounts: h.accounts().map(a => ({ ...h.accountView(a), checked_at: a.usage_at })) })],
    ['POST', /^\/api\/accounts\/refresh$/, async (_m, body) => { await refreshAccounts(h, body?.name); return { ok: true }; }],
    ['GET', /^\/api\/inbox$/, () => h.inbox(meId, { include_read: true, limit: 60 })],
    ['POST', /^\/api\/inbox\/read$/, () => { h.markRead(meId); return { ok: true }; }],
    ['POST', /^\/api\/tool\/(\w+)$/, (m, body) => {
      const text = callTool({ h, staffId: meId }, m[1], body ?? {});
      try { return { ok: true, result: JSON.parse(text) }; } catch { return { ok: true, result: text }; }
    }],
  ];

  const send = (res: ServerResponse, code: number, body: unknown, type = 'application/json') => {
    res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage) => new Promise<string>((ok, bad) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 2_000_000) { bad(new HarnessError('Request too large')); req.destroy(); } });
    req.on('end', () => ok(data)); req.on('error', bad);
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    try {
      if (req.method === 'GET' && !url.pathname.startsWith('/api/'))
        return send(res, 200, readFileSync(join(import.meta.dirname, 'web', 'index.html'), 'utf8'), 'text/html');
      // This server acts with a human's authority: only accept same-origin JSON requests.
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { ok: false, error: 'Cross-origin request refused' });
      if (req.method === 'POST' && !/^application\/json/.test(req.headers['content-type'] ?? '')) return send(res, 415, { ok: false, error: 'JSON only' });
      for (const [method, pattern, handler] of routes) {
        const m = req.method === method ? pattern.exec(url.pathname) : null;
        if (!m) continue;
        const raw = method === 'POST' ? await readBody(req) : '';
        return send(res, 200, await handler(m, raw ? JSON.parse(raw) : undefined, url));
      }
      send(res, 404, { ok: false, error: 'Not found' });
    } catch (e) {
      if (!(e instanceof HarnessError)) console.error(e);
      send(res, e instanceof HarnessError ? 400 : 500, { ok: false, error: (e as Error).message });
    }
  });
  server.listen(port, '127.0.0.1');   // loopback only: there is no sign-in
  return { port, url: `http://127.0.0.1:${port}`, close: () => server.close() };
}


