// Local web UI server. The browser acts as one human staff member; every change goes through the same
// tools agents use (POST /api/tool/<name>), so the UI cannot do anything the harness rules do not allow.
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './db.ts';
import { Harness, HarnessError, shortLabel } from './harness.ts';
import type { EntityRef, Session, Staff, Ticket } from './harness.ts';
import { buildSystemPrompt } from './host.ts';
import { callTool } from './tools.ts';
import { refreshAccounts } from './accounts.ts';

const DEEP_SLEEP_MS = 30 * 60_000;
/** A route's reply that is a file rather than JSON. */
class FileReply { mime: string; data: Buffer; constructor(mime: string, data: Buffer) { this.mime = mime; this.data = data; } }

export function startWeb(h: Harness, opts: { me: string; port?: number }) {
  const port = opts.port ?? 4780, meId = h.staff(opts.me).id;

  const activity = (s: Staff) => {
    if (s.kind === 'human') return { state: 'human', session: null as string | null, ticket: null as string | null, ticket_label: null as string | null, ticket_title: null as string | null, now: '' };
    const live = h.activeSession(s.id);
    const last = live ?? h.db.get<Session>('SELECT * FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', s.id);
    const ticket = live?.ticket_id ? h.ticket(live.ticket_id) : undefined;
    // working: mid-turn. queued: about to start. needs_input: has asked someone for a decision and is waiting on it.
    // stopped: finished a turn recently and will wake on the next notice. sleeping: nothing for a long while, or no session at all.
    const asking = h.db.get<{ n: number }>(`SELECT COUNT(*) n FROM requests WHERE asker_id=? AND status='open'`, s.id)!.n;
    // held: queued, but its account is paused at a usage limit until the reset
    const pause = live?.status === 'queued' ? h.accountPause(live.account_id ? h.account(live.account_id) : h.runtimeFor(s).account ?? h.defaultAccount()) : null;
    // T-43: paused by a person (staff.status); pausing = paused, but the turn in progress is still finishing
    const state = s.status === 'paused' ? (live?.status === 'running' ? 'pausing' : 'paused')
      : live?.status === 'running' ? 'working' : pause ? 'held' : live?.status === 'queued' ? 'queued' : asking ? 'needs_input'
      : !live && last?.status === 'failed' ? 'failed' : live && Date.now() - Date.parse(live.updated_at) < DEEP_SLEEP_MS ? 'stopped' : 'sleeping';
    return { state, held_until: pause?.until ?? null, since: (live ?? last)?.updated_at ?? null, session: last ? `S-${last.id}` : null, ticket: ticket ? `T-${ticket.id}` : null,
      ticket_label: ticket ? shortLabel(ticket) : null, ticket_title: ticket?.title ?? null, now: ticket?.now ?? '' };
  };
  // Workers are named "Coder · T-37 <ticket title>" (older spawns) or "... <label>" (T-37 on): show the short form either way, without renaming anyone.
  const displayName = (s: Staff) => s.name.replace(/^(.+ · T-(\d+)) .+?( \(#\d+\))?$/, (whole, head: string, n: string, k = '') => {
    const t = h.db.get<{ title: string; label: string | null }>('SELECT title, label FROM tickets WHERE id=?', Number(n));
    return t ? `${head} ${shortLabel(t)}${k}` : whole;
  });
  /** T-49: who an idle agent is waiting on, worked out from existing records (nothing is tracked for it). Strongest first:
   *  decision: it has an open ask_decision, waiting on whoever must answer.
   *  review / signoff: its ticket (assigned, or its session's) is in review, waiting on any reviewer-pool agent with a live session on it, then the owner.
   *  worker: it owns an open ticket whose assignee is mid-turn, waiting on that worker.
   *  question (weakest, C-14): its latest message @mentions someone who has not posted in that conversation since; any newer message of its own drops it.
   *  Paused members (T-43) show as paused, not waiting. Only agents with a live session, not on a done or cancelled ticket, wait on anything but a decision. */
  const IDLE = new Set(['stopped', 'sleeping', 'needs_input']);
  type Wait = { who: string; who_paused: boolean; why: 'decision' | 'review' | 'signoff' | 'worker' | 'question'; ref: string; label: string | null; title: string | null; chat?: string | null };
  type Msg = { id: number; author_id: number; conversation_id: number; body: string; title: string };
  /** Everything waitingOn reads, fetched in a fixed handful of queries per response (not per agent; review C-34). */
  const waitInputs = () => {
    const staff = new Map(h.db.all<Staff>('SELECT * FROM staff').map(x => [x.id, x]));
    const live = new Map<number, Session>(), onTicket = new Map<number, Session[]>();
    for (const x of h.db.all<Session>(`SELECT * FROM sessions WHERE status IN ('queued','running','idle') ORDER BY id`)) {
      live.set(x.staff_id, x);   // the latest wins, as in activeSession
      if (x.ticket_id) onTicket.set(x.ticket_id, [...onTicket.get(x.ticket_id) ?? [], x]);
    }
    const reviewers = new Set(h.db.all<{ staff_id: number }>(`SELECT DISTINCT s.staff_id FROM seats s JOIN positions p ON p.id=s.position_id
      WHERE p.kind='worker' AND p.slug LIKE '%review%' AND (s.until IS NULL OR s.until>?)`, new Date().toISOString()).map(r => r.staff_id));
    const requests = new Map<number, { id: number; to_id: number; question: string; conversation_id: number | null }[]>();
    for (const r of h.db.all<{ id: number; asker_id: number; to_id: number; question: string; conversation_id: number | null }>(`SELECT id, asker_id, to_id, question, conversation_id FROM requests WHERE status='open' ORDER BY id`))
      requests.set(r.asker_id, [...requests.get(r.asker_id) ?? [], r]);
    const tickets = h.db.all<Ticket>(`SELECT * FROM tickets WHERE status NOT IN ('done','cancelled') ORDER BY id`);
    const openIds = new Set(tickets.map(t => t.id));
    // each agent's latest message (index messages_author), kept only when it is in an open conversation and @mentions someone
    const last = new Map<number, Msg>();
    for (const m of h.db.all<Msg & { status: string }>(`SELECT m.id, m.author_id, m.conversation_id, m.body, c.title, c.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
        WHERE m.id IN (SELECT (SELECT MAX(id) FROM messages WHERE author_id=s.id) FROM staff s WHERE s.kind='agent' AND s.status<>'retired')`))
      if (m.status === 'open' && m.body.includes('@') && staff.get(m.author_id)?.kind === 'agent') last.set(m.author_id, m);
    // who has posted in those conversations, and their latest message there
    const latestIn = new Map<string, number>();
    const convs = [...new Set([...last.values()].map(m => m.conversation_id))];
    if (convs.length) for (const r of h.db.all<{ c: number; a: number; mx: number }>(`SELECT conversation_id c, author_id a, MAX(id) mx FROM messages WHERE conversation_id IN (${convs.map(() => '?').join(',')}) GROUP BY conversation_id, author_id`, ...convs))
      latestIn.set(`${r.c}:${r.a}`, r.mx);
    const byHandle = new Map([...staff.values()].map(x => [x.handle, x]));
    return { staff, live, onTicket, reviewers, requests, tickets, openIds, last, latestIn, byHandle };
  };
  type WaitInputs = ReturnType<typeof waitInputs>;
  const waitingOn = (s: Staff, state: string, w: WaitInputs): Wait[] => {
    if (s.kind !== 'agent' || !IDLE.has(state)) return [];
    const out: Wait[] = [];
    const add = (id: number, x: Omit<Wait, 'who' | 'who_paused'>) => {
      const p = w.staff.get(id);
      if (!p || id === s.id || p.status === 'retired' || out.some(o => o.who === '@' + p.handle && (o.ref === x.ref || x.why === 'question'))) return;
      out.push({ who: '@' + p.handle, who_paused: p.status === 'paused', ...x });
    };
    const tref = (t: Ticket) => ({ ref: `T-${t.id}`, label: shortLabel(t), title: t.title });
    for (const r of w.requests.get(s.id) ?? [])
      add(r.to_id, { why: 'decision', ref: `D-${r.id}`, label: null, title: r.question, chat: r.conversation_id ? `C-${r.conversation_id}` : null });
    // A worker whose ticket is signed off or cancelled is only waiting to be told to end its session: nothing to show.
    const live = w.live.get(s.id);
    if (!live || (live.ticket_id && !w.openIds.has(live.ticket_id))) return out;
    // Its ticket: the one it is assigned, or the one its session works. Until T-36, spawning a reviewer makes the reviewer the
    // assignee (T-25), so the author is found by its live session on the ticket, and reviewers by their seat in a reviewer pool.
    for (const t of w.tickets.filter(t => t.status === 'review' && (t.assignee_id === s.id || t.id === live.ticket_id))) {
      if (!w.reviewers.has(s.id))
        for (const x of w.onTicket.get(t.id) ?? []) if (w.reviewers.has(x.staff_id)) add(x.staff_id, { why: 'review', ...tref(t) });
      if (t.owner_id) add(t.owner_id, { why: 'signoff', ...tref(t) });
    }
    // Its open tickets whose assignee is mid-turn on that ticket (not on some other session).
    for (const t of w.tickets.filter(t => t.owner_id === s.id && t.assignee_id && t.assignee_id !== s.id && (t.status === 'open' || t.status === 'in_progress')))
      if ((w.onTicket.get(t.id) ?? []).some(x => x.staff_id === t.assignee_id && (x.status === 'queued' || x.status === 'running'))) add(t.assignee_id!, { why: 'worker', ...tref(t) });
    const m = w.last.get(s.id);
    if (m) for (const handle of new Set([...m.body.matchAll(/(?<![\w.])@([a-z0-9][a-z0-9_-]*)/g)].map(x => x[1]))) {
      const p = w.byHandle.get(handle);
      if (p && (w.latestIn.get(`${m.conversation_id}:${p.id}`) ?? 0) < m.id) add(p.id, { why: 'question', ref: `C-${m.conversation_id}`, label: null, title: m.title });
    }
    return out;
  };
  const staffRow = (s: Staff, w: WaitInputs = waitInputs()) => { const a = activity(s); return { handle: s.handle, name: s.name, display: displayName(s), kind: s.kind, status: s.status, positions: h.seatsOf(s.id).map(p => ({ slug: p.slug, title: p.title, kind: p.kind })), ...a, waiting: waitingOn(s, a.state, w) }; };
  const dmWith = (other: number) => h.db.get<{ id: number }>(
    `SELECT c.id FROM conversations c WHERE c.kind='chat'
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       AND (SELECT COUNT(*) FROM conversation_members WHERE conversation_id=c.id)=2 ORDER BY c.updated_at DESC LIMIT 1`, meId, other)?.id
    // T-28: others may have joined a chat since (an @mention adds them), so fall back to the latest chat one of the two opened that both are still in.
    // Only untitled chats (auto-named "@a ↔ @b" by openConversation) count: a titled one is a topic, not their 1:1 (agreed with @riley, C-11).
    ?? h.db.get<{ id: number }>(
    `SELECT c.id FROM conversations c WHERE c.kind='chat' AND c.title IN (?,?) AND c.created_by IN (?,?)
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND staff_id=?)
       ORDER BY c.updated_at DESC LIMIT 1`, `@${h.staff(meId).handle} ↔ @${h.staff(other).handle}`, `@${h.staff(other).handle} ↔ @${h.staff(meId).handle}`, meId, other, meId, other)?.id;

  // T-38: tickets as records for the UI to draw (the text from renderTicket stays the agents' view).
  const handleOf = (id: number | null) => id ? '@' + h.staff(id).handle : null;
  const ticketSummary = (t: Ticket) => {
    const items = h.itemsOf('ticket', t.id).filter(i => i.state !== 'struck');
    return { ref: `T-${t.id}`, kind: t.kind, title: t.title, label: t.label, short: shortLabel(t), status: t.status, priority: t.priority,
      assignee: handleOf(t.assignee_id), assignee_paused: !!t.assignee_id && h.staff(t.assignee_id).status === 'paused', owner: handleOf(t.owner_id), due_at: t.due_at, now: t.now, updated_at: t.updated_at,
      done: items.filter(i => i.state === 'done').length, total: items.length };
  };
  const refTitle = (type: string, id: number) => {
    const table = ({ ticket: 'tickets', conversation: 'conversations', kb_article: 'kb_articles', vault: 'vault' } as Record<string, string>)[type];
    return table ? h.db.get<{ title: string }>(`SELECT title FROM ${table} WHERE id=?`, id)?.title ?? null : null;
  };
  const ticketDetail = (id: number, logN: number) => {
    const t = h.ticket(id);
    const total = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?', id)!.n;
    return {
      ...ticketSummary(t), brief: t.brief, result: t.result, spend: h.spendOf('ticket', id), tags: h.tagsOf('ticket', id), created_at: t.created_at,
      project: t.project_id ? 'P:' + h.project(t.project_id).slug : null, milestone: t.milestone_id ? `M-${t.milestone_id}` : null,
      parent: t.parent_id ? ticketSummary(h.ticket(t.parent_id)) : null, origin: t.origin_ticket_id ? ticketSummary(h.ticket(t.origin_ticket_id)) : null,
      items: h.itemsOf('ticket', id).map(i => ({ id: i.id, kind: i.kind, text: i.text, state: i.state, outcome: i.outcome, sub: i.sub_ticket_id ? ticketSummary(h.ticket(i.sub_ticket_id)) : null })),
      depends_on: h.db.all<Ticket>('SELECT t.* FROM ticket_deps d JOIN tickets t ON t.id=d.depends_on WHERE d.ticket_id=? ORDER BY t.id', id).map(ticketSummary),
      workdirs: JSON.parse(t.workdirs) as string[],
      links: h.db.all<{ t: string; i: number; note: string | null }>(
        `SELECT to_type AS t, to_id AS i, note FROM links WHERE from_type='ticket' AND from_id=?
         UNION SELECT from_type, from_id, note FROM links WHERE to_type='ticket' AND to_id=?`, id, id)
        .map(l => ({ ref: h.refString([l.t, l.i] as EntityRef), title: refTitle(l.t, l.i), note: l.note })),
      log: { total, entries: h.db.all<{ at: string; by: string; body: string }>(
        `SELECT l.created_at AS at, '@' || s.handle AS by, l.body FROM ticket_log l JOIN staff s ON s.id=l.author_id WHERE ticket_id=? ORDER BY l.id DESC LIMIT ?`, id, logN).reverse() },
    };
  };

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
      accounts: h.accounts().map(a => { const v = h.accountView(a); const held = h.accountPause(a); return { name: v.name, provider: v.provider, ok: v.usage?.ok ?? null, windows: v.usage?.windows ?? [], error: v.usage?.error ?? null, paused_until: held?.until ?? null, paused_reason: held?.reason ?? null }; }),
      staff: (w => h.staffList().map(s => staffRow(s, w)))(waitInputs()),
      // The position tree org_chart walks; occupants come from each staff row's `positions`. Sidebar team list (T-19).
      org: (ps => ps.map(p => ({ slug: p.slug, title: p.title, kind: p.kind, reports_to: ps.find(x => x.id === p.reports_to)?.slug ?? null })))(h.positions()),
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
        resolved: h.explainRuntime(s), fallback: h.explainRuntime({ ...s, account_id: null, model: null }),
        by_account: Object.fromEntries(h.accounts().map(a => [a.name, h.explainRuntime({ ...s, account_id: a.id, model: null })])),   // the model default if this account were picked   // what clearing this person's own choices would give
        active: (a => a ? { session: `S-${a.id}`, status: a.status, started: !!a.sdk_session_id, provider: a.runtime ?? 'claude', account: a.account_id ? h.account(a.account_id).name : null, model: a.model } : null)(h.activeSession(s.id)),
        reports_to: h.managersOf(s).map(x => x.handle), reports: h.reportsOf(s).map(x => x.handle),
        context: { personal: h.ctxList('staff', s.id), positions: seats.map(p => ({ slug: p.slug, title: p.title, notes: h.ctxList('position', p.id) })) },
        system_prompt: s.kind === 'agent' ? buildSystemPrompt(h, current ?? ({ staff_id: s.id, position_id: null, ticket_id: null } as Session)) : null,
        sessions: sessions.map(x => ({ id: `S-${x.id}`, status: x.status, turns: x.turns, cost_usd: Math.round(x.cost_usd * 1000) / 1000, spend: h.spendOf('session', x.id),
          ticket: x.ticket_id ? `T-${x.ticket_id}` : null, ticket_label: x.ticket_id ? shortLabel(h.ticket(x.ticket_id)) : null, model: x.model, runtime: x.runtime, account: x.account_id ? h.account(x.account_id).name : null, summary: x.summary, error: x.error, home: x.status === 'done' && !x.keep_home ? null : x.home_dir })),
        tickets: h.findTickets({ assignee: s.handle, open_only: true }).map(ticketSummary), owned: h.findTickets({ owner: s.handle, open_only: true }).map(ticketSummary),
      };
    }],
    ['GET', /^\/api\/session\/S?-?(\d+)\/log$/, (m, _b, url) => sessionLog(Number(m[1]), Number(url.searchParams.get('tail') ?? 300))],
    ['GET', /^\/api\/conversations$/, (_m, _b, url) => h.listConversations({ member: url.searchParams.get('mine') === '1' ? meId : undefined, limit: 100 })],
    ['GET', /^\/api\/conversation\/C?-?(\d+)$/, m => ({ ...h.readConversation(Number(m[1]), meId, { limit: 200 }), spend: h.spendOf('conversation', Number(m[1])) })],
    ['GET', /^\/api\/positions$/, () => h.positions().map(p => ({
      slug: p.slug, title: p.title, description: p.description, role_prompt: p.role_prompt, kind: p.kind, model: p.model ?? '', can_manage: !!p.can_manage,
      reports_to: p.reports_to ? h.position(p.reports_to).slug : '', account: p.account_id ? h.account(p.account_id).name : '', occupants: h.occupants(p.id).map(s => s.handle),
      past: h.db.get<{ n: number }>(`SELECT COUNT(DISTINCT staff_id) n FROM seats WHERE position_id=?`, p.id)!.n,
      context: h.ctxList('position', p.id), expertise: h.tagsOf('position', p.id), resolved: h.explainRuntime(undefined, p),
      by_account: Object.fromEntries(h.accounts().map(a => [a.name, h.explainRuntime(undefined, { ...p, account_id: a.id, model: null })])),
    }))],
    // T-36 (C-14): agents who have left, with what they worked and reviewed and when they ended
    ['GET', /^\/api\/graveyard$/, () => h.graveyard()],
    ['GET', /^\/api\/ticket\/T?-?(\d+)$/, m => ticketDetail(Number(m[1]), 200)],
    ['GET', /^\/api\/tickets$/, (_m, _b, url) => h.findTickets({ open_only: url.searchParams.get('all') !== '1', limit: 200 }).map(ticketSummary)],
    ['GET', /^\/api\/accounts$/, () => ({ default: h.defaultAccount()?.name ?? null, accounts: h.accounts().map(a => ({ ...h.accountView(a), checked_at: a.usage_at })) })],
    ['POST', /^\/api\/accounts\/refresh$/, async (_m, body) => { await refreshAccounts(h, body?.name); return { ok: true }; }],
    // T-22: the image behind an attachment. Only files recorded in the attachments table are served; the id is the only input.
    ['GET', /^\/api\/attachment\/A?-?(\d+)$/, m => { const a = h.attachment(Number(m[1])); return new FileReply(a.mime, readFileSync(a.file)); }],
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
  const readBody = (req: IncomingMessage, limit = 2_000_000) => new Promise<string>((ok, bad) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > limit) { bad(new HarnessError('Request too large')); req.destroy(); } });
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
        // posting with images (T-22): up to 4 × 5 MB as base64, plus the message; every other route keeps the 2 MB cap
        const raw = method === 'POST' ? await readBody(req, /^\/api\/tool\/conv_(post|open)$/.test(url.pathname) ? 30_000_000 : 2_000_000) : '';
        const out = await handler(m, raw ? JSON.parse(raw) : undefined, url);
        if (out instanceof FileReply) {
          res.writeHead(200, { 'content-type': out.mime, 'content-length': out.data.length, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" });
          return res.end(out.data);
        }
        return send(res, 200, out);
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


